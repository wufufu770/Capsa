import { basename, isAbsolute, normalize, relative, resolve } from "node:path";
import type { PolicyDecision, PolicyRequest, PolicyVerdict, ResolvedPolicy } from "@capsa/shared-types";
import {
  INTERPRETERS,
  decisionRank,
  matchCommandGlob,
  patternStaticPrefix,
  splitCommand,
  isPathInsideOrEqual,
  matchCommandPattern,
  matchGlob,
  strictestDecision,
} from "./policy-parse.ts";

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface EvaluationContext {
  workspaceRoot?: string;
  homeDir?: string;
}

interface DimResult {
  decision: PolicyDecision;
  reason: string;
  matchedRule?: string;
  dangerous: boolean;
}

function matchPathPatterns(patterns: readonly string[], absPath: string, ctx: EvaluationContext): string | undefined {
  const candidates = new Set<string>([absPath.replace(/\\/g, "/")]);
  if (ctx.workspaceRoot) {
    const rel = relative(ctx.workspaceRoot, absPath).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) candidates.add(rel);
  }
  for (const pattern of patterns) {
    for (const candidate of candidates) {
      if (matchGlob(pattern, candidate)) return pattern;
    }
  }
  return undefined;
}

function evalPath(targetPath: string, ctx: EvaluationContext): string {
  if (isAbsolute(targetPath)) return normalize(targetPath);
  return ctx.workspaceRoot ? resolve(ctx.workspaceRoot, targetPath) : normalize(targetPath);
}

export function evaluateToolPolicy(policy: ResolvedPolicy, toolName: string): DimResult {
  if (policy.tools.deny.includes(toolName) || policy.tools.deny.includes("*")) {
    return { decision: "deny", reason: `tool denied by policy: ${toolName}`, matchedRule: `tools.deny:${toolName}`, dangerous: false };
  }
  if (policy.tools.ask.includes(toolName) || policy.tools.ask.includes("*")) {
    return { decision: "ask", reason: `tool requires approval: ${toolName}`, matchedRule: `tools.ask:${toolName}`, dangerous: true };
  }
  if (policy.tools.allow.includes(toolName) || policy.tools.allow.includes("*")) {
    return { decision: "allow", reason: `tool allowed: ${toolName}`, matchedRule: `tools.allow:${toolName}`, dangerous: false };
  }
  return {
    decision: policy.tools.default,
    reason: `tool ${toolName} uses default decision (${policy.tools.default})`,
    matchedRule: "tools.default",
    dangerous: policy.tools.default !== "allow",
  };
}

export function evaluateFilesystem(policy: ResolvedPolicy, targetPath: string, ctx: EvaluationContext = {}): DimResult {
  const abs = evalPath(targetPath, ctx);
  const denied = matchPathPatterns(policy.filesystem.deny, abs, ctx);
  if (denied) {
    return { decision: "deny", reason: `path denied by policy: ${denied}`, matchedRule: `filesystem.deny:${denied}`, dangerous: false };
  }
  if (policy.filesystem.allow.length === 0) {
    if (!ctx.workspaceRoot || isPathInsideOrEqual(ctx.workspaceRoot, abs)) {
      return { decision: "allow", reason: "path within workspace", matchedRule: "filesystem.workspace_only", dangerous: false };
    }
    return {
      decision: "ask",
      reason: "path outside workspace requires approval",
      matchedRule: "filesystem.workspace_only",
      dangerous: true,
    };
  }  const allowed = matchPathPatterns(policy.filesystem.allow, abs, ctx);
  if (allowed) {
    return { decision: "allow", reason: `path allowed by ${allowed}`, matchedRule: `filesystem.allow:${allowed}`, dangerous: false };
  }
  return { decision: "ask", reason: "path not in filesystem.allow", matchedRule: "filesystem.allow", dangerous: true };
}

export function evaluateWrite(policy: ResolvedPolicy, targetPath: string, ctx: EvaluationContext = {}): DimResult {
  const abs = evalPath(targetPath, ctx);
  const fsDenied = matchPathPatterns(policy.filesystem.deny, abs, ctx);
  if (fsDenied) {
    return { decision: "deny", reason: `write denied by filesystem.deny: ${fsDenied}`, matchedRule: `filesystem.deny:${fsDenied}`, dangerous: false };
  }
  const denied = matchPathPatterns(policy.write.deny, abs, ctx);
  if (denied) {
    // Writing inside the authorized workspace is the product's core job, so a
    // broad HOME deny (the default) must not shadow the workspace allow. A
    // deny aimed *inside* the workspace (`**/.git/**`, `${WORKSPACE}/vendor/**`)
    // stays authoritative.
    const denyPrefix = patternStaticPrefix(denied);
    const denyIsWorkspaceInternal = ctx.workspaceRoot !== undefined && isPathInsideOrEqual(ctx.workspaceRoot, denyPrefix);
    const workspaceExempt = ctx.workspaceRoot !== undefined && isPathInsideOrEqual(ctx.workspaceRoot, abs) && !denyIsWorkspaceInternal;
    if (!workspaceExempt) {
      return { decision: "deny", reason: `write denied by policy: ${denied}`, matchedRule: `write.deny:${denied}`, dangerous: false };
    }
  }
  if (policy.write.allow.length === 0) {
    return { decision: "ask", reason: "no write allowlist configured", matchedRule: "write.allow", dangerous: true };
  }
  const allowed = matchPathPatterns(policy.write.allow, abs, ctx);
  if (allowed) {
    return { decision: "allow", reason: `write allowed by ${allowed}`, matchedRule: `write.allow:${allowed}`, dangerous: false };
  }
  return { decision: "ask", reason: "write path not in write.allow", matchedRule: "write.allow", dangerous: true };
}

