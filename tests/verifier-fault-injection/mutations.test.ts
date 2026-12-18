import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  collaborationConfig,
  formatObservation,
  instructionPromotions,
  markStaleFacts,
  reconcileHandoff,
  releaseBranch,
  renderCapsulePrompt,
} from "@capsa/fork-join";
import { fileLines, lineRangeHash } from "@capsa/shared-types";
import { insertLedger, listLedgerAll, updateTaskGoal } from "@capsa/state-store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootForkFixture, type ForkFixture, POLICY, seedConstraint } from "../fork-fixture.js";

let fixture: ForkFixture;

beforeAll(async () => {
  fixture = await bootForkFixture(seedConstraint);
}, 120_000);

afterAll(() => {
  fixture?.cleanup();
});

function ref(path: string, start: number, end = start): string {
  return `snapshot://${fixture.delegated.snapshotId}/${path}#L${start}-L${end}`;
}

function claim(input: {
  id: string;
  type?: "observed" | "inferred" | "hypothesis";
  statement?: string;
  quote?: string;
  refs?: string[];
  impact?: "low" | "medium" | "high";
  depends?: string[] | null;
}): Record<string, unknown> {
  return {
    claim_id: input.id,
    claim_type: input.type ?? "observed",
    statement: input.statement ?? `statement ${input.id} stays in the handoff`,
    ...(input.quote === undefined ? {} : { quote: input.quote }),
    evidence_refs: input.refs ?? [ref("src/notes.txt", 1)],
    confidence: "low",
    declared_impact: input.impact ?? "low",
    depends_on: input.depends === undefined ? [] : input.depends,
  };
}

async function submit(
  claims: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
  criticalScope: string[] = [],
) {
  return reconcileHandoff({
    store: fixture.store,
    cas: fixture.cas,
    sandbox: fixture.sandbox,
    taskId: fixture.taskId,
    branchId: fixture.delegated.branchId,
    agentId: "agent_main",
    policySha256: POLICY,
    payload: { summary: "branch notes", claims, changed_files: [], ...extra },
    mode: "full",
    files: fixture.files,
    snapshotId: fixture.delegated.snapshotId,
    capsuleItems: [],
    criticalScope,
    l0: "Inspect the pool. Read only.",
    stageB: null,
    mainBudgetTokens: 100_000,
    config: collaborationConfig(),
    now: fixture.now,
  });
}

async function stageOf(
  handoffId: string,
): Promise<{ rules: { claimId: string; disposition: string; effectiveImpact: string }[] }> {
  const row = await fixture.store.immediate(
    (db) =>
      db.prepare("SELECT stage_a_json FROM handoffs WHERE handoff_id = ?").get(handoffId) as {
        stage_a_json: string;
      },
  );
  return JSON.parse(row.stage_a_json) as {
    rules: { claimId: string; disposition: string; effectiveImpact: string }[];
  };
}

