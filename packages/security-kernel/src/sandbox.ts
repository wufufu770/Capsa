import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  ExecRequest,
  ExecResult,
  QuoteVerifyItem,
  QuoteVerifyResult,
  SandboxBackend,
  SandboxCapabilities,
  SandboxHandle,
  SandboxSpec,
} from "@capsa/shared-types";
import { resolveInsideWorkspace } from "./paths.ts";
import { matchGlob, sha256Hex } from "./policy.ts";
import { redactLines, type RedactionOptions } from "./redaction.ts";

// ---------------------------------------------------------------------------
// Capability detection (fail-closed, never over-promise)
// ---------------------------------------------------------------------------

export interface SandboxDetectionOptions {
  platform?: NodeJS.Platform;
  commandExists?: (cmd: string) => boolean;
  cgroupControllersPath?: string;
  lsmPath?: string;
  /**
   * Verify bwrap can actually create its namespaces. Static detection alone
   * reported Native Secure on kernels where bwrap exists but RTM_NEWADDR is
   * denied, so the default probes once at startup.
   */
  probeRuntime?: boolean;
  bwrapPath?: string;
}

export class SandboxUnavailableError extends Error {
  readonly capabilities: SandboxCapabilities;

  constructor(message: string, capabilities: SandboxCapabilities) {
    super(message);
    this.name = "SandboxUnavailableError";
    this.capabilities = capabilities;
  }
}

export function defaultCommandExists(cmd: string): boolean {
  const pathEnv = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com"] : [""];
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, cmd + ext), constants.X_OK);
        return true;
      } catch {
        // keep searching
      }
    }
  }
  return false;
}