export function evaluateCommand(
  policy: ResolvedPolicy,
  command: string,
  argv?: readonly string[],
): DimResult {
  const cmd = (command || (argv ? argv.join(" ") : "")).trim();
  if (!cmd) {
    return { decision: "ask", reason: "empty command requires approval", matchedRule: "commands.default", dangerous: true };
  }
  // `run_command` executes through `sh -c`, so `;`, newlines, pipes, `$()` and
  // backticks chain separate commands. An allow rule for the visible prefix
  // must never authorize the hidden tail.
  const chained = splitShellSegments(cmd);
  if (chained.length > 1) {
    let strictest: DimResult | undefined;
    for (const segment of chained) {
      const verdict = evaluateCommand(policy, segment);
      if (!strictest || decisionRank(verdict.decision) > decisionRank(strictest.decision)) strictest = verdict;
    }
    return {
      decision: strictest?.decision ?? "ask",
      reason: `compound command: ${strictest?.reason ?? "requires approval"}`,
      matchedRule: strictest?.matchedRule ?? "commands.compound",
      dangerous: true,
    };
  }
  let best: DimResult | undefined;
  for (const rule of policy.commands.rules) {
    if (!matchCommandPattern(rule.pattern, cmd, argv)) continue;
    const candidate: DimResult = {
      decision: rule.decision,
      reason: `command rule matched: ${rule.pattern}`,
      matchedRule: `commands:${rule.pattern}`,
      // Explicit ASK rules stay single-approval only when they cover interpreters or
      // destructive/network executables; a benign explicit ASK may grant a TTL.
      dangerous: rule.decision === "deny" ? false : rule.decision === "ask" ? askRuleIsDangerous(rule.pattern) : false,
    };
    if (!best || decisionRank(candidate.decision) > decisionRank(best.decision)) best = candidate;
  }
  if (best) return best;

  const tokens = argv && argv.length > 0 ? [...argv] : splitCommand(cmd);
  const exe = basename(tokens[0] ?? "");
  if (policy.commands.interpretersRequireAsk && INTERPRETERS.has(exe.toLowerCase())) {
    return {
      decision: "ask",
      reason: `interpreter requires approval: ${exe}`,
      matchedRule: "commands.interpretersRequireAsk",
      dangerous: true,
    };
  }
  return {
    decision: "ask",
    reason: `unknown executable requires approval: ${exe || cmd}`,
    matchedRule: "commands.default",
    dangerous: true,
  };
}

/**
 * Split a shell command line into independently executed segments. This is a
 * conservative lexical split (it does not parse quotes perfectly), which is
 * fine for policy: over-splitting only makes the verdict stricter.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      // Keep `||`/`&&` as one separator.
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i++;
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      // Command substitution runs its own command.
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "`") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

const DANGEROUS_ASK_EXECUTABLES: ReadonlySet<string> = new Set([  ...INTERPRETERS,
  "rm",
  "rmdir",
  "mv",
  "dd",
  "mkfs",
  "chmod",
  "chown",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "nc",
  "ncat",
  "git",
  "sudo",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "make",
  "cmake",
]);

/** Classify an explicit ASK command rule (spec §7.9): unknown/interpreters/destructive are single-approval. */
function askRuleIsDangerous(pattern: string): boolean {
  if (/rm\s+-rf|:\(\)|mkfs|dd\s+if=|sudo\s|>\s*\/dev\//.test(pattern)) return true;
  const first = splitCommand(pattern)[0] ?? pattern;
  const exe = basename(first).toLowerCase();
  if (DANGEROUS_ASK_EXECUTABLES.has(exe)) return true;
  // Glob-prefixed executable pattern (e.g. `py*`): treat as dangerous when it can match an interpreter.
  const stem = exe.replace(/[*?[].*$/, "");
  if (stem && [...DANGEROUS_ASK_EXECUTABLES].some((d) => d.startsWith(stem) || stem.startsWith(d))) return true;
  return false;
}

/** Match a domain against an exact host, `*.suffix`, or glob pattern. */
export function matchDomain(pattern: string, domain: string): boolean {
  const p = pattern.toLowerCase().trim();
  const d = domain.toLowerCase().trim().replace(/\.$/, "");
  if (p === "*" || p === "**") return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1);
    return d === p.slice(2) || d.endsWith(suffix);
  }
  return matchCommandGlob(p, d);
}

