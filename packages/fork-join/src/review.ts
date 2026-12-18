import { assessPin, type EvidencePin, fileLines } from "@capsa/shared-types";
import {
  invalidateLedgerItems,
  listAudit,
  listLedgerAll,
  parseEvidencePinsJson,
  type StateStore,
  updateTaskStatus,
} from "@capsa/state-store";
import { appendForkAudit } from "./audit.js";
import { listSlots, resetBreakerRecord } from "./slots.js";

export async function revokeLedgerItem(
  store: StateStore,
  input: {
    readonly taskId: string;
    readonly itemId: string;
    readonly reason: string;
    readonly revokedBy: string;
    readonly policySha256: string;
    readonly now: string;
  },
): Promise<string[]> {
  return store.immediate((db) => {
    const changed = invalidateLedgerItems(db, input.taskId, [input.itemId], "revoked", {
      now: input.now,
      reason: input.reason,
      revokedBy: input.revokedBy,
    });
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.revokedBy,
      eventType: "ledger.revoke",
      policySha256: input.policySha256,
      payload: { itemId: input.itemId, changed },
      now: input.now,
    });
    return changed;
  });
}

export async function resetCircuitBreaker(
  store: StateStore,
  input: {
    readonly taskId: string;
    readonly policySha256: string;
    readonly now: string;
  },
): Promise<void> {
  await store.immediate((db) => {
    resetBreakerRecord(db, {
      taskId: input.taskId,
      agentId: "user",
      policySha256: input.policySha256,
      now: input.now,
    });
  });
}

export async function markStaleFacts(
  store: StateStore,
  input: {
    readonly taskId: string;
    readonly files: ReadonlyMap<
      string,
      { readonly text: string; readonly redactedLines: readonly number[] }
    >;
    readonly now: string;
  },
): Promise<string[]> {
  return store.immediate((db) => {
    const seeds: string[] = [];
    for (const row of listLedgerAll(db, input.taskId)) {
      if (row.status !== "active" || row.trust_class !== "F") continue;
      const pins = parseEvidencePinsJson(row.evidence_pins_json);
      if (pins.some((pin) => pinIsStale(pin, input.files))) seeds.push(row.item_id);
    }
    if (seeds.length === 0) return [];
    return invalidateLedgerItems(db, input.taskId, seeds, "needs_reverify", { now: input.now });
  });
}

function pinIsStale(
  pin: EvidencePin,
  files: ReadonlyMap<string, { readonly text: string; readonly redactedLines: readonly number[] }>,
): boolean {
  const file = files.get(pin.path);
  if (!file) return true;
  const freshness = assessPin(pin, {
    lines: fileLines(file.text),
    redactedLines: file.redactedLines,
  });
  return freshness !== "fresh";
}

/** More live process ids than open slots, or a slot row without its allocate audit, quarantines the task. */
export async function crossCheckSlots(
  store: StateStore,
  taskId: string,
  liveProcessIds: readonly string[],
  now: string,
): Promise<{ readonly ok: boolean; readonly status: string }> {
  return store.immediate((db) => {
    const slots = listSlots(db, taskId);
    const allocated = listAudit(db).filter(
      (row) => row.task_id === taskId && row.event_type === "slot.allocate",
    );
    const open = new Set(
      slots.filter((slot) => slot.released_at === null).map((slot) => slot.branch_id),
    );
    const extraProcess = liveProcessIds.some((id) => !open.has(id));
    const auditMismatch = allocated.length !== slots.length;
    if (!extraProcess && !auditMismatch) return { ok: true, status: "ok" };
    updateTaskStatus(db, taskId, "quarantined", now);
    return { ok: false, status: "quarantined" };
  });
}
