import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CapsaError, type PolicyDecision, type TaintLevel } from "@capsa/shared-types";
import { parse as parseYaml } from "yaml";

const DECISION_RANK: Readonly<Record<PolicyDecision, number>> = {
  ALLOW: 0,
  ASK: 1,
  DENY: 2,
};

export class PolicyError extends CapsaError {
  constructor(message: string) {
    super("POLICY", message);
  }
}

export interface PolicyVars {
  readonly workspace: string;
  readonly home: string;
}

export interface EffectivePolicy {
  readonly schemaVersion: number;
  readonly defaultDecision: PolicyDecision;
  readonly readAllow: readonly string[];
  readonly writeAllow: readonly string[];
  readonly deny: readonly string[];
  readonly processDefault: PolicyDecision;
  readonly allowedExecutables: readonly string[];
  readonly askExecutables: readonly string[];
  readonly maxOutputBytes: number;
  readonly denyPatterns: readonly string[];
  readonly networkDefault: PolicyDecision;
  readonly allowedDomains: readonly string[];
  readonly providers: Readonly<Record<string, string>>;
  readonly restrictedPaths: readonly string[];
  readonly allowRestrictedToCloud: boolean;
  readonly secretsDefault: PolicyDecision;
  readonly allowScopedInjection: boolean;
  readonly dailyUsd: number;
  readonly projectUsd: number;
  readonly taskUsd: number;
}

export interface PolicyWarning {
  readonly code: string;
  readonly message: string;
}

interface PolicyPatch {
  readonly schemaVersion?: number;
  readonly defaultDecision?: PolicyDecision;
  readonly readAllow?: readonly string[];
  readonly writeAllow?: readonly string[];
  readonly deny?: readonly string[];
  readonly processDefault?: PolicyDecision;
  readonly allowedExecutables?: readonly string[];
  readonly askExecutables?: readonly string[];
  readonly maxOutputBytes?: number;
  readonly denyPatterns?: readonly string[];
  readonly networkDefault?: PolicyDecision;
  readonly allowedDomains?: readonly string[];
  readonly providers?: Readonly<Record<string, string>>;
  readonly restrictedPaths?: readonly string[];
  readonly allowRestrictedToCloud?: boolean;
  readonly secretsDefault?: PolicyDecision;
  readonly allowScopedInjection?: boolean;
  readonly dailyUsd?: number;
  readonly projectUsd?: number;
  readonly taskUsd?: number;
}

export interface PolicyEvaluation {
  readonly decision: PolicyDecision;
  readonly reason: string;
  readonly taintLevel: TaintLevel;
}

export function builtinPolicy(): EffectivePolicy {
  return {
    schemaVersion: 2,
    defaultDecision: "ASK",
    readAllow: [`$${""}{WORKSPACE}/**`],
    writeAllow: [`$${""}{WORKSPACE}/**`],
    deny: [
      "**/.env",
      "**/.env.*",
      "**/secrets/**",
      `$${""}{HOME}/.ssh/**`,
      `$${""}{HOME}/.config/capsa/**`,
    ],
    processDefault: "ASK",
    allowedExecutables: [],
    askExecutables: ["git"],
    maxOutputBytes: 10 * 1024 * 1024,
    denyPatterns: ["destructive_disk_operations"],
    networkDefault: "DENY",
    allowedDomains: [],
    providers: {},
    restrictedPaths: [],
    allowRestrictedToCloud: false,
    secretsDefault: "DENY",
    allowScopedInjection: false,
    dailyUsd: 20,
    projectUsd: 100,
    taskUsd: 20,
  };
}

function asDecision(value: unknown, label: string): PolicyDecision | undefined {
  if (value === undefined) return undefined;
  if (value === "allow") return "ALLOW";
  if (value === "ask") return "ASK";
  if (value === "deny") return "DENY";
  throw new PolicyError(`${label} must be allow, ask, or deny.`);
}

function asStringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new PolicyError(`${label} must be a list of strings.`);
  }
  return value;
}

function asNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PolicyError(`${label} must be a non-negative number.`);
  }
  return value;
}

function asBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new PolicyError(`${label} must be a boolean.`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one policy file. Only keys present in the file are returned. */
export function parsePolicyYaml(text: string, source: string): PolicyPatch {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unreadable";
    throw new PolicyError(`${source} is not valid YAML (${detail}).`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.policy)) {
    throw new PolicyError(`${source} must contain a policy object.`);
  }
  const policy = parsed.policy;
  const schema = policy.schema_version;
  if (schema !== undefined && schema !== 2) {
    throw new PolicyError(`${source} schema_version must be 2.`);
  }
  const filesystem = isRecord(policy.filesystem) ? policy.filesystem : undefined;
  const read = filesystem && isRecord(filesystem.read) ? filesystem.read : undefined;
  const write = filesystem && isRecord(filesystem.write) ? filesystem.write : undefined;
  const process = isRecord(policy.process) ? policy.process : undefined;
  const network = isRecord(policy.network) ? policy.network : undefined;
  const egress = isRecord(policy.egress) ? policy.egress : undefined;
  const secrets = isRecord(policy.secrets) ? policy.secrets : undefined;
  const spend = isRecord(policy.spend_limits) ? policy.spend_limits : undefined;
  const providers = egress && isRecord(egress.providers) ? egress.providers : undefined;
  if (providers) {
    for (const value of Object.values(providers)) {
      if (typeof value !== "string")
        throw new PolicyError(`${source} egress.providers values must be strings.`);
    }
  }
  const patch: {
    schemaVersion?: number;
    defaultDecision?: PolicyDecision;
    readAllow?: string[];
    writeAllow?: string[];
    deny?: string[];
    processDefault?: PolicyDecision;
    allowedExecutables?: string[];
    askExecutables?: string[];
    maxOutputBytes?: number;
    denyPatterns?: string[];
    networkDefault?: PolicyDecision;
    allowedDomains?: string[];
    providers?: Record<string, string>;
    restrictedPaths?: string[];
    allowRestrictedToCloud?: boolean;
    secretsDefault?: PolicyDecision;
    allowScopedInjection?: boolean;
    dailyUsd?: number;
    projectUsd?: number;
    taskUsd?: number;
  } = {};
  if (schema === 2) patch.schemaVersion = 2;
  assign(patch, "defaultDecision", asDecision(policy.default, `${source} default`));
  if (read && "allow" in read) {
    assign(patch, "readAllow", asStringList(read.allow, `${source} filesystem.read.allow`));
  }
  if (write && "allow" in write) {
    assign(patch, "writeAllow", asStringList(write.allow, `${source} filesystem.write.allow`));
  }
  if (filesystem && "deny" in filesystem) {
    assign(patch, "deny", asStringList(filesystem.deny, `${source} filesystem.deny`));
  }
  assign(patch, "processDefault", asDecision(process?.default, `${source} process.default`));
  if (process && "allowed_executables" in process) {
    assign(
      patch,
      "allowedExecutables",
      asStringList(process.allowed_executables, `${source} process.allowed_executables`),
    );
  }
  if (process && "ask_executables" in process) {
    assign(
      patch,
      "askExecutables",
      asStringList(process.ask_executables, `${source} process.ask_executables`),
    );
  }
  if (process && "max_output_bytes" in process) {
    assign(
      patch,
      "maxOutputBytes",
      asNumber(process.max_output_bytes, `${source} process.max_output_bytes`),
    );
  }
  if (process && "deny_patterns" in process) {
    assign(
      patch,
      "denyPatterns",
      asStringList(process.deny_patterns, `${source} process.deny_patterns`),
    );
  }
  assign(patch, "networkDefault", asDecision(network?.default, `${source} network.default`));
  if (network && "allowed_domains" in network) {
    assign(
      patch,
      "allowedDomains",
      asStringList(network.allowed_domains, `${source} network.allowed_domains`),
    );
  }
  if (providers) {
    patch.providers = Object.fromEntries(
      Object.entries(providers).map(([key, value]) => [key, String(value)]),
    );
  }
  if (egress && "restricted_paths" in egress) {
    assign(
      patch,
      "restrictedPaths",
      asStringList(egress.restricted_paths, `${source} egress.restricted_paths`),
    );
  }
  if (egress && "allow_restricted_to_cloud" in egress) {
    assign(
      patch,
      "allowRestrictedToCloud",
      asBoolean(egress.allow_restricted_to_cloud, `${source} egress.allow_restricted_to_cloud`),
    );
  }
  assign(patch, "secretsDefault", asDecision(secrets?.default, `${source} secrets.default`));
  if (secrets && "allow_scoped_injection" in secrets) {
    assign(
      patch,
      "allowScopedInjection",
      asBoolean(secrets.allow_scoped_injection, `${source} secrets.allow_scoped_injection`),
    );
  }
  if (spend && "daily_usd" in spend) {
    assign(patch, "dailyUsd", asNumber(spend.daily_usd, `${source} spend_limits.daily_usd`));
  }
  if (spend && "project_usd" in spend) {
    assign(patch, "projectUsd", asNumber(spend.project_usd, `${source} spend_limits.project_usd`));
  }
  if (spend && "task_usd" in spend) {
    assign(patch, "taskUsd", asNumber(spend.task_usd, `${source} spend_limits.task_usd`));
  }
  return patch;
}

