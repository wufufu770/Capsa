import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { globMatch } from "@capsa/security-kernel";
import { CapsaError } from "@capsa/shared-types";

export function normalizeRelative(input: string): string | null {
  if (input === "" || input === ".") return ".";
  if (input.includes("\0") || input.startsWith("/") || input.startsWith("~")) return null;
  const parts = input.split(/[\\/]+/u).filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

export function pathInSet(path: string, globs: readonly string[]): boolean {
  return globs.some((pattern) => {
    if (pattern.includes("*")) return globMatch(pattern, path);
    const prefix = pattern.replace(/\/$/u, "");
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}

export function insideRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}/`);
}

/** Read a regular file under `root` without following a symlink. */
export function readBeneath(root: string, relativePath: string, maxBytes: number): string {
  const rel = normalizeRelative(relativePath);
  if (rel === null || rel === ".") {
    throw new CapsaError("READ_SET", "Path is outside the read set.");
  }
  const rootReal = realpathSync(root);
  let fd: number;
  try {
    fd = openSync(join(rootReal, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new CapsaError("READ_SET", "Path is outside the read set.");
  }
  try {
    const linked = readlinkSync(`/proc/self/fd/${fd}`);
    if (!insideRoot(rootReal, linked)) {
      throw new CapsaError("READ_SET", "Path is outside the read set.");
    }
    const info = fstatSync(fd);
    if (!info.isFile()) throw new CapsaError("READ_SET", "Path is outside the read set.");
    if (info.size > maxBytes) throw new CapsaError("READ_SET", "Read exceeded 10MB.");
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const got = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (got === 0) break;
      offset += got;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
