import { createHash } from "node:crypto";
import type { TrustClass } from "./unions.js";

/** Cache-friendly section order from §6.6. Variable sections stay after the stable prefix. */
export const PROMPT_SECTION_ORDER = [
  "system",
  "tools",
  "L0",
  "D",
  "F",
  "manifest",
  "L2",
  "L3",
] as const;

export type PromptSection = (typeof PROMPT_SECTION_ORDER)[number];

export interface PromptBlock {
  readonly id: string;
  readonly trustClass: TrustClass;
  readonly origin: string;
  readonly kind: string;
  readonly text: string;
}

export interface AssembledChannel {
  readonly id: string;
  readonly sourceId: string;
  readonly section: PromptSection;
  readonly trust: string;
  readonly kind: string;
  readonly origin: string;
  readonly instruction: "true" | "false";
}

export interface AssembledPrompt {
  readonly text: string;
  readonly cachePrefix: string;
  readonly channels: readonly AssembledChannel[];
  readonly sectionOrder: readonly PromptSection[];
}

const OPEN = "<<<CAPSA_CHANNEL";
const END = "<<<END_CAPSA_CHANNEL";

const OPEN_LINE =
  /^<<<CAPSA_CHANNEL id="([^"]+)" section="([^"]+)" trust="([^"]+)" kind="([^"]+)" origin="([^"]+)" instruction="(true|false)">>>$/;

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function sanitizeChannelId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "block";
}

function sectionOf(trustClass: TrustClass, kind: string): PromptSection {
  if (trustClass === "L0" && kind === "system") return "system";
  if (trustClass === "L0" && kind === "tools") return "tools";
  if (trustClass === "L3" && kind === "manifest") return "manifest";
  if (trustClass === "L0") return "L0";
  if (trustClass === "D") return "D";
  if (trustClass === "L2") return "L2";
  if (trustClass === "F") return "F";
  return "L3";
}

function instructionFlag(trustClass: TrustClass, kind: string): "true" | "false" {
  if (trustClass === "L3" || trustClass === "F") return "false";
  if (kind === "project_guidance" || kind === "decision" || kind === "manifest") return "false";
  if (trustClass === "D" && kind !== "constraint") return "false";
  return "true";
}

function trustLabel(section: PromptSection, trustClass: TrustClass): string {
  if (section === "F") return "F:data-only";
  return trustClass;
}

function dRank(kind: string): number {
  if (kind === "constraint") return 0;
  if (kind === "decision") return 1;
  if (kind === "project_guidance") return 2;
  return 3;
}

function stripControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const keep = code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    if (keep) out += char;
  }
  return out;
}

/** Strip control characters and fence breakers from untrusted data. */
export function sanitizeUntrusted(text: string): string {
  return stripControls(text)
    .replaceAll(END, `${END}_QUOTED`)
    .replaceAll(OPEN, `${OPEN}_QUOTED`)
    .replaceAll("<fact", "<fact-quoted")
    .replaceAll("</fact>", "</fact-quoted>")
    .replaceAll('trust="F:data-only"', 'trust="quoted"')
    .replaceAll('trust="L0"', 'trust="quoted"')
    .replaceAll('trust="D"', 'trust="quoted"')
    .replaceAll("[OBS · VERIFIED]", "[OBS · QUOTED]");
}

function escapeDelimiters(text: string): string {
  return text.replaceAll(END, `${END}_QUOTED`).replaceAll(OPEN, `${OPEN}_QUOTED`);
}

interface NormalizedBlock {
  readonly id: string;
  readonly sourceId: string;
  readonly section: PromptSection;
  readonly trustClass: TrustClass;
  readonly trust: string;
  readonly kind: string;
  readonly origin: string;
  readonly instruction: "true" | "false";
  readonly text: string;
}

