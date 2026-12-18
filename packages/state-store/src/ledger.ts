import type { EvidencePin } from "@capsa/shared-types";
import { cascadeInvalidate, type LedgerGraphNode } from "@capsa/shared-types";
import { StateStoreError } from "./errors.js";
import { type LedgerRow, listLedgerAll } from "./records.js";
import type { SqliteHandle } from "./sqlite.js";

export function parseDependsOnJson(json: string | null): string[] {
  if (json === null) {
    throw new StateStoreError("LEDGER_DEPENDS", "depends_on cannot be null.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new StateStoreError("LEDGER_DEPENDS", "depends_on must be a JSON array of ids.");
  }
  if (parsed === null) {
    throw new StateStoreError("LEDGER_DEPENDS", "depends_on cannot be null.");
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new StateStoreError("LEDGER_DEPENDS", "depends_on must be a JSON array of ids.");
  }
  return parsed;
}

export function parseEvidencePinsJson(json: string | null): EvidencePin[] {
  if (json === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new StateStoreError("LEDGER_PIN", "evidence_pins_json is not valid JSON.");
  }
  if (!Array.isArray(parsed)) {
    throw new StateStoreError("LEDGER_PIN", "evidence pins must be a JSON array.");
  }
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new StateStoreError("LEDGER_PIN", "An evidence pin must be an object.");
    }
    const record = item as Record<string, unknown>;
    const snapshotId = record.snapshotId;
    const path = record.path;
    const startLine = record.startLine;
    const endLine = record.endLine;
    const rangeSha256 = record.rangeSha256;
    if (
      typeof snapshotId !== "string" ||
      typeof path !== "string" ||
      typeof startLine !== "number" ||
      typeof endLine !== "number" ||
      typeof rangeSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(rangeSha256)
    ) {
      throw new StateStoreError(
        "LEDGER_PIN",
        "An evidence pin needs snapshotId, path, line range, and a sha256.",
      );
    }
    const pin: EvidencePin = {
      snapshotId,
      path,
      startLine,
      endLine,
      rangeSha256,
      ...(typeof record.commitRef === "string" ? { commitRef: record.commitRef } : {}),
    };
    return pin;
  });
}

function graphNode(row: LedgerRow): LedgerGraphNode {
  const status = row.status;
  const allowed =
    status === "active" ||
    status === "needs_reverify" ||
    status === "superseded" ||
    status === "revoked"
      ? status
      : "active";
  return {
    id: row.item_id,
    dependsOn: parseDependsOnJson(row.depends_on_json),
    status: allowed,
  };
}

/**
 * Mark a fact revoked or stale, then BFS-mark downstream dependents `needs_reverify`
 * inside the caller's transaction.
 */
export function invalidateLedgerItems(
  db: SqliteHandle,
  taskId: string,
  seedIds: readonly string[],
  seedStatus: "needs_reverify" | "revoked",
  meta: { now: string; reason?: string; revokedBy?: string },
): string[] {
  const rows = listLedgerAll(db, taskId);
  const byId = new Map(rows.map((row) => [row.item_id, row]));
  for (const seed of seedIds) {
    if (!byId.has(seed)) {
      throw new StateStoreError("LEDGER_NOT_FOUND", `Ledger item ${seed} is not in this task.`);
    }
  }
  const updates = cascadeInvalidate(rows.map(graphNode), seedIds, seedStatus);
  if (updates.size === 0) return [];
  let touchedConstraint = false;
  const changed: string[] = [];
  for (const [id, status] of updates) {
    const row = byId.get(id);
    if (!row) continue;
    if (row.kind === "constraint") touchedConstraint = true;
    db.prepare(
      `UPDATE ledger_items
       SET status = ?, updated_at = ?, rev = rev + 1,
           revoked_by = CASE WHEN ? = 'revoked' THEN ? ELSE revoked_by END,
           revoke_reason = COALESCE(?, revoke_reason)
       WHERE item_id = ? AND task_id = ?`,
    ).run(status, meta.now, status, meta.revokedBy ?? null, meta.reason ?? null, id, taskId);
    changed.push(id);
  }
  db.prepare(
    `UPDATE tasks
     SET ledger_version = ledger_version + 1,
         constraints_version = constraints_version + ?,
         updated_at = ?
     WHERE task_id = ?`,
  ).run(touchedConstraint ? 1 : 0, meta.now, taskId);
  return changed;
}
