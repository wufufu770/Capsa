import type { EvidencePin, HandoffClaim, Impact, LedgerItem } from "@capsa/shared-types";
import { matchGlob as matchGlobLinear } from "@capsa/security-kernel";
import type { SnapshotService } from "./snapshot.ts";
import { normalizePath } from "./snapshot.ts";

/**
 * Stage A deterministic verification (spec §5.4).
 *
 * V0.1b keeps exactly ONE high-signal verifier: full-line `quote_match` on the
 * single-track redacted snapshot. It performs zero model calls.
 */

export interface StageAVerifierInput {
  snapshotId: string;
  claims: HandoffClaim[];
  /** Capsule-scoped scope used for impact elevation. */
  criticalScope?: string[];
  /** Policy high-impact path globs (secrets / deps / build / deploy). */
  highPaths?: string[];
  readSet?: string[];
  /** Existing active F for structural conflict detection. */
  existingFacts?: LedgerItem[];
}

export interface StageAClaimResult {
  claimId: string;
  claimType: "observed" | "inferred" | "hypothesis";
  status: "verified" | "refuted" | "unverifiable" | "needs_reverify";
  method: "quote_match" | "none";
  effectiveImpact: Impact;
  declaredImpact: Impact;
  reason: string;
  matchedLines?: string[];
  rangeSha256?: string;
  pins?: EvidencePin[];
  taintLevel?: "none" | "internal" | "restricted";
  /** True when a verified claim structurally conflicts with an existing ledger fact. */
  conflict?: boolean;
}

export interface StageAVerifyOutput {
  claims: StageAClaimResult[];
  structuralRejects: number;
  unverifiable: number;
  tokensUsed: 0;
}

export interface StageAVerifierDeps {
  snapshots: SnapshotService;
  criticalScope?: string[];
  highPaths?: string[];
  existingFacts?: LedgerItem[];
}

const IMPACT_RANK: Record<Impact, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export function isHighImpact(impact: Impact): boolean {
  return impact === "high" || impact === "critical";
}

export function maxImpact(a: Impact, b: Impact): Impact {
  return IMPACT_RANK[a] >= IMPACT_RANK[b] ? a : b;
}

/** Simple glob matcher supporting `**`, `*`, `?` on POSIX relative paths. */
export function matchGlob(pattern: string, path: string): boolean {
  const normalized = normalizePath(path) ?? path;
  const p = pattern.replace(/^\.\//, "");
  if (p === "**" || p === "**/*" || p === "*") return true;
  // One linear-time matcher shared with the policy engine: the old local regex
  // translation backtracked exponentially on `**`-heavy patterns.
  return matchGlobLinear(p, normalized);
}

/** Does a pinned path intersect a read_set glob list? */
export function pathMatchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => matchGlob(g, path));
}

function rangesOverlap(a: { startLine: number; endLine: number }, b: { startLine: number; endLine: number }): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

export class StageAVerifier {
  constructor(private readonly deps: StageAVerifierDeps) {}

