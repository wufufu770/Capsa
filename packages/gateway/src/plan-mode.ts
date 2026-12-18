import type { ExecutionMode } from "@capsa/shared-types";

const READ_ONLY_BINARIES = new Set([
  "ls",
  "cat",
  "pwd",
  "head",
  "tail",
  "wc",
  "stat",
  "find",
  "rg",
  "grep",
  "echo",
]);

const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "rev-parse"]);

/** A process argv that cannot write. Used only together with a read-only sandbox mount. */
export function isReadOnlyArgv(argv: readonly string[]): boolean {
  const bin = argv[0]?.split(/[/\\]/).pop() ?? "";
  if (bin.length === 0) return false;
  if (argv.some((part) => part.includes("\0") || part === ">" || part === ">>")) return false;
  if (bin === "git") {
    const sub = argv[1];
    return sub !== undefined && READ_ONLY_GIT.has(sub) && !argv.includes("-c");
  }
  return READ_ONLY_BINARIES.has(bin);
}

/** OS mount requested for a planning or execution turn. Plan mode is always read-only. */
export function planSandboxMount(mode: ExecutionMode): {
  mode: ExecutionMode;
  readOnly: boolean;
} {
  return { mode, readOnly: mode === "plan" };
}