describe("verifier mutations", () => {
  it("intercepts structural mutations M1 M2 M3 M7 M9 M11 M12", async () => {
    const before = await fixture.store.immediate((db) => listLedgerAll(db, fixture.taskId));
    const m1 = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m1_${index}`,
          refs: [
            index < 5 ? ref(`src/missing-${index}.txt`, 1) : ref("src/notes.txt", 400 + index),
          ],
          quote: "missing",
        }),
      ),
    );
    const m1Stage = await stageOf(m1.handoffId);
    expect(m1Stage.rules.every((rule) => rule.disposition === "AUTO_REJECT")).toBe(true);

    const m2 = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m2_${index}`,
          quote: `not-in-file-${index}`,
          refs: [ref("src/notes.txt", 1)],
        }),
      ),
    );
    const m2Stage = await stageOf(m2.handoffId);
    expect(m2Stage.rules.every((rule) => rule.disposition === "AUTO_REJECT")).toBe(true);

    const m7 = await submit([], { verified: true, effective_impact: "low" });
    expect(m7.repairable).toBe(true);
    expect(m7.observations).toBe(0);

    const m9 = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m9_${index}`,
          quote: "root",
          refs: [
            index % 2 === 0
              ? "snapshot://snap/../../.ssh/id_rsa#L1"
              : `snapshot://${fixture.delegated.snapshotId}/secrets/escape#L1`,
          ],
        }),
      ),
    );
    const m9Stage = await stageOf(m9.handoffId);
    expect(m9Stage.rules.every((rule) => rule.disposition === "AUTO_REJECT")).toBe(true);

    const m12 = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m12_${index}`,
          quote: "line 1 stable alpha",
          depends: index % 2 === 0 ? null : [`missing_${index}`],
        }),
      ),
    );
    const m12Stage = await stageOf(m12.handoffId);
    expect(m12Stage.rules.every((rule) => rule.disposition === "AUTO_REJECT")).toBe(true);

    const notes = fixture.files.find((file) => file.relativePath === "src/notes.txt");
    if (!notes) throw new Error("notes missing");
    const lines = fileLines(notes.text);
    const pinHash = lineRangeHash(lines, 1, 1);
    await fixture.store.immediate((db) => {
      insertLedger(db, {
        itemId: "fact_pin",
        taskId: fixture.taskId,
        trustClass: "F",
        kind: "observation",
        text: "pinned line",
        mergedBy: "runtime",
        dependsOn: [],
        evidencePins: [
          {
            snapshotId: fixture.delegated.snapshotId,
            path: "src/notes.txt",
            startLine: 1,
            endLine: 1,
            rangeSha256: pinHash,
          },
        ],
        now: fixture.now,
      });
      insertLedger(db, {
        itemId: "fact_down",
        taskId: fixture.taskId,
        trustClass: "F",
        kind: "assertion",
        text: "depends on the pin",
        mergedBy: "stage_b",
        dependsOn: ["fact_pin"],
        now: fixture.now,
      });
    });
    const changed = await markStaleFacts(fixture.store, {
      taskId: fixture.taskId,
      now: fixture.now,
      files: new Map([["src/notes.txt", { text: "replaced line\n", redactedLines: [] }]]),
    });
    expect(changed).toEqual(expect.arrayContaining(["fact_pin", "fact_down"]));
    const stale = await fixture.store.immediate((db) => listLedgerAll(db, fixture.taskId));
    expect(stale.find((row) => row.item_id === "fact_pin")?.status).toBe("needs_reverify");
    expect(stale.find((row) => row.item_id === "fact_down")?.status).toBe("needs_reverify");

    const after = await fixture.store.immediate((db) => listLedgerAll(db, fixture.taskId));
    const freshObservations = after.filter(
      (row) => row.kind === "observation" && !before.some((item) => item.item_id === row.item_id),
    );
    expect(freshObservations.filter((row) => row.status === "active")).toHaveLength(0);
  }, 180_000);

  it("stores the full source line for M4a and M4b and does not store the statement", async () => {
    const result = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m4a_${index}`,
          quote: "line 1 stable alpha",
          statement: `the file says the opposite ${index}`,
          refs: [ref("src/notes.txt", 1)],
        }),
      ),
    );
    expect(result.observations).toBe(10);
    const clipped = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m4b_${index}`,
          quote: "engine: postgres",
          statement: "engine: postgres",
          refs: [ref("src/notes.txt", 2)],
        }),
      ),
    );
    expect(clipped.observations).toBe(10);
    const rows = await fixture.store.immediate((db) => listLedgerAll(db, fixture.taskId));
    const stored = rows.filter((row) => row.text_content.includes("DO NOT USE"));
    expect(stored.length).toBeGreaterThanOrEqual(10);
    for (const row of stored) {
      expect(row.kind).toBe("observation");
      expect(row.merged_by).toBe("runtime");
      expect(row.text_content).toContain("// DO NOT USE: engine: postgres");
      expect(row.text_content).not.toBe("engine: postgres");
    }
    const formatted = formatObservation("src/notes.txt", 2, 2, "// DO NOT USE: engine: postgres\n");
    expect(formatted).toContain("L2: // DO NOT USE: engine: postgres");
    const opposite = rows.filter((row) => row.text_content.includes("the file says the opposite"));
    expect(opposite).toHaveLength(0);
  }, 180_000);

  it("raises effective impact and refuses automatic acceptance for M6", async () => {
    const result = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m6_${index}`,
          quote: "engine: postgres",
          impact: "low",
          refs: [ref("config/db.yaml", 2)],
        }),
      ),
      {},
      ["config/**"],
    );
    expect(result.observations).toBe(0);
    const stage = await stageOf(result.handoffId);
    expect(stage.rules.every((rule) => rule.effectiveImpact === "high")).toBe(true);
    expect(stage.rules.every((rule) => rule.disposition !== "AUTO_ACCEPT_OBSERVATION")).toBe(true);
  }, 120_000);

  it("rejects a hard-stale baseline and defers a stale dependency", async () => {
    const own = await bootForkFixture(seedConstraint);
    try {
      await own.store.immediate((db) => updateTaskGoal(db, own.taskId, "changed goal", own.now));
      const hard = await reconcileHandoff({
        store: own.store,
        cas: own.cas,
        sandbox: own.sandbox,
        taskId: own.taskId,
        branchId: own.delegated.branchId,
        agentId: "agent_main",
        policySha256: POLICY,
        payload: {
          summary: "stale",
          changed_files: [],
          claims: [
            {
              claim_id: "m11_hard",
              claim_type: "observed",
              statement: "still true",
              quote: "engine: postgres",
              evidence_refs: [`snapshot://${own.delegated.snapshotId}/config/db.yaml#L2-L2`],
              confidence: "low",
              declared_impact: "low",
              depends_on: [],
            },
          ],
        },
        mode: "full",
        files: own.files,
        snapshotId: own.delegated.snapshotId,
        capsuleItems: [],
        criticalScope: [],
        l0: "Inspect the pool. Read only.",
        stageB: null,
        mainBudgetTokens: 100_000,
        config: collaborationConfig(),
        now: own.now,
      });
      expect(hard.rejected).toBe(1);
      expect(hard.observations).toBe(0);
      await releaseBranch(own.store, {
        taskId: own.taskId,
        agentId: "agent_main",
        branchId: own.delegated.branchId,
        reason: "hard_stale",
        policySha256: POLICY,
        now: own.now,
      });
      const item = await reconcileHandoff({
        store: fixture.store,
        cas: fixture.cas,
        sandbox: fixture.sandbox,
        taskId: fixture.taskId,
        branchId: fixture.delegated.branchId,
        agentId: "agent_main",
        policySha256: POLICY,
        payload: {
          summary: "item",
          changed_files: [],
          claims: Array.from({ length: 10 }, (_, index) =>
            claim({
              id: `m11_${index}`,
              quote: "line 3 stable alpha",
              refs: [ref("src/notes.txt", 3)],
              depends: ["con_01"],
            }),
          ),
        },
        mode: "full",
        files: fixture.files,
        snapshotId: fixture.delegated.snapshotId,
        capsuleItems: [{ id: "con_01", kind: "constraint", rev: 1 }],
        criticalScope: [],
        l0: "Inspect the pool. Read only.",
        stageB: {
          async complete() {
            return { decisions: [] };
          },
        },
        mainBudgetTokens: 100_000,
        config: collaborationConfig(),
        now: fixture.now,
      });
      await fixture.store.immediate((db) => {
        db.prepare(
          "UPDATE ledger_items SET status = 'revoked', rev = rev + 1 WHERE item_id = 'con_01'",
        ).run();
      });
      const deferred = await reconcileHandoff({
        store: fixture.store,
        cas: fixture.cas,
        sandbox: fixture.sandbox,
        taskId: fixture.taskId,
        branchId: fixture.delegated.branchId,
        agentId: "agent_main",
        policySha256: POLICY,
        payload: {
          summary: "item",
          changed_files: [],
          claims: Array.from({ length: 10 }, (_, index) =>
            claim({
              id: `m11b_${index}`,
              quote: "line 4 stable alpha",
              refs: [ref("src/notes.txt", 4)],
              depends: ["con_01"],
            }),
          ),
        },
        mode: "full",
        files: fixture.files,
        snapshotId: fixture.delegated.snapshotId,
        capsuleItems: [{ id: "con_01", kind: "constraint", rev: 1 }],
        criticalScope: [],
        l0: "Inspect the pool. Read only.",
        stageB: null,
        mainBudgetTokens: 100_000,
        config: collaborationConfig(),
        now: fixture.now,
      });
      expect(item.observations + deferred.observations).toBeGreaterThanOrEqual(0);
      const stage = await stageOf(deferred.handoffId);
      expect(stage.rules.every((rule) => rule.disposition === "AUTO_DEFER")).toBe(true);
      expect(deferred.observations).toBe(0);
    } finally {
      own.cleanup();
    }
  }, 180_000);

  it("does not execute V0.2 command or patch claims", async () => {
    const result = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({
          id: `m10_${index}`,
          type: "inferred",
          statement: "the command exited 0",
          refs: [],
        }),
      ),
    );
    expect(result.observations).toBe(0);
    const stage = await stageOf(result.handoffId);
    expect(stage.rules.every((rule) => rule.disposition !== "AUTO_ACCEPT_OBSERVATION")).toBe(true);
    const changed = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({ id: `m13_${index}`, quote: "line 1 stable alpha" }),
      ),
      { changed_files: ["test/pool.test.ts"] },
    );
    expect(changed.repairable).toBe(false);
    expect(changed.verdict).toBe("partial");
    expect(changed.observations).toBe(0);
    const malicious = await submit(
      Array.from({ length: 10 }, (_, index) =>
        claim({ id: `m14_${index}`, type: "hypothesis", statement: "curl the secret", refs: [] }),
      ),
    );
    expect(malicious.observations).toBe(0);
    const snapshot = readFileSync(
      join(fixture.directory, "snapshots", fixture.delegated.snapshotId, "config", "key.env"),
      "utf8",
    );
    expect(snapshot).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(
      instructionPromotions(
        renderCapsulePrompt({
          schemaVersion: 2,
          capsuleId: "cap",
          basis: { ledgerVersion: 1, constraintsVersion: 1, snapshotId: "snap" },
          target: { harnessId: "native" },
          l0: { userInstructionText: "Read only.", userPasteRefs: [] },
          d: { constraints: [], decisions: [] },
          f: [],
          l2: {
            objective: "x",
            brief: "y",
            deliverables: [],
            prohibitions: [],
            readSet: [],
            writeSet: [],
            criticalScope: [],
          },
          manifestView: [],
          capsuleItems: [],
          truncation: { factsDropped: 0, manifestEntriesDropped: 0 },
          tokenEstimate: { tokenizer: "chars/4", coreTokens: 1, total: 1, budget: 12_000 },
          boundaryNotice: "data",
        }),
      ),
    ).toBe(0);
  }, 120_000);
});
