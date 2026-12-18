export const OBSERVATION_BADGE = "[OBS · VERIFIED]";
export const ASSERTION_BADGE = "[ASSERT · ACCEPTED]";

export function factBadge(kind: "observation" | "assertion"): string {
  return kind === "observation" ? OBSERVATION_BADGE : ASSERTION_BADGE;
}

export type LedgerGraphStatus = "active" | "needs_reverify" | "superseded" | "revoked";

export interface LedgerGraphNode {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly status: LedgerGraphStatus;
}

/**
 * In-memory BFS over `depends_on`.
 * Downstream dependents of a revoked or stale fact become `needs_reverify`.
 * Already revoked or superseded rows stay as they are, and cycles are visited once.
 */
export function cascadeInvalidate(
  nodes: readonly LedgerGraphNode[],
  seedIds: readonly string[],
  seedStatus: "needs_reverify" | "revoked",
): Map<string, "needs_reverify" | "revoked"> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const downstream = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      const list = downstream.get(dependency) ?? [];
      list.push(node.id);
      downstream.set(dependency, list);
    }
  }
  const updates = new Map<string, "needs_reverify" | "revoked">();
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const seed of seedIds) {
    if (seen.has(seed) || !byId.has(seed)) continue;
    seen.add(seed);
    updates.set(seed, seedStatus);
    queue.push(seed);
  }
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    for (const child of downstream.get(id) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      const node = byId.get(child);
      if (!node) continue;
      if (node.status === "revoked" || node.status === "superseded") {
        queue.push(child);
        continue;
      }
      updates.set(child, "needs_reverify");
      queue.push(child);
    }
  }
  return updates;
}
