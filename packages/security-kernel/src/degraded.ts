import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExecRequest,
  type ExecResult,
  type Platform,
  type QuoteVerifyRequest,
  type QuoteVerifyResult,
  type SandboxBackend,
  type SandboxCapabilities,
  SandboxCapabilityError,
  type SandboxHandle,
  type SandboxLevel,
  type SandboxSpec,
} from "@capsa/shared-types";
import { type IsolatedStdio, type StdioOpenRequest, wrapChildStdio } from "./stdio.js";

const LINUX_STRONG_PRIMITIVES = [
  "bwrap",
  "seccomp-bpf",
  "landlock",
  "cgroups-v2",
  "user-namespace",
] as const;

export interface DegradedSandboxCapabilities extends SandboxCapabilities {
  readonly enforcement: "degraded" | "limited" | "fail_closed";
  readonly requireStrong: boolean;
}

interface Prepared {
  readonly spec: SandboxSpec;
  readonly root: string;
}

/**
 * Honest macOS / Windows execution adapter.
 * Never reports Native Secure. Quote verification stays unverifiable.
 */
export class DegradedSandboxBackend implements SandboxBackend {
  private readonly handles = new Map<string, Prepared>();
  private proven: DegradedSandboxCapabilities | undefined;

  constructor(
    private readonly platform: Exclude<Platform, "linux">,
    private readonly options: { readonly requireStrong?: boolean } = {},
  ) {}

  async capabilities(): Promise<DegradedSandboxCapabilities> {
    if (this.proven) return this.proven;
    this.proven = probeDegraded(this.platform, this.options.requireStrong === true);
    return this.proven;
  }

  async prepare(spec: SandboxSpec): Promise<SandboxHandle> {
    const caps = await this.capabilities();
    if (this.options.requireStrong === true || caps.level === "none") {
      throw new SandboxCapabilityError(
        `Strong isolation is required and is not available on ${this.platform}. Missing: ${caps.missing.join(", ")}.`,
        caps.missing,
      );
    }
    const root = realpathSync(spec.workspaceRoot);
    const handleId = `deg_${createHash("sha256").update(`${spec.taskId}:${root}:${Math.random()}`).digest("hex").slice(0, 16)}`;
    this.handles.set(handleId, { spec, root });
    return { handleId, level: caps.level, badge: "Limited" };
  }

  async execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult> {
    const prepared = this.handles.get(handle.handleId);
    if (!prepared) {
      throw new SandboxCapabilityError(`Unknown sandbox handle ${handle.handleId}.`, [
        "sandbox-handle",
      ]);
    }
    const caps = await this.capabilities();
    if (caps.level === "none" || this.options.requireStrong === true) {
      throw new SandboxCapabilityError(
        `Execution refused on ${this.platform} (${caps.missing.join(", ")}).`,
        caps.missing,
      );
    }
    return runLimited(request, prepared.root, this.platform);
  }

  async openStdio(handle: SandboxHandle, request: StdioOpenRequest): Promise<IsolatedStdio> {
    const prepared = this.handles.get(handle.handleId);
    if (!prepared) {
      throw new SandboxCapabilityError(`Unknown sandbox handle ${handle.handleId}.`, [
        "sandbox-handle",
      ]);
    }
    const caps = await this.capabilities();
    if (caps.level === "none") {
      throw new SandboxCapabilityError(
        `MCP isolation refused on ${this.platform} (${caps.missing.join(", ")}).`,
        caps.missing,
      );
    }
    const child = spawn(request.argv[0] ?? "", request.argv.slice(1), {
      cwd: request.cwd || prepared.root,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: tmpdir(), LANG: "C" },
    });
    return wrapChildStdio(child, async () => {
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
  }

  async verifyFullLineQuote(req: QuoteVerifyRequest): Promise<QuoteVerifyResult[]> {
    return req.items.map((item) => ({
      path: item.path,
      startLine: item.startLine,
      endLine: item.endLine,
      status: "unverifiable" as const,
    }));
  }

  async terminate(handle: SandboxHandle): Promise<void> {
    this.handles.delete(handle.handleId);
  }

  async cleanup(handle: SandboxHandle): Promise<void> {
    this.handles.delete(handle.handleId);
  }
}

export function probeDegraded(
  platform: Exclude<Platform, "linux">,
  requireStrong: boolean,
): DegradedSandboxCapabilities {
  const missing: string[] = [...LINUX_STRONG_PRIMITIVES];
  if (platform === "macos") {
    const seatbelt = probeSeatbelt();
    if (!seatbelt) missing.push("sandbox-exec");
    missing.push("cgroups-v2-equivalent", "fine-grained-network");
    const level: SandboxLevel = seatbelt ? "degraded" : "limited";
    return {
      level: requireStrong ? "none" : level,
      badge: "Limited",
      platform,
      missing,
      enforcement: requireStrong ? "fail_closed" : seatbelt ? "degraded" : "limited",
      requireStrong,
    };
  }
  const wsl = probeWsl();
  if (!wsl) missing.push("wsl2");
  missing.push("win32-strong");
  return {
    level: requireStrong ? "none" : "limited",
    badge: "Limited",
    platform,
    missing,
    enforcement: requireStrong ? "fail_closed" : "limited",
    requireStrong,
  };
}

function probeSeatbelt(): boolean {
  if (process.platform !== "darwin") return false;
  return existsSync("/usr/bin/sandbox-exec");
}

function probeWsl(): boolean {
  if (process.platform !== "win32") return false;
  const found = spawnSync("wsl.exe", ["--status"], { encoding: "utf8", timeout: 2000 });
  return found.status === 0;
}

async function runLimited(
  request: ExecRequest,
  root: string,
  platform: Platform,
): Promise<ExecResult> {
  const scratch = join(tmpdir(), `capsa-degraded-${process.pid}-${Date.now()}`);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const argv = wrapPlatformArgv(request.argv, platform);
  const child = spawn(argv[0] ?? "", argv.slice(1), {
    cwd: request.cwd || root,
    stdio: [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: scratch,
      LANG: "C",
      ...(request.env ?? {}),
    },
  });
  let timedOut = false;
  let truncated = false;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let total = 0;
  const take = (target: Buffer[], buf: Buffer): void => {
    if (truncated) return;
    if (total + buf.length > request.maxOutputBytes) {
      const keep = request.maxOutputBytes - total;
      if (keep > 0) target.push(buf.subarray(0, keep));
      total = request.maxOutputBytes;
      truncated = true;
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      return;
    }
    target.push(buf);
    total += buf.length;
  };
  child.stdout?.on("data", (chunk: Buffer) => take(stdoutChunks, chunk));
  child.stderr?.on("data", (chunk: Buffer) => take(stderrChunks, chunk));
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }, request.timeoutMs);
  try {
    if (request.stdin && child.stdin) {
      child.stdin.end(Buffer.from(request.stdin));
    }
    const exitCode = await exited;
    return {
      exitCode,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks),
      truncated,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    rmSync(scratch, { recursive: true, force: true });
  }
}

function wrapPlatformArgv(argv: readonly string[], platform: Platform): string[] {
  if (
    platform === "macos" &&
    existsSync("/usr/bin/sandbox-exec") &&
    process.platform === "darwin"
  ) {
    const profile = "(version 1)(allow default)(deny network*)";
    return ["/usr/bin/sandbox-exec", "-p", profile, ...argv];
  }
  return [...argv];
}
