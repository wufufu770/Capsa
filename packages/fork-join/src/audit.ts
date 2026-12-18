import { AUDIT_GENESIS, auditRowHash } from "@capsa/security-kernel";
import { CapsaError } from "@capsa/shared-types";
import { insertAudit, latestAudit, type SqliteHandle } from "@capsa/state-store";

export function appendForkAudit(
  db: SqliteHandle,
  row: {
    readonly taskId: string;
    readonly agentId: string;
    readonly eventType: string;
    readonly policySha256: string;
    readonly payload: Record<string, unknown>;
    readonly now: string;
  },
): number {
  const previous = latestAudit(db);
  const prevHash = previous?.row_hash ?? AUDIT_GENESIS;
  const auditSeq = (previous?.audit_seq ?? 0) + 1;
  const payloadJson = JSON.stringify(row.payload);
  const rowHash = auditRowHash({
    auditSeq,
    taskId: row.taskId,
    agentId: row.agentId,
    eventType: row.eventType,
    policySha256: row.policySha256,
    payloadJson,
    prevHash,
    createdAt: row.now,
  });
  const inserted = insertAudit(db, {
    taskId: row.taskId,
    agentId: row.agentId,
    eventType: row.eventType,
    policySha256: row.policySha256,
    payloadJson,
    prevHash,
    rowHash,
    now: row.now,
  });
  if (inserted !== auditSeq) {
    throw new CapsaError("AUDIT_CHAIN", `audit sequence ${inserted} did not match ${auditSeq}.`);
  }
  return inserted;
}