function assign<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

function applyAuthority(base: EffectivePolicy, patch: PolicyPatch): EffectivePolicy {
  return {
    schemaVersion: patch.schemaVersion ?? base.schemaVersion,
    defaultDecision: patch.defaultDecision ?? base.defaultDecision,
    readAllow: patch.readAllow ?? base.readAllow,
    writeAllow: patch.writeAllow ?? base.writeAllow,
    deny: patch.deny === undefined ? base.deny : [...new Set([...base.deny, ...patch.deny])],
    processDefault: patch.processDefault ?? base.processDefault,
    allowedExecutables: patch.allowedExecutables ?? base.allowedExecutables,
    askExecutables: patch.askExecutables ?? base.askExecutables,
    maxOutputBytes: patch.maxOutputBytes ?? base.maxOutputBytes,
    denyPatterns:
      patch.denyPatterns === undefined
        ? base.denyPatterns
        : [...new Set([...base.denyPatterns, ...patch.denyPatterns])],
    networkDefault: patch.networkDefault ?? base.networkDefault,
    allowedDomains: patch.allowedDomains ?? base.allowedDomains,
    providers: patch.providers ?? base.providers,
    restrictedPaths:
      patch.restrictedPaths === undefined
        ? base.restrictedPaths
        : [...new Set([...base.restrictedPaths, ...patch.restrictedPaths])],
    allowRestrictedToCloud: patch.allowRestrictedToCloud ?? base.allowRestrictedToCloud,
    secretsDefault: patch.secretsDefault ?? base.secretsDefault,
    allowScopedInjection: patch.allowScopedInjection ?? base.allowScopedInjection,
    dailyUsd: patch.dailyUsd ?? base.dailyUsd,
    projectUsd: patch.projectUsd ?? base.projectUsd,
    taskUsd: patch.taskUsd ?? base.taskUsd,
  };
}

function patternCovered(candidate: string, authority: string): boolean {
  if (candidate === authority) return true;
  const authorityRoot = authority.endsWith("/**") ? authority.slice(0, -3) : authority;
  const candidateRoot = candidate.endsWith("/**") ? candidate.slice(0, -3) : candidate;
  return (
    authority.endsWith("/**") &&
    (candidateRoot === authorityRoot || candidateRoot.startsWith(`${authorityRoot}/`))
  );
}

function tightenList(
  parent: readonly string[],
  project: readonly string[] | undefined,
  warnings: PolicyWarning[],
  label: string,
): readonly string[] {
  if (project === undefined) return parent;
  const kept: string[] = [];
  for (const pattern of project) {
    if (parent.some((existing) => patternCovered(pattern, existing))) kept.push(pattern);
    else {
      warnings.push({
        code: "project_widened_allow",
        message: `${label} ${pattern} ignored; a project policy cannot widen the authority allow list.`,
      });
    }
  }
  return kept;
}

function tightenDenies(
  parent: readonly string[],
  project: readonly string[] | undefined,
  warnings: PolicyWarning[],
  label: string,
): readonly string[] {
  if (project === undefined) return parent;
  for (const item of parent) {
    if (!project.includes(item)) {
      warnings.push({
        code: "project_removed_deny",
        message: `${label} ${item} retained; a project policy cannot remove a deny.`,
      });
    }
  }
  return [...new Set([...parent, ...project])];
}

function tightenDecision(
  parent: PolicyDecision,
  project: PolicyDecision | undefined,
  warnings: PolicyWarning[],
  label: string,
): PolicyDecision {
  if (project === undefined) return parent;
  if (DECISION_RANK[project] < DECISION_RANK[parent]) {
    warnings.push({
      code: "project_weakened_default",
      message: `${label} ${project} ignored; a project policy cannot weaken ${parent}.`,
    });
    return parent;
  }
  return project;
}

