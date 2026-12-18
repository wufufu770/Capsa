import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allocateSlot,
  collaborationConfig,
  crossCheckSlots,
  listSlots,
  releaseSlot,
  resetCircuitBreaker,
  revokeLedgerItem,
} from "@capsa/fork-join";
import {
  CasStore,
  insertArtifact,
  insertLedger,
  insertTask,
  listLedgerAll,
  openStateStore,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const POLICY = "cd".repeat(32);
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.length = 0;
});

async function task() {
  const directory = mkdtempSync(join(tmpdir(), "capsa-slot-"));
  directories.push(directory);
  const opened = openStateStore(join(directory, "state.sqlite"));
  const cas = new CasStore(join(directory, "cas"));
  const now = "2026-12-18T01:00:00.000Z";
  const stored = cas.put(Buffer.from("snapshot"));
  await opened.store.immediate((db) => {
    insertTask(db, {
      taskId: "task_slot",
      title: "slots",
      workspaceRealpath: directory,
      workspaceDev: 1,
      workspaceIno: 1,
      userGoal: "read",
      mode: "exec",
      securityBadge: "Native Secure",
      now,
    });
    insertArtifact(db, {
      artifactId: "snap_slot",
      taskId: "task_slot",
      kind: "subset_snapshot",
      sha256: stored.sha256,
      byteSize: stored.byteSize,
      trustClass: "L3",
      taintLevel: "none",
      taintSources: [],
      origin: "read_set",
      now,
    });
    insertArtifact(db, {
      artifactId: "cap_slot",
      taskId: "task_slot",
      kind: "other",
      sha256: stored.sha256,
      byteSize: stored.byteSize,
      trustClass: "L3",
      taintLevel: "none",
      taintSources: [],
      origin: "capsule",
      now,
    });
  });
  return { store: opened.store, now };
}

describe("slot ledger", () => {
  it("lets one of five concurrent creates take the last read-only slot", async () => {
    const { store, now } = await task();
    const config = collaborationConfig();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.immediate((db) =>
          allocateSlot(db, {
            taskId: "task_slot",
            agentId: "agent_main",
            policySha256: POLICY,
            now,
            config,
            constraintsVersion: 1,
            snapshotId: "snap_slot",
            capsuleId: "cap_slot",
            requester: "main",
          }),
        ),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const denied = await store.immediate((db) =>
      allocateSlot(db, {
        taskId: "task_slot",
        agentId: "agent_worker",
        policySha256: POLICY,
        now,
        config,
        constraintsVersion: 1,
        snapshotId: "snap_slot",
        capsuleId: "cap_slot",
        requester: "branch",
      }),
    );
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.reason).toBe("not_main");
    const open = results.find((result) => result.ok);
    if (!open?.ok) throw new Error("expected one slot");
    await store.immediate((db) => {
      releaseSlot(db, {
        taskId: "task_slot",
        agentId: "agent_main",
        branchId: open.branchId,
        reason: "completed",
        policySha256: POLICY,
        now,
      });
    });
    const again = await store.immediate((db) =>
      allocateSlot(db, {
        taskId: "task_slot",
        agentId: "agent_main",
        policySha256: POLICY,
        now,
        config,
        constraintsVersion: 1,
        snapshotId: "snap_slot",
        capsuleId: "cap_slot",
        requester: "main",
      }),
    );
    expect(again.ok).toBe(true);
    const slots = await store.immediate((db) => listSlots(db, "task_slot"));
    expect(slots).toHaveLength(2);
    const row = await store.immediate(
      (db) =>
        db.prepare("SELECT spawns_used FROM tasks WHERE task_id = ?").get("task_slot") as {
          spawns_used: number;
        },
    );
    expect(row.spawns_used).toBe(2);
    store.close();
  });

  it("quarantines a mismatched live process and cascades a revoke", async () => {
    const { store, now } = await task();
    const healthy = await crossCheckSlots(store, "task_slot", [], now);
    expect(healthy.ok).toBe(true);
    const quarantined = await crossCheckSlots(store, "task_slot", ["br_extra"], now);
    expect(quarantined).toEqual({ ok: false, status: "quarantined" });
    await store.immediate((db) => {
      insertLedger(db, {
        itemId: "fact_a",
        taskId: "task_slot",
        trustClass: "F",
        kind: "observation",
        text: "alpha",
        mergedBy: "runtime",
        dependsOn: [],
        now,
      });
      insertLedger(db, {
        itemId: "fact_b",
        taskId: "task_slot",
        trustClass: "F",
        kind: "assertion",
        text: "beta",
        mergedBy: "stage_b",
        dependsOn: ["fact_a"],
        now,
      });
    });
    const changed = await revokeLedgerItem(store, {
      taskId: "task_slot",
      itemId: "fact_a",
      reason: "review",
      revokedBy: "user",
      policySha256: POLICY,
      now,
    });
    expect(changed).toEqual(expect.arrayContaining(["fact_a", "fact_b"]));
    const rows = await store.immediate((db) => listLedgerAll(db, "task_slot"));
    expect(rows.find((row) => row.item_id === "fact_a")?.status).toBe("revoked");
    expect(rows.find((row) => row.item_id === "fact_b")?.status).toBe("needs_reverify");
    await resetCircuitBreaker(store, { taskId: "task_slot", policySha256: POLICY, now });
    const tripped = await store.immediate(
      (db) =>
        db.prepare("SELECT breaker_tripped FROM tasks WHERE task_id = ?").get("task_slot") as {
          breaker_tripped: number;
        },
    );
    expect(tripped.breaker_tripped).toBe(0);
    store.close();
  });
});
