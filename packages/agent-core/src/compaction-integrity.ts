import type { TaintedMessage } from "@capsa/shared-types";
import {
  parseCompactionRecords,
  type CompactedToolCall,
  type StructuredCompactionRecord,
} from "./compaction-record.ts";

/** One failed integrity check, locatable by check id and the missing items. */
export interface CompactionIntegrityFailure {
  check:
    | "task_anchor"
    | "current_goal"
    | "user_constraints"
    | "open_work"
    | "pending_tool_calls"
    | "evidence"
    | "failure_state"
    | "tool_pairing";
  reason: string;
  missing: string[];
}

export interface CompactionIntegrityReport {
  ok: boolean;
  failures: CompactionIntegrityFailure[];
}

export interface IntegrityExpectation {
  taskId: string;
  /** Structured record the runtime built before compaction (source of truth). */
  record: StructuredCompactionRecord;
  /** Original history before compaction. */
  original: readonly TaintedMessage[];
}

function outputText(messages: readonly TaintedMessage[]): string {
  return messages.map((m) => m.content).join("\n");
}

function present(text: string, value: string): boolean {
  const v = value.trim();
  if (v.length === 0) return true;
  if (text.includes(v)) return true;
  // Record JSON escapes "<", quotes and newlines.
  const escaped = JSON.stringify(v).slice(1, -1).split("<").join("\\u003c");
  return text.includes(escaped);
}

function clipForCompare(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Tool calls declared by assistant messages that have no tool result anywhere in `messages`. */
export function pendingToolCallIds(messages: readonly TaintedMessage[]): string[] {
  const declared: string[] = [];
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) declared.push(c.id);
    if (m.role === "tool" && m.toolCallId) answered.add(m.toolCallId);
  }
  return declared.filter((id) => !answered.has(id));
}

function structuredCalls(messages: readonly TaintedMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const c of m.toolCalls) map.set(c.id, c.name);
  }
  return map;
}

/**
 * Verify a compaction candidate before it replaces history.
 * Checks the candidate (summary + re-injected directives + tail) against the
 * structured record built from the original history.
 */
export function verifyCompactionIntegrity(
  candidate: readonly TaintedMessage[],
  expected: IntegrityExpectation,
): CompactionIntegrityReport {
  const failures: CompactionIntegrityFailure[] = [];
  const text = outputText(candidate);
  const rec = expected.record;
  const embedded = parseCompactionRecords(candidate);
  const add = (check: CompactionIntegrityFailure["check"], reason: string, missing: string[]) => {
    if (missing.length > 0) failures.push({ check, reason, missing });
  };

  // 1. Task anchor: task id and goal.
  {
    const missing: string[] = [];
    if (embedded.length === 0) missing.push("compaction_record");
    if (!embedded.some((e) => e.taskId === expected.taskId) && !text.includes(expected.taskId)) missing.push(`taskId=${expected.taskId}`);
    if (rec.goal && !present(text, clipForCompare(rec.goal))) missing.push(`goal=${clipForCompare(rec.goal)}`);
    add("task_anchor", "task anchor (task id / goal) missing from compacted context", missing);
  }
  // 2. Current execution goal.
  {
    const missing: string[] = [];
    if (rec.currentGoal && !present(text, clipForCompare(rec.currentGoal))) missing.push(`currentGoal=${clipForCompare(rec.currentGoal)}`);
    add("current_goal", "current execution goal missing from compacted context", missing);
  }
  // 3. Explicit user constraints, including mid-run steering.
  {
    const missing: string[] = [];
    for (const c of rec.constraints) if (!present(text, c)) missing.push(`constraint=${c}`);
    for (const s of rec.steering) {
      const keptAsMessage = candidate.some((m) => m.source === "steering" && m.content === s);
      if (!keptAsMessage && !present(text, s)) missing.push(`steering=${s}`);
    }
    add("user_constraints", "user constraint or steering guidance lost", missing);
  }
  // 4. Open work.
  {
    const missing = rec.openTodos.filter((t) => !present(text, t)).map((t) => `todo=${t}`);
    add("open_work", "unfinished todo lost", missing);
  }
  // 5. Pending tool calls must stay structured and paired in the candidate.
  {
    const missing: string[] = [];
    const structured = structuredCalls(candidate);
    const candidatePending = new Set(pendingToolCallIds(candidate));
    for (const id of pendingToolCallIds(expected.original)) {
      if (!structured.has(id)) missing.push(`pending call ${id} lost its structured tool_call`);
      else if (!candidatePending.has(id)) missing.push(`pending call ${id} was answered by an unrelated result`);
    }
    // Tool results kept in the candidate must reference a call declared in the candidate.
    for (const m of candidate) {
      if (m.role === "tool" && m.toolCallId && !structured.has(m.toolCallId)) {
        missing.push(`tool result ${m.toolCallId} has no matching tool_call in compacted context`);
      }
    }
    add("pending_tool_calls", "pending or paired tool calls broken by compaction", missing);
  }
  // 6. Evidence: decisions, file paths, artifact refs, and call identity.
  {
    const missing: string[] = [];
    for (const d of rec.decisions) if (!present(text, d)) missing.push(`decision=${d}`);
    for (const e of rec.evidence) if (!present(text, e)) missing.push(`evidence=${e}`);
    const recorded = new Map<string, CompactedToolCall>();
    for (const e of embedded) for (const tc of e.toolCalls) recorded.set(tc.callId, tc);
    const structured = structuredCalls(candidate);
    for (const tc of rec.toolCalls) {
      const inRecord = recorded.get(tc.callId);
      if (!inRecord && !structured.has(tc.callId)) missing.push(`tool call ${tc.callId} (${tc.toolName}) not traceable`);
      else if (inRecord && inRecord.toolName !== tc.toolName) missing.push(`tool call ${tc.callId} renamed ${tc.toolName} -> ${inRecord.toolName}`);
    }
    add("evidence", "decision, evidence reference or tool-call identity lost", missing);
  }
  // 7. Failures / cancellations / denials, and result pairing by call id.
  {
    const missing = rec.failures.filter((f) => !present(text, f)).map((f) => `failure=${f}`);
    add("failure_state", "failure, cancellation or denial state lost", missing);
    const pairing: string[] = [];
    const recorded = new Map<string, CompactedToolCall>();
    for (const e of embedded) for (const tc of e.toolCalls) recorded.set(tc.callId, tc);
    for (const tc of rec.toolCalls) {
      const inRecord = recorded.get(tc.callId);
      if (inRecord && inRecord.status !== tc.status) {
        pairing.push(`tool call ${tc.callId} status ${tc.status} recorded as ${inRecord.status}`);
      }
    }
    add("tool_pairing", "tool result status no longer matches its call id", pairing);
  }
  return { ok: failures.length === 0, failures };
}

export function formatIntegrityFailures(failures: readonly CompactionIntegrityFailure[]): string {
  return failures.map((f) => `${f.check}: ${f.reason} [${f.missing.join("; ")}]`).join(" | ");
}