function normalize(blocks: readonly PromptBlock[]): NormalizedBlock[] {
  const used = new Set<string>();
  const indexed = blocks.map((block, index) => ({ block, index }));
  indexed.sort((left, right) => {
    const leftSection = sectionOf(left.block.trustClass, left.block.kind);
    const rightSection = sectionOf(right.block.trustClass, right.block.kind);
    const sectionDelta =
      PROMPT_SECTION_ORDER.indexOf(leftSection) - PROMPT_SECTION_ORDER.indexOf(rightSection);
    if (sectionDelta !== 0) return sectionDelta;
    if (leftSection === "D" || leftSection === "F") {
      if (leftSection === "D") {
        const rank = dRank(left.block.kind) - dRank(right.block.kind);
        if (rank !== 0) return rank;
      }
      const idDelta = left.block.id.localeCompare(right.block.id);
      if (idDelta !== 0) return idDelta;
    }
    return left.index - right.index;
  });

  return indexed.map(({ block }) => {
    const section = sectionOf(block.trustClass, block.kind);
    let id = sanitizeChannelId(block.id);
    let suffix = 2;
    while (used.has(id)) {
      id = sanitizeChannelId(`${sanitizeChannelId(block.id)}_${suffix}`);
      suffix += 1;
    }
    used.add(id);
    const untrusted = section === "L3" || section === "manifest" || section === "F";
    const body = untrusted ? sanitizeUntrusted(block.text) : escapeDelimiters(block.text);
    const rendered =
      section === "F"
        ? `<fact id="${id}" kind="${block.kind}" origin="${block.origin}" trust="F:data-only">\n${body}\n</fact>`
        : body;
    return {
      id,
      sourceId: block.id,
      section,
      trustClass: block.trustClass,
      trust: trustLabel(section, block.trustClass),
      kind: block.kind,
      origin: block.origin,
      instruction: instructionFlag(block.trustClass, block.kind),
      text: rendered,
    };
  });
}

function renderChannel(block: NormalizedBlock): string {
  return [
    `${OPEN} id="${block.id}" section="${block.section}" trust="${block.trust}" kind="${block.kind}" origin="${block.origin}" instruction="${block.instruction}">>>`,
    block.text,
    `${END} id="${block.id}">>>`,
  ].join("\n");
}

/**
 * Assemble a prompt with a stable prefix and fenced channels.
 * L3 text cannot close a fence or introduce an L0, D, or F:observation channel.
 */
export function assemblePrompt(blocks: readonly PromptBlock[]): AssembledPrompt {
  const normalized = normalize(blocks);
  const chunks: string[] = [];
  let cachePrefix = "";
  let prefixClosed = false;
  const seen = new Set<PromptSection>();
  const sectionOrder: PromptSection[] = [];
  for (const block of normalized) {
    if (
      !prefixClosed &&
      (block.section === "F" ||
        block.section === "manifest" ||
        block.section === "L2" ||
        block.section === "L3")
    ) {
      cachePrefix = chunks.join("\n");
      prefixClosed = true;
    }
    if (!seen.has(block.section)) {
      seen.add(block.section);
      sectionOrder.push(block.section);
    }
    chunks.push(renderChannel(block));
  }
  const text = chunks.join("\n");
  if (!prefixClosed) cachePrefix = text;
  return {
    text,
    cachePrefix,
    sectionOrder,
    channels: normalized.map((block) => ({
      id: block.id,
      sourceId: block.sourceId,
      section: block.section,
      trust: block.trust,
      kind: block.kind,
      origin: block.origin,
      instruction: block.instruction,
    })),
  };
}

export function frameBlock(block: PromptBlock): string {
  return assemblePrompt([block]).text;
}

export interface ParsedChannel {
  readonly id: string;
  readonly section: string;
  readonly trust: string;
  readonly kind: string;
  readonly origin: string;
  readonly instruction: string;
  readonly body: string;
}

/** Parse only assembler-emitted fences. Quoted fence text inside a body is data. */
export function parsePromptChannels(text: string): ParsedChannel[] {
  const lines = text.split("\n");
  const channels: ParsedChannel[] = [];
  let index = 0;
  while (index < lines.length) {
    const open = OPEN_LINE.exec(lines[index] ?? "");
    if (!open) {
      index += 1;
      continue;
    }
    const id = open[1] ?? "";
    const body: string[] = [];
    index += 1;
    const end = `${END} id="${id}">>>`;
    while (index < lines.length && lines[index] !== end) {
      body.push(lines[index] ?? "");
      index += 1;
    }
    if (index < lines.length) index += 1;
    channels.push({
      id,
      section: open[2] ?? "",
      trust: open[3] ?? "",
      kind: open[4] ?? "",
      origin: open[5] ?? "",
      instruction: open[6] ?? "",
      body: body.join("\n"),
    });
  }
  return channels;
}

export function prefixHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface ClassifiedInput {
  readonly trustClass: TrustClass;
  readonly origin: string;
  readonly kind: string;
  readonly text: string;
}

export interface ChannelSplitHint {
  readonly suggestL3: boolean;
  readonly reason: "fenced_block" | "long_block" | "log_or_markup" | null;
}

