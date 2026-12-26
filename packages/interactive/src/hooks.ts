import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * User-level lifecycle hooks (spec §9.9).
 *
 * - Authoritative config: `~/.config/capsa/hooks.yaml` ONLY. A workspace
 *   `hooks.yaml` is never read, loaded or executed.
 * - Supported events: pre_tool (may only TIGHTEN policy: exit non-zero or output
 *   a DENY line => deny), post_edit, on_handoff.
 * - Every external command runs inside the SandboxBackend with a default 10s
 *   timeout and a 10MB output cap (implemented by the injected executor).
 */
export type HookEvent = "pre_tool" | "post_edit" | "on_handoff";
export const HOOK_EVENTS: readonly HookEvent[] = ["pre_tool", "post_edit", "on_handoff"];
export const MAX_HOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_OUTPUT_BYTES = 10 * 1024 * 1024;

export interface HookDefinition {
  id: string;
  event: HookEvent;
  /** Optional glob/regex matcher over tool name or file path. */
  matcher?: string;
  /** argv array; never executed through a shell. */
  command: string[];
  timeoutMs: number;
}

export interface HookExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  truncated?: boolean;
}

export interface HookSandboxRequest {
  argv: string[];
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  event: HookEvent;
  hookId: string;
}

export type HookSandboxExecutor = (request: HookSandboxRequest) => Promise<HookExecResult>;

export interface HooksLoadResult {
  hooks: HookDefinition[];
  warnings: string[];
}

/** Split a simple command string into argv without invoking a shell. */
export function splitArgv(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error("unterminated quote in hook command");
  if (cur) out.push(cur);
  return out;
}

function isHookEvent(v: unknown): v is HookEvent {
  return typeof v === "string" && (HOOK_EVENTS as readonly string[]).includes(v);
}

