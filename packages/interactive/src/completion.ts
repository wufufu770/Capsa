/**
 * Input completion (pi-style): slash commands, command arguments and `@file`
 * references. Pure data in, ranked candidates out; the terminal adapter owns
 * rendering and applying the completion.
 */
export interface CompletionCandidate {
  value: string;
  label: string;
  description?: string;
}

export interface CompletionContext {
  commands: { name: string; description?: string }[];
  models?: string[];
  themes?: string[];
  skills?: string[];
  providers?: string[];
  files?: (prefix: string) => string[];
}

export interface CompletionResult {
  /** Text fragment that a candidate `value` replaces. */
  prefix: string;
  candidates: CompletionCandidate[];
}

const MAX_CANDIDATES = 8;

const ARG_COMPLETIONS: Record<string, (ctx: CompletionContext) => readonly string[]> = {
  thinking: () => ["off", "low", "medium", "high"],
  theme: (ctx) => ["auto", "dark", "light", ...(ctx.themes ?? [])],
  plan: () => ["on", "off"],
  model: (ctx) => ctx.models ?? [],
  skill: (ctx) => ctx.skills ?? [],
  connect: (ctx) => [...(ctx.providers ?? []), "mcp", "status"],
  grants: () => ["list", "revoke"],
  review: () => ["revoke"],
  scope: () => ["add", "rm", "list"],  goal: () => ["show", "set"],
};

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return i === needle.length;
}

/** 0 = prefix, 1 = substring, 2 = subsequence, null = no match. */
function rankScore(query: string, value: string): number | null {
  const q = query.toLowerCase();
  const v = value.toLowerCase();
  if (q.length === 0 || v.startsWith(q)) return 0;
  if (v.includes(q)) return 1;
  if (isSubsequence(q, v)) return 2;
  return null;
}

/** Stable ranking: prefix > substring > subsequence, original order within a tier. */
function rank<T>(query: string, items: readonly T[], valueOf: (item: T) => string): T[] {
  return items
    .map((item, index) => ({ item, index, score: rankScore(query, valueOf(item)) }))
    .filter((x): x is { item: T; index: number; score: number } => x.score !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((x) => x.item);
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function getCompletions(text: string, ctx: CompletionContext): CompletionResult | null {
  // `@file` references at a token boundary (start of input or after whitespace).
  const atMatch = /(^|\s)@([^\s]*)$/.exec(text);
  if (atMatch && ctx.files) {
    const prefix = atMatch[2]!;
    const files = ctx.files(prefix);
    if (files.length === 0) return null;
    return {
      prefix: `@${prefix}`,
      candidates: files.map((file) => ({ value: `@${file}`, label: `@${file}` })),
    };
  }

  if (!text.startsWith("/")) return null;

  // `/prefix`: command names only, ranked and capped.
  if (!/\s/.test(text)) {
    const query = text.slice(1);
    const commands = rank(query, ctx.commands, (c) => c.name).slice(0, MAX_CANDIDATES);
    if (commands.length === 0) return null;
    return {
      prefix: text,
      candidates: commands.map((c) => ({
        value: `/${c.name} `,
        label: `/${c.name}`,
        ...(c.description ? { description: c.description } : {}),
      })),
    };
  }

  // `/cmd argPrefix`: command-specific argument values.
  const match = /^\/([A-Za-z][A-Za-z0-9_-]*)\s+([\s\S]*)$/.exec(text);
  if (!match) return null;
  const cmdName = match[1]!.toLowerCase();
  if (cmdName === "attach" && ctx.files) {
    const rest = match[2]!;
    const argPrefix = /\s$/.test(rest) ? "" : (rest.split(/\s+/).pop() ?? "");
    const files = ctx.files(argPrefix);
    if (files.length === 0) return null;
    const isImg = (f: string) => /\.(png|jpe?g|webp)$/i.test(f);
    const sorted = [...files.filter(isImg), ...files.filter((f) => !isImg(f))].slice(0, MAX_CANDIDATES);
    return {
      prefix: argPrefix,
      candidates: sorted.map((file) => ({ value: `${file} `, label: file })),
    };
  }
  const source = ARG_COMPLETIONS[cmdName];
  if (!source) return null;
  const rest = match[2]!;
  const argPrefix = /\s$/.test(rest) ? "" : (rest.split(/\s+/).pop() ?? "");
  const lower = argPrefix.toLowerCase();
  const values = dedupe(source(ctx))
    .filter((value) => value.toLowerCase().startsWith(lower))
    .slice(0, MAX_CANDIDATES);
  if (values.length === 0) return null;
  return { prefix: argPrefix, candidates: values.map((value) => ({ value: `${value} `, label: value })) };
}
