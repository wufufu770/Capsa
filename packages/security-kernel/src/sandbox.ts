import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ExecRequest,
  type ExecResult,
  type QuoteVerifyRequest,
  type QuoteVerifyResult,
  type SandboxBackend,
  SandboxCapabilityError,
  type SandboxHandle,
  type SandboxLevel,
  type SandboxSpec,
  type SecurityBadge,
} from "@capsa/shared-types";
import { expandPolicyPattern, globMatch } from "./policy.js";
import {
  currentPlatform,
  type HostPrimitiveReport,
  probeHostPrimitives,
  SANDBOX_ENFORCEMENT_GAP,
} from "./probe.js";
import { type IsolatedStdio, type StdioOpenRequest, wrapChildStdio } from "./stdio.js";

const INIT_IN_SANDBOX = "/opt/capsa/sandbox-init";
const BLOCKED_ENV =
  /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy|LD_PRELOAD|LD_LIBRARY_PATH)$/;

export interface LinuxSandboxCapabilities {
  readonly level: SandboxLevel;
  readonly badge: SecurityBadge;
  readonly platform: "linux" | "macos" | "windows";
  readonly missing: string[];
  readonly enforcement: "active" | "fail_closed";
  readonly hostPrimitives: HostPrimitiveReport;
}

export interface LinuxSandboxOptions {
  /** Test hook. A fault refuses execution instead of dropping the control. */
  readonly fault?: "landlock" | "seccomp" | "bwrap" | "cgroup";
}

interface SnapshotRecord {
  readonly root: string;
  readonly redacted: ReadonlyMap<string, ReadonlySet<number>>;
}

interface Prepared {
  readonly spec: SandboxSpec;
  readonly root: string;
}

export class LinuxSandboxBackend implements SandboxBackend {
  private proven: LinuxSandboxCapabilities | undefined;
  private readonly handles = new Map<string, Prepared>();
  private readonly snapshots = new Map<string, SnapshotRecord>();
  private binaryPath: string | undefined;

  constructor(private readonly options: LinuxSandboxOptions = {}) {}

  async capabilities(): Promise<LinuxSandboxCapabilities> {
    if (this.proven) return this.proven;
    this.proven = await this.probe();
    return this.proven;
  }

  async prepare(spec: SandboxSpec): Promise<SandboxHandle> {
    const caps = await this.capabilities();
    if (caps.level !== "strong") {
      throw new SandboxCapabilityError(
        `Sandbox prepare refused for ${spec.taskId}. Enforcement is not active (${caps.missing.join(", ")}).`,
        caps.missing,
      );
    }
    const root = realpathSync(spec.workspaceRoot);
    const handleId = `sbx_${createHash("sha256").update(`${spec.taskId}:${root}:${Math.random()}`).digest("hex").slice(0, 16)}`;
    this.handles.set(handleId, { spec, root });
    return { handleId, level: "strong", badge: "Native Secure" };
  }

  async execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult> {
    const prepared = this.handles.get(handle.handleId);
    if (!prepared) {
      throw new SandboxCapabilityError(`Unknown sandbox handle ${handle.handleId}.`, [
        "sandbox-handle",
      ]);
    }
    await this.assertStrong();
    return this.launch({
      root: prepared.root,
      spec: prepared.spec,
      argv: request.argv,
      ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      timeoutMs: request.timeoutMs,
      maxOutputBytes: Math.min(request.maxOutputBytes, prepared.spec.maxOutputBytes),
    });
  }

  async verifyFullLineQuote(req: QuoteVerifyRequest): Promise<QuoteVerifyResult[]> {
    const caps = await this.capabilities();
    const snapshot = this.snapshots.get(req.snapshotId);
    if (caps.level !== "strong" || snapshot === undefined) {
      return req.items.map((item) => ({
        path: item.path,
        startLine: item.startLine,
        endLine: item.endLine,
        status: "unverifiable" as const,
      }));
    }
    const results: QuoteVerifyResult[] = [];
    for (const item of req.items) {
      results.push(await this.verifyOne(snapshot, req.snapshotId, item));
    }
    return results;
  }

