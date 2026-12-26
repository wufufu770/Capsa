import type { Impact } from "./trust.ts";

export type LedgerKind = "constraint" | "decision" | "observation" | "assertion";

export type LedgerStatus = "active" | "needs_reverify" | "superseded" | "revoked";

export interface EvidencePin {
  artifactId: string;
  path: string;
  startLine: number;
  endLine: number;
  rangeSha256: string;
}

export interface LedgerItem {
  itemId: string;
  taskId: string;
  trustClass: "D" | "F";
  kind: LedgerKind;
  textContent: string;
  evidencePins: EvidencePin[];
  dependsOn: string[];
  status: LedgerStatus;
  taintLevel: "none" | "internal" | "restricted";
  taintSources: string[];
  mergedBy: "user" | "main" | "runtime" | "stage_b";
  rev: number;
  revokedBy?: string;
  revokeReason?: string;
  createdAt: string;
  updatedAt: string;
}

/** A single claim produced by a Branch inside a Handoff. */
export interface HandoffClaim {
  claimId: string;
  kind: LedgerKind;
  /** Branch-declared claim type; "verified" does not exist (only Runtime may verify). */
  claimType?: "observed" | "inferred" | "hypothesis";
  statement: string;
  evidenceRefs: { path: string; startLine: number; endLine: number; quote?: string }[];
  dependsOn?: string[] | null;
  declaredImpact?: Impact;
}

export interface HandoffRaw {
  branchId: string;
  summary: string;
  claims: HandoffClaim[];
  openQuestions: string[];
  ruledOut?: { option: string; reason: string }[];
  /** Branch may NOT self-declare these; schema rejects them (M7). */
  verified?: never;
  effectiveImpact?: never;
}

export interface VerificationRecord {
  claimId: string;
  status: "verified" | "refuted" | "unverifiable" | "needs_reverify";
  reason: string;
  effectiveImpact: Impact;
  matchedLines?: string[];
}

export interface StageAVerdict {
  claims: VerificationRecord[];
  structuralRejects: number;
  unverifiable: number;
}

export interface StageBVerdict {
  decisions: { claimId: string; verdict: "accept" | "defer" | "reject"; reason: string }[];
}

export interface HandoffRecord {
  handoffId: string;
  taskId: string;
  branchId: string;
  rawArtifactId: string;
  claims: HandoffClaim[];
  stageA?: StageAVerdict;
  stageB?: StageBVerdict;
  verdict: "pending" | "accepted" | "partial" | "deferred" | "rejected";
  createdAt: string;
  resolvedAt?: string;
}
