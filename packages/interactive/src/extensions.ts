import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { IdempotencyClass, ToolDefinition, ToolExecContext } from "@capsa/shared-types";

/**
 * User extensions (pi-style): `~/.config/capsa/extensions/*.{mjs,js,ts}`.
 *
 * An extension is an ES module that either exports a `register(api)` (or
 * default) function or exports `tools` / `commands` arrays. It can register:
 *  - tools: ToolDefinition objects (still gated by the Tool Gateway + sandbox)
 *  - commands: `/name` handlers that return a message and/or a prompt
 *
 * Only the user-authoritative config directory is scanned; workspace
 * extensions are never loaded (ADR-006). Extension code runs in the control
 * plane because it is user-authored config, so it must be reviewed like any
 * other local script.
 */
export interface ExtensionCommandContext {
  workspaceRoot: string;
  homeDir: string;
  configDir: string;
  taskId?: string;
}

export interface ExtensionCommandResult {
  /** Text shown in the transcript. */
  message?: string;
  /** When present, sent to the model as the next L0 instruction. */
  prompt?: string;
}

export interface ExtensionCommand {
  name: string;
  description: string;
  argumentHint?: string;
  handler: (
    argsText: string,
    ctx: ExtensionCommandContext,
  ) => Promise<ExtensionCommandResult | string | void> | ExtensionCommandResult | string | void;
  /** Source file (filled by the loader). */
  source?: string;
}

export interface ExtensionApi {
  registerTool(tool: ToolDefinition): void;
  registerCommand(command: ExtensionCommand): void;
  config: { workspaceRoot: string; homeDir: string; configDir: string };
}

export interface LoadedExtensions {
  tools: ToolDefinition[];
  commands: ExtensionCommand[];
  warnings: string[];
  files: string[];
}

const EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const IDEMPOTENCY_CLASSES: readonly IdempotencyClass[] = ["pure_read", "locally_idempotent", "externally_idempotent", "non_idempotent"];
const MAX_EXTENSION_BYTES = 512 * 1024;
const EXTENSIONS = [".mjs", ".js", ".ts"];

function normalizeTool(raw: unknown, file: string, warnings: string[]): ToolDefinition | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Partial<ToolDefinition> & Record<string, unknown>;
  if (typeof t.name !== "string" || !TOOL_NAME_RE.test(t.name)) {
    warnings.push(`extensions/${file}: invalid tool name '${String(t.name)}'`);
    return null;
  }
  if (typeof t.description !== "string" || t.description.trim().length === 0) {
    warnings.push(`extensions/${file}: tool '${t.name}' is missing a description`);
    return null;
  }
  if (typeof t.execute !== "function") {
    warnings.push(`extensions/${file}: tool '${t.name}' is missing execute()`);
    return null;
  }
  const idem = typeof t.idempotencyClass === "string" && (IDEMPOTENCY_CLASSES as readonly string[]).includes(t.idempotencyClass)
    ? t.idempotencyClass
    : "non_idempotent";
  const schema =
    typeof t.jsonSchema === "object" && t.jsonSchema !== null && !Array.isArray(t.jsonSchema)
      ? (t.jsonSchema as Record<string, unknown>)
      : { type: "object", properties: {} };
  return {
    ...t,
    name: t.name,
    description: t.description,
    jsonSchema: schema,
    idempotencyClass: idem,
    requiresWriteLock: typeof t.requiresWriteLock === "boolean" ? t.requiresWriteLock : idem !== "pure_read",
    allowedInPlanMode: typeof t.allowedInPlanMode === "boolean" ? t.allowedInPlanMode : idem === "pure_read",
    allowedInReadonlyBranch: typeof t.allowedInReadonlyBranch === "boolean" ? t.allowedInReadonlyBranch : false,
    source: "extension" as const,
    execute: (ctx: ToolExecContext, args: Record<string, unknown>) => t.execute!(ctx, args),
  } as ToolDefinition;
}

function normalizeCommand(raw: unknown, file: string, warnings: string[]): ExtensionCommand | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Partial<ExtensionCommand>;
  if (typeof c.name !== "string" || !EXTENSION_NAME_RE.test(c.name)) {
    warnings.push(`extensions/${file}: invalid command name '${String(c.name)}'`);
    return null;
  }
  if (typeof c.handler !== "function") {
    warnings.push(`extensions/${file}: command '${c.name}' is missing handler()`);
    return null;
  }
  return {
    name: c.name,
    description: typeof c.description === "string" && c.description.trim() ? c.description.trim() : `Extension command from ${file}`,
    ...(typeof c.argumentHint === "string" ? { argumentHint: c.argumentHint } : {}),
    handler: c.handler,
    source: file,
  };
}

export async function loadExtensions(opts: { configDir: string; workspaceRoot: string; homeDir: string }): Promise<LoadedExtensions> {
  const dir = join(opts.configDir, "extensions");
  const result: LoadedExtensions = { tools: [], commands: [], warnings: [], files: [] };
  if (!existsSync(dir)) return result;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    result.warnings.push(`extensions: cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }
  const toolNames = new Set<string>();
  const commandNames = new Set<string>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || entry.name.startsWith(".") || !EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
    const file = join(dir, entry.name);
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) {
        result.warnings.push(`extensions/${entry.name}: refusing symlink or non-file`);
        continue;
      }
      if (st.size > MAX_EXTENSION_BYTES) {
        result.warnings.push(`extensions/${entry.name}: exceeds 512KB limit`);
        continue;
      }
      const url = `${pathToFileURL(file).href}?v=${Math.floor(st.mtimeMs)}`;
      const mod = (await import(url)) as Record<string, unknown>;
      const localTools: ToolDefinition[] = [];
      const localCommands: ExtensionCommand[] = [];
      const api: ExtensionApi = {
        registerTool(tool) {
          localTools.push(tool);
        },
        registerCommand(command) {
          localCommands.push(command);
        },
        config: { workspaceRoot: opts.workspaceRoot, homeDir: opts.homeDir, configDir: opts.configDir },
      };
      const register = typeof mod.default === "function" ? mod.default : typeof mod.register === "function" ? mod.register : undefined;
      if (register) {
        await (register as (api: ExtensionApi) => unknown)(api);
      }
      const defaultObj = typeof mod.default === "object" && mod.default !== null ? (mod.default as Record<string, unknown>) : undefined;
      for (const source of [mod, defaultObj]) {
        if (!source) continue;
        if (Array.isArray(source.tools)) localTools.push(...(source.tools as ToolDefinition[]));
        if (Array.isArray(source.commands)) localCommands.push(...(source.commands as ExtensionCommand[]));
      }
      for (const rawTool of localTools) {
        const tool = normalizeTool(rawTool, entry.name, result.warnings);
        if (!tool) continue;
        if (toolNames.has(tool.name)) {
          result.warnings.push(`extensions/${entry.name}: duplicate tool '${tool.name}' ignored`);
          continue;
        }
        toolNames.add(tool.name);
        result.tools.push(tool);
      }
      for (const rawCommand of localCommands) {
        const command = normalizeCommand(rawCommand, entry.name, result.warnings);
        if (!command) continue;
        if (commandNames.has(command.name)) {
          result.warnings.push(`extensions/${entry.name}: duplicate command '${command.name}' ignored`);
          continue;
        }
        commandNames.add(command.name);
        result.commands.push(command);
      }
      result.files.push(entry.name);
    } catch (err) {
      result.warnings.push(`extensions/${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
