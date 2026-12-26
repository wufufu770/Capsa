import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

/** Raised whenever a path would escape (or symlink-escape) its workspace root. */
export class PathEscapeError extends Error {
  readonly requested: string;
  readonly workspaceRoot: string;

  constructor(message: string, requested: string, workspaceRoot: string) {
    super(message);
    this.name = "PathEscapeError";
    this.requested = requested;
    this.workspaceRoot = workspaceRoot;
  }
}

export interface ResolvePathOptions {
  /** Reject any symlink component even when it resolves inside the workspace. */
  rejectSymlinks?: boolean;
  /** Require the target to exist (returns its canonical realpath). */
  mustExist?: boolean;
}

/** True when `candidate` is `root` or lives under it (lexical, realpath-agnostic). */
export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when the final path component is a symlink. */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolve a workspace-relative or absolute path while enforcing that:
 *  - it stays inside the workspace lexically and after realpath normalization;
 *  - no symlink component escapes the workspace (symlink targets are re-checked);
 *  - `..` traversal outside the root raises `PathEscapeError`.
 */
export function resolveInsideWorkspace(workspaceRoot: string, target: string, opts: ResolvePathOptions = {}): string {
  if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) {
    throw new PathEscapeError("workspaceRoot is required", target, String(workspaceRoot));
  }
  if (typeof target !== "string" || target.length === 0) {
    throw new PathEscapeError("path is required", target, workspaceRoot);
  }
  if (target.includes("\0")) {
    throw new PathEscapeError("path contains NUL byte", target, workspaceRoot);
  }

  const rootAbs = resolve(workspaceRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    throw new PathEscapeError(`workspace root does not exist: ${rootAbs}`, target, workspaceRoot);
  }

  const normalizedTarget = isAbsolute(target) ? normalize(target) : resolve(rootAbs, target);
  const insideConfigured = isPathInside(rootAbs, normalizedTarget);
  const insideReal = isPathInside(rootReal, normalizedTarget);
  if (!insideConfigured && !insideReal) {
    throw new PathEscapeError(`path escapes workspace: ${target}`, target, workspaceRoot);
  }

  const base = insideConfigured ? rootAbs : rootReal;
  const rel = relative(base, normalizedTarget);
  const parts = rel === "" ? [] : rel.split(sep).filter((p) => p.length > 0);

  let current = base;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === ".") continue;
    if (part === "..") {
      if (!isPathInside(rootReal, current)) {
        throw new PathEscapeError(`path escapes workspace: ${target}`, target, workspaceRoot);
      }
      current = resolve(current, "..");
      continue;
    }
    current = join(current, part);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      // Non-existent tail: continue lexically; existing symlink ancestors were already validated.
      let tail = current;
      for (let j = i + 1; j < parts.length; j++) tail = join(tail, parts[j]!);
      if (base !== rootReal) {
        tail = resolve(rootReal, relative(base, tail));
      }
      current = tail;
      break;
    }
    if (st.isSymbolicLink()) {
      if (opts.rejectSymlinks) {
        throw new PathEscapeError(`symlink not allowed: ${current}`, target, workspaceRoot);
      }
      let real: string;
      try {
        real = realpathSync(current);
      } catch {
        throw new PathEscapeError(`broken or looping symlink: ${current}`, target, workspaceRoot);
      }
      if (!isPathInside(rootReal, real)) {
        throw new PathEscapeError(`symlink escapes workspace: ${current} -> ${real}`, target, workspaceRoot);
      }
      current = real;
    }
  }

  let finalReal: string | undefined;
  try {
    finalReal = realpathSync(current);
  } catch {
    finalReal = undefined;
  }

  if (finalReal !== undefined) {
    if (!isPathInside(rootReal, finalReal)) {
      throw new PathEscapeError(`path escapes workspace: ${target}`, target, workspaceRoot);
    }
    return finalReal;
  }

  if (opts.mustExist) {
    throw new PathEscapeError(`path does not exist: ${target}`, target, workspaceRoot);
  }
  if (!isPathInside(rootReal, current)) {
    throw new PathEscapeError(`path escapes workspace: ${target}`, target, workspaceRoot);
  }
  return current;
}

/** Non-throwing probe used by tests and verifiers. */
export function hasSymlinkEscape(workspaceRoot: string, target: string): boolean {
  try {
    resolveInsideWorkspace(workspaceRoot, target);
    return false;
  } catch (err) {
    return err instanceof PathEscapeError;
  }
}

/** Throws `PathEscapeError` unless the target resolves inside the workspace. */
export function assertPathInsideWorkspace(workspaceRoot: string, target: string, opts: ResolvePathOptions = {}): string {
  return resolveInsideWorkspace(workspaceRoot, target, opts);
}
