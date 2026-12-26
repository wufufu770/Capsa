#!/usr/bin/env node
// Generates packages/interactive/src/builtin-skills.generated.ts from builtin-skills/.
// Validates frontmatter, name, description (<= 200 chars), triggers, file sizes (<= 256 KiB),
// symlinks, and reference filenames. Exits non-zero on any violation.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

const ROOT = resolve(import.meta.dirname, "..");
const SRC_DIR = resolve(ROOT, "builtin-skills");
const OUT_FILE = resolve(ROOT, "packages/interactive/src/builtin-skills.generated.ts");

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REF_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_FILE_BYTES = 256 * 1024;

function sha256Hex(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function validateSkillMarkdown(content, dirName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) throw new Error(`builtin skill '${dirName}': missing YAML frontmatter`);
  let front;
  try {
    front = parseYaml(match[1]) ?? {};
  } catch (err) {
    throw new Error(`builtin skill '${dirName}': invalid frontmatter YAML (${err.message})`);
  }
  const name = typeof front.name === "string" && front.name.trim() ? front.name.trim() : dirName;
  if (!NAME_RE.test(name)) throw new Error(`builtin skill '${dirName}': invalid skill name '${name}'`);
  if (name !== dirName) throw new Error(`builtin skill '${dirName}': frontmatter name '${name}' does not match directory name`);
  const description = typeof front.description === "string" ? front.description.trim() : "";
  if (!description || description.length > 200) {
    throw new Error(`builtin skill '${name}': description is required and must be <= 200 characters (got ${description.length})`);
  }
  let triggers = [];
  if (Array.isArray(front.triggers)) triggers = front.triggers.map(String).filter((t) => t.length > 0);
  else if (typeof front.triggers === "string") triggers = front.triggers.split(",").map((t) => t.trim()).filter(Boolean);
  if (triggers.some((t) => t.length > 200)) {
    throw new Error(`builtin skill '${name}': a trigger exceeds 200 characters`);
  }
  const meta = typeof front.metadata === "object" && front.metadata !== null ? front.metadata : {};
  const version = typeof meta.version === "string" && meta.version.trim()
    ? meta.version.trim()
    : typeof front.version === "string" && front.version.trim()
      ? front.version.trim()
      : "1.0.0";
  return { name, description, triggers, version };
}

export function generateBuiltinSkills({ srcDir = SRC_DIR, outFile = OUT_FILE } = {}) {
  if (!existsSync(srcDir)) {
    throw new Error(`builtin-skills directory not found at ${srcDir}`);
  }
  const entries = readdirSync(srcDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const assets = [];
  for (const entry of entries) {
    const dir = join(srcDir, entry.name);
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink()) throw new Error(`builtin skill '${entry.name}': symlink directory not allowed`);
    const skillFile = join(dir, "SKILL.md");
    if (!existsSync(skillFile)) throw new Error(`builtin skill '${entry.name}': missing SKILL.md`);
    const st = lstatSync(skillFile);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`builtin skill '${entry.name}': SKILL.md must be a regular file`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`builtin skill '${entry.name}': SKILL.md exceeds ${MAX_FILE_BYTES} bytes`);

    const content = readFileSync(skillFile, "utf8");
    const parsed = validateSkillMarkdown(content, entry.name);

    const references = [];
    const refsDir = join(dir, "references");
    if (existsSync(refsDir)) {
      const refsStat = lstatSync(refsDir);
      if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) {
        throw new Error(`builtin skill '${entry.name}': references must be a regular directory`);
      }
      const refEntries = readdirSync(refsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const refEntry of refEntries) {
        if (!REF_NAME_RE.test(refEntry.name) || refEntry.name.includes("..")) {
          throw new Error(`builtin skill '${entry.name}': invalid reference filename '${refEntry.name}'`);
        }
        const refFile = join(refsDir, refEntry.name);
        const refStat = lstatSync(refFile);
        if (refStat.isSymbolicLink() || !refStat.isFile()) {
          throw new Error(`builtin skill '${entry.name}': reference '${refEntry.name}' must be a regular file`);
        }
        if (refStat.size > MAX_FILE_BYTES) {
          throw new Error(`builtin skill '${entry.name}': reference '${refEntry.name}' exceeds ${MAX_FILE_BYTES} bytes`);
        }
        const refContent = readFileSync(refFile, "utf8");
        references.push({
          name: refEntry.name,
          path: `builtin://${parsed.name}/references/${refEntry.name}`,
          content: refContent,
          sha256: sha256Hex(refContent),
          byteSize: Buffer.byteLength(refContent, "utf8"),
        });
      }
    }

    assets.push({
      name: parsed.name,
      version: parsed.version,
      path: `builtin://${parsed.name}/SKILL.md`,
      content,
      sha256: sha256Hex(content),
      byteSize: Buffer.byteLength(content, "utf8"),
      references,
    });
  }

  const output = [
    "// AUTO-GENERATED by scripts/gen-builtin-skills.mjs — DO NOT EDIT MANUALLY.",
    "export interface BuiltinSkillReferenceAsset {",
    "  readonly name: string;",
    "  readonly path: string;",
    "  readonly content: string;",
    "  readonly sha256: string;",
    "  readonly byteSize: number;",
    "}",
    "",
    "export interface BuiltinSkillAsset {",
    "  readonly name: string;",
    "  readonly version: string;",
    "  readonly path: string;",
    "  readonly content: string;",
    "  readonly sha256: string;",
    "  readonly byteSize: number;",
    "  readonly references: readonly BuiltinSkillReferenceAsset[];",
    "}",
    "",
    `export const BUILTIN_SKILLS: readonly BuiltinSkillAsset[] = ${JSON.stringify(assets, null, 2)};`,
    "",
  ].join("\n");

  writeFileSync(outFile, output, "utf8");
  return assets;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const assets = generateBuiltinSkills();
  console.log(`generated ${assets.length} builtin skills: ${assets.map((a) => `${a.name}@${a.version} (${a.references.length} refs)`).join(", ")}`);
}
