import { createHash } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export const AUDIT_GENESIS = "0".repeat(64);

export interface AuditLink {
  readonly auditSeq: number;
  readonly taskId: string;
  readonly agentId: string;
  readonly eventType: string;
  readonly policySha256: string;
  readonly payloadJson: string;
  readonly prevHash: string;
  readonly rowHash: string;
  readonly createdAt: string;
}

export function auditRowHash(row: {
  auditSeq: number;
  taskId: string;
  agentId: string;
  eventType: string;
  policySha256: string;
  payloadJson: string;
  prevHash: string;
  createdAt: string;
}): string {
  const body = [
    String(row.auditSeq),
    row.taskId,
    row.agentId,
    row.eventType,
    row.policySha256,
    row.payloadJson,
    row.prevHash,
    row.createdAt,
  ].join("\n");
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export function verifyAuditChain(rows: readonly AuditLink[]):
  | { ok: true }
  | {
      ok: false;
      auditSeq: number;
      reason: string;
    } {
  let previous = AUDIT_GENESIS;
  let lastSeq = 0;
  for (const row of rows) {
    if (row.auditSeq !== lastSeq + 1) {
      return {
        ok: false,
        auditSeq: row.auditSeq,
        reason: `audit_seq ${row.auditSeq} is not ${lastSeq + 1}`,
      };
    }
    if (row.prevHash !== previous) {
      return {
        ok: false,
        auditSeq: row.auditSeq,
        reason: "prev_hash does not match the previous row_hash",
      };
    }
    const expected = auditRowHash(row);
    if (expected !== row.rowHash) {
      return { ok: false, auditSeq: row.auditSeq, reason: "row_hash does not match the payload" };
    }
    previous = row.rowHash;
    lastSeq = row.auditSeq;
  }
  return { ok: true };
}

/** Append-only chain head outside the state directory. */
export function appendChainHead(
  filePath: string,
  auditSeq: number,
  rowHash: string,
  createdAt: string,
): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const fd = openSync(filePath, "a", 0o600);
  try {
    writeSync(fd, `${auditSeq} ${rowHash} ${createdAt}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
