import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapsaError,
  type PolicyDecision,
  type SandboxBackend,
  type SandboxHandle,
} from "@capsa/shared-types";
import { parse as parseYaml } from "yaml";

export const HOOK_POINTS = [
  "pre_tool",
  "post_tool",
  "post_edit",
  "on_approval",
  "on_handoff",
  "on_session_end",
] as const;

export type HookPoint = (typeof HOOK_POINTS)[number];

export class HookTrustError extends CapsaError {
  constructor(message: string) {
    super("HOOK_TRUST", message);
  }
}

export interface UserHook {
  readonly point: HookPoint;
  readonly command: readonly string[];
  readonly timeoutMs: number;
}

export interface LoadedHooks {
  readonly hooks: readonly UserHook[];
  readonly ignoredWorkspaceFiles: readonly string[];
}

const WORKSPACE_HOOK_CANDIDATES = [
  "hooks.yaml",
  "hooks.yml",
  ".capsa/hooks.yaml",
  ".capsa/hooks.yml",
  ".capsa/hooks",
] as const;

export function loadUserHooks(input: {
  readonly configDir: string;
  readonly workspaceRoot: string;
}): LoadedHooks {
  const ignoredWorkspaceFiles: string[] = [];
  for (const relative of WORKSPACE_HOOK_CANDIDATES) {
    const candidate = join(input.workspaceRoot, relative);
    if (existsSync(candidate)) ignoredWorkspaceFiles.push(candidate);
  }
  const hooks: UserHook[] = [];
  const yamlPath = join(input.configDir, "hooks.yaml");
  if (existsSync(yamlPath)) {
    hooks.push(...parseHooksYaml(readFileSync(yamlPath, "utf8"), yamlPath));
  }
  const hooksDir = join(input.configDir, "hooks");
  if (existsSync(hooksDir)) {
    for (const name of readdirSync(hooksDir)) {
      if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
      const file = join(hooksDir, name);
      hooks.push(...parseHooksYaml(readFileSync(file, "utf8"), file));
    }
  }
  return { hooks, ignoredWorkspaceFiles };
}

export function tightenWithHook(
  policyDecision: PolicyDecision,
  hookDecision: PolicyDecision | undefined,
): PolicyDecision {
  if (hookDecision === undefined) return policyDecision;
  if (policyDecision === "DENY") return "DENY";
  if (hookDecision === "DENY") return "DENY";
  if (policyDecision === "ASK" || hookDecision === "ASK") return "ASK";
  return "ALLOW";
}

export async function runUserHook(input: {
  readonly hook: UserHook;
  readonly sandbox: SandboxBackend;
  readonly handle: SandboxHandle;
  readonly cwd: string;
}): Promise<{ readonly decision?: PolicyDecision; readonly output: string }> {
  const result = await input.sandbox.execute(input.handle, {
    argv: input.hook.command,
    cwd: input.cwd,
    timeoutMs: input.hook.timeoutMs,
    maxOutputBytes: 10 * 1024 * 1024,
  });
  const output = Buffer.from(result.stdout).toString("utf8").trim();
  if (input.hook.point === "pre_tool") {
    if (output === "DENY" || output.startsWith("DENY")) return { decision: "DENY", output };
    if (output === "ASK" || output.startsWith("ASK")) return { decision: "ASK", output };
    if (output === "ALLOW" || output.startsWith("ALLOW")) return { decision: "ALLOW", output };
  }
  return { output };
}

function parseHooksYaml(text: string, source: string): UserHook[] {
  const parsed = parseYaml(text) as unknown;
  if (!isRecord(parsed)) throw new HookTrustError(`${source} must be a mapping.`);
  const hooks: UserHook[] = [];
  const block = isRecord(parsed.hooks) ? parsed.hooks : parsed;
  for (const point of HOOK_POINTS) {
    const entries = block[point];
    if (entries === undefined) continue;
    const list = Array.isArray(entries) ? entries : [entries];
    for (const entry of list) {
      if (typeof entry === "string") {
        hooks.push({ point, command: entry.split(/\s+/), timeoutMs: 10_000 });
        continue;
      }
      if (!isRecord(entry) || !Array.isArray(entry.command)) {
        throw new HookTrustError(`${source} ${point} needs a command list.`);
      }
      hooks.push({
        point,
        command: entry.command.map((part) => String(part)),
        timeoutMs: typeof entry.timeout_ms === "number" ? entry.timeout_ms : 10_000,
      });
    }
  }
  return hooks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
