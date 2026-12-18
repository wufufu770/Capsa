const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  /\bauthorization:\s*\S+/gi,
  /^([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*)=(.*)$/gim,
];

function shannon(token: string): number {
  const freq = new Map<string, number>();
  for (const char of token) freq.set(char, (freq.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function mixedClasses(token: string): boolean {
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token);
}

/**
 * Redact a multi-line snapshot without shifting later line numbers.
 * Private-key blocks and per-line secret hits become `[REDACTED]` on those lines only.
 */
export function redactPreservingLines(text: string): { text: string; redactedLines: number[] } {
  const newline = text.endsWith("\n");
  const lines = text.length === 0 ? [] : text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const redacted = new Set<number>();
  const key = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  for (const match of text.matchAll(key)) {
    const start = text.slice(0, match.index ?? 0).split("\n").length;
    const end = text.slice(0, (match.index ?? 0) + match[0].length).split("\n").length;
    for (let line = start; line <= end; line += 1) redacted.add(line);
  }
  const next = lines.map((line, index) => {
    const lineNo = index + 1;
    if (redacted.has(lineNo)) return "[REDACTED]";
    const result = redactSecrets(line);
    const safe = result.text.includes("\n") ? "[REDACTED]" : result.text;
    if (safe !== line) redacted.add(lineNo);
    return safe;
  });
  return {
    text: next.join("\n") + (newline ? "\n" : ""),
    redactedLines: [...redacted].sort((left, right) => left - right),
  };
}

/** Best-effort secret redaction before a payload leaves the host. Line count is unchanged. */
export function redactSecrets(text: string): { text: string; redactions: number } {
  let redactions = 0;
  let next = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    next = next.replace(pattern, (match) => {
      if (match.includes("[REDACTED]")) return match;
      redactions += 1;
      if (
        match.includes("=") &&
        !match.includes("PRIVATE KEY") &&
        !match.toLowerCase().includes("bearer")
      ) {
        const eq = match.indexOf("=");
        return `${match.slice(0, eq + 1)}[REDACTED]`;
      }
      if (match.toLowerCase().startsWith("authorization:")) return "authorization: [REDACTED]";
      if (match.toLowerCase().startsWith("bearer ")) return "Bearer [REDACTED]";
      return "[REDACTED]";
    });
  }
  next = next.replace(/[A-Za-z0-9+/_=-]{32,}/g, (token) => {
    if (!mixedClasses(token) || shannon(token) < 4) return token;
    redactions += 1;
    return "[REDACTED]";
  });
  return { text: next, redactions };
}
