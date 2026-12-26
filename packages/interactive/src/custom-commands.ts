import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Custom prompt templates (pi-style `/name` commands).
 *
 * User-authoritative location: `~/.config/capsa/commands/*.md` and
 * `~/.config/capsa/prompts/*.md`. Workspace files are never loaded: prompt
 * templates inject L0 instructions, so only the user config directory may
 * define them (ADR-006).
 */
export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: "commands" | "prompts";
  path: string;
}

export interface CustomCommandsLoadResult {
  commands: CustomCommand[];
  warnings: string[];
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_COMMAND_BYTES = 128 * 1024;

function parseFrontmatter(content: string): { front: Record<string, unknown>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return null;
  try {
    const front = (parseYaml(match[1]!) ?? {}) as Record<string, unknown>;
    return { front, body: match[2]!.trim() };
  } catch {
    return null;
  }
}

function scanDirectory(dir: string, source: "commands" | "prompts", warnings: string[]): CustomCommand[] {
  if (!existsSync(dir)) return [];
  const out: CustomCommand[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    warnings.push(`${source}: cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
    const file = join(dir, entry.name);
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_COMMAND_BYTES) continue;
      const content = readFileSync(file, "utf8");
      const fallback = entry.name.replace(/\.md$/, "");
      const hasFrontmatter = /^---\r?\n/.test(content);
      const parsed = parseFrontmatter(content);
      if (hasFrontmatter && !parsed) {
        warnings.push(`${source}/${entry.name}: invalid YAML frontmatter`);
        continue;
      }
      if (!parsed) {
        // Plain markdown prompt template (frontmatter is optional, pi-style).
        if (!NAME_RE.test(fallback)) {
          warnings.push(`${source}/${entry.name}: invalid command name '${fallback}'`);
          continue;
        }
        const body = content.trim();
        if (!body) continue;
        const firstLine = body.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
        out.push({
          name: fallback,
          description: firstLine.length > 0 ? firstLine.slice(0, 100) : `Custom command from ${source}/${entry.name}`,
          body,
          source,
          path: file,
        });
        continue;
      }
      const front = parsed.front;
      const name = typeof front.name === "string" && front.name.trim() ? front.name.trim() : fallback;
      if (!NAME_RE.test(name)) {
        warnings.push(`${source}/${entry.name}: invalid command name '${name}'`);
        continue;
      }
      const description = typeof front.description === "string" ? front.description.trim() : "";
      const hintRaw = front["argument-hint"] ?? front.argument_hint ?? front.argumentHint;
      const argumentHint = typeof hintRaw === "string" && hintRaw.trim() ? hintRaw.trim() : undefined;
      out.push({
        name,
        description: description || `Custom command from ${source}/${entry.name}`,
        ...(argumentHint ? { argumentHint } : {}),
        body: parsed.body,
        source,
        path: file,
      });
    } catch (err) {
      warnings.push(`${source}/${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** Load user prompt templates from `commands/` and `prompts/` (commands/ wins on name clash). */
export function loadCustomCommands(configDir: string): CustomCommandsLoadResult {
  const warnings: string[] = [];
  const byName = new Map<string, CustomCommand>();
  for (const cmd of scanDirectory(join(configDir, "commands"), "commands", warnings)) {
    if (!byName.has(cmd.name)) byName.set(cmd.name, cmd);
  }
  for (const cmd of scanDirectory(join(configDir, "prompts"), "prompts", warnings)) {
    if (!byName.has(cmd.name)) byName.set(cmd.name, cmd);
  }
  return { commands: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings };
}

/** Expand `$ARGUMENTS`, `$1`..`$9` and `{{args}}`; append args when no placeholder exists. */
export function expandCustomCommand(cmd: CustomCommand, argsText: string): string {
  const args = argsText.trim();
  const tokens = args.length > 0 ? args.split(/\s+/) : [];
  let usedPlaceholder = false;
  let body = cmd.body.replace(/\$ARGUMENTS\b|\{\{\s*args\s*\}\}/g, () => {
    usedPlaceholder = true;
    return args;
  });
  body = body.replace(/\$([1-9])\b/g, (_m, digit: string) => {
    usedPlaceholder = true;
    return tokens[Number(digit) - 1] ?? "";
  });
  if (!usedPlaceholder && args.length > 0) body = `${body}\n\n${args}`;
  return body.trim();
}

/** Parse `/<name> <args>` and return the expanded prompt when it matches a custom command. */
export function resolveCustomCommandInput(input: string, commands: readonly CustomCommand[]): { name: string; prompt: string } | null {
  const m = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const cmd = commands.find((c) => c.name === name);
  if (!cmd) return null;
  return { name: cmd.name, prompt: expandCustomCommand(cmd, m[2] ?? "") };
}