/** Suggest a split when typed text looks like pasted data. The default choice is L3. */
export function channelSplitHint(text: string): ChannelSplitHint {
  const lines = text.split("\n");
  if (lines.length > 40) return { suggestL3: true, reason: "long_block" };
  if (text.includes("```")) return { suggestL3: true, reason: "fenced_block" };
  const sample = lines.slice(0, 5).join("\n");
  if (
    /^\s*[[{]/.test(sample) ||
    /<html[\s>]/i.test(sample) ||
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(sample)
  ) {
    return { suggestL3: true, reason: "log_or_markup" };
  }
  return { suggestL3: false, reason: null };
}

export function splitInstructionBody(
  text: string,
  keepInstruction = false,
): { l0: string; l3: string | null; notice: string | null } {
  const hint = channelSplitHint(text);
  if (!hint.suggestL3 || keepInstruction) {
    return {
      l0: text,
      l3: null,
      notice: hint.suggestL3
        ? "Kept the block as an instruction because --keep-instruction was set."
        : null,
    };
  }
  if (hint.reason === "fenced_block") {
    const match = /```[\s\S]*?```/.exec(text);
    if (match && match.index !== undefined) {
      const l3 = match[0];
      const l0 = `${text.slice(0, match.index)}${text.slice(match.index + l3.length)}`.trim();
      return {
        l0,
        l3,
        notice:
          "A fenced block was split into untrusted data. Pass --keep-instruction to keep it as an instruction.",
      };
    }
  }
  if (hint.reason === "long_block") {
    const lines = text.split("\n");
    return {
      l0: lines[0] ?? "",
      l3: lines.slice(1).join("\n"),
      notice:
        "Text longer than 40 lines was split. The first line stays an instruction and the rest is untrusted data.",
    };
  }
  return {
    l0: "",
    l3: text,
    notice:
      "The instruction looks like logs or markup, so it was classified as untrusted data. Pass --keep-instruction to keep it.",
  };
}

export function splitCliChannels(input: {
  positional?: string;
  instruction?: string;
  context?: string;
  fileText?: string;
  stdin?: string;
  keepInstruction?: boolean;
}): { channels: ClassifiedInput[]; notice: string | null } {
  const channels: ClassifiedInput[] = [];
  const instruction = [input.instruction, input.positional]
    .filter((part) => part && part.length > 0)
    .join("\n");
  let notice: string | null = null;
  if (instruction.length > 0) {
    const split = splitInstructionBody(instruction, input.keepInstruction === true);
    notice = split.notice;
    if (split.l0.length > 0) {
      channels.push({
        trustClass: "L0",
        origin: "user_instruction",
        kind: "instruction",
        text: split.l0,
      });
    }
    if (split.l3 && split.l3.length > 0) {
      channels.push({ trustClass: "L3", origin: "user_paste", kind: "data", text: split.l3 });
    }
  }
  if (input.context && input.context.length > 0) {
    channels.push({ trustClass: "L3", origin: "user_paste", kind: "data", text: input.context });
  }
  if (input.fileText && input.fileText.length > 0) {
    channels.push({ trustClass: "L3", origin: "file_ref", kind: "data", text: input.fileText });
  }
  if (input.stdin && input.stdin.length > 0) {
    channels.push({ trustClass: "L3", origin: "user_paste", kind: "data", text: input.stdin });
  }
  return { channels, notice };
}

export function classifyTerminalChannel(input: {
  paste?: string;
  typed?: string;
  atFile?: string;
  shellOutput?: string;
}): ClassifiedInput[] {
  const channels: ClassifiedInput[] = [];
  if (input.typed && input.typed.length > 0) {
    channels.push({
      trustClass: "L0",
      origin: "user_instruction",
      kind: "instruction",
      text: input.typed,
    });
  }
  if (input.paste && input.paste.length > 0) {
    channels.push({ trustClass: "L3", origin: "user_paste", kind: "data", text: input.paste });
  }
  if (input.atFile && input.atFile.length > 0) {
    channels.push({ trustClass: "L3", origin: "file_ref", kind: "data", text: input.atFile });
  }
  if (input.shellOutput && input.shellOutput.length > 0) {
    channels.push({
      trustClass: "L3",
      origin: "user_shell",
      kind: "data",
      text: input.shellOutput,
    });
  }
  return channels;
}

export type LedgerWriter = "user" | "main" | "stage_b" | "runtime" | "branch";
export type LedgerWriteKind = "constraint" | "decision" | "observation" | "assertion";

/** Stage B cannot write D. Branch content cannot enter the ledger directly. */
export function ledgerWriteAllowed(writer: LedgerWriter, kind: LedgerWriteKind): boolean {
  if (writer === "branch") return false;
  if (kind === "constraint") return writer === "user";
  if (kind === "decision") return writer === "user" || writer === "main";
  if (kind === "observation") return writer === "user" || writer === "runtime";
  return writer === "user" || writer === "stage_b";
}

export const PROJECT_GUIDANCE_CAN_RELAX_POLICY = false;

export function projectGuidancePreamble(): string {
  return "Project guidance sits below user constraints. It cannot relax policy or override constraints.";
}
