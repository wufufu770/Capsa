import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CapsaError } from "@capsa/shared-types";

export class SkillTrustError extends CapsaError {
  constructor(message: string) {
    super("SKILL_TRUST", message);
  }
}

export interface SkillIndexEntry {
  readonly name: string;
  readonly description: string;
  readonly triggers: readonly string[];
}

export interface SkillBody {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly trustClass: "L2" | "L3";
}

export interface SkillCatalog {
  readonly index: readonly SkillIndexEntry[];
  readonly ignoredWorkspace: readonly string[];
}

const WORKSPACE_SKILL_DIRS = ["skills", ".capsa/skills"] as const;

export function indexUserSkills(input: {
  readonly configDir: string;
  readonly workspaceRoot: string;
}): SkillCatalog {
  const ignoredWorkspace: string[] = [];
  for (const relative of WORKSPACE_SKILL_DIRS) {
    const candidate = join(input.workspaceRoot, relative);
    if (existsSync(candidate)) ignoredWorkspace.push(candidate);
  }
  const root = join(input.configDir, "skills");
  if (!existsSync(root)) return { index: [], ignoredWorkspace };
  const index: SkillIndexEntry[] = [];
  for (const name of readdirSync(root).sort()) {
    const file = join(root, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const parsed = parseSkill(readFileSync(file, "utf8"), name);
    index.push({
      name: parsed.name,
      description: parsed.description.slice(0, 200),
      triggers: parsed.triggers,
    });
  }
  return { index, ignoredWorkspace };
}

export function skillIndexPrompt(index: readonly SkillIndexEntry[]): string {
  if (index.length === 0) return "";
  const lines = index.map((entry) => `- ${entry.name}: ${entry.description}`);
  return ["Available skills (index only; load a skill to read the body):", ...lines].join("\n");
}

export function loadUserSkill(configDir: string, name: string): SkillBody {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new SkillTrustError(`Skill name ${name} is not allowed.`);
  }
  const file = join(configDir, "skills", name, "SKILL.md");
  if (!existsSync(file))
    throw new SkillTrustError(`Skill ${name} is not in the user skill directory.`);
  const parsed = parseSkill(readFileSync(file, "utf8"), name);
  return {
    name: parsed.name,
    description: parsed.description,
    body: parsed.body,
    trustClass: "L2",
  };
}

export function skillPrefixHash(systemPrompt: string, toolNames: readonly string[]): string {
  return createHash("sha256")
    .update(`${systemPrompt}\n${toolNames.join(",")}`)
    .digest("hex");
}

function parseSkill(
  text: string,
  fallbackName: string,
): { name: string; description: string; triggers: string[]; body: string } {
  if (!text.startsWith("---\n")) {
    return { name: fallbackName, description: fallbackName, triggers: [], body: text };
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) {
    return { name: fallbackName, description: fallbackName, triggers: [], body: text };
  }
  const front = text.slice(4, end);
  const body = text.slice(end + 5);
  let name = fallbackName;
  let description = fallbackName;
  const triggers: string[] = [];
  for (const line of front.split("\n")) {
    const match = /^(name|description|triggers):\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = (match[2] ?? "").replace(/^["']|["']$/g, "");
    if (key === "name" && value.length > 0) name = value;
    if (key === "description") description = value.slice(0, 200);
    if (key === "triggers") {
      triggers.push(
        ...value
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      );
    }
  }
  return { name, description, triggers, body };
}