function tightenCap(
  parent: number,
  project: number | undefined,
  warnings: PolicyWarning[],
  label: string,
): number {
  if (project === undefined) return parent;
  if (project > parent) {
    warnings.push({
      code: "project_raised_cap",
      message: `${label} ${project} ignored; a project policy cannot raise ${parent}.`,
    });
    return parent;
  }
  return project;
}

function tightenFalse(
  parent: boolean,
  project: boolean | undefined,
  warnings: PolicyWarning[],
  label: string,
): boolean {
  if (project === undefined) return parent;
  if (project && !parent) {
    warnings.push({
      code: "project_weakened_block",
      message: `${label} true ignored; a project policy cannot weaken this block.`,
    });
    return false;
  }
  return project;
}

/** Project policy may only tighten the authority policy. Widening is ignored and warned. */
export function tightenPolicy(
  authority: EffectivePolicy,
  project: PolicyPatch,
): { policy: EffectivePolicy; warnings: PolicyWarning[] } {
  const warnings: PolicyWarning[] = [];
  const policy: EffectivePolicy = {
    schemaVersion: authority.schemaVersion,
    defaultDecision: tightenDecision(
      authority.defaultDecision,
      project.defaultDecision,
      warnings,
      "default",
    ),
    readAllow: tightenList(authority.readAllow, project.readAllow, warnings, "filesystem.read"),
    writeAllow: tightenList(authority.writeAllow, project.writeAllow, warnings, "filesystem.write"),
    deny: tightenDenies(authority.deny, project.deny, warnings, "filesystem.deny"),
    processDefault: tightenDecision(
      authority.processDefault,
      project.processDefault,
      warnings,
      "process.default",
    ),
    allowedExecutables: tightenList(
      authority.allowedExecutables,
      project.allowedExecutables,
      warnings,
      "process.allowed_executables",
    ),
    askExecutables:
      project.askExecutables === undefined
        ? authority.askExecutables
        : [...new Set([...authority.askExecutables, ...project.askExecutables])],
    maxOutputBytes: tightenCap(
      authority.maxOutputBytes,
      project.maxOutputBytes,
      warnings,
      "process.max_output_bytes",
    ),
    denyPatterns: tightenDenies(
      authority.denyPatterns,
      project.denyPatterns,
      warnings,
      "process.deny_patterns",
    ),
    networkDefault: tightenDecision(
      authority.networkDefault,
      project.networkDefault,
      warnings,
      "network.default",
    ),
    allowedDomains: tightenList(
      authority.allowedDomains,
      project.allowedDomains,
      warnings,
      "network.allowed_domains",
    ),
    providers: authority.providers,
    restrictedPaths: tightenDenies(
      authority.restrictedPaths,
      project.restrictedPaths,
      warnings,
      "egress.restricted_paths",
    ),
    allowRestrictedToCloud: tightenFalse(
      authority.allowRestrictedToCloud,
      project.allowRestrictedToCloud,
      warnings,
      "egress.allow_restricted_to_cloud",
    ),
    secretsDefault: tightenDecision(
      authority.secretsDefault,
      project.secretsDefault,
      warnings,
      "secrets.default",
    ),
    allowScopedInjection: tightenFalse(
      authority.allowScopedInjection,
      project.allowScopedInjection,
      warnings,
      "secrets.allow_scoped_injection",
    ),
    dailyUsd: tightenCap(authority.dailyUsd, project.dailyUsd, warnings, "spend_limits.daily_usd"),
    projectUsd: tightenCap(
      authority.projectUsd,
      project.projectUsd,
      warnings,
      "spend_limits.project_usd",
    ),
    taskUsd: tightenCap(authority.taskUsd, project.taskUsd, warnings, "spend_limits.task_usd"),
  };
  return { policy, warnings };
}

export function policySha256(policy: EffectivePolicy): string {
  return createHash("sha256")
    .update(JSON.stringify(stable(policy)))
    .digest("hex");
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stable(item));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
    return out;
  }
  return value;
}

export function loadLayeredPolicy(input: {
  userPolicyPath?: string;
  projectPolicyPath?: string;
  userText?: string;
  projectText?: string;
}): { policy: EffectivePolicy; warnings: PolicyWarning[]; sha256: string } {
  let authority = builtinPolicy();
  const userText =
    input.userText ?? (input.userPolicyPath ? readOptional(input.userPolicyPath) : undefined);
  if (userText !== undefined) {
    authority = applyAuthority(authority, parsePolicyYaml(userText, "user policy"));
  }
  const projectText =
    input.projectText ??
    (input.projectPolicyPath ? readOptional(input.projectPolicyPath) : undefined);
  const warnings: PolicyWarning[] = [];
  let policy = authority;
  if (projectText !== undefined) {
    const tightened = tightenPolicy(authority, parsePolicyYaml(projectText, "project policy"));
    policy = tightened.policy;
    warnings.push(...tightened.warnings);
  }
  return { policy, warnings, sha256: policySha256(policy) };
}