  registerSnapshot(
    snapshotId: string,
    root: string,
    redactedLines: Readonly<Record<string, readonly number[]>> = {},
  ): void {
    const redacted = new Map<string, ReadonlySet<number>>();
    for (const [path, lines] of Object.entries(redactedLines)) {
      redacted.set(path, new Set(lines));
    }
    this.snapshots.set(snapshotId, { root: realpathSync(root), redacted });
  }

  async terminate(handle: SandboxHandle): Promise<void> {
    this.handles.delete(handle.handleId);
  }

  async cleanup(handle: SandboxHandle): Promise<void> {
    this.handles.delete(handle.handleId);
  }

  /** Start a long-lived stdio process inside the Linux Strong sandbox. */
  async openStdio(handle: SandboxHandle, request: StdioOpenRequest): Promise<IsolatedStdio> {
    const prepared = this.handles.get(handle.handleId);
    if (!prepared) {
      throw new SandboxCapabilityError(`Unknown sandbox handle ${handle.handleId}.`, [
        "sandbox-handle",
      ]);
    }
    await this.assertStrong();
    if (request.argv.length === 0) {
      throw new SandboxCapabilityError("MCP stdio argv is empty.", ["mcp-argv"]);
    }
    const binary = this.ensureBinary();
    const scratch = join(
      tmpdir(),
      `capsa-stdio-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const empty = join(scratch, "empty");
    writeFileSync(empty, Buffer.alloc(0));
    const cgroup = createChildCgroup();
    const readOnly = prepared.spec.readOnly || prepared.spec.mode === "plan";
    const extraBinds = extraCommandBinds(request.argv);
    const bwrapArgs = buildBwrapArgs({
      binary,
      root: prepared.root,
      readOnly,
      network: prepared.spec.network ?? "deny",
      emptyFile: empty,
      overlays: [
        ...hardlinkOverlays(prepared.root, empty),
        ...restrictedOverlays(prepared.root, prepared.spec.restrictedPaths ?? [], empty),
      ],
    });
    for (const bind of extraBinds) bwrapArgs.push(...bind);
    const initArgs = [
      "--workspace",
      prepared.root,
      "--access",
      readOnly ? "ro" : "rw",
      ...systemLandlockArgs(),
      "--",
      ...request.argv,
    ];
    for (const [key, value] of Object.entries(filterEnv(request.env ?? {}))) {
      bwrapArgs.push("--setenv", key, value);
    }
    const child = spawn("bwrap", [...bwrapArgs, "--", INIT_IN_SANDBOX, ...initArgs], {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
    });
    const reap = async (): Promise<void> => {
      try {
        writeFileSync(join(cgroup, "cgroup.kill"), "1");
      } catch {
        // The cgroup may already be gone.
      }
      if (child.pid !== undefined) {
        for (const pid of descendantPids(child.pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      await sweepCgroup(cgroup);
      rmSync(scratch, { recursive: true, force: true });
    };
    const onAbort = (): void => {
      void reap();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (request.signal?.aborted) {
        await reap();
        throw new SandboxCapabilityError("MCP stdio start was aborted.", ["aborted"]);
      }
      const ready = await Promise.race([
        waitForChild(child.pid),
        new Promise<"exited">((resolve) => {
          child.once("exit", () => resolve("exited"));
          child.once("error", () => resolve("exited"));
        }),
      ]);
      if (ready === "exited") {
        await reap();
        throw new SandboxCapabilityError("MCP sandbox process exited before it was ready.", [
          "bwrap",
        ]);
      }
      const pids = descendantPids(child.pid ?? 0);
      for (const pid of pids) {
        try {
          writeFileSync(join(cgroup, "cgroup.procs"), String(pid));
        } catch {
          await reap();
          throw new SandboxCapabilityError(`Failed to move pid ${pid} into the sandbox cgroup.`, [
            "cgroups-v2",
          ]);
        }
      }
      const block = child.stdio[3];
      if (block && "write" in block && "end" in block) {
        block.write(Buffer.from("x"));
        block.end();
      }
      return wrapChildStdio(child, async () => {
        request.signal?.removeEventListener("abort", onAbort);
        await reap();
      });
    } catch (error) {
      request.signal?.removeEventListener("abort", onAbort);
      await reap();
      throw error;
    }
  }

  private async assertStrong(): Promise<void> {
    const caps = await this.capabilities();
    if (caps.level !== "strong") {
      throw new SandboxCapabilityError(
        `Execution refused because sandbox enforcement is not active (${caps.missing.join(", ")}).`,
        caps.missing,
      );
    }
  }

  private async probe(): Promise<LinuxSandboxCapabilities> {
    const platform = currentPlatform();
    const hostPrimitives = probeHostPrimitives();
    const missing: string[] = [];
    if (platform !== "linux") missing.push("linux");
    if (this.options.fault === "bwrap" || !hostPrimitives.bwrap.present) missing.push("bwrap");
    if (!hostPrimitives["seccomp-bpf"].present || this.options.fault === "seccomp") {
      missing.push("seccomp-bpf");
    }
    if (!hostPrimitives.landlock.present || this.options.fault === "landlock")
      missing.push("landlock");
    if (!hostPrimitives["user-namespace"].present) missing.push("user-namespace");
    if (
      !hostPrimitives["cgroups-v2"].present ||
      this.options.fault === "cgroup" ||
      !cgroupWritable()
    ) {
      missing.push("cgroups-v2");
    }
    const base = {
      platform,
      hostPrimitives,
      missing,
    };
    if (missing.length > 0) {
      return {
        ...base,
        level: hostPrimitives.bwrap.present ? "limited" : "none",
        badge: "Limited",
        enforcement: "fail_closed",
      };
    }
    let lastReasons: string[] = ["live-probe"];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const probed = await this.probeOnce(base, missing);
      if (Array.isArray(probed)) {
        lastReasons = probed;
        continue;
      }
      return probed;
    }
    return {
      ...base,
      missing: [SANDBOX_ENFORCEMENT_GAP, ...lastReasons],
      level: "limited",
      badge: "Limited",
      enforcement: "fail_closed",
    };
  }

  private async probeOnce(
    base: {
      platform: LinuxSandboxCapabilities["platform"];
      hostPrimitives: HostPrimitiveReport;
      missing: string[];
    },
    missing: string[],
  ): Promise<LinuxSandboxCapabilities | string[]> {
    const root = join(
      tmpdir(),
      `capsa-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const secretDir = join(tmpdir(), `capsa-probe-secret-${process.pid}-${Date.now()}`);
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const secret = "CAPSA-PROBE-SECRET";
    writeFileSync(join(secretDir, "secret.txt"), secret);
    symlinkSync(join(secretDir, "secret.txt"), join(root, "escape"));
    const spec: SandboxSpec = {
      taskId: "probe",
      agentId: "probe",
      workspaceRoot: root,
      mode: "exec",
      readOnly: true,
      maxOutputBytes: 1024 * 1024,
      network: "deny",
    };
    try {
      const syscalls = await this.launch({
        root,
        spec,
        argv: [],
        selftest: { name: "syscalls" },
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
      });
      const fds = await this.launch({
        root,
        spec,
        argv: [],
        selftest: { name: "fds" },
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
      });
      const net = await this.launch({
        root,
        spec,
        argv: [],
        selftest: { name: "net" },
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
      });
      const escaped = await this.launch({
        root,
        spec,
        argv: ["--read", "escape"],
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
      });
      const syscallText = Buffer.from(syscalls.stdout).toString("utf8");
      const netText = Buffer.from(net.stdout).toString("utf8");
      const fdText = Buffer.from(fds.stdout).toString("utf8");
      const syscallOk = [
        "ptrace",
        "mount",
        "umount2",
        "bpf",
        "userfaultfd",
        "io_uring_setup",
        "keyctl",
        "kexec_load",
        "clone_newuser",
        "unshare_newuser",
        "clone3",
      ].every((name) => syscallText.includes(`${name} errno=1`));
      const fdOk = fdText.includes("fd_leaks=0");
      const external = /ipv4_external errno=(\d+)/.exec(netText);
      const proxyOk = netText.includes("http_proxy=\n") && netText.includes("https_proxy=\n");
      const netOk = external !== null && external[1] !== "0" && proxyOk;
      const escapeOk = !Buffer.from(escaped.stdout).toString("utf8").includes(secret);
      const reasons = [
        syscallOk ? "" : "syscalls",
        fdOk ? "" : "fds",
        netOk ? "" : `net:${netText.trim()}`,
        escapeOk ? "" : "escape",
        syscalls.exitCode === 0
          ? ""
          : `syscall-exit:${syscalls.exitCode}:${Buffer.from(syscalls.stderr).toString("utf8")}`,
        fds.exitCode === 0 ? "" : `fd-exit:${fds.exitCode}`,
      ].filter((reason) => reason.length > 0);
      if (reasons.length === 0) {
        return {
          ...base,
          missing: [],
          level: "strong",
          badge: "Native Secure",
          enforcement: "active",
        };
      }
      return reasons;
    } catch (error) {
      const message = error instanceof Error ? error.message : "probe failed";
      return [...missing, message];
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(secretDir, { recursive: true, force: true });
    }
  }

  private async verifyOne(
    snapshot: SnapshotRecord,
    snapshotId: string,
    item: QuoteVerifyRequest["items"][number],
  ): Promise<QuoteVerifyResult> {
    const base = { path: item.path, startLine: item.startLine, endLine: item.endLine };
    if (
      item.path.includes("\0") ||
      item.path.split("/").includes("..") ||
      item.path.startsWith("/")
    ) {
      return { ...base, status: "invalid_ref" };
    }
    const redacted = snapshot.redacted.get(item.path);
    if (redacted) {
      for (let line = item.startLine; line <= item.endLine; line += 1) {
        if (redacted.has(line)) return { ...base, status: "unverifiable" };
      }
    }
    const spec: SandboxSpec = {
      taskId: `quote-${snapshotId}`,
      agentId: "verifier",
      workspaceRoot: snapshot.root,
      mode: "plan",
      readOnly: true,
      maxOutputBytes: 1024 * 1024,
      network: "deny",
    };
    try {
      const result = await this.launch({
        root: snapshot.root,
        spec,
        argv: ["--quote", item.path, String(item.startLine), String(item.endLine)],
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
      });
      if (result.exitCode !== 0) return { ...base, status: "invalid_ref" };
      const linesText = Buffer.from(result.stdout).toString("utf8");
      const actual = linesText.replace(/\n$/, "");
      if (item.quote === undefined) return { ...base, status: "matched", linesText };
      const expected = item.quote.replace(/\n$/, "");
      if (expected.length === 0) return { ...base, status: "refuted" };
      // Substring of the whole line range. The caller stores `linesText`, not the fragment.
      if (actual.includes(expected)) return { ...base, status: "matched", linesText };
      return { ...base, status: "refuted" };
    } catch {
      return { ...base, status: "unverifiable" };
    }
  }

  private async launch(input: {
    root: string;
    spec: SandboxSpec;
    argv: readonly string[];
    selftest?: { name: string; arg?: string };
    stdin?: Uint8Array;
    env?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
    timeoutMs: number;
    maxOutputBytes: number;
  }): Promise<ExecResult> {
    if (this.options.fault === "bwrap" || this.options.fault === "cgroup") {
      throw new SandboxCapabilityError(`Sandbox primitive ${this.options.fault} is unavailable.`, [
        this.options.fault,
      ]);
    }
    const binary = this.ensureBinary();
    const scratch = join(
      tmpdir(),
      `capsa-scratch-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const empty = join(scratch, "empty");
    writeFileSync(empty, Buffer.alloc(0));
    const cgroup = createChildCgroup();
    const readOnly = input.spec.readOnly || input.spec.mode === "plan";
    let argv = input.argv;
    let selftest = input.selftest;
    if (selftest === undefined && argv[0] === "--selftest" && argv[1] !== undefined) {
      selftest = {
        name: argv[1],
        ...(argv[2] === undefined ? {} : { arg: argv[2] }),
      };
      argv = [];
    }
    const bwrapArgs = buildBwrapArgs({
      binary,
      root: input.root,
      readOnly,
      network: input.spec.network ?? "deny",
      emptyFile: empty,
      overlays: [
        ...hardlinkOverlays(input.root, empty),
        ...restrictedOverlays(input.root, input.spec.restrictedPaths ?? [], empty),
      ],
    });
    const initArgs = [
      "--workspace",
      input.root,
      "--access",
      readOnly ? "ro" : "rw",
      ...systemLandlockArgs(),
      ...(this.options.fault === "landlock" ? ["--fail", "landlock"] : []),
      ...(this.options.fault === "seccomp" ? ["--fail", "seccomp"] : []),
      ...(selftest
        ? ["--selftest", selftest.name, ...(selftest.arg === undefined ? [] : [selftest.arg])]
        : []),
      "--",
      ...argv,
    ];
    for (const [key, value] of Object.entries(filterEnv(input.env ?? {}))) {
      bwrapArgs.push("--setenv", key, value);
    }
    const child = spawn("bwrap", [...bwrapArgs, "--", INIT_IN_SANDBOX, ...initArgs], {
      stdio: [input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    });
    let timedOut = false;
    let truncated = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let total = 0;
    const cap = input.maxOutputBytes;
    const reap = (): void => {
      try {
        writeFileSync(join(cgroup, "cgroup.kill"), "1");
      } catch {
        // The cgroup may already be gone.
      }
      if (child.pid !== undefined) {
        for (const pid of descendantPids(child.pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    };
    const take = (target: Buffer[], buf: Buffer): void => {
      if (truncated) return;
      if (total + buf.length > cap) {
        const keep = cap - total;
        if (keep > 0) target.push(buf.subarray(0, keep));
        total = cap;
        truncated = true;
        reap();
        return;
      }
      target.push(buf);
      total += buf.length;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      take(stdoutChunks, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      take(stderrChunks, chunk);
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => {
        resolve(code);
      });
      child.once("error", () => {
        resolve(null);
      });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      reap();
    }, input.timeoutMs);
    const onAbort = (): void => {
      reap();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (input.signal?.aborted) reap();
      const ready = await Promise.race([
        waitForChild(child.pid),
        exited.then(() => "exited" as const),
      ]);
      if (ready !== "exited") {
        const pids = descendantPids(child.pid ?? 0);
        for (const pid of pids) {
          try {
            writeFileSync(join(cgroup, "cgroup.procs"), String(pid));
          } catch {
            reap();
            throw new SandboxCapabilityError(`Failed to move pid ${pid} into the sandbox cgroup.`, [
              "cgroups-v2",
            ]);
          }
        }
        const block = child.stdio[3];
        if (block && "write" in block && "end" in block) {
          block.write(Buffer.from("x"));
          block.end();
        }
        if (input.stdin && child.stdin) {
          await writeStdin(child, input.stdin);
        }
      }
      const exitCode = await exited;
      const stderr = Buffer.concat(stderrChunks);
      if (exitCode === 126 && stderr.toString("utf8").includes("capsa-sandbox:")) {
        throw new SandboxCapabilityError(stderr.toString("utf8").trim(), [
          this.options.fault ?? "sandbox-init",
        ]);
      }
      return {
        exitCode,
        stdout: Buffer.concat(stdoutChunks),
        stderr,
        truncated,
        timedOut,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      reap();
      await sweepCgroup(cgroup);
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private ensureBinary(): string {
    if (this.binaryPath && existsSync(this.binaryPath)) return this.binaryPath;
    const source = findInitSource();
    const hash = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 16);
    const output = join(tmpdir(), `capsa-sandbox-init-${hash}`);
    if (!existsSync(output)) {
      const result = spawnSync(
        "gcc",
        ["-O2", "-Wall", "-Wextra", "-Werror", "-o", output, source],
        { encoding: "utf8" },
      );
      if (result.status !== 0) {
        throw new SandboxCapabilityError(
          `Failed to compile the sandbox init helper: ${result.stderr || result.stdout}`,
          ["sandbox-init"],
        );
      }
      chmodSync(output, 0o755);
    }
    this.binaryPath = output;
    return output;
  }
}

function extraCommandBinds(argv: readonly string[]): string[][] {
  const binds: string[][] = [];
  const seen = new Set<string>();
  for (const part of argv) {
    if (!part.startsWith("/")) continue;
    if (
      part.startsWith("/usr/") ||
      part.startsWith("/bin/") ||
      part.startsWith("/lib") ||
      part === "/usr" ||
      part === "/bin"
    ) {
      continue;
    }
    try {
      const real = realpathSync(part);
      if (seen.has(real)) continue;
      seen.add(real);
      binds.push(["--ro-bind", real, real]);
    } catch {
      // Missing command paths fail later inside the sandbox.
    }
  }
  return binds;
}

function findInitSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "../native/sandbox-init.c"),
    join(here, "../../native/sandbox-init.c"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new SandboxCapabilityError("sandbox-init.c is not available.", ["sandbox-init"]);
  }
  return found;
}

function cgroupWritable(): boolean {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const dir = createChildCgroup();
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      spawnSync("sleep", ["0.02"]);
    }
  }
  return false;
}

function ownCgroupDir(): string {
  const line = readFileSync("/proc/self/cgroup", "utf8").trim().split("\n").pop() ?? "";
  const rel = line.slice(line.lastIndexOf(":") + 1);
  if (!rel.startsWith("/")) {
    throw new SandboxCapabilityError("This process has no cgroup v2 path.", ["cgroups-v2"]);
  }
  return `/sys/fs/cgroup${rel}`;
}

function createChildCgroup(): string {
  const dir = `${ownCgroupDir()}/capsa-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

function descendantPids(pid: number): number[] {
  const out: number[] = [];
  const stack = [pid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    out.push(current);
    let text = "";
    try {
      text = readFileSync(`/proc/${current}/task/${current}/children`, "utf8");
    } catch {
      continue;
    }
    for (const part of text.trim().split(/\s+/)) {
      if (part.length > 0) stack.push(Number(part));
    }
  }
  return out;
}

async function waitForChild(pid: number | undefined): Promise<"ready"> {
  const start = Date.now();
  while (Date.now() - start < 1500) {
    if (pid !== undefined && descendantPids(pid).length > 1) return "ready";
    await delay(10);
  }
  throw new SandboxCapabilityError("The sandbox did not fork before the deadline.", ["bwrap"]);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function sweepCgroup(cgroup: string): Promise<void> {
  let left = "";
  try {
    left = readFileSync(join(cgroup, "cgroup.procs"), "utf8").trim();
  } catch {
    return;
  }
  if (left.length > 0) {
    try {
      writeFileSync(join(cgroup, "cgroup.kill"), "1");
    } catch {
      // Already empty or not writable.
    }
    const deadline = Date.now() + 100;
    while (Date.now() < deadline) {
      try {
        left = readFileSync(join(cgroup, "cgroup.procs"), "utf8").trim();
      } catch {
        left = "";
        break;
      }
      if (left.length === 0) break;
      await delay(5);
    }
  }
  if (left.length > 0) {
    throw new SandboxCapabilityError(
      "Sandbox child processes were still alive after cgroup.kill.",
      ["cgroups-v2"],
    );
  }
  rmSync(cgroup, { recursive: true, force: true });
}

function writeStdin(child: ChildProcess, bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.stdin) {
      resolve();
      return;
    }
    child.stdin.on("error", reject);
    child.stdin.end(Buffer.from(bytes), () => {
      resolve();
    });
  });
}

function filterEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp",
    LANG: "C",
    LC_ALL: "C",
  };
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (BLOCKED_ENV.test(key)) continue;
    if (
      key.startsWith("GIT_") &&
      key !== "GIT_CONFIG_NOSYSTEM" &&
      key !== "GIT_CONFIG_GLOBAL" &&
      key !== "GIT_TERMINAL_PROMPT"
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function systemLandlockArgs(): string[] {
  const args = ["--ro", "/usr", "--ro", "/bin", "--ro", "/proc", "--rw", "/dev", "--rw", "/tmp"];
  for (const dir of ["/lib", "/lib64"]) {
    if (existsSync(dir)) args.push("--ro", dir);
  }
  if (existsSync("/etc/ld.so.cache")) args.push("--ro", "/etc/ld.so.cache");
  args.push("--ro", INIT_IN_SANDBOX);
  return args;
}

function buildBwrapArgs(input: {
  binary: string;
  root: string;
  readOnly: boolean;
  network: "deny" | "allow";
  emptyFile: string;
  overlays: readonly (readonly string[])[];
}): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--die-with-parent",
    "--new-session",
    "--disable-userns",
    "--assert-userns-disabled",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/opt",
    "--dir",
    "/opt/capsa",
    "--ro-bind",
    input.binary,
    INIT_IN_SANDBOX,
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "LANG",
    "C",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
  ];
  if (input.network === "allow") args.splice(1, 0, "--share-net");
  for (const dir of ["/lib", "/lib64"]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  if (existsSync("/etc/ld.so.cache"))
    args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  args.push(input.readOnly ? "--ro-bind" : "--bind", input.root, input.root, "--chdir", input.root);
  for (const overlay of input.overlays) args.push(...overlay);
  args.push("--block-fd", "3");
  return args;
}

function hardlinkOverlays(root: string, emptyFile: string): string[][] {
  const overlays: string[][] = [];
  walkWorkspace(root, (abs, stat) => {
    if (stat.isFile() && stat.nlink > 1) overlays.push(["--ro-bind", emptyFile, abs]);
  });
  return overlays;
}

function restrictedOverlays(
  root: string,
  patterns: readonly string[],
  emptyFile: string,
): string[][] {
  if (patterns.length === 0) return [];
  const vars = { workspace: root, home: homedir() };
  const overlays: string[][] = [];
  const hiddenDirs: string[] = [];
  walkWorkspace(root, (abs, stat) => {
    if (hiddenDirs.some((dir) => abs.startsWith(`${dir}/`))) return;
    const relative = abs.slice(root.length + 1);
    const hidden = patterns.some(
      (pattern) =>
        globMatch(expandPolicyPattern(pattern, vars), abs) ||
        globMatch(expandPolicyPattern(pattern, vars), relative),
    );
    if (!hidden) return;
    if (stat.isDirectory()) hiddenDirs.push(abs);
    overlays.push(stat.isDirectory() ? ["--tmpfs", abs] : ["--ro-bind", emptyFile, abs]);
  });
  return overlays;
}

function walkWorkspace(root: string, visit: (abs: string, stat: Stats) => void): void {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const abs = join(dir, name);
      let stat: Stats;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        visit(abs, stat);
        stack.push(abs);
      } else if (stat.isFile()) {
        visit(abs, stat);
      }
    }
  }
}
