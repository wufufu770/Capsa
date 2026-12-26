import { redactLines } from "@capsa/security-kernel";
import { canonicalJson, sha256Hex } from "@capsa/state-store";
import type { AuditRow, Repositories } from "@capsa/state-store";

/**
 * Hash-chained audit writer (spec §7.8).
 *
 * Each row commits to the previous row hash, so any edit/delete breaks the
 * chain. The chain is per task; the genesis prev_hash is 64 zeros.
 */
export const GENESIS_HASH = "0".repeat(64);

export function computeAuditRowHash(input: {
  prevHash: string;
  taskId: string;
  agentId: string;
  eventType: string;
  policySha256: string;
  payloadJson: string;
  createdAt: string;
}): string {
  return sha256Hex(
    [input.prevHash, input.taskId, input.agentId, input.eventType, input.policySha256, input.payloadJson, input.createdAt].join("\n"),
  );
}

export interface AppendAuditInput {
  taskId: string;
  agentId: string;
  eventType: string;
  payload: unknown;
  /** Policy digest; defaults to 64 zeros for events not tied to a policy eval. */
  policySha256?: string;
  now?: () => string;
}

const SENSITIVE_AUDIT_KEY = /(?:^|[_-])(?:base64|image[_-]?base64|api[_-]?key|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key|credential)$/i;

/** Recursively redact secrets and base64 image payloads before writing to audit logs. */
export function redactAuditPayload(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[TRUNCATED]";
  if (typeof value === "string") {
    return redactLines(value, { disableEntropy: true }).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditPayload(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (SENSITIVE_AUDIT_KEY.test(k) && typeof v === "string" && v.length > 0 && !v.startsWith("[REDACTED")) {
        out[k] = "[REDACTED:sensitive_field]";
      } else {
        out[k] = redactAuditPayload(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export async function appendAudit(repos: Repositories, input: AppendAuditInput): Promise<AuditRow> {
  const createdAt = (input.now ?? (() => new Date().toISOString()))();
  const policySha256 = input.policySha256 ?? "0".repeat(64);
  const payloadJson = canonicalJson(redactAuditPayload(input.payload ?? {}));
  // The chain head read and the insert share one transaction, so concurrent
  // appends can never fork the hash chain.
  return repos.audit.appendChained(
    {
      task_id: input.taskId,
      agent_id: input.agentId,
      event_type: input.eventType,
      policy_sha256: policySha256,
      payload_json: payloadJson,
      created_at: createdAt,
    },
    (prevHash) =>
      computeAuditRowHash({
        prevHash,
        taskId: input.taskId,
        agentId: input.agentId,
        eventType: input.eventType,
        policySha256,
        payloadJson,
        createdAt,
      }),
  );
}

/** Verify a task's audit chain; returns the first broken index if any. */
export function verifyAuditRows(rows: AuditRow[]): { ok: boolean; checked: number; brokenAt?: number; reason?: string } {
  let prev = GENESIS_HASH;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.prev_hash !== prev) return { ok: false, checked: i, brokenAt: i, reason: `prev_hash mismatch at row ${i}` };
    const expected = computeAuditRowHash({
      prevHash: prev,
      taskId: row.task_id,
      agentId: row.agent_id,
      eventType: row.event_type,
      policySha256: row.policy_sha256,
      payloadJson: row.payload_json,
      createdAt: row.created_at,
    });
    if (expected !== row.row_hash) return { ok: false, checked: i + 1, brokenAt: i, reason: `row_hash mismatch at row ${i}` };
    prev = row.row_hash;
  }
  return { ok: true, checked: rows.length };
}