function readOptional(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return undefined;
    throw new PolicyError(`Cannot read ${filePath}.`);
  }
}

export function expandPolicyPattern(pattern: string, vars: PolicyVars): string {
  return pattern
    .replaceAll(`$${""}{WORKSPACE}`, vars.workspace)
    .replaceAll(`$${""}{HOME}`, vars.home);
}

export function globMatch(pattern: string, candidate: string): boolean {
  return globToRegExp(pattern).test(candidate);
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("**/", index)) {
      out += "(?:.*/)?";
      index += 3;
      continue;
    }
    if (pattern.startsWith("**", index)) {
      out += ".*";
      index += 2;
      continue;
    }
    const ch = pattern[index] ?? "";
    if (ch === "*") out += "[^/]*";
    else if ("\\^$+?.()|[]{}".includes(ch)) out += `\\${ch}`;
    else out += ch;
    index += 1;
  }
  return new RegExp(`${out}$`);
}

function anyMatch(patterns: readonly string[], candidate: string, vars: PolicyVars): boolean {
  return patterns.some((pattern) => globMatch(expandPolicyPattern(pattern, vars), candidate));
}

export function evaluateFilesystem(input: {
  policy: EffectivePolicy;
  kind: "read" | "write";
  path: string;
  vars: PolicyVars;
}): PolicyEvaluation {
  const taintLevel: TaintLevel = anyMatch(input.policy.restrictedPaths, input.path, input.vars)
    ? "restricted"
    : "none";
  if (anyMatch(input.policy.deny, input.path, input.vars)) {
    return { decision: "DENY", reason: "path matches a deny rule", taintLevel };
  }
  const allows = input.kind === "write" ? input.policy.writeAllow : input.policy.readAllow;
  if (anyMatch(allows, input.path, input.vars)) {
    return { decision: "ALLOW", reason: `path is inside ${input.kind} allow`, taintLevel };
  }
  return {
    decision: input.policy.defaultDecision,
    reason: "path is outside the allow list",
    taintLevel,
  };
}

export function isDestructiveCommand(argv: readonly string[]): boolean {
  const command = argv[0] ?? "";
  const base = command.split("/").pop() ?? command;
  const joined = argv.join(" ");
  if (base === "mkfs" || base.startsWith("mkfs.")) return true;
  if (base === "dd" && argv.some((arg) => arg.startsWith("of=/dev/"))) return true;
  if ((base === "rm" || base === "rmdir") && argv.some((arg) => arg === "/" || arg === "/*")) {
    return true;
  }
  if (base === "shutdown" || base === "reboot" || base === "halt") return true;
  return /\bmkfs(\.[a-z0-9]+)?\b/.test(joined) && argv.length > 0;
}

export function evaluateProcess(input: {
  policy: EffectivePolicy;
  argv: readonly string[];
}): PolicyEvaluation {
  const command = input.argv[0] ?? "";
  const base = command.split("/").pop() ?? command;
  if (
    input.policy.denyPatterns.includes("destructive_disk_operations") &&
    isDestructiveCommand(input.argv)
  ) {
    return { decision: "DENY", reason: "destructive disk operation", taintLevel: "none" };
  }
  if (input.policy.allowedExecutables.includes(base)) {
    return { decision: "ALLOW", reason: `${base} is on the allow list`, taintLevel: "none" };
  }
  if (input.policy.askExecutables.includes(base)) {
    return { decision: "ASK", reason: `${base} requires approval`, taintLevel: "none" };
  }
  return {
    decision: input.policy.processDefault,
    reason: `${base || "command"} is not on the allow list`,
    taintLevel: "none",
  };
}

export function evaluateNetwork(policy: EffectivePolicy, domain: string): PolicyEvaluation {
  if (policy.allowedDomains.includes(domain)) {
    return { decision: "ALLOW", reason: "domain is allow-listed", taintLevel: "none" };
  }
  return {
    decision: policy.networkDefault,
    reason: "network is not allow-listed",
    taintLevel: "none",
  };
}
