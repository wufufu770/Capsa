import { normalizePath } from "./snapshot.ts";
import { matchGlob } from "./verifier.ts";

/** A file known to the Runtime when expanding read_set (spec §3.3). */
export interface ReadSetCandidate {
  path: string;
  sizeBytes: number;
  tokenEstimate: number;
  binary?: boolean;
  gitignored?: boolean;
}

export interface ExpandReadSetInput {
  files: ReadSetCandidate[];
  readSet: string[];
  /** Policy filesystem.deny globs - always excluded. */
  deny?: string[];
  /** Policy restricted_paths - excluded when the model egress is not local. */
  restricted?: string[];
  /** True when the session is not pinned to a local model. */
  restrictRestricted: boolean;
}

export type ExpandReadSetResult =
  | { ok: true; files: ReadSetCandidate[]; excluded: { path: string; reason: "deny" | "restricted" | "binary" | "gitignored" }[] }
  | { ok: false; code: string; reason: string };

const WILDCARD = /[*?[\]]/;

/** Reject obviously escaping glob patterns before expansion. */
export function validateReadSetPatterns(readSet: string[]): { ok: true } | { ok: false; code: string; reason: string } {
  if (readSet.length === 0) return { ok: false, code: "read_set_empty", reason: "read_set must not be empty" };
  if (readSet.length > 32) return { ok: false, code: "read_set_too_large", reason: "read_set has more than 32 patterns" };
  for (const pattern of readSet) {
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 256) {
      return { ok: false, code: "read_set_invalid", reason: `invalid read_set pattern: ${String(pattern)}` };
    }
    if (pattern.startsWith("/") || pattern.includes("\0") || pattern.includes("\\") || /^[A-Za-z]:/.test(pattern)) {
      return { ok: false, code: "read_set_escape", reason: `read_set pattern escapes workspace: ${pattern}` };
    }
    if (pattern.split("/").includes("..")) {
      return { ok: false, code: "read_set_escape", reason: `read_set pattern escapes workspace: ${pattern}` };
    }
  }
  return { ok: true };
}

/**
 * Expand read_set globs against workspace files in an isolated, deterministic
 * way (spec §3.3). Deny / restricted / binary / gitignored files are never
 * mounted into the resulting subset snapshot.
 */
export function expandReadSet(input: ExpandReadSetInput): ExpandReadSetResult {
  const valid = validateReadSetPatterns(input.readSet);
  if (!valid.ok) return valid;
  const deny = input.deny ?? [];
  const restricted = input.restricted ?? [];

  // Explicit (wildcard-free) patterns referencing a denied/restricted path are rejected.
  for (const pattern of input.readSet) {
    if (WILDCARD.test(pattern)) continue;
    const normalized = normalizePath(pattern);
    if (normalized === null) return { ok: false, code: "read_set_escape", reason: `read_set pattern escapes workspace: ${pattern}` };
    if (deny.some((d) => matchGlob(d, normalized) || d === normalized)) {
      return { ok: false, code: "read_set_denied", reason: `read_set hits denied path: ${pattern}` };
    }
    if (input.restrictRestricted && restricted.some((r) => matchGlob(r, normalized) || r === normalized)) {
      return { ok: false, code: "read_set_restricted", reason: `read_set hits restricted path in non-local mode: ${pattern}` };
    }
  }

  const files: ReadSetCandidate[] = [];
  const excluded: { path: string; reason: "deny" | "restricted" | "binary" | "gitignored" }[] = [];
  const seen = new Set<string>();
  for (const file of input.files) {
    const normalized = normalizePath(file.path);
    if (normalized === null || seen.has(normalized)) continue;
    if (!input.readSet.some((g) => matchGlob(g, normalized))) continue;
    seen.add(normalized);
    if (deny.some((d) => matchGlob(d, normalized))) {
      excluded.push({ path: normalized, reason: "deny" });
      continue;
    }
    if (input.restrictRestricted && restricted.some((r) => matchGlob(r, normalized))) {
      excluded.push({ path: normalized, reason: "restricted" });
      continue;
    }
    if (file.binary) {
      excluded.push({ path: normalized, reason: "binary" });
      continue;
    }
    if (file.gitignored) {
      excluded.push({ path: normalized, reason: "gitignored" });
      continue;
    }
    files.push({ ...file, path: normalized });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) return { ok: false, code: "read_set_empty", reason: "read_set expanded to zero files" };
  return { ok: true, files, excluded };
}
