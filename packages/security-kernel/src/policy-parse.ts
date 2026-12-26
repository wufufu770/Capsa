import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  CommandPolicyRule,
  FilesystemPolicy,
  NetworkPolicy,
  PolicyDecision,
  PolicyDocument,
  PolicyRequest,
  PolicyVerdict,
  ResolvedPolicy,
  ToolPolicy,
  WritePolicy,
} from "@capsa/shared-types";
import { clampMaxLiveAgents, validateBudgetValue } from "@capsa/shared-types";

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

export class PolicyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyParseError";
  }
}

function isDecision(value: unknown): value is PolicyDecision {
  return value === "allow" || value === "ask" || value === "deny";
}

export function decisionRank(decision: PolicyDecision): number {
  return decision === "deny" ? 2 : decision === "ask" ? 1 : 0;
}

/** Strictest of two decisions (deny > ask > allow). */
export function strictestDecision(a: PolicyDecision, b: PolicyDecision): PolicyDecision {
  return decisionRank(a) >= decisionRank(b) ? a : b;
}

function union(a: readonly string[], b: readonly string[] = []): string[] {
  return [...new Set([...a, ...b])];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

/** Keep any provided value for later central validation: non-numbers become NaN so they are reported, not silently dropped. */
function rawNumeric(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? value : Number.NaN;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      out[key] = canonicalValue(obj[key]);
    }
    return out;
  }
  return value;
}

/** Canonical JSON used for policy sha256 and hashing elsewhere. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------

/** Glob matcher supporting `**` (across separators), `*`, `?` and `[...]`. */
export function matchGlob(pattern: string, value: string): boolean {
  // Dynamic-programming glob match: O(pattern × value), so adversarial
  // patterns (`**/**/**/x`) can never backtrack exponentially.
  //  `*`  matches any run without `/`; `**` matches anything; `**/` matches
  //  zero or more whole directories; `?` matches one non-`/` character.
  const p = pattern.replace(/\\/g, "/");
  const s = value.replace(/\\/g, "/");
  const n = p.length;
  const m = s.length;
  let dp = new Uint8Array(m + 1);
  dp[0] = 1;
  let i = 0;
  while (i < n) {
    const c = p[i]!;
    const next = new Uint8Array(m + 1);
    if (c === "*") {
      let crosses = false;
      let j2 = i;
      while (j2 < n && p[j2] === "*") {
        if (p[j2 + 1] === "*") crosses = true;
        j2++;
      }
      const dirGlob = crosses && p[j2] === "/";
      if (dirGlob) {
        // anyUpTo[x] = some dp[k] with k <= x
        let any = 0;
        for (let j = 0; j <= m; j++) {
          if (dp[j]) any = 1;
          next[j] = dp[j] || (j > 0 && s[j - 1] === "/" && anyBefore(dp, j - 1)) ? 1 : 0;
        }
        i = j2 + 1;
      } else if (crosses) {
        let any = 0;
        for (let j = 0; j <= m; j++) {
          if (dp[j]) any = 1;
          next[j] = any;
        }
        i = j2;
      } else {
        next[0] = dp[0]!;
        for (let j = 1; j <= m; j++) {
          next[j] = dp[j] || (next[j - 1] && s[j - 1] !== "/") ? 1 : 0;
        }
        i = j2;
      }
    } else if (c === "?") {
      for (let j = 0; j < m; j++) if (dp[j] && s[j] !== "/") next[j + 1] = 1;
      i += 1;
    } else if (c === "[") {
      const end = p.indexOf("]", i + 1);
      const token = end === -1 ? "[" : p.slice(i, end + 1);
      let re: RegExp | undefined;
      try {
        re = new RegExp(`^${token}$`);
      } catch {
        re = undefined;
      }
      for (let j = 0; j < m; j++) if (dp[j] && re?.test(s[j]!)) next[j + 1] = 1;
      i = end === -1 ? i + 1 : end + 1;
    } else {
      for (let j = 0; j < m; j++) if (dp[j] && s[j] === c) next[j + 1] = 1;
      i += 1;
    }
    dp = next;
  }
  return dp[m] === 1;
}

function anyBefore(dp: Uint8Array, index: number): boolean {
  for (let k = 0; k <= index; k++) if (dp[k]) return true;
  return false;
}

/** Command glob matcher where `*` matches any character (including `/`). */
export function matchCommandGlob(pattern: string, command: string): boolean {
  let re = "^";
  for (const c of pattern) {
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (".+^${}()|[]\\".includes(c)) re += `\\${c}`;
    else re += c;
  }
  re += "$";
  try {
    return new RegExp(re).test(command);
  } catch {
    return false;
  }
}