export function evaluateNetwork(policy: ResolvedPolicy, domain: string | undefined): DimResult {
  const d = (domain ?? "").trim().toLowerCase();
  if (!d) {
    return { decision: "ask", reason: "network access without a domain requires approval", matchedRule: "network.default", dangerous: true };
  }
  const denied = policy.network.denyDomains.find((p) => matchDomain(p, d));
  if (denied) {
    return { decision: "deny", reason: `domain denied by policy: ${denied}`, matchedRule: `network.deny:${denied}`, dangerous: false };
  }
  const allowed = policy.network.allowDomains.find((p) => matchDomain(p, d));
  if (allowed) {
    return { decision: "allow", reason: `domain allowed by ${allowed}`, matchedRule: `network.allow:${allowed}`, dangerous: false };
  }
  return { decision: "deny", reason: `network default deny: ${d}`, matchedRule: "network.default", dangerous: true };
}

function strictestDim(dims: readonly DimResult[]): DimResult | undefined {
  let best: DimResult | undefined;
  for (const dim of dims) {
    if (!best || decisionRank(dim.decision) > decisionRank(best.decision)) best = dim;
  }
  return best;
}

function combineWithTool(tool: DimResult, dim: DimResult): PolicyVerdict {
  const decision = strictestDecision(tool.decision, dim.decision);
  let chosen: DimResult;
  if (decision === "allow") {
    chosen = dim.decision === "allow" ? dim : tool;
    chosen = { ...chosen, dangerous: false };
  } else if (decisionRank(tool.decision) > decisionRank(dim.decision)) {
    chosen = tool;
  } else if (decisionRank(dim.decision) > decisionRank(tool.decision)) {
    chosen = dim;
  } else {
    chosen = dim.decision === "deny" ? dim : tool;
  }
  return {
    decision,
    reason: chosen.reason,
    matchedRule: chosen.matchedRule,
    dangerous: decision === "ask" ? Boolean(chosen.dangerous || tool.dangerous) : false,
  };
}

/** Evaluate a tool request against the resolved policy across all dimensions. */
export function evaluatePolicy(policy: ResolvedPolicy, req: PolicyRequest, opts: EvaluationContext = {}): PolicyVerdict {
  const ctx: EvaluationContext = { workspaceRoot: opts.workspaceRoot, homeDir: opts.homeDir };

  if (req.mode === "plan" && (req.actionKind === "write" || req.actionKind === "exec" || req.actionKind === "network")) {
    return { decision: "deny", reason: "plan mode is read-only", matchedRule: "mode.plan", dangerous: false };
  }
  if (
    req.agentKind === "branch_readonly" &&
    (req.actionKind === "write" || req.actionKind === "exec" || req.actionKind === "network")
  ) {
    return { decision: "deny", reason: "read-only branch cannot perform side effects", matchedRule: "agent.branch_readonly", dangerous: false };
  }
  if (req.actionKind === "delegate" && !policy.delegation.enabled) {
    return { decision: "deny", reason: "delegation disabled by policy", matchedRule: "delegation.enabled", dangerous: false };
  }

  const tool = evaluateToolPolicy(policy, req.toolName);
  if (tool.decision === "deny") {
    return { decision: "deny", reason: tool.reason, matchedRule: tool.matchedRule, dangerous: false };
  }

  let dim: DimResult;
  switch (req.actionKind) {
    case "read": {
      const paths = req.paths ?? [];
      dim =
        paths.length === 0
          ? { decision: "allow", reason: "read without explicit path", matchedRule: "filesystem", dangerous: false }
          : (strictestDim(paths.map((p) => evaluateFilesystem(policy, p, ctx))) as DimResult);
      break;
    }
    case "write": {
      const paths = req.paths ?? [];
      if (paths.length === 0) {
        dim = { decision: "ask", reason: "write without target path", matchedRule: "write.allow", dangerous: true };
      } else {
        const perPath = paths.map((p) => {
          const fs = evaluateFilesystem(policy, p, ctx);
          const write = evaluateWrite(policy, p, ctx);
          return decisionRank(write.decision) >= decisionRank(fs.decision) ? write : fs;
        });
        dim = strictestDim(perPath) as DimResult;
      }
      break;
    }
    case "exec":
      dim = evaluateCommand(policy, req.command ?? "", req.argv);
      break;
    case "network":
      dim = evaluateNetwork(policy, req.domain);
      break;
    case "delegate":
      dim = { decision: "allow", reason: "delegation permitted", matchedRule: "delegation.enabled", dangerous: false };
      break;
    case "handoff":
      dim = { decision: "allow", reason: "handoff permitted", matchedRule: "handoff", dangerous: false };
      break;
  }

  return combineWithTool(tool, dim);
}

/** Stateful convenience wrapper around a resolved policy. */
