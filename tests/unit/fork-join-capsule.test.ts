import {
  assembleCapsule,
  collaborationConfig,
  coreTokenCount,
  historyLeak,
  instructionPromotions,
  renderCapsulePrompt,
  resolveCapsuleBudget,
  selectFacts,
} from "@capsa/fork-join";
import { estimateTokens } from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("capsule assembly", () => {
  it("keeps a 200K-token history out of the capsule and under the size caps", () => {
    const ratios: number[] = [];
    for (let size = 0; size < 5; size += 1) {
      const tokens = 200_000 + size * 40_000;
      const history = `CAPSA_MAIN_HISTORY_${size}_${"x".repeat(tokens * 4)}`;
      expect(estimateTokens(history)).toBeGreaterThanOrEqual(tokens);
      const built = assembleCapsule({
        capsuleId: "cap_test",
        snapshotId: "snap_test",
        ledgerVersion: 1,
        constraintsVersion: 1,
        l0: "Inspect the pool. Read only.",
        pasteRefs: [],
        decisions: [
          {
            itemId: "con_01",
            kind: "constraint",
            text: "Read only.",
            rev: 1,
            status: "active",
          },
        ],
        facts: [],
        manifest: [],
        delegate: {
          objective: "Find the timeout",
          brief: "Look at src/db and config.",
          deliverables: ["evidence"],
          prohibitions: ["do not write"],
          readSet: ["src/**", "config/**"],
          writeSet: [],
          criticalScope: [],
          includeFactIds: [],
        },
        window: 256_000,
      });
      expect(built.ok).toBe(true);
      if (!built.ok) return;
      expect(built.capsule.tokenEstimate.total).toBeLessThanOrEqual(12_000);
      expect(built.capsule.tokenEstimate.total).toBeLessThanOrEqual(0.1 * estimateTokens(history));
      expect(historyLeak(built.capsule, [history])).toBeNull();
      expect(JSON.stringify(built.capsule)).not.toContain("CAPSA_MAIN_HISTORY_");
      expect(JSON.stringify(built.capsule)).not.toContain('"messages"');
      ratios.push(built.capsule.tokenEstimate.total / estimateTokens(history));
      expect(instructionPromotions(renderCapsulePrompt(built.capsule))).toBe(0);
    }
    ratios.sort((left, right) => left - right);
    const median = ratios[2] ?? 1;
    expect(median).toBeLessThanOrEqual(0.1);
  });

  it("rejects an oversized core and truncates facts before the instruction core", () => {
    const huge = "L0 ".repeat(20_000);
    const budget = resolveCapsuleBudget(12_000, 256_000);
    expect(budget).toBe(12_000);
    const core = coreTokenCount({
      l0: huge,
      decisions: [],
      delegate: {
        objective: "x",
        brief: "y",
        deliverables: [],
        prohibitions: [],
        readSet: ["src/**"],
        writeSet: [],
        criticalScope: [],
        includeFactIds: [],
      },
    });
    expect(core).toBeGreaterThan(0.7 * budget);
    const rejected = assembleCapsule({
      capsuleId: "cap_big",
      snapshotId: "snap_big",
      ledgerVersion: 1,
      constraintsVersion: 1,
      l0: huge,
      pasteRefs: [],
      decisions: [],
      facts: [],
      manifest: [],
      delegate: {
        objective: "x",
        brief: "y",
        deliverables: [],
        prohibitions: [],
        readSet: ["src/**"],
        writeSet: [],
        criticalScope: [],
        includeFactIds: [],
      },
      window: 256_000,
    });
    expect(rejected.ok).toBe(false);
    const facts = Array.from({ length: 20 }, (_, index) => ({
      itemId: `fact_${index}`,
      kind: "observation" as const,
      claim: `claim ${index} ${"y".repeat(4000)}`,
      pins: [
        {
          snapshotId: "snap",
          path: "src/db/pool.ts",
          startLine: 1,
          endLine: 1,
          rangeSha256: "a".repeat(64),
        },
      ],
      origin: "workspace_file",
      dependsOn: index === 19 ? ["fact_0"] : [],
      rev: 1,
      status: "active" as const,
      createdAt: `2026-12-18T00:${String(index).padStart(2, "0")}:00.000Z`,
    }));
    const first = facts[0];
    if (!first) throw new Error("expected a fact");
    const firstPin = first.pins[0];
    if (!firstPin) throw new Error("expected a pin");
    facts.push({
      ...first,
      itemId: "fact_outside",
      pins: [{ ...firstPin, path: "web/app.tsx" }],
      dependsOn: [],
      createdAt: "2026-12-18T00:00:01.000Z",
    });
    const selected = selectFacts(facts, ["src/**"], ["fact_outside"]);
    expect(selected.some((fact) => fact.itemId === "fact_outside")).toBe(true);
    expect(selected.some((fact) => fact.itemId === "fact_19")).toBe(true);
    const built = assembleCapsule({
      capsuleId: "cap_trim",
      snapshotId: "snap_trim",
      ledgerVersion: 2,
      constraintsVersion: 1,
      l0: "Keep this instruction.",
      pasteRefs: [],
      decisions: [],
      facts,
      manifest: Array.from({ length: 30 }, (_, index) => ({
        artifactId: `art_${index}`,
        locator: `src/file-${index}.ts`,
        summary: "s".repeat(2000),
        tags: [],
        tokenEstimate: 500,
        sensitivity: "normal" as const,
      })),
      delegate: {
        objective: "trim",
        brief: "short",
        deliverables: [],
        prohibitions: [],
        readSet: ["src/**"],
        writeSet: ["nope"],
        criticalScope: [],
        includeFactIds: ["fact_outside"],
      },
      window: 256_000,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.capsule.l0.userInstructionText).toBe("Keep this instruction.");
    expect(built.capsule.l2.writeSet).toEqual([]);
    expect(built.capsule.truncation.factsDropped).toBeGreaterThan(0);
    expect(built.capsule.tokenEstimate.total).toBeLessThanOrEqual(
      built.capsule.tokenEstimate.budget,
    );
    expect(() => collaborationConfig({ consecutiveRejects: 4, maxSpawnsPerTask: 4 })).toThrow();
  });
});