function normalizePlatform(platform: NodeJS.Platform): SandboxCapabilities["platform"] {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function detectCgroupV2(cgroupControllersPath: string): boolean {
  return existsSync(cgroupControllersPath);
}

function detectLandlock(lsmPath: string): boolean {
  try {
    return existsSync(lsmPath) && readFileSync(lsmPath, "utf8").includes("landlock");
  } catch {
    return false;
  }
}

function detectSeccomp(): boolean {
  try {
    return existsSync("/proc/self/status") && readFileSync("/proc/self/status", "utf8").includes("Seccomp:");
  } catch {
    return false;
  }
}

function detectUnprivilegedUserns(): boolean {
  try {
    const maxNamespaces = "/proc/sys/user/max_user_namespaces";
    if (existsSync(maxNamespaces)) {
      return Number(readFileSync(maxNamespaces, "utf8").trim()) > 0;
    }
    if (existsSync("/proc/sys/kernel/unprivileged_userns_clone")) {
      return readFileSync("/proc/sys/kernel/unprivileged_userns_clone", "utf8").trim() === "1";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Detect Linux sandbox primitives. `strong` requires bwrap + seccomp +
 * Landlock + cgroup v2 + unprivileged userns. Any missing primitive fails
 * closed to `limited` with the `Limited` badge.
 */
export function detectSandboxCapabilities(opts: SandboxDetectionOptions = {}): SandboxCapabilities {
  const platform = normalizePlatform(opts.platform ?? process.platform);
  if (platform !== "linux") {
    const missing = platform === "macos" ? ["bwrap", "cgroup_v2", "landlock", "seccomp"] : ["wsl2", "bwrap", "cgroup_v2", "landlock", "seccomp"];
    return {
      level: platform === "macos" ? "degraded" : "limited",
      badge: "Limited",
      platform,
      missing,
    };
  }
  const commandExists = opts.commandExists ?? defaultCommandExists;
  const missing: string[] = [];
  if (!commandExists("bwrap")) missing.push("bwrap");
  if (!detectCgroupV2(opts.cgroupControllersPath ?? "/sys/fs/cgroup/cgroup.controllers")) missing.push("cgroup_v2");
  if (!detectLandlock(opts.lsmPath ?? "/sys/kernel/security/lsm")) missing.push("landlock");
  if (!detectSeccomp()) missing.push("seccomp");
  if (!detectUnprivilegedUserns()) missing.push("userns");

  if (missing.length === 0 && (opts.probeRuntime ?? true)) {
    const probe = probeBwrapRuntime(opts.bwrapPath ?? "bwrap");
    if (!probe.ok) missing.push("runtime_probe");
  }
  if (missing.length === 0) {
    return { level: "strong", badge: "Native Secure", platform, missing };
  }
  return { level: "limited", badge: "Limited", platform, missing };
}

/**
 * Minimal bwrap invocation mirroring the strong sandbox setup that failed on
 * this kernel (network namespace + loopback). The mount set matches
 * `buildBwrapArgs` so a probe failure means the runtime is unusable, not that
 * `/bin/true` was simply not mounted on a merged-usr system.
 */
export function probeBwrapRuntime(bwrapPath = "bwrap"): { ok: boolean; reason?: string } {
  const res = spawnSync(
    bwrapPath,
    [
      "--die-with-parent",
      "--unshare-user",
      "--unshare-pid",
      "--unshare-net",
      "--ro-bind", "/usr", "/usr",
      "--ro-bind", "/bin", "/bin",
      ...(existsSync("/lib") ? ["--ro-bind", "/lib", "/lib"] : []),
      ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
      "--proc", "/proc",
      "--dev", "/dev",
      "--",
      "/bin/true",
    ],
    { timeout: 5000, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  if (res.error) return { ok: false, reason: res.error.message };
  if (res.status !== 0) {
    const detail = `${res.stderr ?? ""}`.trim().split("\n")[0] ?? "";
    return { ok: false, reason: detail || `bwrap exited with ${res.status ?? res.signal}` };
  }
  return { ok: true };
}

/**
 * Expand a deny glob into concrete existing paths under the workspace (bounded
 * walk). `**` patterns like `**\/.env` are matched segment by segment with the
 * linear matcher, so a huge tree cannot blow up.
 */
export function expandDenyGlob(glob: string, workspaceRoot: string, maxEntries = 4000): string[] {
  const out: string[] = [];
  const pattern = glob.replace(/\\/g, "/");
  const root = resolve(workspaceRoot);
  const stack: string[] = [root];
  let visited = 0;
  while (stack.length > 0 && visited < maxEntries && out.length < 500) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (visited >= maxEntries) break;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      const rel = full.slice(root.length).replace(/^\/+/, "");
      if (matchGlob(pattern, rel) || matchGlob(pattern, full)) out.push(full);
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(full);
    }
  }
  return out;
}
export function buildBwrapArgs(
  spec: SandboxSpec,
  argv: readonly string[],
  opts: { allowNetwork?: boolean } = {},
): string[] {
  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup",
    // Strong mode defaults to no network (--unshare-net). Only explicit opt-in
    // (e.g. an approved MCP server with network: true) may omit --unshare-net.
    ...(opts.allowNetwork ? [] : ["--unshare-net"]),
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind",
    "/lib64",
    "/lib64",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  if (spec.workspaceRoot) {
    args.push(spec.readOnly ? "--ro-bind" : "--bind", spec.workspaceRoot, spec.workspaceRoot);
  }
  for (const path of spec.readOnlyPaths) {
    args.push("--ro-bind", path, path);
  }
  if (!spec.readOnly) {
    for (const path of spec.writePaths) {
      if (path !== spec.workspaceRoot) args.push("--bind", path, path);
    }
  }
  for (const path of spec.denyPaths) {
    // bwrap takes one DEST per mount option, and deny entries are policy globs
    // (or files) that bwrap cannot expand: a bogus second argument would be
    // parsed as the command. Globs are expanded against the workspace into
    // concrete paths so `**/.env` is masked too, not silently ignored.
    if (/[*?[\]]/.test(path)) {
      for (const concrete of expandDenyGlob(path, spec.workspaceRoot)) {
        let isDir = false;
        try {
          isDir = statSync(concrete).isDirectory();
        } catch {
          continue;
        }
        if (isDir) args.push("--tmpfs", concrete);
        else args.push("--ro-bind", "/dev/null", concrete);
      }
      continue;
    }
    if (!existsSync(path)) continue;
    let isDir = true;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (isDir) args.push("--tmpfs", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  args.push("--chdir", spec.workspaceRoot);
  for (const [key, value] of Object.entries(spec.env)) {
    args.push("--setenv", key, value);
  }
  args.push("--", ...argv);
  return args;
}

// ---------------------------------------------------------------------------
// Single-track redacted snapshots + full-line quote verification
// ---------------------------------------------------------------------------

export interface SnapshotFile {
  content: string;
  redactedLines: number[];
  fullFileSha256: string;
}

export interface Snapshot {
  snapshotId: string;
  files: Map<string, SnapshotFile>;
  createdAt: string;
}

function normalizeSnapshotPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function splitFileLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface SnapshotOptions extends RedactionOptions {
  now?: () => string;
}

/** Build a redacted single-track snapshot, preserving line numbers. */
export function createRedactedSnapshot(
  snapshotId: string,
  files: Record<string, string>,
  opts: SnapshotOptions = {},
): Snapshot {
  const map = new Map<string, SnapshotFile>();
  for (const [rawPath, rawContent] of Object.entries(files)) {
    const key = normalizeSnapshotPath(rawPath);
    const red = redactLines(rawContent, opts);
    map.set(key, {
      content: red.text,
      redactedLines: red.redactedLines,
      fullFileSha256: sha256Hex(red.text),
    });
  }
  return { snapshotId, files: map, createdAt: (opts.now ?? (() => new Date().toISOString()))() };
}

export interface FullLineQuoteResult extends QuoteVerifyResult {
  fullFileSha256?: string;
}

// ---------------------------------------------------------------------------
// LinuxSandboxBackend
// ---------------------------------------------------------------------------

export interface LinuxSandboxBackendOptions {
  capabilities?: SandboxCapabilities;
  now?: () => number;
  bwrapPath?: string;
  /** Allow host execution when capabilities are limited (surfaced via badge). Default true. */
  allowLimitedExecution?: boolean;
  /** Fail closed instead of running limited-mode executions. */
  failClosed?: boolean;
  /** Called when a strong sandbox runtime failure degrades to limited mode (only when degradation is allowed). */
  onDegrade?: (info: { reason: string; previousLevel: SandboxCapabilities["level"]; nextLevel: SandboxCapabilities["level"] }) => void;
  snapshots?: Map<string, Snapshot>;
}

/**
 * Linux sandbox backend (spec §7.5 / §7.12).
 *
 * - Reports real capabilities; on machines without bwrap it is `limited`
 *   with badge `Limited` and never claims `strong`.
 * - In strong mode executes inside bwrap with namespaces + read-only mounts.
 * - In limited mode executes with a scrubbed environment, enforced timeout,
 *   output cap and workspace-confined cwd (unless `allowLimitedExecution` is false).
 */
export class LinuxSandboxBackend implements SandboxBackend {
  private readonly detected: SandboxCapabilities;
  private readonly now: () => number;
  private readonly handles = new Map<string, SandboxHandle>();
  private readonly children = new Map<string, Set<ChildProcess>>();
  private readonly snapshots = new Map<string, Snapshot>();
  /** Set after a real bwrap launch fails, so later calls skip the broken path. */
  private runtimeProbeFailed = false;

  constructor(private readonly opts: LinuxSandboxBackendOptions = {}) {
    this.detected = opts.capabilities ?? detectSandboxCapabilities(opts.bwrapPath ? { bwrapPath: opts.bwrapPath } : {});
    this.now = opts.now ?? (() => Date.now());
    if (opts.snapshots) {
      for (const [id, snapshot] of opts.snapshots) this.snapshots.set(id, snapshot);
    }
  }

  async capabilities(): Promise<SandboxCapabilities> {
    return { ...this.detected, missing: [...this.detected.missing] };
  }

  registerSnapshot(snapshot: Snapshot): void {
    this.snapshots.set(snapshot.snapshotId, snapshot);
  }

  snapshotFromFiles(snapshotId: string, files: Record<string, string>, opts: SnapshotOptions = {}): Snapshot {
    const snapshot = createRedactedSnapshot(snapshotId, files, opts);
    this.registerSnapshot(snapshot);
    return snapshot;
  }

  async prepare(spec: SandboxSpec): Promise<SandboxHandle> {
    if (this.opts.failClosed && this.detected.level !== "strong") {
      throw new SandboxUnavailableError(
        `sandbox is ${this.detected.level} (missing: ${this.detected.missing.join(", ") || "unknown"}); refusing to prepare`,
        this.detected,
      );
    }
    const id = `sbx_${randomBytes(8).toString("hex")}`;
    const handle: SandboxHandle = {
      id,
      level: this.detected.level,
      spec: {
        ...spec,
        readOnlyPaths: [...spec.readOnlyPaths],
        denyPaths: [...spec.denyPaths],
        networkAllow: [...spec.networkAllow],
        writePaths: [...spec.writePaths],
        env: { ...spec.env },
      },
    };
    this.handles.set(id, handle);
    this.children.set(id, new Set());
    return handle;
  }

  async execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult> {
    const started = this.now();
    if (!this.handles.has(handle.id)) {
      throw new SandboxUnavailableError(`unknown or cleaned sandbox handle: ${handle.id}`, this.detected);
    }
    if (!request.argv || request.argv.length === 0) {
      throw new Error("execute requires a non-empty argv");
    }
    const strong = handle.level === "strong" && this.detected.level === "strong" && !this.runtimeProbeFailed;
    if (!strong && (this.opts.failClosed || this.opts.allowLimitedExecution === false)) {
      throw new SandboxUnavailableError("sandbox is limited; execution denied (fail-closed)", this.detected);
    }

    const spec = handle.spec;
    const cwd = spec.workspaceRoot
      ? resolveInsideWorkspace(spec.workspaceRoot, request.cwd || spec.workspaceRoot, { mustExist: true })
      : resolve(request.cwd || ".");

    // Never inherit host environment: only explicit spec.env (+ a default PATH).
    const env: Record<string, string> = { ...spec.env };
    if (!("PATH" in env)) env.PATH = "/usr/local/bin:/usr/bin:/bin";

    const timeoutMs = request.timeoutMs ?? spec.timeoutMs ?? 30_000;
    const maxOutputBytes = request.maxOutputBytes ?? spec.maxOutputBytes ?? 10 * 1024 * 1024;

    const bwrap = this.opts.bwrapPath ?? "bwrap";
    // The static probe can pass while a kernel later refuses namespace
    // creation (uid map, loopback). Fall back to the policy-gated limited
    // path instead of failing every command, unless the caller opted out.
    const useStrong = strong;
    const command = useStrong ? bwrap : request.argv[0]!;
    const args = useStrong ? buildBwrapArgs(spec, request.argv) : request.argv.slice(1);

    return await new Promise<ExecResult>((resolvePromise, rejectPromise) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let child: ChildProcess | undefined;
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      const finish = (exitCode: number | null, signal: string | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (child) this.children.get(handle.id)?.delete(child);
        // One execute may share a run signal with many others: never leave the
        // listener attached after this child is done.
        if (onAbort) request.signal?.removeEventListener("abort", onAbort);
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        // A bwrap setup failure (uid map, loopback, namespaces) is not the
        // command's own error. When failClosed / allowLimitedExecution=false,
        // refuse execution instead of silently falling back to host execution.
        if (useStrong && exitCode !== 0 && /bwrap:/i.test(stderrText)) {
          this.runtimeProbeFailed = true;
          const detail = stderrText.trim().split("\n")[0] || "bwrap runtime failure";
          if (this.opts.failClosed || this.opts.allowLimitedExecution === false) {
            rejectPromise(new SandboxUnavailableError(`strong sandbox execution failed (fail-closed): ${detail}`, this.detected));
            return;
          }
          const previousLevel = this.detected.level;
          this.detected.level = "limited";
          this.detected.badge = "Limited";
          if (!this.detected.missing.includes("runtime_probe")) this.detected.missing.push("runtime_probe");
          this.opts.onDegrade?.({
            reason: `bwrap runtime failed (${detail}); degraded to limited mode`,
            previousLevel,
            nextLevel: "limited",
          });
        }
        resolvePromise({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: stderrText,
          truncated,
          timedOut,
          durationMs: Math.max(0, this.now() - started),
          aborted,
        });
      };

      try {
        // Own process group so cancelling can kill the whole tree (sh -> sleep),
        // not just the direct child.
        child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      } catch (err) {
        stderrChunks.push(Buffer.from(err instanceof Error ? err.message : String(err)));
        finish(127, null);
        return;
      }
      this.children.get(handle.id)?.add(child);

      const killTree = (): void => {
        if (!child?.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      };

      timer = setTimeout(() => {
        timedOut = true;
        killTree();
        const fallback = setTimeout(() => finish(null, "SIGKILL"), 100);
        fallback.unref();
      }, timeoutMs);

      // A cancelled run must stop its child too, not just stop awaiting it.
      onAbort = (): void => {
        aborted = true;
        killTree();
      };
      if (request.signal) {
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
      }
      const appendOutput = (chunks: Buffer[], chunk: Buffer): void => {
        if (truncated) return;
        const remaining = maxOutputBytes - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          try {
            child?.kill("SIGKILL");
          } catch {
            // ignore
          }
          return;
        }
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
          try {
            child?.kill("SIGKILL");
          } catch {
            // ignore
          }
        } else {
          chunks.push(chunk);
          totalBytes += chunk.length;
        }
      };

      child.stdout?.on("data", (data: Buffer | string) =>
        appendOutput(stdoutChunks, Buffer.isBuffer(data) ? data : Buffer.from(data)),
      );
      child.stderr?.on("data", (data: Buffer | string) =>
        appendOutput(stderrChunks, Buffer.isBuffer(data) ? data : Buffer.from(data)),
      );
      child.on("error", (err) => {
        stderrChunks.push(Buffer.from(err.message));
        finish(127, null);
      });
      child.on("close", (code, signal) => finish(code, signal));

      // Writing stdin to an already-exited child emits EPIPE on the socket;
      // without a handler that would crash the whole process.
      child.stdin?.on("error", () => {
        // The child closed stdin early (or exited); its exit status is reported
        // through the "close" event, so the write error itself is ignorable.
      });
      if (request.stdin !== undefined) {
        try {
          child.stdin?.write(request.stdin);
        } catch {
          // ignore: child already exited
        }
      }
      try {
        child.stdin?.end();
      } catch {
        // ignore: child already exited
      }
    });
  }

  /**
   * Spawn a long-lived stdio process (e.g. an MCP server) inside the sandbox.
   * Respects failClosed / requireStrong and scrubs the host environment.
   */
  spawnProcess(
    handle: SandboxHandle,
    request: { argv: string[]; cwd: string; env?: Record<string, string>; allowNetwork?: boolean; requireStrong?: boolean },
  ): ChildProcessWithoutNullStreams {
    if (!this.handles.has(handle.id)) {
      throw new SandboxUnavailableError(`unknown or cleaned sandbox handle: ${handle.id}`, this.detected);
    }
    if (!request.argv || request.argv.length === 0) {
      throw new Error("spawnProcess requires a non-empty argv");
    }
    const strong = handle.level === "strong" && this.detected.level === "strong" && !this.runtimeProbeFailed;
    if (!strong && (request.requireStrong || this.opts.failClosed || this.opts.allowLimitedExecution === false)) {
      throw new SandboxUnavailableError(
        `sandbox is ${this.detected.level} (missing: ${this.detected.missing.join(", ") || "unknown"}); refusing to spawn process`,
        this.detected,
      );
    }
    const spec = handle.spec;
    const env: Record<string, string> = { ...spec.env, ...(request.env ?? {}) };
    if (!("PATH" in env)) env.PATH = "/usr/local/bin:/usr/bin:/bin";
    const cwd = spec.workspaceRoot
      ? resolveInsideWorkspace(spec.workspaceRoot, request.cwd || spec.workspaceRoot, { mustExist: true })
      : resolve(request.cwd || ".");
    const bwrap = this.opts.bwrapPath ?? "bwrap";
    const effectiveSpec: SandboxSpec = { ...spec, env };
    const command = strong ? bwrap : request.argv[0]!;
    const args = strong ? buildBwrapArgs(effectiveSpec, request.argv, { allowNetwork: request.allowNetwork === true }) : request.argv.slice(1);
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.children.get(handle.id)?.add(child);
    child.once("exit", () => {
      this.children.get(handle.id)?.delete(child);
    });
    return child;
  }

  async verifyFullLineQuote(req: { snapshotId: string; items: QuoteVerifyItem[] }): Promise<QuoteVerifyResult[]> {
    const snapshot = this.snapshots.get(req.snapshotId);
    return req.items.map((item) => this.verifyQuoteItem(snapshot, item));
  }

  private verifyQuoteItem(snapshot: Snapshot | undefined, item: QuoteVerifyItem): FullLineQuoteResult {
    const base = { path: item.path, startLine: item.startLine, endLine: item.endLine };
    if (!snapshot) {
      return { ...base, status: "unverifiable", reason: "snapshot_not_found" };
    }
    if (!item.path || item.path.includes("\0") || item.path.split(/[\\/]/).includes("..")) {
      return { ...base, status: "refuted", reason: "invalid_ref" };
    }
    const key = normalizeSnapshotPath(item.path);
    const file = snapshot.files.get(key) ?? snapshot.files.get(item.path);
    if (!file) {
      return { ...base, status: "refuted", reason: "path_not_found" };
    }
    const lines = splitFileLines(file.content);
    const { startLine, endLine } = item;
    if (
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > lines.length
    ) {
      return { ...base, status: "refuted", reason: "line_out_of_range", fullFileSha256: file.fullFileSha256 };
    }
    const redactedSet = new Set(file.redactedLines);
    for (let line = startLine; line <= endLine; line++) {
      if (redactedSet.has(line)) {
        return { ...base, status: "unverifiable", reason: "redacted_lines", fullFileSha256: file.fullFileSha256 };
      }
    }
    const rangeLines = lines.slice(startLine - 1, endLine);
    const rangeText = rangeLines.join("\n");
    const rangeSha256 = sha256Hex(rangeText);
    if (item.quote !== undefined && item.quote.length > 0) {
      const quote = item.quote.replace(/\r\n/g, "\n");
      const idx = rangeText.indexOf(quote);
      if (idx === -1) {
        return {
          ...base,
          status: "refuted",
          reason: "quote_mismatch",
          rangeSha256,
          fullFileSha256: file.fullFileSha256,
        };
      }
      const before = rangeText.slice(0, idx);
      const startOffset = (before.match(/\n/g) ?? []).length;
      const endOffset = startOffset + (quote.match(/\n/g) ?? []).length;
      const matchedLines = rangeLines.slice(startOffset, Math.min(rangeLines.length, endOffset + 1));
      return {
        ...base,
        status: "verified",
        rangeSha256,
        matchedLines,
        fullFileSha256: file.fullFileSha256,
      };
    }
    return {
      ...base,
      status: "verified",
      rangeSha256,
      matchedLines: rangeLines,
      fullFileSha256: file.fullFileSha256,
    };
  }

  async terminate(handle: SandboxHandle): Promise<void> {
    const set = this.children.get(handle.id);
    if (!set) return;
    for (const child of set) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    set.clear();
  }

  async cleanup(handle: SandboxHandle): Promise<void> {
    await this.terminate(handle);
    this.children.delete(handle.id);
    this.handles.delete(handle.id);
  }
}
