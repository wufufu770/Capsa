import { inheritContextTaint } from "./taint.js";
import type { ProvenanceRelation, TaintLevel } from "./unions.js";

export interface TaintGraphNode {
  readonly id: string;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

export interface TaintGraphEdge {
  readonly srcId: string;
  readonly dstId: string;
  readonly relation: ProvenanceRelation;
}

export interface PropagatedTaint {
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

/**
 * Fixpoint of max-taint inheritance along provenance edges.
 * Levels never fall, and tainted source ids only grow. Cycles stop at the fixpoint.
 */
export function propagateMonotonicTaint(
  nodes: readonly TaintGraphNode[],
  edges: readonly TaintGraphEdge[],
): Map<string, PropagatedTaint> {
  const state = new Map<string, { taintLevel: TaintLevel; taintSources: string[] }>();
  for (const node of nodes) {
    state.set(node.id, {
      taintLevel: node.taintLevel,
      taintSources: [...node.taintSources],
    });
  }
  const cap = nodes.length * Math.max(1, nodes.length) + 2;
  for (let pass = 0; pass < cap; pass += 1) {
    let changed = false;
    for (const edge of edges) {
      const src = state.get(edge.srcId);
      const dst = state.get(edge.dstId);
      if (!src || !dst) continue;
      const merged = inheritContextTaint([
        { id: edge.srcId, taintLevel: src.taintLevel, taintSources: src.taintSources },
        { id: edge.dstId, taintLevel: dst.taintLevel, taintSources: dst.taintSources },
      ]);
      const sameSources =
        merged.taintSources.length === dst.taintSources.length &&
        merged.taintSources.every((source, index) => source === dst.taintSources[index]);
      if (merged.taintLevel !== dst.taintLevel || !sameSources) {
        dst.taintLevel = merged.taintLevel;
        dst.taintSources = [...merged.taintSources];
        changed = true;
      }
    }
    if (!changed) break;
  }
  return state;
}
