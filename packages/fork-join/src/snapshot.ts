import { sha256Hex } from "@capsa/state-store";
import type { ContentAddressedStore } from "@capsa/state-store";
import type { QuoteVerifyItem, QuoteVerifyResult } from "@capsa/shared-types";

/**
 * Single-track redacted snapshot (spec §4.10, §7.11).
 *
 * Files are redacted ONCE before entering the single-track CAS; line numbers are
 * preserved and `redactedLines` records every replaced line (1-based). Any quote
 * verification touching a redacted line returns `unverifiable` - never a boolean
 * match against the original secret (no redaction oracle, M16).
 */

export interface SnapshotFileInput {
  path: string;
  content: string;
}

export interface SnapshotFile {
  path: string;
  content: string;
  redactedLines: number[];
}

export interface Snapshot {
  snapshotId: string;
  artifactId: string;
  taskId: string;
  files: SnapshotFile[];
}

export type Redactor = (text: string) => { text: string; redactedLines: number[] };

/** Default redactor: common credential shapes, line-number preserving. */
export const defaultRedact: Redactor = (text) => {
  const patterns: RegExp[] = [
    /(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /gh[pousr]_[A-Za-z0-9]{20,}/g,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    /(?:password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[^\s"']{6,}/gi,
  ];
  const lines = text.split("\n");
  const redactedLines: number[] = [];
  const out = lines.map((line, i) => {
    let next = line;
    for (const re of patterns) {
      re.lastIndex = 0;
      next = next.replace(re, () => "[REDACTED]");
    }
    if (next !== line) {
      redactedLines.push(i + 1);
      // Preserve surrounding punctuation so the line structure stays readable.
      if (!next.includes("[REDACTED]")) next = "[REDACTED]";
    }
    return next;
  });
  return { text: out.join("\n"), redactedLines };
};

export function splitLines(content: string): string[] {
  return content.split("\n");
}

export function rangeHash(lines: string[], startLine: number, endLine: number): string {
  return sha256Hex(lines.slice(startLine - 1, endLine).join("\n"));
}

export class SnapshotService {
  private readonly snapshots = new Map<string, Snapshot>();

  constructor(
    private readonly cas: ContentAddressedStore,
    private readonly redact: Redactor = defaultRedact,
  ) {}

  /** Build a redacted snapshot from in-memory file contents (already filtered by read_set). */
  create(input: { snapshotId?: string; taskId: string; files: SnapshotFileInput[] }): Snapshot {
    const seen = new Set<string>();
    const files: SnapshotFile[] = [];
    for (const file of input.files) {
      const normalized = normalizePath(file.path);
      if (normalized === null || seen.has(normalized)) continue;
      seen.add(normalized);
      const redacted = this.redact(file.content);
      files.push({ path: normalized, content: redacted.text, redactedLines: [...new Set(redacted.redactedLines)].sort((a, b) => a - b) });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const snapshotId = input.snapshotId ?? `snap_${sha256Hex(files.map((f) => `${f.path}\0${f.content}`).join("\0")).slice(0, 10)}`;
    const manifest = this.cas.put(JSON.stringify({ snapshot_id: snapshotId, task_id: input.taskId, files }), {
      kind: "subset_snapshot",
      origin: "snapshot_builder",
      trustClass: "L3",
      taintLevel: "none",
    });
    const snapshot: Snapshot = { snapshotId, artifactId: manifest.artifactId, taskId: input.taskId, files };
    this.snapshots.set(snapshotId, snapshot);
    return snapshot;
  }

  get(snapshotId: string): Snapshot | undefined {
    const cached = this.snapshots.get(snapshotId);
    if (cached) return cached;
    const manifest = this.cas.list("subset_snapshot").find((m) => {
      const raw = this.cas.get(m.artifactId);
      try {
        return (JSON.parse(raw) as { snapshot_id?: string }).snapshot_id === snapshotId;
      } catch {
        return false;
      }
    });
    if (!manifest) return undefined;
    const parsed = JSON.parse(this.cas.get(manifest.artifactId)) as Snapshot;
    this.snapshots.set(snapshotId, parsed);
    return parsed;
  }

  readRange(snapshotId: string, path: string, startLine: number, endLine: number): string | undefined {
    const snap = this.get(snapshotId);
    const normalized = normalizePath(path);
    const file = snap?.files.find((f) => f.path === normalized);
    if (!file) return undefined;
    const lines = splitLines(file.content);
    return lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).join("\n");
  }

  /**
   * Full-line quote verification (spec §5.4 / §7.11).
   *  - missing snapshot/path/out-of-range => refuted (invalid_ref)
   *  - range intersects redactedLines     => unverifiable (anti-oracle)
   *  - quote is exact substring in range  => verified, matchedLines are FULL lines
   *  - quote absent in range              => refuted
   *  - quote omitted                      => degraded whole-range sha256 check
   */
  verifyQuotes(snapshotId: string, items: QuoteVerifyItem[]): QuoteVerifyResult[] {
    const snap = this.get(snapshotId);
    return items.map((item) => {
      const base = { path: item.path, startLine: item.startLine, endLine: item.endLine };
      if (!snap) return { ...base, status: "refuted", reason: "invalid_ref: snapshot not found" };
      const normalized = normalizePath(item.path);
      const file = snap.files.find((f) => f.path === normalized);
      if (!file) return { ...base, status: "refuted", reason: "invalid_ref: path not in snapshot" };
      const lines = splitLines(file.content);
      if (item.startLine < 1 || item.endLine < item.startLine || item.endLine > lines.length) {
        return { ...base, status: "refuted", reason: "invalid_ref: line range out of bounds" };
      }
      for (let line = item.startLine; line <= item.endLine; line++) {
        if (file.redactedLines.includes(line)) {
          return { ...base, status: "unverifiable", reason: "redacted_lines_intersect" };
        }
      }
      const rangeLines = lines.slice(item.startLine - 1, item.endLine);
      const rangeSha256 = rangeHash(lines, item.startLine, item.endLine);
      const quote = item.quote;
      if (quote === undefined || quote.trim() === "") {
        // Degrades to a whole-range sha256 check; matchedLines still carry full lines.
        return {
          ...base,
          status: "verified",
          rangeSha256,
          matchedLines: rangeLines.map((l, i) => `L${item.startLine + i}: ${l}`),
        };
      }
      const matchedIdx: number[] = [];
      for (let i = 0; i < rangeLines.length; i++) {
        if (rangeLines[i]!.includes(quote)) matchedIdx.push(i);
      }
      if (matchedIdx.length === 0) {
        return { ...base, status: "refuted", reason: "quote not found in referenced lines", rangeSha256 };
      }
      // Anti-out-of-context (M4b): always return the complete original lines.
      const matchedLines = matchedIdx.map((i) => `L${item.startLine + i}: ${rangeLines[i]!}`);
      return { ...base, status: "verified", rangeSha256, matchedLines };
    });
  }

  /** Freshness check: compare current (redacted) file content range hash with a pinned hash. */
  checkFreshness(snapshotId: string, path: string, startLine: number, endLine: number, expectedSha: string): "fresh" | "stale" | "unverifiable" {
    const result = this.verifyQuotes(snapshotId, [{ path, startLine, endLine }])[0];
    if (!result) return "stale";
    if (result.status === "unverifiable") return "unverifiable";
    if (result.status !== "verified") return "stale";
    return result.rangeSha256 === expectedSha ? "fresh" : "stale";
  }
}

/** Normalize a relative POSIX path; rejects traversal, absolute paths and NUL bytes. */
export function normalizePath(path: string): string | null {
  if (!path || path.includes("\0") || path.includes("\\")) return null;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  return parts.join("/");
}
