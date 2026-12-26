import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, sha256Hex } from "./policy.ts";

/** `prev_hash` of the first audit row. */
export const GENESIS_HASH = "0".repeat(64);

export interface AuditHead {
  audit_seq: number;
  row_hash: string;
  ts: string;
}

export interface AuditEntryInput {
  ts?: string;
  trace_id?: string;
  span_id?: string;
  task_id: string;
  agent_id: string;
  branch_id?: string | null;
  action: string;
  target: string;
  policy_sha256: string;
  decision: string;
  approver?: string | null;
  sandbox_level: string;
  outcome: string;
  details?: Record<string, unknown>;
}

export interface AuditEntry {
  audit_seq: number;
  ts: string;
  trace_id?: string;
  span_id?: string;
  task_id: string;
  agent_id: string;
  branch_id?: string | null;
  action: string;
  target: string;
  policy_sha256: string;
  decision: string;
  approver?: string | null;
  sandbox_level: string;
  outcome: string;
  details?: Record<string, unknown>;
  prev_hash: string;
  row_hash: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  length: number;
  head?: AuditHead;
  brokenAtSeq?: number;
  error?: string;
}

/** Deterministic hash of a row excluding `prev_hash` / `row_hash`. */
export function computeAuditRowHash(entry: Omit<AuditEntry, "prev_hash" | "row_hash">): string {
  const payload = {
    audit_seq: entry.audit_seq,
    ts: entry.ts,
    trace_id: entry.trace_id ?? null,
    span_id: entry.span_id ?? null,
    task_id: entry.task_id,
    agent_id: entry.agent_id,
    branch_id: entry.branch_id ?? null,
    action: entry.action,
    target: entry.target,
    policy_sha256: entry.policy_sha256,
    decision: entry.decision,
    approver: entry.approver ?? null,
    sandbox_level: entry.sandbox_level,
    outcome: entry.outcome,
    details: entry.details ?? null,
  };
  return sha256Hex(canonicalJson(payload));
}

/** Verify audit_seq contiguity, prev_hash linkage, and every row_hash. */
export function verifyAuditChain(entries: readonly AuditEntry[]): AuditVerifyResult {
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const expectedSeq = i + 1;
    if (entry.audit_seq !== expectedSeq) {
      return {
        ok: false,
        length: entries.length,
        brokenAtSeq: entry.audit_seq,
        error: `audit_seq discontinuity at index ${i}: expected ${expectedSeq}, got ${entry.audit_seq}`,
      };
    }
    if (entry.prev_hash !== prev) {
      return {
        ok: false,
        length: entries.length,
        brokenAtSeq: entry.audit_seq,
        error: `prev_hash mismatch at audit_seq ${entry.audit_seq}`,
      };
    }
    const expectedHash = computeAuditRowHash(entry);
    if (entry.row_hash !== expectedHash) {
      return {
        ok: false,
        length: entries.length,
        brokenAtSeq: entry.audit_seq,
        error: `row_hash mismatch at audit_seq ${entry.audit_seq}`,
      };
    }
    prev = entry.row_hash;
  }
  const last = entries[entries.length - 1];
  return {
    ok: true,
    length: entries.length,
    head: last ? { audit_seq: last.audit_seq, row_hash: last.row_hash, ts: last.ts } : undefined,
  };
}

export interface AuditChainOptions {
  now?: () => string;
  /** Append-only head export file (should live outside the state directory). */
  headFile?: string;
}

/**
 * Append-only hash-chained audit log (spec §7.8).
 * Every row links to the previous row; the head can be exported externally
 * after each turn to detect offline tampering.
 */
export class AuditChain {
  private readonly entries: AuditEntry[] = [];
  private readonly now: () => string;
  private readonly headFile?: string;

  constructor(opts: AuditChainOptions = {}) {
    this.now = opts.now ?? (() => new Date().toISOString());
    this.headFile = opts.headFile;
  }

  get length(): number {
    return this.entries.length;
  }

  get head(): AuditHead | undefined {
    const last = this.entries[this.entries.length - 1];
    return last ? { audit_seq: last.audit_seq, row_hash: last.row_hash, ts: last.ts } : undefined;
  }

