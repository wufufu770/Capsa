import type { ContextBreakdown } from "@capsa/shared-types";

/**
 * Context headroom (spec §6.1).
 *
 * Headroom = effective window - current context - reserved output - safety
 * margin. The four bands are non-overlapping and drive what the loop may do:
 *
 *   green  (<50%)  : normal
 *   yellow (50-69%): prefer cheap tools, note pressure
 *   orange (70-84%): trigger compaction at the next safe boundary
 *   red    (>=85%): force compaction / stop starting new subtasks
 */
export type HeadroomBand = "green" | "yellow" | "orange" | "red";

export interface HeadroomInput {
  /** Model context limit (effective window). */
  window: number;
  /** Tokens currently in context (messages + system + tools). */
  used: number;
  /** Tokens reserved for the next output. */
  reservedOutput?: number;
  /** Safety margin, default 4% of window. */
  safetyMargin?: number;
  /** Optional per-section token breakdown from buildContextSnapshot. */
  breakdown?: ContextBreakdown;
}

export interface HeadroomState {
  window: number;
  used: number;
  reserved: number;
  available: number;
  ratio: number;
  band: HeadroomBand;
  breakdown?: ContextBreakdown;
}

/** Compaction is triggered when usage crosses this fraction of the window. */
export const COMPACTION_THRESHOLD = 0.7;

export function computeHeadroom(input: HeadroomInput): HeadroomState {
  const reserved = (input.reservedOutput ?? 0) + (input.safetyMargin ?? Math.ceil(input.window * 0.04));
  const available = Math.max(0, input.window - input.used - reserved);
  const ratio = input.window > 0 ? input.used / input.window : 1;
  return { window: input.window, used: input.used, reserved, available, ratio, band: headroomBand(ratio), ...(input.breakdown ? { breakdown: input.breakdown } : {}) };
}

export function headroomBand(ratio: number): HeadroomBand {
  if (ratio >= 0.85) return "red";
  if (ratio >= 0.7) return "orange";
  if (ratio >= 0.5) return "yellow";
  return "green";
}

export function shouldCompact(state: HeadroomState): boolean {
  return state.ratio >= COMPACTION_THRESHOLD;
}

/** Rough token estimate used when a provider reports no usage. */
export function estimateTokens(text: string): number {
  // ~4 chars/token for English, ~1.5 for CJK; count CJK chars as 1 token each.
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk++;
  }
  return Math.ceil(cjk + (text.length - cjk) / 4);
}
