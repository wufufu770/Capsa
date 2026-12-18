import { CapsaError } from "@capsa/shared-types";

export function toWorkspaceRelative(root: string, input: string): string {
  if (input.includes("\0")) throw new CapsaError("PATH_ESCAPE", "Path contains NUL.");
  const normalizedRoot = root.endsWith("/") ? root.slice(0, -1) : root;
  if (input === normalizedRoot) return ".";
  const prefix = `${normalizedRoot}/`;
  const relative = input.startsWith(prefix) ? input.slice(prefix.length) : input;
  if (relative.startsWith("/") || relative.split("/").includes("..")) {
    throw new CapsaError("PATH_ESCAPE", "Path escapes the workspace.");
  }
  return relative.length === 0 ? "." : relative;
}
