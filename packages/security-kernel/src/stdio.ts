import type { ChildProcess } from "node:child_process";

/** Long-lived stdio process started inside a sandbox. Used by MCP servers. */
export interface IsolatedStdio {
  readonly pid: number | undefined;
  write(chunk: Uint8Array): Promise<void>;
  read(): AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

export interface StdioOpenRequest {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export function wrapChildStdio(child: ChildProcess, cleanup: () => Promise<void>): IsolatedStdio {
  return {
    pid: child.pid,
    async write(chunk) {
      const stdin = child.stdin;
      if (!stdin) throw new Error("Sandbox stdio stdin is closed.");
      await new Promise<void>((resolve, reject) => {
        stdin.write(Buffer.from(chunk), (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    async *read() {
      const stdout = child.stdout;
      if (!stdout) return;
      for await (const piece of stdout) {
        yield piece instanceof Uint8Array ? piece : Buffer.from(piece);
      }
    },
    async close() {
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, "SIGTERM");
        } catch {
          // Already gone.
        }
      }
      await cleanup();
    },
  };
}
