import { fileLines, lineRangeHash, sha256Text } from "@capsa/shared-types";
import { parseEvidenceRef } from "./schema.js";
import type { BranchSandbox, ClaimVerification, HandoffClaim, SnapshotFile } from "./types.js";

export async function verifyClaims(input: {
  readonly sandbox: BranchSandbox;
  readonly snapshotId: string;
  readonly files: readonly SnapshotFile[];
  readonly claims: readonly HandoffClaim[];
}): Promise<ClaimVerification[]> {
  const files = new Map(input.files.map((file) => [file.relativePath, file]));
  const results: ClaimVerification[] = [];
  for (const claim of input.claims) {
    results.push(await verifyClaim(input.sandbox, input.snapshotId, files, claim));
  }
  return results;
}

async function verifyClaim(
  sandbox: BranchSandbox,
  snapshotId: string,
  files: ReadonlyMap<string, SnapshotFile>,
  claim: HandoffClaim,
): Promise<ClaimVerification> {
  const base = { claimId: claim.claimId, method: "none" as const, invalidRef: false };
  if (claim.claimType !== "observed") {
    return {
      ...base,
      status: "unverifiable",
      notes: "no deterministic verifier for this claim type",
    };
  }
  if (claim.evidenceRefs.length === 0) {
    return {
      ...base,
      status: "refuted",
      method: "quote_match",
      invalidRef: true,
      notes: "invalid_ref",
    };
  }
  const parsed = claim.evidenceRefs.map((ref) => parseEvidenceRef(ref));
  if (parsed.some((ref) => ref === null || ref.snapshotId !== snapshotId)) {
    return {
      ...base,
      status: "refuted",
      method: "quote_match",
      invalidRef: true,
      notes: "invalid_ref",
    };
  }
  const refs = parsed.filter((ref): ref is NonNullable<typeof ref> => ref !== null);
  for (const ref of refs) {
    const file = files.get(ref.path);
    if (!file) {
      return {
        ...base,
        status: "refuted",
        method: "quote_match",
        invalidRef: true,
        notes: "invalid_ref",
      };
    }
    if (file.redactedLines.some((line) => line >= ref.startLine && line <= ref.endLine)) {
      return {
        ...base,
        status: "unverifiable",
        method: "quote_match",
        notes: "redacted_line",
        path: ref.path,
        startLine: ref.startLine,
        endLine: ref.endLine,
      };
    }
  }
  let matchedText = "";
  let matchedPath = "";
  let matchedStart = 0;
  let matchedEnd = 0;
  for (const ref of refs) {
    const file = files.get(ref.path);
    if (!file) {
      return {
        ...base,
        status: "refuted",
        method: "quote_match",
        invalidRef: true,
        notes: "invalid_ref",
      };
    }
    const wholeFile = claim.quote === undefined;
    const startLine = wholeFile ? 1 : ref.startLine;
    const endLine = wholeFile ? Math.max(file.lineCount, 1) : ref.endLine;
    const [result] = await sandbox.verifyFullLineQuote({
      snapshotId,
      items: [
        {
          path: ref.path,
          startLine,
          endLine,
          ...(claim.quote === undefined ? {} : { quote: claim.quote }),
        },
      ],
    });
    if (!result || result.status === "unverifiable") {
      return { ...base, status: "unverifiable", method: "quote_match", notes: "unverifiable" };
    }
    if (result.status === "invalid_ref") {
      return {
        ...base,
        status: "refuted",
        method: "quote_match",
        invalidRef: true,
        notes: "invalid_ref",
      };
    }
    if (result.status === "refuted") {
      return { ...base, status: "refuted", method: "quote_match", notes: "quote_mismatch" };
    }
    if (wholeFile) {
      if (result.linesText === undefined || sha256Text(result.linesText) !== file.sha256) {
        return { ...base, status: "refuted", method: "quote_match", notes: "file_hash_mismatch" };
      }
    }
    if (result.linesText !== undefined) {
      matchedText = result.linesText;
      matchedPath = ref.path;
      matchedStart = startLine;
      matchedEnd = endLine;
    }
  }
  const lines = fileLines(matchedText);
  const rangeSha256 = lines.length === 0 ? "" : lineRangeHash(lines, 1, lines.length);
  return {
    claimId: claim.claimId,
    status: "verified",
    method: "quote_match",
    notes: "full-line quote_match",
    matchedLinesText: matchedText,
    ...(rangeSha256.length === 64 ? { rangeSha256 } : {}),
    path: matchedPath,
    startLine: matchedStart,
    endLine: matchedEnd,
    invalidRef: false,
  };
}

export function formatObservation(
  path: string,
  start: number,
  end: number,
  linesText: string,
): string {
  const lines = fileLines(linesText);
  const body = lines.map((line, index) => `L${start + index}: ${line}`).join("\n");
  const span = start === end ? `L${start}` : `L${start}–L${end}`;
  return `[${path} ${span}]\n${body}`;
}
