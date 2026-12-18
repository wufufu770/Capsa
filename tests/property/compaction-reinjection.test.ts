import {
  type CompactionTurn,
  compactContext,
  compactionWouldRetrigger,
  type ReinjectionItem,
  TAINT_RANK,
  type TaintLevel,
} from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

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

function item(
  id: string,
  group: ReinjectionItem["group"],
  text: string,
  taintLevel: TaintLevel = "none",
): ReinjectionItem {
  return {
    id,
    group,
    text,
    trustClass: group === "fact" ? "F" : group === "l0" ? "L0" : "D",
    kind: group === "fact" ? "observation" : group === "l0" ? "instruction" : group,
    taintLevel,
    taintSources: taintLevel === "none" ? [] : [id],
  };
}

describe("bounded compaction reinjection", () => {
  it("keeps mandatory text inside the cap and does not retrigger", () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const random = mulberry32(2_000 + trial);
      const windowTokens = 20_000 + Math.floor(random() * 80_000);
      const l0 = `instruction ${trial} stay`;
      const constraints = Array.from({ length: Math.floor(random() * 5) }, (_, index) =>
        item(`con_${trial}_${index}`, "constraint", `constraint ${trial}-${index} stay`),
      );
      const facts = Array.from({ length: 6 }, (_, index) =>
        item(`fact_${trial}_${index}`, "fact", "f".repeat(3_000 + Math.floor(random() * 2_000))),
      );
      const turns: CompactionTurn[] = Array.from({ length: 8 }, (_, index) => ({
        id: `turn_${trial}_${index}`,
        content: `<thinking>hidden ${trial}</thinking>\nTURNTEXT ${trial} ${index} ${"x".repeat(400)}`,
        finalized: true,
        trustClass: "L3",
        taintLevel: index === 0 ? "restricted" : "none",
        taintSources: index === 0 ? [`src_${trial}`] : [],
      }));
      const result = compactContext({
        windowTokens,
        items: [item(`l0_${trial}`, "l0", l0), ...constraints, ...facts],
        turns,
      });
      expect(result.withinBudget).toBe(true);
      expect(result.reinjectedTokens).toBeLessThanOrEqual(result.budgetTokens);
      expect(result.budgetTokens).toBeLessThanOrEqual(8_000);
      expect(result.budgetTokens).toBeLessThanOrEqual(Math.floor(windowTokens * 0.1));
      expect(compactionWouldRetrigger(result.reinjectedTokens, windowTokens)).toBe(false);
      expect(result.summaryText).toContain(l0);
      for (const constraint of constraints) expect(result.summaryText).toContain(constraint.text);
      expect(result.summaryText).not.toContain(`TURNTEXT ${trial}`);
      expect(result.summaryText).not.toContain("<thinking>");
      expect(result.thinkingStripped).toBe(turns.length);
      expect(result.taintLevel).toBe("restricted");
      expect(result.taintSources).toContain(`src_${trial}`);
      const second = compactContext({
        windowTokens,
        items: result.kept,
        turns: [
          {
            id: `summary_${trial}`,
            content: "",
            finalized: true,
            trustClass: "L3",
            taintLevel: result.taintLevel,
            taintSources: result.taintSources,
          },
        ],
      });
      expect(second.summaryText).toBe(result.summaryText);
      expect(second.reinjectedTokens).toBeLessThanOrEqual(result.reinjectedTokens);
      expect(TAINT_RANK[second.taintLevel]).toBeGreaterThanOrEqual(TAINT_RANK[result.taintLevel]);
      for (const source of result.taintSources) expect(second.taintSources).toContain(source);
    }
  });

  it("keeps an oversized constraint and drops optional reinjection", () => {
    const huge = "c".repeat(100_000);
    const result = compactContext({
      windowTokens: 10_000,
      items: [
        item("l0", "l0", "stay"),
        item("con", "constraint", huge),
        item("dec", "decision", "optional decision"),
      ],
      turns: [],
    });
    expect(result.summaryText).toContain("stay");
    expect(result.summaryText).toContain(huge);
    expect(result.summaryText).not.toContain("optional decision");
    expect(result.withinBudget).toBe(false);
    expect(result.dropped.map((entry) => entry.id)).toEqual(["dec"]);
  });
});