  list(): readonly AuditEntry[] {
    return this.entries;
  }

  append(input: AuditEntryInput): AuditEntry {
    const seq = this.entries.length + 1;
    const prev = this.entries[this.entries.length - 1]?.row_hash ?? GENESIS_HASH;
    const base = {
      audit_seq: seq,
      ts: input.ts ?? this.now(),
      trace_id: input.trace_id,
      span_id: input.span_id,
      task_id: input.task_id,
      agent_id: input.agent_id,
      branch_id: input.branch_id ?? null,
      action: input.action,
      target: input.target,
      policy_sha256: input.policy_sha256,
      decision: input.decision,
      approver: input.approver ?? null,
      sandbox_level: input.sandbox_level,
      outcome: input.outcome,
      details: input.details,
    };
    const rowHash = computeAuditRowHash(base);
    const entry: AuditEntry = { ...base, prev_hash: prev, row_hash: rowHash };
    this.entries.push(entry);
    return entry;
  }

  /** Append a row and refresh the external head export file. */
  appendAndExport(input: AuditEntryInput, filePath?: string): AuditEntry {
    const entry = this.append(input);
    this.exportHead(filePath);
    return entry;
  }

  /** Append the current `(audit_seq, row_hash, ts)` head as one JSONL line. */
  exportHead(filePath?: string): AuditHead {
    const target = filePath ?? this.headFile;
    const head = this.head;
    if (!head) throw new Error("cannot export head of an empty audit chain");
    if (!target) throw new Error("no audit head export path configured");
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, `${JSON.stringify(head)}\n`, { encoding: "utf8", mode: 0o600 });
    return head;
  }

  verify(): AuditVerifyResult {
    return verifyAuditChain(this.entries);
  }
}

export interface HeadExportVerifyResult {
  ok: boolean;
  lines: number;
  head?: AuditHead;
  error?: string;
}

/** Check that every exported head line matches the chain and the last line is the chain head. */
export function verifyAuditHeadExport(
  filePath: string,
  chain: readonly AuditEntry[] | { list(): readonly AuditEntry[] },
): HeadExportVerifyResult {
  const entries: readonly AuditEntry[] = Array.isArray(chain)
    ? (chain as readonly AuditEntry[])
    : (chain as { list(): readonly AuditEntry[] }).list();
  const chainResult = verifyAuditChain(entries);
  if (!chainResult.ok) return { ok: false, lines: 0, error: chainResult.error };
  if (!existsSync(filePath)) return { ok: false, lines: 0, error: "head export file does not exist" };
  const rawLines = readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim().length > 0);
  const bySeq = new Map(entries.map((e) => [e.audit_seq, e]));
  let lastHead: AuditHead | undefined;
  let previousSeq = 0;
  for (let i = 0; i < rawLines.length; i++) {
    let parsed: AuditHead;
    try {
      parsed = JSON.parse(rawLines[i]!) as AuditHead;
    } catch {
      return { ok: false, lines: rawLines.length, error: `invalid JSON at head export line ${i + 1}` };
    }
    if (typeof parsed.audit_seq !== "number" || typeof parsed.row_hash !== "string" || typeof parsed.ts !== "string") {
      return { ok: false, lines: rawLines.length, error: `malformed head export line ${i + 1}` };
    }
    if (parsed.audit_seq <= previousSeq) {
      return { ok: false, lines: rawLines.length, error: `non-monotonic audit_seq in head export line ${i + 1}` };
    }
    const entry = bySeq.get(parsed.audit_seq);
    if (!entry || entry.row_hash !== parsed.row_hash || entry.ts !== parsed.ts) {
      return { ok: false, lines: rawLines.length, error: `head export line ${i + 1} does not match audit chain` };
    }
    previousSeq = parsed.audit_seq;
    lastHead = parsed;
  }
  if (!lastHead || !chainResult.head || lastHead.row_hash !== chainResult.head.row_hash || lastHead.audit_seq !== chainResult.head.audit_seq) {
    return { ok: false, lines: rawLines.length, error: "head export is stale (does not end at chain head)" };
  }
  return { ok: true, lines: rawLines.length, head: lastHead };
}
