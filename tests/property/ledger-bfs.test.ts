import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cascadeInvalidate, type LedgerGraphNode } from "@capsa/shared-types";
import {
  insertLedger,
  insertTask,
  invalidateLedgerItems,
  listLedgerAll,
  openStateStore,
  StateStoreError,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function descendants(nodes: readonly LedgerGraphNode[], seed: string): Set<string> {
  const downstream = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      const list = downstream.get(dependency) ?? [];
      list.push(node.id);
      downstream.set(dependency, list);
    }
  }
  const seen = new Set<string>();
  const queue = [seed];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    for (const child of downstream.get(id) ?? []) queue.push(child);
  }
  return seen;
}

describe("ledger in-memory BFS cascade", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("invalidates a diamond once and stops on a cycle", () => {
    const diamond: LedgerGraphNode[] = [
      { id: "D", dependsOn: [], status: "active" },
      { id: "B", dependsOn: ["D"], status: "active" },
      { id: "C", dependsOn: ["D"], status: "active" },
      { id: "A", dependsOn: ["B", "C"], status: "active" },
    ];
    const faded = cascadeInvalidate(diamond, ["D"], "needs_reverify");
    expect([...faded.keys()].sort()).toEqual(["A", "B", "C", "D"]);
    expect(faded.get("D")).toBe("needs_reverify");
    expect(faded.get("A")).toBe("needs_reverify");

    const cycle: LedgerGraphNode[] = [
      { id: "A", dependsOn: ["B"], status: "active" },
      { id: "B", dependsOn: ["A"], status: "active" },
      { id: "C", dependsOn: [], status: "active" },
    ];
    const revoked = cascadeInvalidate(cycle, ["A"], "revoked");
    expect(revoked.get("A")).toBe("revoked");
    expect(revoked.get("B")).toBe("needs_reverify");
    expect(revoked.has("C")).toBe(false);

    const skipped: LedgerGraphNode[] = [
      { id: "D", dependsOn: [], status: "active" },
      { id: "B", dependsOn: ["D"], status: "revoked" },
      { id: "A", dependsOn: ["B"], status: "active" },
    ];
    const throughRevoked = cascadeInvalidate(skipped, ["D"], "needs_reverify");
    expect(throughRevoked.has("B")).toBe(false);
    expect(throughRevoked.get("A")).toBe("needs_reverify");
  });

  it("matches reachability on random DAGs and still terminates with a back edge", () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const random = mulberry32(1_000 + trial);
      const count = 2 + Math.floor(random() * 16);
      const nodes: LedgerGraphNode[] = [];
      for (let index = 0; index < count; index += 1) {
        const dependsOn: string[] = [];
        for (let earlier = 0; earlier < index; earlier += 1) {
          if (random() < 0.35) dependsOn.push(`n${earlier}`);
        }
        nodes.push({ id: `n${index}`, dependsOn, status: "active" });
      }
      const seed = `n${Math.floor(random() * count)}`;
      const updates = cascadeInvalidate(
        nodes,
        [seed],
        trial % 2 === 0 ? "revoked" : "needs_reverify",
      );
      const reach = descendants(nodes, seed);
      expect(updates.size).toBeLessThanOrEqual(count);
      expect(updates.get(seed)).toBe(trial % 2 === 0 ? "revoked" : "needs_reverify");
      for (const id of reach) {
        if (id === seed) continue;
        expect(updates.get(id)).toBe("needs_reverify");
      }
      for (const node of nodes) {
        if (!reach.has(node.id)) expect(updates.has(node.id)).toBe(false);
      }
      const cyclic = nodes.map((node) =>
        node.id === "n0" ? { ...node, dependsOn: [`n${count - 1}`] } : node,
      );
      const cycled = cascadeInvalidate(cyclic, ["n0"], "revoked");
      expect(cycled.size).toBeLessThanOrEqual(count);
      expect(cycled.get("n0")).toBe("revoked");
    }
  });

  it("persists the cascade and rejects a D observation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "capsa-ledger-"));
    directories.push(directory);
    const opened = openStateStore(join(directory, "state.sqlite"));
    const now = "2026-12-18T00:00:00.000Z";
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_ledger",
          title: "ledger",
          workspaceRealpath: directory,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "ledger",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        insertLedger(db, {
          itemId: "fact_d",
          taskId: "task_ledger",
          trustClass: "F",
          kind: "observation",
          text: "engine: postgres",
          dependsOn: [],
          mergedBy: "runtime",
          now,
        });
        insertLedger(db, {
          itemId: "fact_b",
          taskId: "task_ledger",
          trustClass: "F",
          kind: "assertion",
          text: "pool leaks",
          dependsOn: ["fact_d"],
          mergedBy: "stage_b",
          now,
        });
        insertLedger(db, {
          itemId: "fact_c",
          taskId: "task_ledger",
          trustClass: "F",
          kind: "assertion",
          text: "config is low",
          dependsOn: ["fact_d"],
          mergedBy: "stage_b",
          now,
        });
        insertLedger(db, {
          itemId: "dec_a",
          taskId: "task_ledger",
          trustClass: "D",
          kind: "decision",
          text: "inspect the pool",
          dependsOn: ["fact_b", "fact_c"],
          mergedBy: "main",
          now,
        });
        const changed = invalidateLedgerItems(db, "task_ledger", ["fact_d"], "needs_reverify", {
          now,
          reason: "file changed",
        });
        expect(changed.sort()).toEqual(["dec_a", "fact_b", "fact_c", "fact_d"]);
        const rows = listLedgerAll(db, "task_ledger");
        expect(rows.find((row) => row.item_id === "fact_d")?.status).toBe("needs_reverify");
        expect(rows.find((row) => row.item_id === "dec_a")?.status).toBe("needs_reverify");
        expect(() =>
          insertLedger(db, {
            taskId: "task_ledger",
            trustClass: "D",
            kind: "observation",
            text: "illegal",
            dependsOn: [],
            now,
          }),
        ).toThrow(StateStoreError);
        expect(() =>
          insertLedger(db, {
            taskId: "task_ledger",
            trustClass: "F",
            kind: "observation",
            text: "null deps",
            dependsOn: null,
            now,
          }),
        ).toThrow(/cannot be null/);
      });
    } finally {
      opened.store.close();
    }
  });
});
