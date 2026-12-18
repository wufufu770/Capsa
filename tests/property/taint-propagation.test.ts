import {
  propagateMonotonicTaint,
  TAINT_RANK,
  type TaintGraphEdge,
  type TaintGraphNode,
  type TaintLevel,
} from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

const LEVELS: readonly TaintLevel[] = ["none", "internal", "restricted"];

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

function ancestors(edges: readonly TaintGraphEdge[], id: string): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of edges) {
    const list = incoming.get(edge.dstId) ?? [];
    list.push(edge.srcId);
    incoming.set(edge.dstId, list);
  }
  const seen = new Set<string>();
  const queue = [...(incoming.get(id) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const parent of incoming.get(current) ?? []) queue.push(parent);
  }
  return seen;
}

describe("monotonic taint propagation", () => {
  it("keeps a multi-hop summary at the highest source taint", () => {
    const nodes: TaintGraphNode[] = [
      { id: "secret", taintLevel: "restricted", taintSources: ["pii"] },
      { id: "note", taintLevel: "internal", taintSources: ["wiki"] },
      { id: "clean", taintLevel: "none", taintSources: [] },
      { id: "summary", taintLevel: "none", taintSources: [] },
    ];
    const edges: TaintGraphEdge[] = [
      { srcId: "secret", dstId: "note", relation: "derived_from" },
      { srcId: "note", dstId: "summary", relation: "summarized_into" },
      { srcId: "clean", dstId: "summary", relation: "read_into" },
    ];
    const propagated = propagateMonotonicTaint(nodes, edges);
    expect(propagated.get("summary")?.taintLevel).toBe("restricted");
    expect(propagated.get("note")?.taintLevel).toBe("restricted");
    const sources = propagated.get("summary")?.taintSources ?? [];
    expect(sources).toEqual(expect.arrayContaining(["pii", "wiki", "secret", "note"]));
    expect(TAINT_RANK[propagated.get("summary")?.taintLevel ?? "none"]).toBeGreaterThanOrEqual(
      TAINT_RANK.restricted,
    );
  });

  it("never lowers taint across random graphs that include cycles", () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const random = mulberry32(3_000 + trial);
      const count = 3 + Math.floor(random() * 8);
      const nodes: TaintGraphNode[] = Array.from({ length: count }, (_, index) => {
        const taintLevel = LEVELS[Math.floor(random() * LEVELS.length)] ?? "none";
        return {
          id: `n${index}`,
          taintLevel,
          taintSources: taintLevel === "none" ? [] : [`origin_${index}`],
        };
      });
      const edges: TaintGraphEdge[] = [];
      for (let index = 1; index < count; index += 1) {
        if (random() < 0.8) {
          edges.push({
            srcId: `n${Math.floor(random() * index)}`,
            dstId: `n${index}`,
            relation: "derived_from",
          });
        }
      }
      edges.push({ srcId: `n${count - 1}`, dstId: "n0", relation: "summarized_into" });
      const propagated = propagateMonotonicTaint(nodes, edges);
      for (const edge of edges) {
        const src = propagated.get(edge.srcId);
        const dst = propagated.get(edge.dstId);
        if (!src || !dst) continue;
        expect(TAINT_RANK[dst.taintLevel]).toBeGreaterThanOrEqual(TAINT_RANK[src.taintLevel]);
        if (src.taintLevel !== "none") {
          expect(dst.taintSources).toContain(edge.srcId);
          for (const source of src.taintSources) expect(dst.taintSources).toContain(source);
        }
      }
      for (const node of nodes) {
        const result = propagated.get(node.id);
        expect(result).toBeDefined();
        expect(TAINT_RANK[result?.taintLevel ?? "none"]).toBeGreaterThanOrEqual(
          TAINT_RANK[node.taintLevel],
        );
        let highest: TaintLevel = node.taintLevel;
        for (const ancestor of ancestors(edges, node.id)) {
          const level = nodes.find((candidate) => candidate.id === ancestor)?.taintLevel ?? "none";
          if (TAINT_RANK[level] > TAINT_RANK[highest]) highest = level;
        }
        expect(TAINT_RANK[result?.taintLevel ?? "none"]).toBeGreaterThanOrEqual(
          TAINT_RANK[highest],
        );
      }
    }
  });
});
