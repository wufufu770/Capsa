import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { sha256Hex } from "@capsa/state-store";
import { findPin, loadPins, normalizeWorkspace, upsertPin, savePins, type PinEntry, type PinsFile } from "./pins.ts";
import { BUILTIN_SKILLS, type BuiltinSkillAsset, type BuiltinSkillReferenceAsset } from "./builtin-skills.generated.ts";
export { BUILTIN_SKILLS, type BuiltinSkillAsset, type BuiltinSkillReferenceAsset };

/**
 * Skills: two-stage lazy loading (spec §9.9).
 *
 * Stage 1 (startup): only `name + description` enter the system prompt as a
 *   tiny index (~25 tokens each). The system prompt / tool prefix never changes.
 * Stage 2 (on demand): the body (or a specific reference file) is injected as
 *   a tool result only when the user runs `/skill <name> [ref]` or the model
 *   calls `load_skill(name, ref?)`.
 *
 * Precedence: user > workspace (pinned) > builtin.
 * User-authoritative location: `~/.config/capsa/skills/<name>/SKILL.md`.
 * Workspace skills are untrusted until their file hash is pinned in pins.yaml.
 */
export type SkillSource = "builtin" | "user" | "workspace";
export type SkillTrustClass = "builtin" | "L3";

export interface SkillReferenceMeta {
  name: string;
  byteSize: number;
}

export interface SkillMeta {
  name: string;
  description: string;
  triggers: string[];
  source: SkillSource;
  path: string;
  sha256: string;
  enabled: boolean;
  version?: string;
  shadowed?: boolean;
  disabled?: boolean;
  error?: string;
  references: SkillReferenceMeta[];
}

export interface Skill extends SkillMeta {
  body: string;
  /** Internal map of reference filename -> { content?, filePath?, sha256?, byteSize } */
  referenceStore?: Map<string, { content?: string; filePath?: string; sha256?: string; byteSize: number }>;
}

export interface LoadedSkillView {
  content: string;
  trustClass: SkillTrustClass;
  skill: string;
  source: SkillSource;
  ref?: string;
}

export class SkillError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "SkillError";
    this.code = code;
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REF_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_SKILL_BYTES = 256 * 1024;

export function formatSkillSource(meta: Pick<SkillMeta, "source" | "enabled" | "shadowed" | "disabled">): string {
  if (meta.source === "workspace" && !meta.enabled && !meta.shadowed && !meta.disabled) {
    return "workspace(unpinned)";
  }
  return meta.source;
}

export function parseSkillFile(
  content: string,
  fallbackName: string,
): { name: string; description: string; triggers: string[]; version?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) throw new SkillError("invalid_skill", `${fallbackName}: missing YAML frontmatter`);
  let front: Record<string, unknown>;
  try {
    front = (parseYaml(match[1]!) ?? {}) as Record<string, unknown>;
  } catch (err) {
    throw new SkillError("invalid_skill", `${fallbackName}: invalid frontmatter YAML (${err instanceof Error ? err.message : String(err)})`);
  }
  const name = typeof front.name === "string" && front.name.trim() ? front.name.trim() : fallbackName;
  if (!NAME_RE.test(name)) throw new SkillError("invalid_skill", `${fallbackName}: invalid skill name '${name}'`);
  const description = typeof front.description === "string" ? front.description.trim() : "";
  if (!description || description.length > 200) {
    throw new SkillError("invalid_skill", `${name}: description is required and must be <= 200 characters`);
  }
  let triggers: string[] = [];
  if (Array.isArray(front.triggers)) triggers = front.triggers.map(String).filter((t) => t.length > 0);
  else if (typeof front.triggers === "string") triggers = front.triggers.split(",").map((t) => t.trim()).filter(Boolean);
  if (triggers.some((t) => t.length > 200)) throw new SkillError("invalid_skill", `${name}: a trigger exceeds 200 characters`);
  const metaObj = typeof front.metadata === "object" && front.metadata !== null ? (front.metadata as Record<string, unknown>) : undefined;
  const version =
    typeof metaObj?.version === "string" && metaObj.version.trim()
      ? metaObj.version.trim()
      : typeof front.version === "string" && front.version.trim()
        ? front.version.trim()
        : undefined;
  return { name, description, triggers, ...(version ? { version } : {}), body: match[2]!.trim() };
}