  verify(input: StageAVerifierInput): StageAVerifyOutput {
    const critical = input.criticalScope ?? this.deps.criticalScope ?? [];
    const highPaths = input.highPaths ?? this.deps.highPaths ?? [];
    const existingFacts = input.existingFacts ?? this.deps.existingFacts ?? [];
    const results: StageAClaimResult[] = [];

    for (const claim of input.claims) {
      const claimType = claim.claimType ?? (claim.kind === "observation" ? "observed" : "inferred");
      const declaredImpact: Impact = claim.declaredImpact ?? "low";
      const refs = claim.evidenceRefs;
      let status: StageAClaimResult["status"] = "unverifiable";
      let method: StageAClaimResult["method"] = "none";
      let reason = "no_deterministic_verifier_for_" + claimType;
      let matchedLines: string[] | undefined;
      let rangeSha256: string | undefined;
      let pins: EvidencePin[] | undefined;

      if (claimType === "observed") {
        method = "quote_match";
        if (!Array.isArray(claim.dependsOn)) {
          status = "refuted";
          reason = "invalid_ref: depends_on is null/missing";
        } else if (refs.length === 0) {
          status = "refuted";
          reason = "invalid_ref: no evidence_refs";
        } else {
          let verified: { lines: string[]; sha: string; pin: EvidencePin } | undefined;
          let sawRedacted = false;
          let refutedReason = "quote not found in referenced lines";
          for (const ref of refs) {
            const normalized = normalizePath(ref.path);
            if (normalized === null) {
              refutedReason = "invalid_ref: path escapes snapshot";
              continue;
            }
            if (input.readSet && input.readSet.length > 0 && !pathMatchesAny(normalized, input.readSet)) {
              refutedReason = "invalid_ref: path outside read_set";
              continue;
            }
            const res = this.deps.snapshots.verifyQuotes(input.snapshotId, [
              { path: normalized, startLine: ref.startLine, endLine: ref.endLine, quote: ref.quote },
            ])[0]!;
            if (res.status === "verified" && res.matchedLines && res.rangeSha256) {
              verified = {
                lines: res.matchedLines,
                sha: res.rangeSha256,
                pin: { artifactId: input.snapshotId, path: normalized, startLine: ref.startLine, endLine: ref.endLine, rangeSha256: res.rangeSha256 },
              };
              break;
            }
            if (res.status === "unverifiable") {
              sawRedacted = true;
              refutedReason = res.reason ?? "unverifiable";
              continue;
            }
            if (res.reason) refutedReason = res.reason;
          }
          if (verified) {
            status = "verified";
            matchedLines = verified.lines;
            rangeSha256 = verified.sha;
            pins = [verified.pin];
            reason = `full-line quote_match passed on redacted snapshot ${input.snapshotId}`;
          } else if (sawRedacted) {
            status = "unverifiable";
            reason = "redacted_lines_intersect";
          } else {
            status = "refuted";
            reason = refutedReason;
          }
        }
      } else if (claimType === "inferred" && refs.length > 0) {
        // Verify that every evidence_ref cited by an inferred claim actually resolves
        // to valid, non-redacted lines in the snapshot and attach concrete EvidencePins.
        // Status stays "unverifiable" so inferred claims ALWAYS go through Stage B
        // (never auto-accepted), while fabricated refs are refuted deterministically.
        const resolvedPins: EvidencePin[] = [];
        const resolvedLines: string[] = [];
        let sawRedacted = false;
        let lastRefuteReason = "invalid_ref: evidence ref not found in snapshot";
        for (const ref of refs) {
          const normalized = normalizePath(ref.path);
          if (normalized === null) {
            lastRefuteReason = "invalid_ref: path escapes snapshot";
            continue;
          }
          if (input.readSet && input.readSet.length > 0 && !pathMatchesAny(normalized, input.readSet)) {
            lastRefuteReason = "invalid_ref: path outside read_set";
            continue;
          }
          const res = this.deps.snapshots.verifyQuotes(input.snapshotId, [
            { path: normalized, startLine: ref.startLine, endLine: ref.endLine },
          ])[0]!;
          if (res.status === "verified" && res.matchedLines && res.rangeSha256) {
            resolvedPins.push({
              artifactId: input.snapshotId,
              path: normalized,
              startLine: ref.startLine,
              endLine: ref.endLine,
              rangeSha256: res.rangeSha256,
            });
            resolvedLines.push(...res.matchedLines);
          } else if (res.status === "unverifiable") {
            sawRedacted = true;
            lastRefuteReason = res.reason ?? "redacted_lines_intersect";
          } else if (res.reason) {
            lastRefuteReason = res.reason;
          }
        }
        if (resolvedPins.length > 0) {
          pins = resolvedPins;
          matchedLines = resolvedLines;
          rangeSha256 = resolvedPins[0]!.rangeSha256;
          reason = `snapshot evidence pinned (${resolvedPins.length} ref(s)); inferred claim requires Stage B review`;
        } else if (sawRedacted) {
          status = "unverifiable";
          reason = "redacted_lines_intersect";
        } else {
          status = "refuted";
          reason = lastRefuteReason;
        }
      }

      // effective_impact = max(declared_impact, rule_impact) (spec §5.2)
      let ruleImpact: Impact = "low";
      const touched = pins ?? refs.map((r) => ({ path: r.path, startLine: r.startLine, endLine: r.endLine, artifactId: "", rangeSha256: "" }));
      for (const t of touched) {
        if (critical.some((g) => matchGlob(g, t.path))) ruleImpact = "high";
        if (highPaths.some((g) => matchGlob(g, t.path))) ruleImpact = "high";
      }
      let conflict = false;
      if (status === "verified" && rangeSha256 && pins && pins.length > 0) {
        const ownPin = pins[0]!;
        for (const fact of existingFacts) {
          for (const pin of fact.evidencePins) {
            if (pin.path !== ownPin.path) continue;
            if (!rangesOverlap(pin, ownPin)) continue;
            // Same path + overlapping range with a different hash: structural conflict.
            if (pin.rangeSha256 !== rangeSha256) {
              ruleImpact = "high";
              conflict = true;
            }
          }
        }
      }
      const effectiveImpact = maxImpact(declaredImpact, ruleImpact);

      results.push({
        claimId: claim.claimId,
        claimType,
        status,
        method,
        effectiveImpact,
        declaredImpact,
        reason,
        ...(matchedLines ? { matchedLines } : {}),
        ...(rangeSha256 ? { rangeSha256 } : {}),
        ...(pins ? { pins } : {}),
        ...(conflict ? { conflict } : {}),
      });
    }

    return {
      claims: results,
      structuralRejects: results.filter((r) => r.status === "refuted" && r.reason.startsWith("invalid_ref")).length,
      unverifiable: results.filter((r) => r.status === "unverifiable").length,
      tokensUsed: 0,
    };
  }
}
