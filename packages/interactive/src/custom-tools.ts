import { existsSync, lstatSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { IdempotencyClass, ToolDefinition, ToolExecContext } from "@capsa/shared-types";

/**
 * Declarative custom tools from `~/.config/capsa/tools.yaml` (user-authoritative).
 *
 * A custom tool maps JSON-schema arguments onto an argv array (never a shell):
 *
 * ```yaml
 * tools:
 *   - name: git_log
 *     description: Show recent commits
 *     command: ["git", "log", "--oneline", "-n", "{count}"]
 *     idempotency_class: pure_read
 *     schema:
 *       type: object
 *       properties:
 *         count: { type: integer, default: 10, minimum: 1, maximum: 50 }
 * ```
 *
 * Every invocation still passes through the Tool Gateway (policy, two-phase
 * commit, checkpoint, redaction) and runs inside the OS sandbox.
 */
export interface CustomToolSpec {
  name: string;
  description: string;
  command: string[];
  jsonSchema: Record<string, unknown>;
  idempotencyClass: IdempotencyClass;
  requiresWriteLock: boolean;
  allowedInPlanMode: boolean;
  allowedInReadonlyBranch: boolean;
  timeoutMs: number;
  sourcePath?: string;
}

export interface CustomToolsLoadResult {
  specs: CustomToolSpec[];
  warnings: string[];
}

export interface CustomToolRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  timedOut?: boolean;
}

export interface CustomToolDeps {
  runCommand: (input: { argv: string[]; timeoutMs: number; readOnly: boolean; cwd?: string }) => Promise<CustomToolRunResult>;
}

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const IDEMPOTENCY_CLASSES: readonly IdempotencyClass[] = ["pure_read", "locally_idempotent", "externally_idempotent", "non_idempotent"];
const MAX_TOOLS_FILE_BYTES = 256 * 1024;
export const DEFAULT_CUSTOM_TOOL_TIMEOUT_MS = 30_000;
export const MAX_CUSTOM_TOOL_TIMEOUT_MS = 600_000;

function asIdempotency(v: unknown): IdempotencyClass | null {
  return typeof v === "string" && (IDEMPOTENCY_CLASSES as readonly string[]).includes(v) ? (v as IdempotencyClass) : null;
}

function parseSpec(raw: Record<string, unknown>, warnings: string[], index: number): CustomToolSpec | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!TOOL_NAME_RE.test(name)) {
    warnings.push(`tools.yaml: tool #${index + 1} has an invalid name '${name}' (expected ^[a-z][a-z0-9_]{1,63}$)`);
    return null;
  }
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (!description) {
    warnings.push(`tools.yaml: tool '${name}' is missing a description`);
    return null;
  }
  const command = Array.isArray(raw.command) ? raw.command.filter((c): c is string => typeof c === "string") : [];
  if (command.length === 0) {
    warnings.push(`tools.yaml: tool '${name}' is missing a non-empty command argv array`);
    return null;
  }
  const idempotency = asIdempotency(raw.idempotency_class) ?? "non_idempotent";
  if (raw.idempotency_class !== undefined && !asIdempotency(raw.idempotency_class)) {
    warnings.push(`tools.yaml: tool '${name}' has an unknown idempotency_class; defaulting to non_idempotent`);
  }
  const schemaRaw = raw.schema;
  const jsonSchema =
    typeof schemaRaw === "object" && schemaRaw !== null && !Array.isArray(schemaRaw)
      ? (schemaRaw as Record<string, unknown>)
      : { type: "object", properties: {} };
  const timeoutRaw = typeof raw.timeout_ms === "number" && Number.isFinite(raw.timeout_ms) ? Math.floor(raw.timeout_ms) : DEFAULT_CUSTOM_TOOL_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_CUSTOM_TOOL_TIMEOUT_MS, Math.max(100, timeoutRaw));
  return {
    name,
    description,
    command,
    jsonSchema,
    idempotencyClass: idempotency,
    requiresWriteLock: typeof raw.requires_write_lock === "boolean" ? raw.requires_write_lock : idempotency !== "pure_read",
    allowedInPlanMode: typeof raw.allowed_in_plan_mode === "boolean" ? raw.allowed_in_plan_mode : idempotency === "pure_read",
    allowedInReadonlyBranch: typeof raw.allowed_in_readonly_branch === "boolean" ? raw.allowed_in_readonly_branch : false,
    timeoutMs,
  };
}