export interface SkillsConfig {
  disabled: string[];
  warnings: string[];
}

/**
 * Load user skills configuration (`skills.disabled`) from `~/.config/capsa/skills.yaml`
 * (or `config.yaml` / `ui.yaml` if present).
 */
export function loadSkillsConfig(configDir: string): SkillsConfig {
  const disabled = new Set<string>();
  const warnings: string[] = [];
  const candidates = [join(configDir, "skills.yaml"), join(configDir, "config.yaml"), join(configDir, "ui.yaml")];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseYaml(readFileSync(file, "utf8")) as Record<string, unknown> | null | undefined;
      if (!parsed || typeof parsed !== "object") continue;
      const skillsSection = (parsed.skills && typeof parsed.skills === "object" ? parsed.skills : undefined) as
        | Record<string, unknown>
        | undefined;
      const rawDisabled = skillsSection?.disabled ?? (file.endsWith("skills.yaml") ? parsed.disabled : undefined);
      if (Array.isArray(rawDisabled)) {
        for (const item of rawDisabled) {
          if (typeof item === "string" && item.trim()) disabled.add(item.trim());
        }
      }
    } catch (err) {
      if (file.endsWith("skills.yaml")) {
        warnings.push(`skills.yaml: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { disabled: [...disabled], warnings };
}

function scanDiskReferences(skillDir: string): {
  metas: SkillReferenceMeta[];
  store: Map<string, { filePath: string; byteSize: number }>;
} {
  const metas: SkillReferenceMeta[] = [];
  const store = new Map<string, { filePath: string; byteSize: number }>();
  const refsDir = join(skillDir, "references");
  if (!existsSync(refsDir)) return { metas, store };
  try {
    const dirStat = lstatSync(refsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { metas, store };
    const refsDirReal = realpathSync(refsDir);
    const entries = readdirSync(refsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!REF_NAME_RE.test(entry.name) || entry.name.includes("..")) continue;
      const full = join(refsDir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SKILL_BYTES) continue;
      const real = realpathSync(full);
      if (!real.startsWith(`${refsDirReal}/`)) continue;
      metas.push({ name: entry.name, byteSize: st.size });
      store.set(entry.name, { filePath: real, byteSize: st.size });
    }
  } catch {
    // Ignore unreadable references directory.
  }
  return { metas, store };
}

interface DiskScanEntry {
  ok: true;
  meta: SkillMeta;
  body: string;
  refStore: Map<string, { filePath: string; byteSize: number }>;
}

interface DiskScanFailure {
  ok: false;
  dirName: string;
  path: string;
  error: string;
}

function scanDir(
  root: string,
  source: "user" | "workspace",
  pins: PinsFile,
  workspaceRealpath: string,
): (DiskScanEntry | DiskScanFailure)[] {
  if (!existsSync(root)) return [];
  const out: (DiskScanEntry | DiskScanFailure)[] = [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const file = join(dir, "SKILL.md");
    if (!existsSync(file)) continue;
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink()) throw new SkillError("skill_symlink", `${entry.name}: symlinked SKILL.md is not allowed`);
      if (!st.isFile()) throw new SkillError("invalid_skill", `${entry.name}: SKILL.md is not a regular file`);
      if (st.size > MAX_SKILL_BYTES) throw new SkillError("invalid_skill", `${entry.name}: SKILL.md exceeds ${MAX_SKILL_BYTES} bytes`);
      const content = readFileSync(file, "utf8");
      const parsed = parseSkillFile(content, entry.name);
      const sha256 = sha256Hex(content);
      let enabled = source === "user";
      if (source === "workspace") {
        const pin = findPin(pins, workspaceRealpath, `skills/${entry.name}/SKILL.md`, "skill");
        enabled = !!pin && pin.sha256 === sha256;
      }
      const refs = scanDiskReferences(dir);
      out.push({
        ok: true,
        meta: {
          name: parsed.name,
          description: parsed.description,
          triggers: parsed.triggers,
          source,
          path: file,
          sha256,
          enabled,
          ...(parsed.version ? { version: parsed.version } : {}),
          references: refs.metas,
        },
        body: parsed.body,
        refStore: refs.store,
      });
    } catch (err) {
      out.push({
        ok: false,
        dirName: entry.name,
        path: file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

export function verifyBuiltinSkillAsset(asset: BuiltinSkillAsset): void {
  if (sha256Hex(asset.content) !== asset.sha256) {
    throw new SkillError("invalid_builtin_skill", `builtin skill '${asset.name}' failed sha256 integrity check`);
  }
  for (const ref of asset.references) {
    if (!REF_NAME_RE.test(ref.name) || ref.name.includes("..")) {
      throw new SkillError("invalid_builtin_skill", `builtin skill '${asset.name}' has invalid reference name '${ref.name}'`);
    }
    if (sha256Hex(ref.content) !== ref.sha256) {
      throw new SkillError("invalid_builtin_skill", `builtin skill '${asset.name}' reference '${ref.name}' failed sha256 integrity check`);
    }
  }
}

function escapeSkillCloseTag(content: string): string {
  return content.replace(/<\/(skill)\s*>/gi, "&lt;/$1&gt;");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export interface SkillCatalogOptions {
  workspaceRoot?: string;
  pins?: PinsFile;
  /** Override disabled skill names (merged with skills.yaml/config.yaml). */
  disabled?: readonly string[];
  /** Override builtin assets (primarily for integrity/tamper testing). */
  builtinAssets?: readonly BuiltinSkillAsset[];
}

export class SkillCatalog {
  private readonly skills = new Map<string, Skill>();
  private readonly metas = new Map<string, SkillMeta>();
  private readonly shadowedBuiltins = new Map<string, SkillMeta>();
  readonly warnings: string[] = [];

  private constructor() {}

  static load(configDir: string, opts: SkillCatalogOptions = {}): SkillCatalog {
    const catalog = new SkillCatalog();
    const pins = opts.pins ?? loadPins(join(configDir, "pins.yaml"));
    const cfg = loadSkillsConfig(configDir);
    catalog.warnings.push(...cfg.warnings);
    const disabledSet = new Set<string>([...cfg.disabled, ...(opts.disabled ?? [])]);

    const builtinAssets = opts.builtinAssets ?? BUILTIN_SKILLS;
    // 1. Load builtin skills first (lowest precedence). Integrity is strictly verified.
    for (const asset of builtinAssets) {
      verifyBuiltinSkillAsset(asset);
      const parsed = parseSkillFile(asset.content, asset.name);
      const isDisabled = disabledSet.has(parsed.name);
      const refMetas: SkillReferenceMeta[] = asset.references.map((r) => ({ name: r.name, byteSize: r.byteSize }));
      const refStore = new Map<string, { content?: string; filePath?: string; sha256?: string; byteSize: number }>();
      for (const r of asset.references) {
        refStore.set(r.name, { content: r.content, sha256: r.sha256, byteSize: r.byteSize });
      }
      const meta: SkillMeta = {
        name: parsed.name,
        description: parsed.description,
        triggers: parsed.triggers,
        source: "builtin",
        path: asset.path,
        sha256: asset.sha256,
        enabled: !isDisabled,
        version: asset.version || parsed.version,
        ...(isDisabled ? { disabled: true } : {}),
        references: refMetas,
      };
      catalog.metas.set(meta.name, meta);
      if (meta.enabled) {
        catalog.skills.set(meta.name, { ...meta, body: parsed.body, referenceStore: refStore });
      }
    }

    // 2. Load workspace skills (pinned workspace skill overrides builtin; unpinned never overrides builtin).
    const wsRoot = opts.workspaceRoot ? join(opts.workspaceRoot, ".capsa", "skills") : undefined;
    const real = opts.workspaceRoot ? normalizeWorkspace(opts.workspaceRoot) : "";
    if (wsRoot && existsSync(wsRoot)) {
      for (const item of scanDir(wsRoot, "workspace", pins, real)) {
        if (!item.ok) {
          catalog.warnings.push(`workspace skill '${item.dirName}' skipped: ${item.error}`);
          continue;
        }
        const existing = catalog.metas.get(item.meta.name);
        if (existing && existing.source === "builtin") {
          if (!item.meta.enabled) {
            // Unpinned workspace skill cannot override a builtin skill.
            continue;
          }
          catalog.shadowedBuiltins.set(existing.name, { ...existing, enabled: false, shadowed: true });
        }
        catalog.metas.set(item.meta.name, item.meta);
        if (item.meta.enabled) {
          catalog.skills.set(item.meta.name, { ...item.meta, body: item.body, referenceStore: item.refStore });
        } else {
          catalog.skills.delete(item.meta.name);
        }
      }
    }

    // 3. Load user skills (highest precedence).
    // A broken user skill of the same name MUST NOT silently fall back to builtin.
    const userRoot = join(configDir, "skills");
    for (const item of scanDir(userRoot, "user", pins, real)) {
      if (!item.ok) {
        catalog.warnings.push(`user skill '${item.dirName}' invalid: ${item.error}`);
        const existing = catalog.metas.get(item.dirName);
        if (existing && existing.source === "builtin") {
          catalog.shadowedBuiltins.set(existing.name, { ...existing, enabled: false, shadowed: true });
        }
        catalog.skills.delete(item.dirName);
        catalog.metas.set(item.dirName, {
          name: item.dirName,
          description: "",
          triggers: [],
          source: "user",
          path: item.path,
          sha256: "",
          enabled: false,
          error: item.error,
          references: [],
        });
        continue;
      }
      const existing = catalog.metas.get(item.meta.name);
      if (existing && existing.source === "builtin") {
        catalog.shadowedBuiltins.set(existing.name, { ...existing, enabled: false, shadowed: true });
      }
      catalog.metas.set(item.meta.name, item.meta);
      if (item.meta.enabled) {
        catalog.skills.set(item.meta.name, { ...item.meta, body: item.body, referenceStore: item.refStore });
      } else {
        catalog.skills.delete(item.meta.name);
      }
    }

    return catalog;
  }

  /** Stage 1: tiny system-prompt index (name + description only). */
  indexSection(): string {
    const entries = [...this.metas.values()].filter((m) => m.enabled);
    if (entries.length === 0) return "";
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return [
      "<skills_index>",
      ...entries.map((s) => `- ${s.name}: ${s.description}`),
      "</skills_index>",
      "Call load_skill(name) to load a skill body when needed, or load_skill(name, ref) to read a listed reference file on demand.",
    ].join("\n");
  }

  /** All discovered skills, including shadowed builtins (marked shadowed=true, enabled=false). */
  list(): SkillMeta[] {
    const all: SkillMeta[] = [...this.metas.values(), ...this.shadowedBuiltins.values()];
    return all.sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      return (a.shadowed ? 1 : 0) - (b.shadowed ? 1 : 0);
    });
  }

  has(name: string): boolean {
    return this.skills.has(name);
  }

  /** Stage 2: load body on demand. Never mutates the system prompt or tool list. */
  load(name: string): Skill {
    const skill = this.skills.get(name);
    if (skill) return skill;
    const meta = this.metas.get(name);
    if (meta?.error) {
      throw new SkillError("invalid_skill", `user skill '${name}' failed to load: ${meta.error}`);
    }
    if (meta?.disabled) {
      throw new SkillError("skill_disabled", `skill '${name}' is disabled in configuration`);
    }
    if (meta && !meta.enabled) {
      throw new SkillError("skill_untrusted", `workspace skill '${name}' must be pinned before use`);
    }
    throw new SkillError("skill_not_found", `unknown skill: ${name}`);
  }

  /** Load a single reference file for a skill on demand, rejecting traversal/symlinks/unknown refs. */
  loadReference(name: string, ref: string): { skill: Skill; refName: string; content: string } {
    const skill = this.load(name);
    if (
      !ref ||
      isAbsolute(ref) ||
      ref.includes("/") ||
      ref.includes("\\") ||
      ref.includes("..") ||
      !REF_NAME_RE.test(ref)
    ) {
      throw new SkillError("invalid_skill_ref", `invalid reference name '${ref}' for skill '${name}'`);
    }
    const entry = skill.referenceStore?.get(ref);
    if (!entry) {
      const available = skill.references.map((r) => r.name).join(", ") || "none";
      throw new SkillError("skill_ref_not_found", `reference '${ref}' not found in skill '${name}' (available: ${available})`);
    }
    if (entry.content !== undefined) {
      if (entry.sha256 && sha256Hex(entry.content) !== entry.sha256) {
        throw new SkillError("invalid_builtin_skill", `builtin skill '${name}' reference '${ref}' failed sha256 check`);
      }
      return { skill, refName: ref, content: entry.content };
    }
    if (entry.filePath) {
      const st = lstatSync(entry.filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new SkillError("invalid_skill_ref", `reference '${ref}' must be a regular non-symlink file`);
      }
      const expectedDir = realpathSync(resolve(skill.path, "..", "references"));
      const actualReal = realpathSync(entry.filePath);
      if (!actualReal.startsWith(`${expectedDir}/`)) {
        throw new SkillError("invalid_skill_ref", `reference '${ref}' escapes skill references directory`);
      }
      return { skill, refName: ref, content: readFileSync(actualReal, "utf8") };
    }
    throw new SkillError("skill_ref_not_found", `reference '${ref}' has no readable backing store`);
  }

  /**
   * Render a loaded skill (or one of its references) as a tagged tool-result message.
   * Builtin skills carry trust="builtin" (methodology guidance, below L0/D);
   * user and workspace skills carry trust="L3".
   */
  renderLoaded(name: string, ref?: string): LoadedSkillView {
    if (ref !== undefined) {
      const { skill, refName, content } = this.loadReference(name, ref);
      const trustClass: SkillTrustClass = skill.source === "builtin" ? "builtin" : "L3";
      const verAttr = skill.version ? ` version="${escapeAttr(skill.version)}"` : "";
      const safe = escapeSkillCloseTag(content);
      return {
        skill: skill.name,
        source: skill.source,
        trustClass,
        ref: refName,
        content: `<skill name="${escapeAttr(skill.name)}" ref="${escapeAttr(refName)}" source="${skill.source}" trust="${trustClass}"${verAttr}>\n${safe}\n</skill>`,
      };
    }

    const skill = this.load(name);
    const trustClass: SkillTrustClass = skill.source === "builtin" ? "builtin" : "L3";
    const verAttr = skill.version ? ` version="${escapeAttr(skill.version)}"` : "";
    let body = skill.body;
    if (skill.references.length > 0) {
      const refLines = skill.references.map((r) => `- ${r.name} (${r.byteSize} bytes)`).join("\n");
      body += `\n\n<references>\n${refLines}\nCall load_skill(${JSON.stringify(skill.name)}, "<filename>") to read a reference on demand.\n</references>`;
    }
    const safe = escapeSkillCloseTag(body);
    return {
      skill: skill.name,
      source: skill.source,
      trustClass,
      content: `<skill name="${escapeAttr(skill.name)}" source="${skill.source}" trust="${trustClass}"${verAttr} description="${escapeAttr(skill.description)}">\n${safe}\n</skill>`,
    };
  }
}

/** Pin a workspace skill after user review. */
export function pinWorkspaceSkill(pinsPath: string, workspaceRoot: string, skillName: string): PinEntry {
  const file = join(workspaceRoot, ".capsa", "skills", skillName, "SKILL.md");
  if (!existsSync(file)) throw new SkillError("skill_not_found", `no SKILL.md at ${file}`);
  const st = lstatSync(file);
  if (st.isSymbolicLink()) throw new SkillError("skill_symlink", "refusing to pin a symlinked skill");
  const content = readFileSync(file, "utf8");
  parseSkillFile(content, skillName);
  const entry: PinEntry = {
    workspaceRealpath: normalizeWorkspace(workspaceRoot),
    filePath: `skills/${skillName}/SKILL.md`,
    sha256: sha256Hex(content),
    kind: "skill",
    pinnedAt: new Date().toISOString(),
  };
  savePins(pinsPath, upsertPin(loadPins(pinsPath), entry));
  return entry;
}
