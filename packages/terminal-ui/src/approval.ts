export type DiffKind = "ctx" | "add" | "del";

export interface DiffRow {
  readonly kind: DiffKind;
  readonly text: string;
  readonly lineNo?: number;
}

export interface ApprovalModel {
  readonly tool: string;
  readonly path: string;
  readonly agent: string;
  readonly policy: string;
  readonly rows: readonly DiffRow[];
  readonly dangerous: boolean;
  readonly expanded: boolean;
  readonly awaitingReason: boolean;
  readonly reason: string;
}

export type ApprovalDecision = "allow_once" | "allow_session" | "deny" | "deny_with_reason";

export interface ApprovalStep {
  readonly model: ApprovalModel;
  readonly decision?: ApprovalDecision;
  readonly reason?: string;
}

export function approvalStep(model: ApprovalModel, key: string): ApprovalStep {
  if (model.awaitingReason) {
    if (key === "enter") {
      return {
        model: { ...model, awaitingReason: false },
        decision: "deny_with_reason",
        reason: model.reason,
      };
    }
    if (key === "backspace") {
      return { model: { ...model, reason: model.reason.slice(0, -1) } };
    }
    if (key.length === 1 && key >= " ") {
      return { model: { ...model, reason: `${model.reason}${key}` } };
    }
    return { model };
  }
  if (key === "a") return { model, decision: "allow_once" };
  if (key === "s" && !model.dangerous) return { model, decision: "allow_session" };
  if (key === "d") return { model, decision: "deny" };
  if (key === "r") return { model: { ...model, awaitingReason: true } };
  if (key === "v") return { model: { ...model, expanded: !model.expanded } };
  return { model };
}

export function unifiedRows(before: string, after: string): DiffRow[] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const rows: DiffRow[] = [];
  const limit = Math.max(oldLines.length, newLines.length);
  for (let index = 0; index < limit; index += 1) {
    const left = oldLines[index];
    const right = newLines[index];
    if (left === right && left !== undefined) {
      rows.push({ kind: "ctx", text: left, lineNo: index + 1 });
    } else {
      if (left !== undefined) rows.push({ kind: "del", text: left, lineNo: index + 1 });
      if (right !== undefined) rows.push({ kind: "add", text: right, lineNo: index + 1 });
    }
  }
  return rows;
}
