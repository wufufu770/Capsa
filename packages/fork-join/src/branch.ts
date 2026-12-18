import type { ExecResult, SandboxHandle } from "@capsa/shared-types";
import { CapsaError } from "@capsa/shared-types";
import { normalizeRelative, pathInSet, readBeneath } from "./paths.js";
import { type BranchSandbox, READ_FILE_MAX_BYTES, SEARCH_TIMEOUT_MS } from "./types.js";

const BRANCH_TOOLS = new Set([
  "read_file",
  "list_dir",
  "search_text",
  "artifact_read",
  "submit_handoff",
]);

export interface BranchArtifact {
  readonly text: string;
  readonly sensitivity: "normal" | "restricted";
}

export interface BranchFile {
  readonly lineCount: number;
}

/**
 * Read-only native branch. The sandbox root is the redacted read-set snapshot.
 * Shell, git, and arbitrary commands are not registered.
 */
export class ReadonlyBranchSession {
  readonly tools = [
    "read_file",
    "list_dir",
    "search_text",
    "artifact_read",
    "submit_handoff",
  ] as const;
  private submitted = false;

  constructor(
    private readonly sandbox: BranchSandbox,
    private readonly handle: SandboxHandle,
    private readonly snapshotRoot: string,
    private readonly files: ReadonlyMap<string, BranchFile>,
    private readonly artifacts: ReadonlyMap<string, BranchArtifact>,
    private readonly onSubmit: (
      payload: unknown,
    ) => Promise<{ ok: boolean; message: string; repairable: boolean }>,
  ) {}

  async invoke(tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!BRANCH_TOOLS.has(tool)) {
      throw new CapsaError("READ_SET", `Tool ${tool} is not available on a read-only branch.`);
    }
    if (tool === "read_file") return this.readFile(args);
    if (tool === "list_dir") return this.listDir(args);
    if (tool === "search_text") return this.search(args);
    if (tool === "artifact_read") return this.readArtifact(args);
    if (this.submitted) throw new CapsaError("HANDOFF", "This branch already submitted a handoff.");
    const result = await this.onSubmit(args.handoff ?? args);
    if (!result.repairable) this.submitted = true;
    return result;
  }

  private async readFile(args: Record<string, unknown>): Promise<string> {
    const rel = this.allowFile(args.path);
    const info = this.files.get(rel);
    if (!info) throw new CapsaError("READ_SET", "Path is outside the read set.");
    const start = numberArg(args.start_line, 1);
    const end = numberArg(args.end_line, info.lineCount);
    if (start < 1 || end < start || end - start > 5000) {
      throw new CapsaError("READ_SET", "Line range is outside the read set.");
    }
    const result = await this.exec(["--quote", rel, String(start), String(end)]);
    if (result.truncated) throw new CapsaError("READ_SET", "Read exceeded 10MB.");
    if (result.exitCode !== 0) throw new CapsaError("READ_SET", "Path is outside the read set.");
    return Buffer.from(result.stdout).toString("utf8");
  }

  private async listDir(args: Record<string, unknown>): Promise<string> {
    const rel = normalizeRelative(typeof args.path === "string" ? args.path : ".");
    if (rel === null || !this.allowDir(rel)) {
      throw new CapsaError("READ_SET", "Path is outside the read set.");
    }
    const result = await this.exec(["--list", rel]);
    if (result.exitCode !== 0) throw new CapsaError("READ_SET", "Path is outside the read set.");
    return Buffer.from(result.stdout).toString("utf8");
  }

  private search(args: Record<string, unknown>): string {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    const expression = compileSearch(pattern);
    if (!expression) throw new CapsaError("READ_SET", "Search pattern is not a linear expression.");
    const glob = typeof args.glob === "string" ? args.glob : "";
    const deadline = Date.now() + SEARCH_TIMEOUT_MS;
    const hits: string[] = [];
    for (const [path] of this.files) {
      if (Date.now() > deadline) break;
      if (glob.length > 0 && !pathInSet(path, [glob])) continue;
      const text = readBeneath(this.snapshotRoot, path, READ_FILE_MAX_BYTES);
      const lines = text.split("\n");
      for (let index = 0; index < lines.length && hits.length < 200; index += 1) {
        const line = lines[index] ?? "";
        if (line.length > 10_000) continue;
        expression.lastIndex = 0;
        if (expression.test(line)) hits.push(`${path}:${index + 1}:${line}`);
      }
    }
    return hits.join("\n");
  }

  private readArtifact(args: Record<string, unknown>): string {
    const id = typeof args.artifact_id === "string" ? args.artifact_id : "";
    const artifact = this.artifacts.get(id);
    if (!artifact || artifact.sensitivity === "restricted") {
      throw new CapsaError("READ_SET", "Artifact is outside the read set.");
    }
    return artifact.text;
  }

  private allowFile(value: unknown): string {
    const rel = normalizeRelative(typeof value === "string" ? value : "");
    if (rel === null || rel === "." || !this.files.has(rel)) {
      throw new CapsaError("READ_SET", "Path is outside the read set.");
    }
    return rel;
  }

  private allowDir(rel: string): boolean {
    if (rel === ".") return true;
    for (const path of this.files.keys()) {
      if (path.startsWith(`${rel}/`)) return true;
    }
    return false;
  }

  private exec(argv: readonly string[]): Promise<ExecResult> {
    return this.sandbox.execute(this.handle, {
      argv,
      cwd: this.snapshotRoot,
      timeoutMs: 10_000,
      maxOutputBytes: READ_FILE_MAX_BYTES,
    });
  }
}

function numberArg(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function compileSearch(pattern: string): RegExp | null {
  if (pattern.length === 0 || pattern.length > 200) return null;
  if (/(\(\?|\\[1-9]|\+\+|\*\+)/u.test(pattern)) return null;
  if (/([+*]|\{\d+,?\d*\})\)?[+*{]/u.test(pattern)) return null;
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}
