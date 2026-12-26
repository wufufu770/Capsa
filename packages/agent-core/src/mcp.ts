import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Minimal MCP (Model Context Protocol) stdio client.
 *
 * Speaks newline-delimited JSON-RPC 2.0: `initialize`, `notifications/initialized`,
 * `tools/list` and `tools/call`. The server runs as a separate process with a
 * filtered environment; the runtime still verifies the argv/exe pin before
 * spawning and treats every tool result as untrusted L3 data.
 */
export interface McpClientOptions {
  id: string;
  command: string[];
  cwd: string;
  /** Complete environment for the child process (defaults to a minimal safe env). */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Optional sandboxed process spawner (used by runtime to launch MCP servers inside SandboxBackend). */
  spawnProcess?: (argv: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<ChildProcessWithoutNullStreams> | ChildProcessWithoutNullStreams;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpClientError";
  }
}

export class McpClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderrTail = "";
  private closed = false;
  private readonly timeoutMs: number;

  constructor(private readonly opts: McpClientOptions) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  get serverId(): string {
    return this.opts.id;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const [exe, ...args] = this.opts.command;
    if (!exe) throw new McpClientError(`MCP server '${this.opts.id}': empty command`);
    const env: Record<string, string> = this.opts.env ?? {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
    };
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = this.opts.spawnProcess
        ? await this.opts.spawnProcess(this.opts.command, { cwd: this.opts.cwd, env })
        : spawn(exe, args, { cwd: this.opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      throw new McpClientError(`MCP server '${this.opts.id}' failed to spawn: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.proc = proc;
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-4000);
    });
    proc.on("error", (err) => {
      this.failAll(new McpClientError(`MCP server '${this.opts.id}' process error: ${err.message}`));
    });
    proc.on("exit", (code, signal) => {
      if (this.closed) return;
      const tail = this.stderrTail.trim().split("\n").slice(-3).join(" | ");
      this.failAll(new McpClientError(`MCP server '${this.opts.id}' exited (${code ?? signal ?? "unknown"})${tail ? `: ${tail}` : ""}`));
    });
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));
    // The server may exit while a request is still being written: swallow the
    // resulting EPIPE so it never crashes the control-plane process.
    proc.stdin.on("error", () => undefined);
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "capsa", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.request("tools/list", {})) as { tools?: unknown } | null;
    const raw = Array.isArray(result?.tools) ? (result!.tools as unknown[]) : [];
    const tools: McpToolInfo[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const t = item as Record<string, unknown>;
      if (typeof t.name !== "string" || t.name.length === 0) continue;
      tools.push({
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema:
          typeof t.inputSchema === "object" && t.inputSchema !== null && !Array.isArray(t.inputSchema)
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
      });
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await this.request("tools/call", { name, arguments: args ?? {} })) as { content?: unknown; isError?: boolean } | null;
    const blocks = Array.isArray(result?.content) ? (result!.content as unknown[]) : [];
    const parts: string[] = [];
    for (const block of blocks) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else parts.push(JSON.stringify(b));
    }
    const text = parts.join("\n");
    if (result?.isError === true) throw new McpClientError(text || `MCP tool '${name}' returned an error`);
    return text;
  }

  close(): void {
    this.closed = true;
    this.failAll(new McpClientError(`MCP server '${this.opts.id}' client closed`));
    const proc = this.proc;
    this.proc = undefined;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  private failAll(err: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new McpClientError(msg.error.message ?? `MCP error ${msg.error.code ?? ""}`.trim()));
    } else {
      pending.resolve(msg.result);
    }
  }

  private notify(method: string, params: unknown): void {
    const proc = this.proc;
    if (!proc || proc.killed) return;
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // best effort
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const proc = this.proc;
    if (!proc || proc.killed || this.closed) {
      return Promise.reject(new McpClientError(`MCP server '${this.opts.id}' is not running`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpClientError(`MCP server '${this.opts.id}' timed out after ${this.timeoutMs}ms on ${method}`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpClientError(`MCP server '${this.opts.id}' write failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }
}
