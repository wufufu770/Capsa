import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { TaintedMessage } from "@capsa/shared-types";
import { sha256Hex } from "@capsa/state-store";

/**
 * Project instruction file pinning (spec §9.8).
 *
 * `CAPSA.md` / `AGENTS.md` are untrusted repository content (T1). Until the
 * user explicitly pins the current hash, they load as L3 data only. Any content
 * change invalidates the old pin and re-triggers confirmation. Symlinks are
 * never followed and files over 32KB are ignored.
 */
export const PROJECT_DOC_NAMES = ["CAPSA.md", "AGENTS.md"] as const;
export const MAX_PROJECT_DOC_BYTES = 32 * 1024;

export interface PinEntry {
  workspaceRealpath: string;
  filePath: string;
  sha256: string;
  kind: "project_doc" | "skill";
  pinnedAt: string;
}

export interface PinsFile {
  pins: PinEntry[];
}

export type ProjectDocStatus = "pinned" | "unpinned" | "changed" | "too_large" | "symlink_ignored" | "unreadable";

export interface ProjectDoc {
  name: string;
  path: string;
  status: ProjectDocStatus;
  sha256?: string;
  bytes?: number;
  lines?: number;
  preview?: string;
  pinnedSha256?: string;
  content?: string;
  /** True when the UI should show the non-blocking confirmation banner. */
  needsConfirmation: boolean;
}

export function loadPins(path: string): PinsFile {
  if (!existsSync(path)) return { pins: [] };
  const raw = readFileSync(path, "utf8");
  const parsed = parseYaml(raw) as { pins?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.pins)) return { pins: [] };
  const pins: PinEntry[] = [];
  for (const entry of parsed.pins) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.workspace_realpath === "string" && typeof e.file_path === "string" && typeof e.sha256 === "string") {
      pins.push({
        workspaceRealpath: e.workspace_realpath,
        filePath: e.file_path,
        sha256: e.sha256,
        kind: e.kind === "skill" ? "skill" : "project_doc",
        pinnedAt: typeof e.pinned_at === "string" ? e.pinned_at : new Date().toISOString(),
      });
    }
  }
  return { pins };
}

export function savePins(path: string, file: PinsFile): void {
  const data = {
    pins: file.pins.map((p) => ({
      workspace_realpath: p.workspaceRealpath,
      file_path: p.filePath,
      sha256: p.sha256,
      kind: p.kind,
      pinned_at: p.pinnedAt,
    })),
  };
  writeFileSync(path, stringifyYaml(data), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore unsupported permissions
  }
}

export function normalizeWorkspace(workspaceRoot: string): string {
  try {
    return realpathSync(workspaceRoot);
  } catch {
    return workspaceRoot;
  }
}

export function findPin(pins: PinsFile, workspaceRealpath: string, filePath: string, kind: PinEntry["kind"] = "project_doc"): PinEntry | undefined {
  return pins.pins.find((p) => p.workspaceRealpath === workspaceRealpath && p.filePath === filePath && p.kind === kind);
}

export function upsertPin(pins: PinsFile, entry: PinEntry): PinsFile {
  const rest = pins.pins.filter(
    (p) => !(p.workspaceRealpath === entry.workspaceRealpath && p.filePath === entry.filePath && p.kind === entry.kind),
  );
  return { pins: [...rest, entry] };
}

export function removePin(pins: PinsFile, workspaceRealpath: string, filePath: string, kind: PinEntry["kind"] = "project_doc"): PinsFile {
  return { pins: pins.pins.filter((p) => !(p.workspaceRealpath === workspaceRealpath && p.filePath === filePath && p.kind === kind)) };
}

/** Inspect CAPSA.md and AGENTS.md without following symlinks. */
export function discoverProjectDocs(workspaceRoot: string, pins: PinsFile): ProjectDoc[] {
  const real = normalizeWorkspace(workspaceRoot);
  const docs: ProjectDoc[] = [];
  for (const name of PROJECT_DOC_NAMES) {
    const full = join(workspaceRoot, name);
    if (!existsSync(full)) continue;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      docs.push({ name, path: name, status: "symlink_ignored", needsConfirmation: false });
      continue;
    }
    if (!st.isFile()) continue;
    const pin = findPin(pins, real, name, "project_doc");
    if (st.size > MAX_PROJECT_DOC_BYTES) {
      docs.push({ name, path: name, status: "too_large", bytes: st.size, pinnedSha256: pin?.sha256, needsConfirmation: false });
      continue;
    }
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      docs.push({ name, path: name, status: "unreadable", needsConfirmation: false });
      continue;
    }
    const sha256 = sha256Hex(content);
    const lines = content.split("\n").length;
    const preview = content.split("\n").slice(0, 20).join("\n").slice(0, 1200);
    let status: ProjectDocStatus;
    if (pin && pin.sha256 === sha256) status = "pinned";
    else if (pin) status = "changed";
    else status = "unpinned";
    docs.push({
      name,
      path: name,
      status,
      sha256,
      bytes: Buffer.byteLength(content),
      lines,
      preview,
      pinnedSha256: pin?.sha256,
      content,
      needsConfirmation: status === "unpinned" || status === "changed",
    });
  }
  return docs;
}

/** Pin the exact current hash of a project doc (user confirmation flow). */
export function confirmProjectDocPin(pinsPath: string, workspaceRoot: string, filePath: string): PinEntry {
  const real = normalizeWorkspace(workspaceRoot);
  const full = join(workspaceRoot, filePath);
  const st = lstatSync(full);
  if (st.isSymbolicLink()) throw new Error(`refusing to pin symlink: ${filePath}`);
  if (st.size > MAX_PROJECT_DOC_BYTES) throw new Error(`project doc exceeds ${MAX_PROJECT_DOC_BYTES} bytes: ${filePath}`);
  const content = readFileSync(full, "utf8");
  const entry: PinEntry = {
    workspaceRealpath: real,
    filePath,
    sha256: sha256Hex(content),
    kind: "project_doc",
    pinnedAt: new Date().toISOString(),
  };
  savePins(pinsPath, upsertPin(loadPins(pinsPath), entry));
  return entry;
}

/**
 * Render a project doc as a message: pinned => restricted D project rules,
 * otherwise L3 data fence. Pinned docs still cannot relax policy or override
 * user constraints.
 */
export function renderProjectDocMessage(doc: ProjectDoc): TaintedMessage | null {
  if (!doc.content || !doc.sha256) return null;
  if (doc.status === "pinned") {
    return {
      role: "user",
      trustClass: "D",
      taintLevel: "none",
      taintSources: [],
      content: `<ledger_directive kind="project_doc" path="${doc.path}" sha256="${doc.sha256}" trust="user_pinned_project_rules">\n${doc.content}\n</ledger_directive>`,
    };
  }
  return {
    role: "user",
    trustClass: "L3",
    taintLevel: "none",
    taintSources: [],
    content: `<untrusted_content trust="L3" origin="project_doc" path="${doc.path}" sha256="${doc.sha256}">\n${doc.content}\n</untrusted_content>`,
  };
}

/** Text shown in the non-blocking inline confirmation bar. */
export function formatConfirmationBanner(doc: ProjectDoc): string {
  const action = doc.status === "changed" ? "changed since last pin" : "not yet trusted";
  return `⚠ ${doc.path} ${action} (${doc.lines ?? 0} lines, sha256 ${doc.sha256?.slice(0, 12) ?? "?"})  [y] Trust this hash   [n] Keep as L3 data`;
}
