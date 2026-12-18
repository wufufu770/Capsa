import { createHash } from "node:crypto";
import type { TaintLevel, TrustClass } from "./unions.js";

export interface EvidencePin {
  readonly snapshotId: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly rangeSha256: string;
  readonly commitRef?: string;
}

export type PinFreshness = "fresh" | "stale" | "unverifiable";

export interface ManifestEntry {
  readonly artifactId: string;
  readonly kind: string;
  readonly locator: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly tokenEstimate: number;
  readonly sensitivity: "normal" | "restricted";
  readonly trustClass: TrustClass;
  readonly taintLevel: TaintLevel;
  readonly tags: readonly string[];
}

export function fileLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  const last = parts[parts.length - 1];
  if (last === "") parts.pop();
  return parts;
}

export function lineRangeHash(
  lines: readonly string[],
  startLine: number,
  endLine: number,
): string {
  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    return createHash("sha256").update(`out-of-range:${startLine}-${endLine}`).digest("hex");
  }
  return createHash("sha256")
    .update(lines.slice(startLine - 1, endLine).join("\n"))
    .digest("hex");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function assessPin(
  pin: EvidencePin,
  current: { readonly lines: readonly string[]; readonly redactedLines: readonly number[] },
): PinFreshness {
  for (const line of current.redactedLines) {
    if (line >= pin.startLine && line <= pin.endLine) return "unverifiable";
  }
  if (pin.startLine < 1 || pin.endLine < pin.startLine || pin.endLine > current.lines.length) {
    return "stale";
  }
  const hash = lineRangeHash(current.lines, pin.startLine, pin.endLine);
  return hash === pin.rangeSha256 ? "fresh" : "stale";
}

export function pinFromLines(input: {
  snapshotId: string;
  path: string;
  lines: readonly string[];
  startLine: number;
  endLine: number;
  commitRef?: string;
}): EvidencePin {
  return {
    snapshotId: input.snapshotId,
    path: input.path,
    startLine: input.startLine,
    endLine: input.endLine,
    rangeSha256: lineRangeHash(input.lines, input.startLine, input.endLine),
    ...(input.commitRef === undefined ? {} : { commitRef: input.commitRef }),
  };
}

export function estimateTokensFromBytes(byteSize: number): number {
  if (byteSize <= 0) return 0;
  return Math.ceil(byteSize / 4);
}

export function manifestEntry(input: {
  artifactId: string;
  kind: string;
  locator: string;
  sha256: string;
  byteSize: number;
  trustClass: TrustClass;
  taintLevel: TaintLevel;
  tags?: readonly string[];
}): ManifestEntry {
  return {
    artifactId: input.artifactId,
    kind: input.kind,
    locator: input.locator,
    sha256: input.sha256,
    byteSize: input.byteSize,
    tokenEstimate: estimateTokensFromBytes(input.byteSize),
    sensitivity: input.taintLevel === "restricted" ? "restricted" : "normal",
    trustClass: input.trustClass,
    taintLevel: input.taintLevel,
    tags: input.tags ?? [],
  };
}

export function manifestHandle(
  entry: Pick<ManifestEntry, "artifactId" | "kind" | "locator" | "tokenEstimate" | "sha256">,
): string {
  return `[artifact ${entry.artifactId} · ${entry.kind} · ${entry.locator} · ${entry.tokenEstimate} tok · ${entry.sha256.slice(0, 12)} · read on demand]`;
}

export function toolOutputTokenCap(
  windowTokens: number,
  band: "green" | "yellow" | "orange" | "red",
): number {
  if (band === "yellow") return Math.min(Math.floor(windowTokens * 0.025), 4_000);
  return Math.min(Math.floor(windowTokens * 0.05), 8_000);
}
