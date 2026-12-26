import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Prompt history (pi-style): one prompt per line in `<config>/history`.
 *
 * History is a convenience only: the file is private (0600), bounded on read
 * (1MB, `limit` lines) and lines that may carry secrets are never written.
 * Filesystem errors are swallowed so the prompt UI never crashes on them.
 */
export const HISTORY_FILENAME = "history";
export const DEFAULT_HISTORY_LIMIT = 500;
export const MAX_HISTORY_BYTES = 1024 * 1024;

export function historyPath(configDir: string): string {
  return join(configDir, HISTORY_FILENAME);
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /ghp_/,
  /AKIA/,
  /xoxb-/,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/,
];

/**
 * True when a prompt must not be persisted: empty/whitespace-only, prefixed
 * with a space (private-entry convention), a `/connect <provider> <key>` line
 * carrying a key, or a line containing something that looks like a secret.
 */
export function shouldSkipHistory(line: string): boolean {
  if (line.trim().length === 0) return true;
  if (line.startsWith(" ")) return true;
  if (/^\/connect\s+\S+\s+\S+/.test(line.trim())) return true;
  return SECRET_PATTERNS.some((re) => re.test(line));
}

/** Read history lines; symlinks, non-files and files over 1MB are refused. */
function readHistoryLines(file: string): string[] {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HISTORY_BYTES) return [];
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function dedupeConsecutive(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (out[out.length - 1] !== line) out.push(line);
  }
  return out;
}

/** Atomically rewrite history with the given lines (0600). */
function writeHistoryLines(file: string, lines: readonly string[]): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, lines.length > 0 ? `${lines.join("\n")}\n` : "", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** Last `limit` prompts, oldest first (default 500). */
export function loadPromptHistory(configDir: string, limit = DEFAULT_HISTORY_LIMIT): string[] {
  if (limit <= 0) return [];
  const lines = dedupeConsecutive(readHistoryLines(historyPath(configDir)));
  return lines.slice(-Math.floor(limit));
}

/**
 * Append one prompt (skipping sensitive lines), keep the file private and trim
 * it to the last `limit` lines. `limit <= 0` disables history.
 */
export function appendPromptHistory(configDir: string, line: string, limit = DEFAULT_HISTORY_LIMIT): void {
  if (limit <= 0 || shouldSkipHistory(line)) return;
  const entry = line.replace(/[\r\n]+/g, " ").trimEnd();
  if (entry.length === 0) return;
  const file = historyPath(configDir);
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    // Never write through a symlink.
    try {
      if (lstatSync(file).isSymbolicLink()) return;
    } catch {
      // missing file: fine
    }
    appendFileSync(file, `${entry}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(file, 0o600);
    const lines = readHistoryLines(file);
    if (lines.length > limit) writeHistoryLines(file, lines.slice(-Math.floor(limit)));
  } catch {
    // Best-effort: EACCES/ENOENT/unsupported fs must never break the prompt.
  }
}
