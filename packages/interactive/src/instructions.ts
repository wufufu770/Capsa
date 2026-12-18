import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { redactPreservingLines } from "@capsa/gateway";
import { projectGuidancePreamble, type TrustClass } from "@capsa/shared-types";
import { type CasStore, insertArtifact, type StateStore } from "@capsa/state-store";
import { parse, stringify } from "yaml";

export const PROJECT_DOC_MAX_BYTES = 32 * 1024;

const FILE_NAMES = ["CAPSA.md", "AGENTS.md"] as const;

export interface InstructionPin {
  readonly workspaceRealpath: string;
  readonly filePath: string;
  readonly sha256: string;
}

export interface DiscoveredInstruction {
  readonly absolutePath: string;
  readonly relativePath: "CAPSA.md" | "AGENTS.md";
  readonly sha256: string;
  readonly bytes: number;
  readonly lineCount: number;
  readonly preview: string;
  readonly text: string;
}

export type InstructionDiscovery =
  | { readonly status: "absent" }
  | { readonly status: "too_large"; readonly relativePath: string; readonly bytes: number }
  | { readonly status: "found"; readonly file: DiscoveredInstruction };

export interface InstructionResolution {
  readonly status: "absent" | "too_large" | "ready";
  readonly trustClass: TrustClass;
  readonly origin: "project_doc";
  readonly pinned: boolean;
  readonly stale: boolean;
  readonly needsConfirm: boolean;
  readonly file?: DiscoveredInstruction;
  readonly confirmBar: string;
  readonly bytes?: number;
}

export function discoverProjectInstruction(workspaceRoot: string): InstructionDiscovery {
  for (const name of FILE_NAMES) {
    const absolutePath = join(workspaceRoot, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(absolutePath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.size > PROJECT_DOC_MAX_BYTES) {
      return { status: "too_large", relativePath: name, bytes: stat.size };
    }
    const bytes = readFileSync(absolutePath);
    const text = bytes.toString("utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const lineCount = text.length === 0 ? 0 : text.split("\n").length;
    return {
      status: "found",
      file: {
        absolutePath,
        relativePath: name,
        sha256,
        bytes: bytes.byteLength,
        lineCount,
        preview: text.slice(0, 400).replace(/\s+/g, " ").trim(),
        text,
      },
    };
  }
  return { status: "absent" };
}

export function instructionConfirmBar(file: DiscoveredInstruction): string {
  return [
    `Project instructions · ${file.absolutePath}`,
    `${file.lineCount} lines · sha256 ${file.sha256}`,
    file.preview,
    "[y] Trust this hash   [n] Keep as L3 data",
  ].join("\n");
}

export function readInstructionPins(configDir: string): InstructionPin[] {
  const path = join(configDir, "pins.yaml");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const parsed = parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || !("pins" in parsed)) return [];
  const pins = (parsed as { pins?: unknown }).pins;
  if (!Array.isArray(pins)) return [];
  const result: InstructionPin[] = [];
  for (const pin of pins) {
    if (typeof pin !== "object" || pin === null) continue;
    const record = pin as Record<string, unknown>;
    if (
      typeof record.workspace_realpath !== "string" ||
      typeof record.file_path !== "string" ||
      typeof record.sha256 !== "string"
    ) {
      continue;
    }
    result.push({
      workspaceRealpath: record.workspace_realpath,
      filePath: record.file_path,
      sha256: record.sha256,
    });
  }
  return result;
}

export function writeInstructionPin(configDir: string, pin: InstructionPin): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const pins = readInstructionPins(configDir).filter(
    (item) => !(item.workspaceRealpath === pin.workspaceRealpath && item.filePath === pin.filePath),
  );
  pins.push(pin);
  const path = join(configDir, "pins.yaml");
  writeFileSync(
    path,
    stringify({
      pins: pins.map((item) => ({
        workspace_realpath: item.workspaceRealpath,
        file_path: item.filePath,
        sha256: item.sha256,
      })),
    }),
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
}

export function resolveProjectInstruction(
  workspaceRoot: string,
  configDir: string,
): InstructionResolution {
  const found = discoverProjectInstruction(workspaceRoot);
  if (found.status === "absent") {
    return {
      status: "absent",
      trustClass: "L3",
      origin: "project_doc",
      pinned: false,
      stale: false,
      needsConfirm: false,
      confirmBar: "",
    };
  }
  if (found.status === "too_large") {
    return {
      status: "too_large",
      trustClass: "L3",
      origin: "project_doc",
      pinned: false,
      stale: false,
      needsConfirm: false,
      confirmBar: `${found.relativePath} is ${found.bytes} bytes and exceeds the 32KB project instruction limit.`,
      bytes: found.bytes,
    };
  }
  const workspaceRealpath = realpathSync(workspaceRoot);
  const pin = readInstructionPins(configDir).find(
    (item) =>
      item.workspaceRealpath === workspaceRealpath && item.filePath === found.file.relativePath,
  );
  const matches = pin?.sha256 === found.file.sha256;
  return {
    status: "ready",
    trustClass: matches ? "D" : "L3",
    origin: "project_doc",
    pinned: matches,
    stale: pin !== undefined && !matches,
    needsConfirm: !matches,
    file: found.file,
    confirmBar: instructionConfirmBar(found.file),
  };
}

export function confirmProjectInstruction(input: {
  configDir: string;
  workspaceRoot: string;
  choice: "trust" | "keep_l3";
}): InstructionResolution {
  const current = resolveProjectInstruction(input.workspaceRoot, input.configDir);
  if (current.status !== "ready" || !current.file) return current;
  if (input.choice === "trust") {
    writeInstructionPin(input.configDir, {
      workspaceRealpath: realpathSync(input.workspaceRoot),
      filePath: current.file.relativePath,
      sha256: current.file.sha256,
    });
  }
  return resolveProjectInstruction(input.workspaceRoot, input.configDir);
}

export function projectGuidanceText(file: DiscoveredInstruction, trustClass: TrustClass): string {
  if (trustClass === "D") {
    return `${projectGuidancePreamble()}\n\n${file.text}`;
  }
  return file.text;
}

export async function materializeProjectInstruction(input: {
  store: StateStore;
  cas: CasStore;
  taskId: string;
  workspaceRoot: string;
  configDir: string;
}): Promise<{ artifactId: string; sha256: string; trustClass: TrustClass } | null> {
  const resolution = resolveProjectInstruction(input.workspaceRoot, input.configDir);
  const file = resolution.file;
  if (!file) return null;
  const redacted = redactPreservingLines(file.text);
  const bytes = Buffer.from(redacted.text);
  const stored = input.cas.put(bytes);
  const now = new Date().toISOString();
  const artifactId = await input.store.immediate((db) =>
    insertArtifact(db, {
      taskId: input.taskId,
      kind: "project_doc",
      sha256: stored.sha256,
      byteSize: stored.byteSize,
      trustClass: resolution.trustClass,
      taintLevel: resolution.trustClass === "L3" ? "internal" : "none",
      taintSources: resolution.trustClass === "L3" ? [file.relativePath] : [],
      redactedLines: redacted.redactedLines,
      origin: relative(input.workspaceRoot, file.absolutePath) || file.relativePath,
      now,
    }),
  );
  return { artifactId, sha256: file.sha256, trustClass: resolution.trustClass };
}
