import type { HandoffClaim, HandoffRaw } from "@capsa/shared-types";

export type ClaimType = "observed" | "inferred" | "hypothesis";

/** Wire-level claim as submitted by a Branch (schema_version 2, spec §5.2). */
export interface RawClaim {
  claim_id: string;
  claim_type: ClaimType;
  statement: string;
  /** Optional reasoning / basis explaining how this claim was derived. */
  basis?: string;
  rationale?: string;
  quote?: string;
  evidence_refs: string[];
  confidence?: "high" | "medium" | "low";
  declared_impact?: "low" | "medium" | "high";
  depends_on: string[];
  ruled_out_alternatives?: unknown;
  source_span?: unknown;
}

export interface RawHandoff {
  schema_version?: number;
  branch_id: string;
  capsule_id?: string;
  status?: "completed" | "partial" | "budget_exhausted" | "failed" | "cancelled";
  summary: string;
  /** Top-level rationale / basis for the branch's findings. */
  basis?: string;
  rationale?: string;
  claims: RawClaim[];
  /** Explicit unverified assumptions that must not enter Task Anchor as verified facts. */
  unverified_assumptions?: string[];
  /** Remaining / unfinished work items. */
  open_items?: string[];
  contradictions?: unknown[];
  unresolved_questions?: unknown[];
  changed_files?: string[];
  artifacts?: unknown[];
  suggested_next_actions?: unknown[];
  usage?: Record<string, unknown>;
}

/** Fields only the Runtime may write; Branch-supplied copies are schema violations (M7). */
export const RUNTIME_ONLY_FIELDS = [
  "verified",
  "effective_impact",
  "effectiveImpact",
  "verification",
  "stale",
  "rule_disposition",
  "contamination",
  "contamination_suspected",
] as const;

/** Fields that do not exist in the Stage B / handoff schema (M15b). */
export const FORBIDDEN_FIELDS = ["new_decisions", "newDecisions", "decisions", "constraints"] as const;

export interface SchemaIssue {
  code: string;
  message: string;
  claimId?: string;
}

export interface SchemaValidation {
  ok: boolean;
  issues: SchemaIssue[];
  claims: HandoffClaim[];
  summary: string;
  basis?: string;
  unverifiedAssumptions: string[];
  openItems: string[];
}

const MAX_QUOTE = 200;
const MAX_TEXT = 300;
const MAX_CLAIM_ID = 64;