export function parseHooksYaml(content: string): HooksLoadResult {
  const warnings: string[] = [];
  const hooks: HookDefinition[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (err) {
    warnings.push(`invalid hooks.yaml: ${err instanceof Error ? err.message : String(err)}`);
    return { hooks, warnings };
  }
  if (parsed === null || parsed === undefined) return { hooks, warnings };
  const root = parsed as { hooks?: unknown };
  if (!Array.isArray(root.hooks)) {
    warnings.push("hooks.yaml: 'hooks' must be a list");
    return { hooks, warnings };
  }
  root.hooks.forEach((entry, idx) => {
    if (typeof entry !== "object" || entry === null) {
      warnings.push(`hook #${idx}: not an object`);
      return;
    }
    const h = entry as Record<string, unknown>;
    const event = h.event;
    if (!isHookEvent(event)) {
      warnings.push(`hook #${idx}: unsupported event '${String(event)}'`);
      return;
    }
    let argv: string[];
    try {
      if (Array.isArray(h.command)) argv = h.command.map(String);
      else if (typeof h.command === "string") argv = splitArgv(h.command);
      else {
        warnings.push(`hook #${idx}: command must be a string or argv array`);
        return;
      }
    } catch (err) {
      warnings.push(`hook #${idx}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (argv.length === 0) {
      warnings.push(`hook #${idx}: empty command`);
      return;
    }
    if (typeof h.shell === "string" || h.shell === true) {
      warnings.push(`hook #${idx}: shell mode is not supported; command is executed as argv only`);
      return;
    }
    const timeoutMs = Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(100, typeof h.timeout_ms === "number" ? h.timeout_ms : DEFAULT_HOOK_TIMEOUT_MS));
    hooks.push({
      id: typeof h.id === "string" ? h.id : `hook_${idx}`,
      event,
      matcher: typeof h.matcher === "string" ? h.matcher : undefined,
      command: argv,
      timeoutMs,
    });
  });
  return { hooks, warnings };
}

/** Load hooks from the USER config directory only. Workspace files are never consulted. */
export function loadHooks(configDir: string, workspaceRoot?: string): HooksLoadResult {
  const warnings: string[] = [];
  if (workspaceRoot) {
    const wsHooks = join(workspaceRoot, ".capsa", "hooks.yaml");
    if (existsSync(wsHooks)) {
      warnings.push("workspace hooks.yaml ignored: hooks may only be defined in ~/.config/capsa/hooks.yaml");
    }
  }
  const file = join(configDir, "hooks.yaml");
  if (!existsSync(file)) return { hooks: [], warnings };
  try {
    const result = parseHooksYaml(readFileSync(file, "utf8"));
    return { hooks: result.hooks, warnings: [...warnings, ...result.warnings] };
  } catch (err) {
    warnings.push(`cannot read hooks.yaml: ${err instanceof Error ? err.message : String(err)}`);
    return { hooks: [], warnings };
  }
}

function matches(matcher: string | undefined, target: string): boolean {
  if (!matcher || matcher === "*") return true;
  // Glob -> RegExp in one pass: `**` is any path, `*` stays within a segment and
  // `?` is a literal (regex quantifier otherwise).
  let out = "";
  for (let i = 0; i < matcher.length; i++) {
    const ch = matcher[i]!;
    if (ch === "*" && matcher[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${out}$`).test(target);
  } catch {
    return false;
  }
}

export interface HookResultEntry {
  hookId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorKind?: "hook_error" | "denied";
}

export interface PreToolOutcome {
  decision: "allow" | "deny";
  deniedBy?: string;
  reason?: string;
  errorKind?: "hook_error" | "denied";
  results: HookResultEntry[];
}

function isHookStartupError(res: HookExecResult): boolean {
  if (res.timedOut) return true;
  if (res.exitCode === 126 || res.exitCode === 127) return true;
  const err = res.stderr;
  return /ENOENT|EACCES|Cannot find module|ERR_MODULE_NOT_FOUND|not found|No such file or directory|spawn .* failed/i.test(err);
}

export class HookRunner {
  constructor(
    private readonly hooks: HookDefinition[],
    private readonly execute: HookSandboxExecutor,
  ) {}

  list(event?: HookEvent): HookDefinition[] {
    return event ? this.hooks.filter((h) => h.event === event) : [...this.hooks];
  }

  private async runOne(hook: HookDefinition, target: string, payload: unknown): Promise<HookExecResult> {
    try {
      return await this.execute({
        argv: hook.command,
        stdin: JSON.stringify({ event: hook.event, target, payload }),
        timeoutMs: hook.timeoutMs,
        maxOutputBytes: MAX_HOOK_OUTPUT_BYTES,
        event: hook.event,
        hookId: hook.id,
      });
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Run pre_tool hooks. Result can only deny (or stay allow); it can never
   * turn a policy DENY into an allow because the caller checks policy first.
   */
  async runPreTool(input: { toolName: string; args: Record<string, unknown>; agentId: string }): Promise<PreToolOutcome> {
    const results: PreToolOutcome["results"] = [];
    for (const hook of this.hooks) {
      if (hook.event !== "pre_tool") continue;
      if (!matches(hook.matcher, input.toolName)) continue;
      const res = await this.runOne(hook, input.toolName, input.args);
      const denyLine = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).find((l) => /^(DENY|BLOCK)\b/i.test(l.trim()));
      if (denyLine) {
        results.push({ hookId: hook.id, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, errorKind: "denied" });
        return {
          decision: "deny",
          deniedBy: hook.id,
          errorKind: "denied",
          reason: denyLine.trim(),
          results,
        };
      }
      if (res.exitCode !== 0 || res.timedOut) {
        const startupError = isHookStartupError(res);
        const errorKind = startupError ? "hook_error" : "denied";
        results.push({ hookId: hook.id, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, errorKind });
        const detail = res.stderr.trim() || `hook ${hook.id} exited with ${res.exitCode}${res.timedOut ? " (timeout)" : ""}`;
        return {
          decision: "deny",
          deniedBy: hook.id,
          errorKind,
          reason: startupError ? `hook_error: ${detail}` : detail,
          results,
        };
      }
      results.push({ hookId: hook.id, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
    }
    return { decision: "allow", results };
  }

  async runPostEdit(input: { path: string; agentId: string; taskId: string }): Promise<{ results: HookResultEntry[] }> {
    const results: HookResultEntry[] = [];
    for (const hook of this.hooks) {
      if (hook.event !== "post_edit") continue;
      if (!matches(hook.matcher, input.path)) continue;
      const res = await this.runOne(hook, input.path, { agentId: input.agentId, taskId: input.taskId });
      const errorKind = res.exitCode !== 0 || res.timedOut ? (isHookStartupError(res) ? "hook_error" : "denied") : undefined;
      results.push({ hookId: hook.id, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, ...(errorKind ? { errorKind } : {}) });
    }
    return { results };
  }

  async runOnHandoff(input: { handoffId: string; branchId: string; verdict: string }): Promise<{ results: { hookId: string; exitCode: number | null; stdout: string; stderr: string }[] }> {
    const results: { hookId: string; exitCode: number | null; stdout: string; stderr: string }[] = [];
    for (const hook of this.hooks) {
      if (hook.event !== "on_handoff") continue;
      if (!matches(hook.matcher, input.verdict)) continue;
      const res = await this.runOne(hook, input.handoffId, input);
      results.push({ hookId: hook.id, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
    }
    return { results };
  }
}