/** Parse the `tools:` section of `tools.yaml` (or a standalone array). */
export function parseCustomToolsYaml(content: string, sourcePath?: string): CustomToolsLoadResult {
  const warnings: string[] = [];
  const specs: CustomToolSpec[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (err) {
    warnings.push(`tools.yaml: invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
    return { specs, warnings };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools)
      ? ((parsed as { tools: unknown[] }).tools)
      : [];
  // An empty file is "no custom tools", not a malformed one.
  if (parsed === null || parsed === undefined) return { specs, warnings };
  if (!Array.isArray(parsed) && !(parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools))) {
    warnings.push("tools.yaml: expected a top-level 'tools:' list");
    return { specs, warnings };
  }
  const seen = new Set<string>();
  list.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null) return;
    const spec = parseSpec(raw as Record<string, unknown>, warnings, index);
    if (!spec) return;
    if (seen.has(spec.name)) {
      warnings.push(`tools.yaml: duplicate tool '${spec.name}' ignored`);
      return;
    }
    seen.add(spec.name);
    specs.push({ ...spec, ...(sourcePath ? { sourcePath } : {}) });
  });
  return { specs, warnings };
}

export function loadCustomTools(configPath: string): CustomToolsLoadResult {
  if (!existsSync(configPath)) return { specs: [], warnings: [] };
  try {
    const st = lstatSync(configPath);
    if (st.isSymbolicLink() || !st.isFile()) return { specs: [], warnings: [`tools.yaml: refusing symlink or non-file ${configPath}`] };
    if (st.size > MAX_TOOLS_FILE_BYTES) return { specs: [], warnings: ["tools.yaml: file exceeds 256KB limit"] };
    return parseCustomToolsYaml(readFileSync(configPath, "utf8"), configPath);
  } catch (err) {
    return { specs: [], warnings: [`tools.yaml: ${err instanceof Error ? err.message : String(err)}`] };
  }
}

function propertyDefaults(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties;
  if (typeof props !== "object" || props === null) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
    if (typeof value === "object" && value !== null && "default" in (value as Record<string, unknown>)) {
      out[key] = (value as Record<string, unknown>).default;
    }
  }
  return out;
}

function validateArgs(schema: Record<string, unknown>, args: Record<string, unknown>): Record<string, unknown> {
  const props = (typeof schema.properties === "object" && schema.properties !== null ? schema.properties : {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [];
  const merged: Record<string, unknown> = { ...propertyDefaults(schema), ...args };
  for (const key of required) {
    if (merged[key] === undefined || merged[key] === null) throw new Error(`missing required argument '${key}'`);
  }
  for (const [key, value] of Object.entries(merged)) {
    const def = props[key];
    if (!def || value === undefined || value === null) continue;
    const type = def.type;
    if (type === "string" && typeof value !== "string") throw new Error(`argument '${key}' must be a string`);
    if (type === "integer" && (!Number.isInteger(value))) throw new Error(`argument '${key}' must be an integer`);
    if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`argument '${key}' must be a number`);
    if (type === "boolean" && typeof value !== "boolean") throw new Error(`argument '${key}' must be a boolean`);
    if (type === "array" && !Array.isArray(value)) throw new Error(`argument '${key}' must be an array`);
    if (type === "object" && (typeof value !== "object" || Array.isArray(value))) throw new Error(`argument '${key}' must be an object`);
    if (typeof def.enum === "object" && Array.isArray(def.enum) && !(def.enum as unknown[]).includes(value)) {
      throw new Error(`argument '${key}' must be one of ${(def.enum as unknown[]).map(String).join(", ")}`);
    }
    if (typeof value === "number") {
      if (typeof def.minimum === "number" && value < def.minimum) throw new Error(`argument '${key}' must be >= ${def.minimum}`);
      if (typeof def.maximum === "number" && value > def.maximum) throw new Error(`argument '${key}' must be <= ${def.maximum}`);
    }
  }
  return merged;
}

/** Substitute `{name}` placeholders into argv without invoking a shell. */
export function buildCustomToolArgv(command: readonly string[], args: Record<string, unknown>): string[] {
  return command.map((template) => {
    const whole = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(template);
    if (whole) {
      const value = args[whole[1]!];
      if (value === undefined || value === null) throw new Error(`missing argument '${whole[1]}' for command template`);
      return typeof value === "string" ? value : JSON.stringify(value);
    }
    return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
      const value = args[name];
      if (value === undefined || value === null) throw new Error(`missing argument '${name}' for command template`);
      return typeof value === "string" ? value : JSON.stringify(value);
    });
  });
}

export function createCustomToolDefinitions(specs: readonly CustomToolSpec[], deps: CustomToolDeps): ToolDefinition[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    jsonSchema: spec.jsonSchema,
    idempotencyClass: spec.idempotencyClass,
    requiresWriteLock: spec.requiresWriteLock,
    allowedInPlanMode: spec.allowedInPlanMode,
    allowedInReadonlyBranch: spec.allowedInReadonlyBranch,
    source: "user" as const,
    cancellable: false,
    async execute(_ctx: ToolExecContext, rawArgs: Record<string, unknown>) {
      const args = validateArgs(spec.jsonSchema, rawArgs ?? {});
      const argv = buildCustomToolArgv(spec.command, args);
      const cwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : undefined;
      const res = await deps.runCommand({
        argv,
        timeoutMs: spec.timeoutMs,
        readOnly: spec.idempotencyClass === "pure_read",
        ...(cwd ? { cwd } : {}),
      });
      const output = [res.stdout.slice(0, 100_000), res.stderr.slice(0, 20_000)].filter((s) => s.length > 0).join("\n");
      const suffix = `[exit ${res.exitCode}${res.timedOut ? " timed out" : ""}${res.truncated ? " truncated" : ""}]`;
      if (res.exitCode !== 0) {
        throw new Error(`${spec.name} failed ${suffix}${output ? `\n${output.slice(0, 1800)}` : ""}`);
      }
      return output ? `${output}\n${suffix}` : suffix;
    },
  }));
}