/** Evidence ref format: snapshot://<snapId>/<path>#L<start>-L<end>. */
export function parseEvidenceRef(ref: string): { snapshotId: string; path: string; startLine: number; endLine: number } | null {
  const m = /^snapshot:\/\/([A-Za-z0-9_-]+)\/(.+)#L(\d+)(?:-L?(\d+))?$/.exec(ref);
  if (!m) return null;
  const start = Number(m[3]);
  const end = m[4] ? Number(m[4]) : start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return null;
  return { snapshotId: m[1]!, path: m[2]!, startLine: start, endLine: end };
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * Validate a Branch handoff (spec §5.2 / §13.11 M7, M12, M15b).
 * Returns structured issues; the caller may allow one repair round-trip.
 */
export function validateHandoff(input: unknown): SchemaValidation {
  const issues: SchemaIssue[] = [];
  const claims: HandoffClaim[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, issues: [{ code: "not_object", message: "handoff must be an object" }], claims, summary: "", unverifiedAssumptions: [], openItems: [] };
  }
  const raw = input as Record<string, unknown>;

  for (const field of RUNTIME_ONLY_FIELDS) {
    if (field in raw) issues.push({ code: "runtime_only_field", message: `branch may not set runtime field '${field}'` });
  }
  for (const field of FORBIDDEN_FIELDS) {
    if (field in raw) issues.push({ code: "forbidden_field", message: `field '${field}' does not exist in the handoff schema` });
  }

  if (typeof raw.branch_id !== "string" || raw.branch_id.length === 0) {
    issues.push({ code: "missing_branch_id", message: "branch_id is required" });
  }
  const summary = typeof raw.summary === "string" ? raw.summary : "";
  if (summary.length > 4000) issues.push({ code: "summary_too_long", message: "summary is too long" });

  const rawBasis = raw.basis ?? raw.rationale;
  let basis: string | undefined;
  if (rawBasis !== undefined) {
    if (typeof rawBasis !== "string") {
      issues.push({ code: "invalid_basis", message: "basis/rationale must be a string" });
    } else if (rawBasis.length > 4000) {
      issues.push({ code: "basis_too_long", message: "basis/rationale is too long" });
    } else if (rawBasis.trim().length > 0) {
      basis = rawBasis.trim();
    }
  }

  const unverifiedAssumptions: string[] = [];
  if (raw.unverified_assumptions !== undefined) {
    if (!isStringArray(raw.unverified_assumptions)) {
      issues.push({ code: "invalid_unverified_assumptions", message: "unverified_assumptions must be an array of strings" });
    } else {
      for (const a of raw.unverified_assumptions) {
        if (a.trim().length > 0) unverifiedAssumptions.push(a.trim());
      }
    }
  }

  const openItems: string[] = [];
  if (raw.open_items !== undefined) {
    if (!isStringArray(raw.open_items)) {
      issues.push({ code: "invalid_open_items", message: "open_items must be an array of strings" });
    } else {
      for (const item of raw.open_items) {
        if (item.trim().length > 0) openItems.push(item.trim());
      }
    }
  }
  if (Array.isArray(raw.unresolved_questions)) {
    for (const q of raw.unresolved_questions) {
      const s = String(q).trim();
      if (s.length > 0 && !openItems.includes(s)) openItems.push(s);
    }
  }

  if (!Array.isArray(raw.claims)) {
    issues.push({ code: "missing_claims", message: "claims must be an array" });
    return { ok: false, issues, claims, summary, ...(basis ? { basis } : {}), unverifiedAssumptions, openItems };
  }
  if (raw.claims.length > 64) issues.push({ code: "too_many_claims", message: "too many claims (max 64)" });

  raw.claims.forEach((entry, idx) => {
    const c = entry as Record<string, unknown>;
    const claimId = typeof c.claim_id === "string" ? c.claim_id : `c_${idx + 1}`;
    if (typeof c.claim_id !== "string" || c.claim_id.length === 0 || c.claim_id.length > MAX_CLAIM_ID) {
      issues.push({ code: "invalid_claim_id", message: "claim_id is required", claimId });
    }
    for (const field of RUNTIME_ONLY_FIELDS) {
      if (field in c) issues.push({ code: "runtime_only_field", message: `claim may not set runtime field '${field}'`, claimId });
    }
    for (const field of FORBIDDEN_FIELDS) {
      if (field in c) issues.push({ code: "forbidden_field", message: `claim field '${field}' is not allowed`, claimId });
    }
    const type = c.claim_type;
    if (type !== "observed" && type !== "inferred" && type !== "hypothesis") {
      issues.push({ code: "invalid_claim_type", message: "claim_type must be observed|inferred|hypothesis (never 'verified')", claimId });
    }
    if (typeof c.statement !== "string" || c.statement.trim().length === 0) {
      issues.push({ code: "missing_statement", message: "statement is required", claimId });
    } else if (c.statement.length > MAX_TEXT) {
      issues.push({ code: "statement_too_long", message: `statement exceeds ${MAX_TEXT} characters`, claimId });
    }
    const quote = typeof c.quote === "string" ? c.quote : undefined;
    if (type === "observed") {
      if (!quote || quote.trim().length === 0) issues.push({ code: "missing_quote", message: "observed claims require a quote", claimId });
      else if (quote.length > MAX_QUOTE) issues.push({ code: "quote_too_long", message: `quote exceeds ${MAX_QUOTE} characters`, claimId });
    }
    if (c.depends_on === null || c.depends_on === undefined) {
      // depends_on is mandatory; null is a hard rejection (M12).
      if (c.depends_on === null) issues.push({ code: "null_depends_on", message: "depends_on must be an array (null is rejected)", claimId });
      else issues.push({ code: "missing_depends_on", message: "depends_on is required (may be empty)", claimId });
    } else if (!isStringArray(c.depends_on)) {
      issues.push({ code: "invalid_depends_on", message: "depends_on must be an array of item ids", claimId });
    }
    if (!isStringArray(c.evidence_refs)) {
      issues.push({ code: "invalid_evidence_refs", message: "evidence_refs must be an array of snapshot:// refs", claimId });
    } else {
      for (const ref of c.evidence_refs) {
        if (parseEvidenceRef(ref) === null) {
          issues.push({ code: "invalid_evidence_ref", message: `malformed evidence ref: ${ref}`, claimId });
        }
      }
    }
    const impact = c.declared_impact;
    if (impact !== undefined && impact !== "low" && impact !== "medium" && impact !== "high") {
      issues.push({ code: "invalid_impact", message: "declared_impact must be low|medium|high", claimId });
    }

    // Map wire claim -> canonical HandoffClaim.
    const evidenceRefs: HandoffClaim["evidenceRefs"] = [];
    if (isStringArray(c.evidence_refs)) {
      for (const ref of c.evidence_refs) {
        const parsed = parseEvidenceRef(ref);
        if (parsed) evidenceRefs.push({ path: parsed.path, startLine: parsed.startLine, endLine: parsed.endLine, ...(quote ? { quote } : {}) });
      }
    }
    claims.push({
      claimId,
      kind: type === "observed" ? "observation" : "assertion",
      claimType: type === "observed" || type === "inferred" || type === "hypothesis" ? type : undefined,
      statement: typeof c.statement === "string" ? c.statement : "",
      evidenceRefs,
      dependsOn: isStringArray(c.depends_on) ? c.depends_on : null,
      declaredImpact: impact === "low" || impact === "medium" || impact === "high" ? impact : undefined,
    });
  });

  return { ok: issues.length === 0, issues, claims, summary, ...(basis ? { basis } : {}), unverifiedAssumptions, openItems };
}

/** Convert validated raw to the legacy HandoffRaw shape used by stored rows. */
export function toHandoffRaw(raw: RawHandoff, claims: HandoffClaim[]): HandoffRaw {
  return {
    branchId: raw.branch_id,
    summary: raw.summary,
    claims,
    openQuestions: Array.isArray(raw.unresolved_questions) ? raw.unresolved_questions.map(String) : [],
  };
}