/** Match a policy command rule pattern against a full command and/or argv. */
export function matchCommandPattern(pattern: string, command: string, argv?: readonly string[]): boolean {
  const tokens = argv && argv.length > 0 ? [...argv] : splitCommand(command);
  const exe = tokens[0] ?? "";
  const base = basename(exe);
  const full = command.trim() || tokens.join(" ");
  const hasGlob = /[*?[]/.test(pattern);
  const hasSpace = /\s/.test(pattern);
  if (!hasGlob && !hasSpace) return exe === pattern || base === pattern || full === pattern;
  if (matchCommandGlob(pattern, full)) return true;
  if (!hasSpace && (matchCommandGlob(pattern, exe) || matchCommandGlob(pattern, base))) return true;
  return false;
}

export function splitCommand(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

export function patternStaticPrefix(pattern: string): string {
  const idx = pattern.search(/[*?[{]/);
  const prefix = idx === -1 ? pattern : pattern.slice(0, idx);
  if (prefix === "/") return "/";
  return prefix.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// Policy file parsing / normalization (supports contract shape + spec §7.4 YAML)
// ---------------------------------------------------------------------------

function normalizeRuleList(value: unknown): CommandPolicyRule[] {
  if (!Array.isArray(value)) return [];
  const rules: CommandPolicyRule[] = [];
  for (const raw of value) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const pattern = typeof rec.pattern === "string" ? rec.pattern : undefined;
    const decision = isDecision(rec.decision) ? rec.decision : undefined;
    if (pattern && decision) rules.push({ pattern, decision });
  }
  return rules;
}

/** Normalize either the shared-types PolicyDocument shape or spec §7.4 YAML shape. */
export function normalizePolicyDocument(input: unknown): PolicyDocument {
  const rawRoot = asRecord(input);
  if (!rawRoot) return {};
  const raw = asRecord(rawRoot.policy) ?? rawRoot;
  const doc: PolicyDocument = {};

  const fsIn = asRecord(raw.filesystem);
  const readIn = asRecord(fsIn?.read);
  const egressIn = asRecord(raw.egress);
  const fsAllow = stringList(fsIn?.allow) ?? stringList(readIn?.allow);
  const fsDeny = stringList(fsIn?.deny);
  const restricted =
    stringList(fsIn?.restrictedPaths) ?? stringList(fsIn?.restricted_paths) ?? stringList(egressIn?.restricted_paths);
  if (fsAllow !== undefined || fsDeny !== undefined || restricted !== undefined) {
    doc.filesystem = {};
    if (fsAllow !== undefined) doc.filesystem.allow = fsAllow;
    if (fsDeny !== undefined) doc.filesystem.deny = fsDeny;
    if (restricted !== undefined) doc.filesystem.restrictedPaths = restricted;
  }

  const writeIn = asRecord(raw.write) ?? asRecord(fsIn?.write);
  if (writeIn) {
    doc.write = {};
    const allow = stringList(writeIn.allow);
    const deny = stringList(writeIn.deny);
    if (allow !== undefined) doc.write.allow = allow;
    if (deny !== undefined) doc.write.deny = deny;
  }

  const cmdIn = asRecord(raw.commands) ?? asRecord(raw.process);
  if (cmdIn) {
    const rules: CommandPolicyRule[] = [...normalizeRuleList(cmdIn.rules)];
    for (const exe of stringList(cmdIn.allowed_executables) ?? []) rules.push({ pattern: exe, decision: "allow" });
    for (const exe of stringList(cmdIn.ask_executables) ?? []) rules.push({ pattern: exe, decision: "ask" });
    const interpretersFlag = cmdIn.interpretersRequireAsk ?? cmdIn.interpreters_require_ask;
    doc.commands = {
      rules,
      interpretersRequireAsk: interpretersFlag === undefined ? true : Boolean(interpretersFlag),
    };
  }

  const netIn = asRecord(raw.network);
  if (netIn) {
    doc.network = {};
    const allow = stringList(netIn.allowDomains) ?? stringList(netIn.allowed_domains);
    const deny = stringList(netIn.denyDomains) ?? stringList(netIn.denied_domains) ?? stringList(netIn.deny_domains);
    if (allow !== undefined) doc.network.allowDomains = allow;
    if (deny !== undefined) doc.network.denyDomains = deny;
  }

  const toolsIn = asRecord(raw.tools);
  if (toolsIn) {
    doc.tools = {};
    if (isDecision(toolsIn.default)) doc.tools.default = toolsIn.default;
    for (const key of ["allow", "deny", "ask"] as const) {
      const list = stringList(toolsIn[key]);
      if (list !== undefined) doc.tools[key] = list;
    }
  }

  const collab = asRecord(raw.collaboration) ?? asRecord(raw.delegation);
  if (collab) {
    const delegation: NonNullable<PolicyDocument["delegation"]> = {};
    if (typeof collab.enabled === "boolean") delegation.enabled = collab.enabled;
    // Keep any provided number (including Infinity / NaN) so resolvePolicy can
    // clamp it to the hard limit and emit an explicit warning.
    const liveRaw = collab.maxLiveAgents ?? collab.max_live_agents;
    if (typeof liveRaw === "number") delegation.maxLiveAgents = liveRaw;
    else if (liveRaw !== undefined) delegation.maxLiveAgents = Number.NaN;
    const spawns = rawNumeric(collab.maxSpawnsPerTask ?? collab.max_spawns_per_task);
    if (spawns !== undefined) delegation.maxSpawnsPerTask = spawns;
    const ratio = rawNumeric(collab.gateRatio ?? collab.spawn_token_budget_ratio);
    if (ratio !== undefined) delegation.gateRatio = ratio;
    const cap = rawNumeric(collab.gateCapTokens ?? collab.gate_cap_tokens);
    if (cap !== undefined) delegation.gateCapTokens = cap;
    if (Object.keys(delegation).length > 0) doc.delegation = delegation;
  }

  const budgetIn = asRecord(raw.budget) ?? asRecord(raw.spend_limits);
  if (budgetIn) {
    const budget: NonNullable<PolicyDocument["budget"]> = {};
    const perTask = rawNumeric(budgetIn.maxUsdPerTask ?? budgetIn.per_task_usd);
    const perDay = rawNumeric(budgetIn.maxUsdPerDay ?? budgetIn.daily_usd);
    const perProject = rawNumeric(budgetIn.maxUsdPerProject ?? budgetIn.project_usd);
    const tokensPerTaskRaw = budgetIn.maxTokensPerTask ?? budgetIn.max_tokens_per_task ?? budgetIn.per_task_tokens;
    if (perTask !== undefined) budget.maxUsdPerTask = perTask;
    if (perDay !== undefined) budget.maxUsdPerDay = perDay;
    if (perProject !== undefined) budget.maxUsdPerProject = perProject;
    const tokensPerTask = rawNumeric(tokensPerTaskRaw);
    if (tokensPerTask !== undefined) budget.maxTokensPerTask = tokensPerTask;
    if (Object.keys(budget).length > 0) doc.budget = budget;
  }

  const sandboxIn = asRecord(raw.sandbox);
  if (sandboxIn) {
    const sandbox: NonNullable<PolicyDocument["sandbox"]> = {};
    const mode = sandboxIn.mode;
    if (mode === "auto" || mode === "strong" || mode === "limited") sandbox.mode = mode;
    const allowDegrade =
      typeof sandboxIn.allowDegrade === "boolean"
        ? sandboxIn.allowDegrade
        : typeof sandboxIn.allow_degrade === "boolean"
          ? sandboxIn.allow_degrade
          : undefined;
    if (allowDegrade !== undefined) sandbox.allowDegrade = allowDegrade;
    if (Object.keys(sandbox).length > 0) doc.sandbox = sandbox;
  }

  return doc;
}

/** Parse a policy file body (JSON or YAML). */
export function parsePolicyDocument(raw: string): PolicyDocument {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed = trimmed.startsWith("{") ? (JSON.parse(trimmed) as unknown) : (parseYaml(trimmed) as unknown);
    return normalizePolicyDocument(parsed);
  } catch (err) {
    throw new PolicyParseError(`failed to parse policy document: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function loadPolicyDocument(filePath: string): PolicyDocument | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return parsePolicyDocument(readFileSync(filePath, "utf8"));
  } catch (err) {
    // Name the offending file: a bare YAML error leaves the user guessing.
    const detail = err instanceof Error ? err.message : String(err);
    throw new PolicyParseError(`${filePath}: ${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Builtin defaults and layered resolution
// ---------------------------------------------------------------------------

export const INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "nodejs",
  "python",
  "python3",
  "python2",
  "go",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ruby",
  "perl",
  "php",
  "deno",
  "bun",
  "tsx",
  "ts-node",
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "gcc",
  "g++",
  "clang",
  "clang++",
  "make",
  "java",
  "javac",
  "rustc",
  "cargo",
  "pwsh",
  "powershell",
]);

interface PatternContext {
  workspaceRoot: string;
  homeDir: string;
}

/** Safe-first builtin defaults (spec §7.4). */
export function builtinPolicyDocument(): PolicyDocument {
  return {
    filesystem: {
      allow: [],
      deny: [
        "**/.env",
        "**/.env.*",
        "**/secrets/**",
        "**/.git/config",
        "**/.ssh/**",
        "${HOME}/.ssh/**",
        "${HOME}/.config/capsa/**",
        "**/id_rsa",
        "**/id_ed25519",
      ],
      restrictedPaths: [],
    },
    write: {
      allow: ["${WORKSPACE}/**"],
      deny: ["**/.git/**", "**/.env", "**/.env.*", "**/secrets/**", "${HOME}/**"],
    },
    commands: {
      rules: [
        { pattern: "rm -rf /*", decision: "deny" },
        { pattern: "rm -rf /", decision: "deny" },
        { pattern: "rm -rf ~*", decision: "deny" },
        { pattern: "sudo *", decision: "deny" },
        { pattern: "mkfs*", decision: "deny" },
        { pattern: "dd if=*of=/dev/*", decision: "deny" },
        { pattern: ":(){*", decision: "deny" },
        { pattern: "*|*sh*", decision: "deny" },
        { pattern: "*|*bash*", decision: "deny" },
        { pattern: "git *", decision: "ask" },
        { pattern: "node *", decision: "ask" },
        { pattern: "python*", decision: "ask" },
        { pattern: "rg", decision: "allow" },
        { pattern: "rg *", decision: "allow" },
      ],
      interpretersRequireAsk: true,
    },
    network: { allowDomains: [], denyDomains: [] },
    tools: {
      default: "ask",
      allow: [
        "read_file",
        "read",
        "list_dir",
        "ls",
        "glob",
        "grep",
        "rg",
        "search",
        "write_file",
        "edit_file",
        "apply_patch",
        "run_command",
        "shell",
        "exec",
        "fetch_url",
        "web_fetch",
        "todo_update",
        "search_text",
        "artifact_read",
        "record_decision",
        "propose_constraint",
        "load_skill",
      ],
      ask: ["delegate"],
      deny: [],
    },
    sandbox: { mode: "auto", allowDegrade: true },
    delegation: { enabled: true, maxLiveAgents: 3, maxSpawnsPerTask: 4, gateRatio: 0.4, gateCapTokens: 8000 },
    budget: { maxUsdPerTask: 5, maxUsdPerDay: 20, maxUsdPerProject: 100 },
  };
}

function expandPattern(pattern: string, ctx: PatternContext): string {
  let p = pattern.replace(/\$\{WORKSPACE\}/g, ctx.workspaceRoot).replace(/\$\{HOME\}/g, ctx.homeDir);
  if (p === "~") p = ctx.homeDir;
  else if (p.startsWith("~/")) p = ctx.homeDir + p.slice(1);
  if (!isAbsolute(p) && !p.startsWith("**")) {
    p = join(ctx.workspaceRoot, p);
  }
  return p.replace(/\\/g, "/");
}

/** Command patterns are not filesystem paths; only substitute placeholders. */
function expandCommandPattern(pattern: string, ctx: PatternContext): string {
  let p = pattern.replace(/\$\{WORKSPACE\}/g, ctx.workspaceRoot).replace(/\$\{HOME\}/g, ctx.homeDir);
  if (p === "~") p = ctx.homeDir;
  else if (p.startsWith("~/")) p = ctx.homeDir + p.slice(1);
  return p;
}

function expandList(list: readonly string[] | undefined, ctx: PatternContext, command = false): string[] | undefined {
  if (!list) return undefined;
  return list.map((p) => (command ? expandCommandPattern(p, ctx) : expandPattern(p, ctx)));
}

function builtinResolved(ctx: PatternContext): ResolvedPolicy {
  const doc = builtinPolicyDocument();
  return {
    filesystem: {
      allow: expandList(doc.filesystem?.allow, ctx) ?? [],
      deny: expandList(doc.filesystem?.deny, ctx) ?? [],
      restrictedPaths: expandList(doc.filesystem?.restrictedPaths, ctx) ?? [],
    },
    write: {
      allow: expandList(doc.write?.allow, ctx) ?? [],
      deny: expandList(doc.write?.deny, ctx) ?? [],
    },
    commands: {
      rules: (doc.commands?.rules ?? []).map((r) => ({ pattern: expandCommandPattern(r.pattern, ctx), decision: r.decision })),
      interpretersRequireAsk: doc.commands?.interpretersRequireAsk ?? true,
    },
    network: {
      allowDomains: [...(doc.network?.allowDomains ?? [])],
      denyDomains: [...(doc.network?.denyDomains ?? [])],
    },
    tools: {
      default: doc.tools?.default ?? "ask",
      allow: [...(doc.tools?.allow ?? [])],
      deny: [...(doc.tools?.deny ?? [])],
      ask: [...(doc.tools?.ask ?? [])],
    },
    sandbox: { mode: doc.sandbox?.mode ?? "auto", allowDegrade: doc.sandbox?.allowDegrade ?? true },
    delegation: { ...(doc.delegation as ResolvedPolicy["delegation"]) },
    budget: { ...(doc.budget as ResolvedPolicy["budget"]) },
    policySha256: "",
    warnings: [],
  };
}

/** User layer is authoritative over builtin defaults (it may widen). */
function applyAuthoritative(base: ResolvedPolicy, doc: PolicyDocument, ctx: PatternContext): ResolvedPolicy {
  const fsAllow = expandList(doc.filesystem?.allow, ctx);
  const fsDeny = expandList(doc.filesystem?.deny, ctx) ?? [];
  const restricted = expandList(doc.filesystem?.restrictedPaths, ctx) ?? [];
  const fs: FilesystemPolicy = {
    allow: fsAllow ?? base.filesystem.allow,
    deny: union(base.filesystem.deny, fsDeny),
    restrictedPaths: union(base.filesystem.restrictedPaths, restricted),
  };

  const writeAllow = expandList(doc.write?.allow, ctx);
  const writeDeny = expandList(doc.write?.deny, ctx) ?? [];
  const write: WritePolicy = {
    allow: writeAllow ?? base.write.allow,
    deny: union(base.write.deny, writeDeny),
  };

  const rules = [
    ...base.commands.rules,
    ...(doc.commands?.rules ?? []).map((r) => ({ pattern: expandCommandPattern(r.pattern, ctx), decision: r.decision })),
  ];
  const commands = {
    rules,
    interpretersRequireAsk: doc.commands?.interpretersRequireAsk ?? base.commands.interpretersRequireAsk,
  };

  const netAllow = doc.network?.allowDomains;
  const netDeny = doc.network?.denyDomains ?? [];
  const network: NetworkPolicy = {
    allowDomains: netAllow ?? base.network.allowDomains,
    denyDomains: union(base.network.denyDomains, netDeny),
  };

  const tools: ToolPolicy = {
    default: doc.tools?.default ?? base.tools.default,
    allow: doc.tools?.allow ?? base.tools.allow,
    deny: union(base.tools.deny, doc.tools?.deny ?? []),
    ask: union(base.tools.ask, doc.tools?.ask ?? []),
  };

  return {
    filesystem: fs,
    write,
    commands,
    network,
    tools,
    sandbox: { ...base.sandbox, ...stripUndefined(doc.sandbox ?? {}) } as ResolvedPolicy["sandbox"],
    delegation: { ...base.delegation, ...stripUndefined(doc.delegation ?? {}) } as ResolvedPolicy["delegation"],
    budget: { ...base.budget, ...stripUndefined(doc.budget ?? {}) } as ResolvedPolicy["budget"],
    policySha256: "",
    warnings: [...base.warnings],
  };
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function tightenAllowedPatterns(
  baseAllow: readonly string[],
  projectAllow: readonly string[] | undefined,
  ctx: PatternContext,
  layer: string,
  field: string,
  warnings: string[],
  emptyMeansWorkspace: boolean,
): string[] {
  if (projectAllow === undefined) return [...baseAllow];
  const kept: string[] = [];
  for (const rawEntry of projectAllow) {
    const entry = expandPattern(rawEntry, ctx);
    let allowed = false;
    if (baseAllow.length === 0) {
      if (emptyMeansWorkspace) {
        const prefix = patternStaticPrefix(entry);
        allowed =
          !prefix.startsWith("..") &&
          isAbsolute(entry) &&
          isPathInsideOrEqual(ctx.workspaceRoot, prefix || ctx.workspaceRoot);
      }
    } else {
      for (const basePattern of baseAllow) {
        if (matchGlob(basePattern, entry) || basePattern === entry) {
          allowed = true;
          break;
        }
        const basePrefix = patternStaticPrefix(basePattern);
        const entryPrefix = patternStaticPrefix(entry);
        if (basePrefix === "" || basePrefix === "/") {
          allowed = true;
          break;
        }
        if (entryPrefix === basePrefix || entryPrefix.startsWith(basePrefix.endsWith("/") ? basePrefix : `${basePrefix}/`)) {
          allowed = true;
          break;
        }
      }
    }
    if (allowed) kept.push(entry);
    else warnings.push(`${layer} policy widens ${field} ("${rawEntry}"); ignored`);
  }
  return kept;
}

export function isPathInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function tightenNumber(
  baseValue: number,
  projectValue: number | undefined,
  field: string,
  layer: string,
  warnings: string[],
): number {
  if (projectValue === undefined) return baseValue;
  if (projectValue > baseValue) {
    warnings.push(`${layer} policy widens ${field} (${projectValue} > ${baseValue}); ignored`);
    return baseValue;
  }
  return projectValue;
}

function tightenDomains(
  baseAllow: readonly string[],
  projectAllow: readonly string[],
  layer: string,
  warnings: string[],
): string[] {
  const kept: string[] = [];
  for (const entry of projectAllow) {
    const e = entry.toLowerCase();
    if (baseAllow.length === 0) {
      warnings.push(`${layer} policy widens network.allowDomains ("${entry}"); ignored`);
      continue;
    }
    const allowed = baseAllow.some((basePattern) => {
      const b = basePattern.toLowerCase();
      if (b === "*" || b === e) return true;
      if (b.startsWith("*.")) return e.endsWith(b.slice(1)) || e === b.slice(2);
      return matchGlob(b, e);
    });
    if (allowed) kept.push(entry);
    else warnings.push(`${layer} policy widens network.allowDomains ("${entry}"); ignored`);
  }
  return kept;
}

/** Project / CLI layers may only tighten; widening attempts are ignored + warned. */
function applyTightening(
  base: ResolvedPolicy,
  doc: PolicyDocument,
  layer: string,
  ctx: PatternContext,
  warnings: string[],
): ResolvedPolicy {
  const sink = warnings;
  warnings = [];
  // Filesystem
  const fsAllow = tightenAllowedPatterns(
    base.filesystem.allow,
    doc.filesystem?.allow,
    ctx,
    layer,
    "filesystem.allow",
    warnings,
    true,
  );
  const fsDeny = union(base.filesystem.deny, expandList(doc.filesystem?.deny, ctx) ?? []);
  const restricted = union(base.filesystem.restrictedPaths, expandList(doc.filesystem?.restrictedPaths, ctx) ?? []);
  // A project doc may only narrow the effective read set. When the user layer
  // set no allow list the read set is the workspace; when the project proposed
  // entries that were all rejected, keep the user's list (never widen to the
  // whole workspace).
  const hadProjectAllow = (doc.filesystem?.allow?.length ?? 0) > 0;
  const effectiveAllow =
    fsAllow.length > 0
      ? fsAllow
      : hadProjectAllow
        ? base.filesystem.allow
        : [`${ctx.workspaceRoot.replace(/\/+$/, "")}/**`];
  const filesystem: FilesystemPolicy = { allow: effectiveAllow, deny: fsDeny, restrictedPaths: restricted };

  // Write
  const writeAllow = tightenAllowedPatterns(base.write.allow, doc.write?.allow, ctx, layer, "write.allow", warnings, false);
  const writeDeny = union(base.write.deny, expandList(doc.write?.deny, ctx) ?? []);
  const write: WritePolicy = { allow: writeAllow, deny: writeDeny };

  // Commands
  const rules: CommandPolicyRule[] = [...base.commands.rules];
  for (const rule of doc.commands?.rules ?? []) {
    const pattern = expandCommandPattern(rule.pattern, ctx);
    if (rule.decision === "allow") {
      const coveredByAllow = base.commands.rules.some(
        (baseRule) => baseRule.decision === "allow" && (baseRule.pattern === pattern || matchCommandGlob(baseRule.pattern, pattern)),
      );
      const blockedByDeny = base.commands.rules.some(
        (baseRule) => baseRule.decision === "deny" && (baseRule.pattern === pattern || matchCommandGlob(baseRule.pattern, pattern)),
      );
      if (!coveredByAllow || blockedByDeny) {
        warnings.push(`${layer} policy widens commands rule ("${rule.pattern}"); ignored`);
        continue;
      }
    }
    rules.push({ pattern, decision: rule.decision });
  }
  let interpretersRequireAsk = base.commands.interpretersRequireAsk;
  if (doc.commands?.interpretersRequireAsk !== undefined) {
    if (base.commands.interpretersRequireAsk && doc.commands.interpretersRequireAsk === false) {
      warnings.push(`${layer} policy cannot disable commands.interpretersRequireAsk; ignored`);
    } else if (doc.commands.interpretersRequireAsk) {
      interpretersRequireAsk = true;
    }
  }
  const commands = { rules, interpretersRequireAsk };

  // Network
  let network: NetworkPolicy = { ...base.network };
  if (doc.network) {
    const allowDomains =
      doc.network.allowDomains === undefined
        ? base.network.allowDomains
        : tightenDomains(base.network.allowDomains, doc.network.allowDomains, layer, warnings);
    const denyDomains = union(base.network.denyDomains, doc.network.denyDomains ?? []);
    network = { allowDomains, denyDomains };
  }

  // Tools
  const tools: ToolPolicy = {
    default: base.tools.default,
    allow: [...base.tools.allow],
    deny: union(base.tools.deny, doc.tools?.deny ?? []),
    ask: union(base.tools.ask, doc.tools?.ask ?? []),
  };
  if (doc.tools?.default !== undefined) {
    tools.default = strictestDecision(base.tools.default, doc.tools.default);
  }
  if (doc.tools?.allow !== undefined) {
    const kept: string[] = [];
    for (const tool of doc.tools.allow) {
      if (base.tools.deny.includes(tool)) {
        warnings.push(`${layer} policy widens tools.allow ("${tool}") while denied; ignored`);
        continue;
      }
      if (base.tools.allow.includes(tool)) {
        kept.push(tool);
        continue;
      }
      if (base.tools.ask.includes(tool)) {
        warnings.push(`${layer} policy widens tools.allow ("${tool}") while ask; ignored`);
        continue;
      }
      if (base.tools.default === "allow") {
        kept.push(tool);
        continue;
      }
      warnings.push(`${layer} policy widens tools.allow ("${tool}"); ignored`);
    }
    const keptSet = new Set(kept);
    tools.allow = base.tools.allow.filter((tool) => keptSet.has(tool));
  }

  // Sandbox (strong > auto > limited; allowDegrade=false cannot be loosened)
  const sandboxRank = (m: ResolvedPolicy["sandbox"]["mode"]): number => (m === "strong" ? 2 : m === "auto" ? 1 : 0);
  let sandboxMode = base.sandbox.mode;
  if (doc.sandbox?.mode !== undefined) {
    if (sandboxRank(doc.sandbox.mode) < sandboxRank(base.sandbox.mode)) {
      warnings.push(`${layer} policy widens sandbox.mode ("${doc.sandbox.mode}" < "${base.sandbox.mode}"); ignored`);
    } else {
      sandboxMode = doc.sandbox.mode;
    }
  }
  let allowDegrade = base.sandbox.allowDegrade;
  if (doc.sandbox?.allowDegrade !== undefined) {
    if (!base.sandbox.allowDegrade && doc.sandbox.allowDegrade) {
      warnings.push(`${layer} policy cannot enable sandbox.allowDegrade when disabled; ignored`);
    } else if (!doc.sandbox.allowDegrade) {
      allowDegrade = false;
    }
  }
  const sandbox: ResolvedPolicy["sandbox"] = { mode: sandboxMode, allowDegrade };

  // Delegation
  const delegation: ResolvedPolicy["delegation"] = {
    enabled: base.delegation.enabled && (doc.delegation?.enabled ?? true),
    maxLiveAgents: tightenNumber(base.delegation.maxLiveAgents, doc.delegation?.maxLiveAgents, "delegation.maxLiveAgents", layer, warnings),
    maxSpawnsPerTask: tightenNumber(
      base.delegation.maxSpawnsPerTask,
      doc.delegation?.maxSpawnsPerTask,
      "delegation.maxSpawnsPerTask",
      layer,
      warnings,
    ),
    gateRatio: tightenNumber(base.delegation.gateRatio, doc.delegation?.gateRatio, "delegation.gateRatio", layer, warnings),
    gateCapTokens: tightenNumber(
      base.delegation.gateCapTokens,
      doc.delegation?.gateCapTokens,
      "delegation.gateCapTokens",
      layer,
      warnings,
    ),
  };

  // Budget
  const budget: ResolvedPolicy["budget"] = {
    maxUsdPerTask: tightenNumber(base.budget.maxUsdPerTask, doc.budget?.maxUsdPerTask, "budget.maxUsdPerTask", layer, warnings),
    maxUsdPerDay: tightenNumber(base.budget.maxUsdPerDay, doc.budget?.maxUsdPerDay, "budget.maxUsdPerDay", layer, warnings),
    maxUsdPerProject: tightenNumber(
      base.budget.maxUsdPerProject,
      doc.budget?.maxUsdPerProject,
      "budget.maxUsdPerProject",
      layer,
      warnings,
    ),
  };

  sink.push(...warnings);
  return {
    filesystem,
    write,
    commands,
    network,
    tools,
    sandbox,
    delegation,
    budget,
    policySha256: "",
    warnings: [...base.warnings, ...warnings],
  };
}

/** sha256 over the canonical resolved policy (warnings excluded). */
export function policySha256(policy: ResolvedPolicy | Omit<ResolvedPolicy, "policySha256" | "warnings">): string {
  const canonical = {
    filesystem: policy.filesystem,
    write: policy.write,
    commands: policy.commands,
    network: policy.network,
    tools: policy.tools,
    sandbox: policy.sandbox,
    delegation: policy.delegation,
    budget: policy.budget,
  };
  return sha256Hex(canonicalJson(canonical));
}

export interface PolicyInputs {
  workspaceRoot: string;
  homeDir?: string;
  /** Explicit user document (authoritative). Falls back to ~/.config/capsa/policy.yaml. */
  user?: PolicyDocument | string;
  /** Explicit project document. Falls back to <workspace>/.capsa/policy.yaml. */
  project?: PolicyDocument | string;
  /** Explicit CLI override (tightening only in this implementation). */
  cli?: PolicyDocument | string;
  userPolicyPath?: string;
  projectPolicyPath?: string;
}

function toPolicyDocument(value: PolicyDocument | string | undefined): PolicyDocument | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? parsePolicyDocument(value) : value;
}

/** Resolve builtin ⊕ user (authoritative) ⊕ project (tighten only) ⊕ cli (tighten only). */
export function resolvePolicy(inputs: PolicyInputs): ResolvedPolicy {
  const ctx: PatternContext = {
    workspaceRoot: resolve(inputs.workspaceRoot),
    homeDir: inputs.homeDir ?? homedir(),
  };
  let resolved = builtinResolved(ctx);

  let userDoc = toPolicyDocument(inputs.user);
  if (!userDoc) {
    const userPath = inputs.userPolicyPath ?? join(ctx.homeDir, ".config", "capsa", "policy.yaml");
    userDoc = loadPolicyDocument(userPath);
  }
  if (userDoc) resolved = applyAuthoritative(resolved, userDoc, ctx);

  const warnings: string[] = [];
  let projectDoc = toPolicyDocument(inputs.project);
  if (!projectDoc) {
    const projectPath = inputs.projectPolicyPath ?? join(ctx.workspaceRoot, ".capsa", "policy.yaml");
    projectDoc = loadPolicyDocument(projectPath);
  }
  if (projectDoc) resolved = applyTightening(resolved, projectDoc, "project", ctx, warnings);

  const cliDoc = toPolicyDocument(inputs.cli);
  if (cliDoc) resolved = applyTightening(resolved, cliDoc, "cli", ctx, warnings);

  // Hard safety limit: no layer (including the authoritative user layer) may
  // push maxLiveAgents above 3 (Main + 2 Branches) or below 1.
  const liveClamp = clampMaxLiveAgents(resolved.delegation.maxLiveAgents, "resolved policy");
  if (liveClamp.warning) warnings.push(liveClamp.warning);
  resolved = { ...resolved, delegation: { ...resolved.delegation, maxLiveAgents: liveClamp.value } };

  // Central validation of budget boundaries after all layers merged.
  // Invalid configured limits are tightened to 0 (fail closed) with a warning;
  // an invalid task token budget becomes 0 so delegation is refused.
  const budget = { ...resolved.delegation };
  const spawnsV = validateBudgetValue(resolved.delegation.maxSpawnsPerTask, { field: "delegation.maxSpawnsPerTask", unit: "count", fallback: 0 });
  if (spawnsV.warning) warnings.push(spawnsV.warning);
  const ratioV = validateBudgetValue(resolved.delegation.gateRatio, { field: "delegation.gateRatio", unit: "ratio", fallback: 0 });
  if (ratioV.warning) warnings.push(ratioV.warning);
  const capV = validateBudgetValue(resolved.delegation.gateCapTokens, { field: "delegation.gateCapTokens", unit: "tokens", fallback: 0 });
  if (capV.warning) warnings.push(capV.warning);
  const usd: ResolvedPolicy["budget"] = { ...resolved.budget };
  for (const key of ["maxUsdPerTask", "maxUsdPerDay", "maxUsdPerProject"] as const) {
    const v = validateBudgetValue(usd[key], { field: "budget." + key, unit: "usd", fallback: 0 });
    if (v.warning) warnings.push(v.warning);
    usd[key] = v.value;
  }
  if (usd.maxTokensPerTask !== undefined) {
    const v = validateBudgetValue(usd.maxTokensPerTask, { field: "budget.maxTokensPerTask", unit: "tokens", fallback: 0 });
    if (v.warning) warnings.push(v.warning);
    usd.maxTokensPerTask = v.value;
  }
  resolved = {
    ...resolved,
    delegation: { ...budget, maxSpawnsPerTask: spawnsV.value, gateRatio: ratioV.value, gateCapTokens: capV.value },
    budget: usd,
  };

  const sha = policySha256(resolved);
  return { ...resolved, policySha256: sha, warnings };
}

