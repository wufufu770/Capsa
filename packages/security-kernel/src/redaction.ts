/**
 * Secret redaction (spec §7.11 / §4.10).
 *
 * Every replacement preserves the number of `\n` characters so line numbers in
 * the single-track redacted snapshot stay identical to the original file.
 */

export interface RedactionOptions {
  /** Shannon entropy threshold for high-entropy token detection. */
  entropyThreshold?: number;
  /** Minimum token length considered by entropy detection. */
  minEntropyTokenLength?: number;
  /** Disable high-entropy detection (pattern redaction still runs). */
  disableEntropy?: boolean;
}

export interface RedactionResult {
  text: string;
  redacted: boolean;
  /** 1-based line numbers whose content changed. */
  redactedLines: number[];
  /** Placeholder labels applied (deduplicated). */
  kinds: string[];
}

export interface SecretPattern {
  name: string;
  source: string;
  flags: string;
  replace: (match: string, ...groups: string[]) => string;
  /** Apply per-line instead of over the whole text. */
  perLine?: boolean;
}

const PLACEHOLDER = (kind: string): string => `[REDACTED:${kind}]`;

/** Preserve line count when redacting multi-line blocks such as PEM keys. */
function preserveNewlines(match: string, replacement: string): string {
  const newlines = (match.match(/\n/g) ?? []).length;
  return replacement + "\n".repeat(newlines);
}

const SENSITIVE_ENV_KEY = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|PRIVATE)(?:$|_)/i;

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    name: "base64_image_data_uri",
    source: "(data:image/[a-zA-Z0-9.+-]+;base64,)[A-Za-z0-9+/=\\s]{32,}",
    flags: "gi",
    replace: (_m, prefix) => `${prefix ?? "data:image/png;base64,"}${PLACEHOLDER("image_base64")}`,
  },
  {
    name: "private_key",
    source: "-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\\s\\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----",
    flags: "g",
    replace: (m) => preserveNewlines(m, PLACEHOLDER("private_key")),
  },
  {
    name: "authorization_header",
    source: "(^|\\b)(Authorization\\s*:\\s*)(?!\\[REDACTED)([^\\r\\n]+)",
    flags: "gi",
    replace: (_m, prefix, label) => `${prefix ?? ""}${label ?? "Authorization: "}${PLACEHOLDER("authorization")}`,
  },
  {
    name: "bearer_token",
    source: "\\bBearer\\s+[A-Za-z0-9._~+/=-]{10,}",
    flags: "gi",
    replace: () => PLACEHOLDER("bearer_token"),
  },
  {
    name: "basic_auth_url",
    source: "(https?://)([^/\\s:@]+):([^/\\s@]+)@",
    flags: "gi",
    replace: (_m, scheme, user) => `${scheme ?? "https://"}${user ?? "user"}:${PLACEHOLDER("password")}@`,
  },
  {
    name: "anthropic_key",
    source: "\\bsk-ant-[A-Za-z0-9_-]{16,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("api_key"),
  },
  {
    name: "openai_key",
    source: "\\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("api_key"),
  },
  {
    name: "github_token",
    source: "\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b|\\bgithub_pat_[A-Za-z0-9_]{20,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("github_token"),
  },
  {
    name: "aws_access_key",
    source: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("aws_access_key"),
  },
  {
    name: "google_api_key",
    source: "\\bAIza[0-9A-Za-z_-]{30,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("google_api_key"),
  },
  {
    name: "slack_token",
    source: "\\bxox[abprs]-[A-Za-z0-9-]{10,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("slack_token"),
  },
  {
    name: "stripe_key",
    source: "\\b(?:sk|rk)_live_[A-Za-z0-9]{10,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("stripe_key"),
  },
  {
    name: "jwt",
    source: "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b",
    flags: "g",
    replace: () => PLACEHOLDER("jwt"),
  },
  {
    name: "json_secret_field",
    source: "(\"(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\"\\s*:\\s*\")[^\"]+\"",
    flags: "gi",
    replace: (_m, prefix) => `${prefix ?? "\"\""}${PLACEHOLDER("secret")}"`,
  },
  {
    name: "env_secret",
    source: "^([ \\t]*(?:export[ \\t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \\t]*=[ \\t]*)(['\"]?)([^\\r\\n'\"]+)\\3",
    flags: "gm",
    perLine: true,
    replace: (m, fullPrefix, key, quote, value) => {
      if (!SENSITIVE_ENV_KEY.test(key ?? "") && !/(?:api[_-]?key|secret|token|password)/i.test(key ?? "")) return m;
      if ((value ?? "").startsWith("[REDACTED")) return m;
      return `${fullPrefix ?? ""}${quote ?? ""}${PLACEHOLDER("env")}${quote ?? ""}`;
    },
  },
];

function shannonEntropy(token: string): number {
  if (token.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksHighEntropy(token: string, threshold: number, minLength: number): boolean {
  if (token.length < minLength) return false;
  if (token.startsWith("[REDACTED")) return false;
  if (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token)) return false;
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasSymbol = /[+/=_-]/.test(token);
  if (!(hasLower && hasUpper && (hasDigit(token) || hasSymbol))) return false;
  return shannonEntropy(token) >= threshold;
}

function hasDigit(value: string): boolean {
  return /[0-9]/.test(value);
}

function applyPatterns(text: string, opts: RedactionOptions): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    if (pattern.perLine) {
      out = out
        .split("\n")
        .map((line) => line.replace(re, (m: string, ...args: unknown[]) => pattern.replace(m, ...(args as string[]))))
        .join("\n");
    } else {
      out = out.replace(re, (m: string, ...args: unknown[]) => pattern.replace(m, ...(args as string[])));
    }
  }
  if (!opts.disableEntropy) {
    const threshold = opts.entropyThreshold ?? 4.5;
    const minLength = opts.minEntropyTokenLength ?? 32;
    out = out
      .split("\n")
      .map((line) =>
        line.replace(/[A-Za-z0-9+/=_-]{24,}/g, (token) =>
          looksHighEntropy(token, threshold, minLength) ? PLACEHOLDER("high_entropy") : token,
        ),
      )
      .join("\n");
  }
  return out;
}

/** Redact secrets from text while preserving line count and structure. */
export function redactText(text: string, opts: RedactionOptions = {}): string {
  if (text.length === 0) return text;
  return applyPatterns(text, opts);
}

/** Redact secrets and report 1-based line numbers that changed. */
export function redactLines(text: string, opts: RedactionOptions = {}): RedactionResult {
  const redactedText = redactText(text, opts);
  if (redactedText === text) {
    return { text, redacted: false, redactedLines: [], kinds: [] };
  }
  const originalLines = text.split("\n");
  const redactedLinesArr = redactedText.split("\n");
  const changed: number[] = [];
  const max = Math.max(originalLines.length, redactedLinesArr.length);
  for (let i = 0; i < max; i++) {
    if ((originalLines[i] ?? "") !== (redactedLinesArr[i] ?? "")) changed.push(i + 1);
  }
  const kinds = new Set<string>();
  for (const match of redactedText.matchAll(/\[REDACTED:([a-z_]+)\]/g)) kinds.add(match[1]!);
  return { text: redactedText, redacted: true, redactedLines: changed, kinds: [...kinds] };
}

/** True when text contains any known secret pattern. */
export function containsSecret(text: string, opts: RedactionOptions = {}): boolean {
  return redactText(text, opts) !== text;
}
