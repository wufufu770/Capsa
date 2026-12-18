import {
  FORBIDDEN_HANDOFF_KEYS,
  type HandoffClaim,
  type Impact,
  type ParsedEvidenceRef,
} from "./types.js";

const IMPACTS = new Set<Impact>(["low", "medium", "high"]);
const CLAIM_TYPES = new Set(["observed", "inferred", "hypothesis"]);
const REF = /^snapshot:\/\/([^/\s]+)\/([^#\s]+)#L(\d+)(?:-L?(\d+))?$/u;

export function parseEvidenceRef(ref: string): ParsedEvidenceRef | null {
  const match = REF.exec(ref);
  if (!match) return null;
  const snapshotId = match[1];
  const path = match[2];
  const startText = match[3];
  if (!snapshotId || !path || !startText) return null;
  const startLine = Number(startText);
  const endLine = match[4] ? Number(match[4]) : startLine;
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return null;
  }
  if (path.split("/").includes("..") || path.startsWith("/")) return null;
  return { snapshotId, path, startLine, endLine };
}

export interface ParsedHandoff {
  readonly summary: string;
  readonly claims: readonly HandoffClaim[];
  readonly changedFiles: readonly string[];
}

export type SchemaParse =
  | { readonly ok: true; readonly handoff: ParsedHandoff }
  | { readonly ok: false; readonly reason: string };

export function parseHandoffPayload(payload: unknown): SchemaParse {
  if (containsForbidden(payload)) {
    return { ok: false, reason: "derived field is not writable by a branch" };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, reason: "handoff must be an object" };
  }
  const record = payload as Record<string, unknown>;
  if (record.changed_files !== undefined && !Array.isArray(record.changed_files)) {
    return { ok: false, reason: "changed_files must be an array" };
  }
  const changedFiles = Array.isArray(record.changed_files) ? record.changed_files.map(String) : [];
  if (changedFiles.length > 0) {
    return { ok: false, reason: "a read-only branch cannot submit changed files" };
  }
  if (!Array.isArray(record.claims)) return { ok: false, reason: "claims must be an array" };
  const claims: HandoffClaim[] = [];
  for (const entry of record.claims) {
    const claim = parseClaim(entry);
    if (!claim.ok) return claim;
    claims.push(claim.claim);
  }
  return {
    ok: true,
    handoff: {
      summary: typeof record.summary === "string" ? record.summary : "",
      claims,
      changedFiles,
    },
  };
}

function parseClaim(
  entry: unknown,
): { ok: true; claim: HandoffClaim } | { ok: false; reason: string } {
  if (typeof entry !== "object" || entry === null)
    return { ok: false, reason: "claim must be an object" };
  const record = entry as Record<string, unknown>;
  const claimType = record.claim_type;
  if (typeof claimType !== "string" || !CLAIM_TYPES.has(claimType)) {
    return { ok: false, reason: "claim_type is not observed, inferred, or hypothesis" };
  }
  const declared = record.declared_impact;
  const confidence = record.confidence;
  if (typeof declared !== "string" || !IMPACTS.has(declared as Impact)) {
    return { ok: false, reason: "declared_impact is missing" };
  }
  if (typeof confidence !== "string" || !IMPACTS.has(confidence as Impact)) {
    return { ok: false, reason: "confidence is missing" };
  }
  if (
    !Array.isArray(record.evidence_refs) ||
    record.evidence_refs.some((item) => typeof item !== "string")
  ) {
    return { ok: false, reason: "evidence_refs must be strings" };
  }
  if (
    record.depends_on !== null &&
    record.depends_on !== undefined &&
    !stringArray(record.depends_on)
  ) {
    return { ok: false, reason: "depends_on must be an array or null" };
  }
  if (typeof record.claim_id !== "string" || typeof record.statement !== "string") {
    return { ok: false, reason: "claim_id and statement are required" };
  }
  const quote = record.quote;
  return {
    ok: true,
    claim: {
      claimId: record.claim_id,
      claimType: claimType as HandoffClaim["claimType"],
      statement: record.statement,
      ...(typeof quote === "string" ? { quote } : {}),
      evidenceRefs: record.evidence_refs as string[],
      confidence: confidence as Impact,
      declaredImpact: declared as Impact,
      dependsOn: record.depends_on === undefined ? [] : (record.depends_on as string[] | null),
    },
  };
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function containsForbidden(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => containsForbidden(item));
  if (typeof value !== "object" || value === null) return false;
  for (const [key, child] of Object.entries(value)) {
    if ((FORBIDDEN_HANDOFF_KEYS as readonly string[]).includes(key)) return true;
    if (containsForbidden(child)) return true;
  }
  return false;
}

const STAGE_ACTIONS = new Set(["ACCEPT_ASSERTION", "DEFER", "REJECT", "REQUEST_MORE_EVIDENCE"]);

export interface StageBParse {
  readonly ok: true;
  readonly decisions: readonly { claimId: string; action: string; rationale: string }[];
}

export function parseStageBOutput(
  raw: unknown,
): StageBParse | { readonly ok: false; readonly reason: string } {
  if (containsForbidden(raw)) {
    return { ok: false, reason: "stage B cannot write decisions or derived fields" };
  }
  if (typeof raw !== "object" || raw === null)
    return { ok: false, reason: "stage B output is not an object" };
  const record = raw as Record<string, unknown>;
  if (record.tool !== undefined && record.tool !== "reconcile") {
    return { ok: false, reason: "stage B can only call reconcile" };
  }
  if (!Array.isArray(record.decisions))
    return { ok: false, reason: "reconcile requires decisions" };
  const decisions: { claimId: string; action: string; rationale: string }[] = [];
  for (const entry of record.decisions) {
    if (typeof entry !== "object" || entry === null)
      return { ok: false, reason: "decision is not an object" };
    const item = entry as Record<string, unknown>;
    if (typeof item.claim_id !== "string" || typeof item.action !== "string") {
      return { ok: false, reason: "decision fields are missing" };
    }
    if (!STAGE_ACTIONS.has(item.action))
      return { ok: false, reason: "action is outside the reconcile enum" };
    const rationale = typeof item.rationale === "string" ? item.rationale.slice(0, 200) : "";
    decisions.push({ claimId: item.claim_id, action: item.action, rationale });
  }
  return { ok: true, decisions };
}
