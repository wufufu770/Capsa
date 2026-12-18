import type { SqliteHandle } from "./sqlite.js";

export interface ProvenanceRow {
  edge_id: number;
  task_id: string;
  src_type: string;
  src_id: string;
  dst_type: string;
  dst_id: string;
  relation: string;
  propagated_taint: string;
  created_at: string;
}

export function insertProvenanceEdge(
  db: SqliteHandle,
  row: {
    taskId: string;
    srcType: "artifact" | "message" | "tool_call" | "ledger_item";
    srcId: string;
    dstType: "artifact" | "message" | "tool_call" | "ledger_item";
    dstId: string;
    relation: "read_into" | "derived_from" | "summarized_into" | "verified_by";
    propagatedTaint: string;
    now: string;
  },
): void {
  db.prepare(
    `INSERT OR IGNORE INTO provenance_edges (
      task_id, src_type, src_id, dst_type, dst_id, relation, propagated_taint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.taskId,
    row.srcType,
    row.srcId,
    row.dstType,
    row.dstId,
    row.relation,
    row.propagatedTaint,
    row.now,
  );
}

export function listProvenanceEdges(db: SqliteHandle, taskId: string): ProvenanceRow[] {
  return db
    .prepare("SELECT * FROM provenance_edges WHERE task_id = ? ORDER BY edge_id ASC")
    .all(taskId) as ProvenanceRow[];
}
