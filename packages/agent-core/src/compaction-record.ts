import { messageImageParts, type LedgerItem, type TaintedMessage } from "@capsa/shared-types";
import type { CompactionAnchor } from "./compaction.ts";

/**
 * Structured compaction record.
 *
 * Built deterministically by the runtime BEFORE the compaction model is called,
 * embedded as data in the compaction input, and written verbatim into the
 * compaction result, so tool-call identity, call/result pairing, steering
 * constraints, evidence references and failure states survive even when the
 * model summary is lossy. Records from earlier compactions are parsed and
 * merged so repeated compaction does not decay them.
 */

export type CompactedToolStatus =
  | "completed"
  | "failed"
  | "denied"
  | "cancelled"
  | "skipped"
  | "pending"
  | "unknown";

export interface CompactedToolCall {
  /** Model tool-call id (assistant.toolCalls[].id == tool.toolCallId). */
  callId: string;
  toolName: string;
  /** Bounded argument summary (full args stay in the tool_calls table). */
  args: string;
  status: CompactedToolStatus;
  /** Bounded result summary. */
  result: string;
  /** CAS artifact reference for the stored output, when traceable. */
  artifactRef?: string;
  paths: string[];
}

export interface StructuredCompactionRecord {
  version: 1;
  taskId: string;
  goal: string;
  currentGoal: string;
  constraints: string[];
  steering: string[];
  decisions: string[];
  openTodos: string[];
  verifiedFacts: string[];
  evidence: string[];
  imageRefs?: { artifactId: string; mimeType: string; width?: number; height?: number }[];
  toolCalls: CompactedToolCall[];
  failures: string[];
  strippedReasoning: number;
}

/** Tool-call rows from the state store, used to attach status and CAS artifact refs. */
export interface CompactionToolRow {
  agentId: string;
  callId: string;
  toolName: string;
  argsJson: string;
  status: string;
  artifactId?: string | null;
  denyReason?: string | null;
}

export const COMPACTION_RECORD_OPEN = '<compaction_record version="1">';
export const COMPACTION_RECORD_CLOSE = "</compaction_record>";

const MAX_ARGS = 240;
const MAX_RESULT = 240;
const MAX_TEXT = 600;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}

function canonicalArgsJson(json: string): string {
  try {
    return stableJson(JSON.parse(json));
  } catch {
    return json;
  }
}

const PATH_KEYS = ["path", "file", "file_path", "filePath", "target", "filename"];

function pathsOf(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const key of PATH_KEYS) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) out.push(v);
    if (Array.isArray(v)) for (const x of v) if (typeof x === "string" && x.length > 0) out.push(x);
  }
  return [...new Set(out)];
}

function uniqPush(list: string[], value: string): void {
  const v = value.trim();
  if (v.length > 0 && !list.includes(v)) list.push(v);
}

export function isCompactionSummary(m: TaintedMessage): boolean {
  return m.role === "user" && m.content.startsWith("<context_summary>");
}

function isDirective(m: TaintedMessage): boolean {
  return m.trustClass === "D" || m.content.startsWith("<ledger_directive");
}

/** Extract structured records embedded in earlier compaction summaries. */
export function parseCompactionRecords(messages: readonly TaintedMessage[]): StructuredCompactionRecord[] {
  const out: StructuredCompactionRecord[] = [];
  for (const m of messages) {
    if (!isCompactionSummary(m)) continue;
    let from = 0;
    for (;;) {
      const start = m.content.indexOf(COMPACTION_RECORD_OPEN, from);
      if (start < 0) break;
      const end = m.content.indexOf(COMPACTION_RECORD_CLOSE, start);
      if (end < 0) break;
      const body = m.content.slice(start + COMPACTION_RECORD_OPEN.length, end);
      from = end + COMPACTION_RECORD_CLOSE.length;
      try {
        const parsed = JSON.parse(body) as StructuredCompactionRecord;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.toolCalls)) out.push(parsed);
      } catch {
        // Corrupt record: ignore; integrity verification will report missing items if they mattered.
      }
    }
  }
  return out;
}

function resultStatus(m: TaintedMessage): CompactedToolStatus {
  const c = m.content;
  if (/"status"\s*:\s*"cancelled"/.test(c)) return "cancelled";
  if (/"status"\s*:\s*"skipped"/.test(c)) return "skipped";
  if (/^\s*(\[replay_miss|error\b|failed\b)/i.test(c)) return "failed";
  return "completed";
}

export interface BuildRecordInput {
  taskId: string;
  agentId: string;
  /** Full history before compaction (used for current goal and pairing across the split). */
  messages: readonly TaintedMessage[];
  constraints: readonly LedgerItem[];
  decisions: readonly LedgerItem[];
  anchor?: CompactionAnchor;
  toolRows?: readonly CompactionToolRow[];
}

interface PendingCall {
  entry: CompactedToolCall;
  argsKey: string;
}

export function buildStructuredCompactionRecord(input: BuildRecordInput): StructuredCompactionRecord {
  const previous = parseCompactionRecords(input.messages);
  const record: StructuredCompactionRecord = {
    version: 1,
    taskId: input.taskId,
    goal: "",
    currentGoal: "",
    constraints: [],
    steering: [],
    decisions: [],
    openTodos: [],
    verifiedFacts: [],
    evidence: [],
    toolCalls: [],
    failures: [],
    strippedReasoning: 0,
  };
  for (const prev of previous) {
    if (!record.goal && prev.goal) record.goal = prev.goal;
    for (const s of prev.steering ?? []) uniqPush(record.steering, s);
    for (const e of prev.evidence ?? []) uniqPush(record.evidence, e);
    for (const f of prev.failures ?? []) uniqPush(record.failures, f);
    record.strippedReasoning += prev.strippedReasoning ?? 0;
  }
  if (input.anchor?.goal) record.goal = clip(input.anchor.goal, MAX_TEXT);

  for (const c of input.constraints) {
    if (c.status === "active" && c.kind === "constraint") uniqPush(record.constraints, c.textContent);
  }
  for (const d of [...input.constraints, ...input.decisions]) {
    if (d.status === "active" && d.kind === "decision") uniqPush(record.decisions, d.textContent);
  }
  for (const item of [...input.constraints, ...input.decisions, ...(input.anchor?.verifiedFacts ?? [])]) {
    if (item.status !== "active") continue;
    for (const pin of item.evidencePins ?? []) {
      uniqPush(record.evidence, `artifact:${pin.artifactId} path:${pin.path}:${pin.startLine}-${pin.endLine}`);
    }
  }
  for (const f of input.anchor?.verifiedFacts ?? []) {
    if (f.status === "active") uniqPush(record.verifiedFacts, clip(f.textContent, 300));
  }
  for (const t of input.anchor?.todos ?? []) {
    if (t.status === "pending" || t.status === "in_progress") uniqPush(record.openTodos, `[${t.status}] ${t.content}`);
  }

  // Tool rows for this agent, consumed in order when matching by name + args.
  const rows = (input.toolRows ?? []).filter((r) => r.agentId === input.agentId);
  const usedRows = new Set<number>();
  const matchRow = (toolName: string, argsKey: string) => {
    for (let i = 0; i < rows.length; i++) {
      if (usedRows.has(i)) continue;
      const r = rows[i]!;
      if (r.toolName === toolName && canonicalArgsJson(r.argsJson) === argsKey) {
        usedRows.add(i);
        return r;
      }
    }
    return undefined;
  };

  const imageRefByArtifact = new Map<string, { artifactId: string; mimeType: string; width?: number; height?: number }>();
  for (const prev of previous) {
    for (const ref of prev.imageRefs ?? []) {
      if (!imageRefByArtifact.has(ref.artifactId)) {
        imageRefByArtifact.set(ref.artifactId, { ...ref });
        uniqPush(record.evidence, `image:${ref.artifactId}`);
      }
    }
  }

  const byId = new Map<string, CompactedToolCall>();
  // Carry forward tool calls from earlier records first (older), then overlay current history.
  for (const prev of previous) {
    for (const tc of prev.toolCalls ?? []) {
      if (!byId.has(tc.callId)) {
        const copy = { ...tc, paths: [...(tc.paths ?? [])] };
        byId.set(tc.callId, copy);
        record.toolCalls.push(copy);
      }
    }
  }

  const open: PendingCall[] = [];
  let firstUserGoal = "";
  let lastUser = "";
  for (const m of input.messages) {
    if (m.reasoning) record.strippedReasoning++;
    if (m.role === "user") {
      if (isCompactionSummary(m) || isDirective(m)) continue;
      if (m.source === "steering") {
        if (m.content.trim().length > 0 && !record.steering.includes(m.content)) record.steering.push(m.content);
        lastUser = m.content;
        continue;
      }
      const imgParts = messageImageParts(m);
      for (const p of imgParts) {
        if (!imageRefByArtifact.has(p.artifactId)) {
          imageRefByArtifact.set(p.artifactId, {
            artifactId: p.artifactId,
            mimeType: p.mimeType,
            ...(p.width !== undefined ? { width: p.width } : {}),
            ...(p.height !== undefined ? { height: p.height } : {}),
          });
        }
        uniqPush(record.evidence, `image:${p.artifactId}`);
      }
      const isGoalBearingUser = m.trustClass === "L0" || (imgParts.length > 0 && m.content.trim().length > 0 && !m.content.startsWith("<untrusted_"));
      if (!firstUserGoal && isGoalBearingUser) firstUserGoal = m.content;
      if (isGoalBearingUser) lastUser = m.content;
      continue;
    }
    if (m.role === "assistant" && m.toolCalls) {
      for (const call of m.toolCalls) {
        const argsKey = stableJson(call.args ?? {});
        const entry: CompactedToolCall = {
          callId: call.id,
          toolName: call.name,
          args: clip(JSON.stringify(call.args ?? {}), MAX_ARGS),
          status: "pending",
          result: "",
          paths: pathsOf(call.args),
        };
        const existing = byId.get(call.id);
        if (existing) Object.assign(existing, entry);
        else {
          byId.set(call.id, entry);
          record.toolCalls.push(entry);
        }
        open.push({ entry: byId.get(call.id)!, argsKey });
      }
      continue;
    }
    if (m.role === "tool") {
      let idx = -1;
      if (m.toolCallId) idx = open.findIndex((p) => p.entry.callId === m.toolCallId);
      else if (m.toolName) {
        // Legacy result without id: only pair when exactly one open call has that name.
        const candidates = open.map((p, i) => (p.entry.toolName === m.toolName ? i : -1)).filter((i) => i >= 0);
        if (candidates.length === 1) idx = candidates[0]!;
      } else if (open.length === 1) idx = 0;
      let entry: CompactedToolCall | undefined;
      let argsKey = "";
      if (idx >= 0) {
        const p = open.splice(idx, 1)[0]!;
        entry = p.entry;
        argsKey = p.argsKey;
      } else if (m.toolCallId && byId.has(m.toolCallId)) {
        entry = byId.get(m.toolCallId);
      }
      if (!entry) {
        // Unpaired result: keep it traceable without guessing a partner.
        const id = m.toolCallId ?? `unpaired_${record.toolCalls.length + 1}`;
        entry = { callId: id, toolName: m.toolName ?? "unknown", args: "", status: "unknown", result: "", paths: [] };
        if (!byId.has(id)) {
          byId.set(id, entry);
          record.toolCalls.push(entry);
        } else entry = byId.get(id)!;
      }
      let status = resultStatus(m);
      if (m.trustClass === "L0" && status === "completed" && !m.content.includes("<untrusted_content")) status = "denied";
      entry.status = status;
      entry.result = clip(m.content.replace(/<\/?untrusted_content[^>]*>/g, ""), MAX_RESULT);
      const row = matchRow(entry.toolName, argsKey);
      if (row) {
        if (row.artifactId) entry.artifactRef = `artifact:${row.artifactId}`;
        if (row.status === "failed" && status !== "cancelled") entry.status = "failed";
        if (row.status === "denied" && status === "completed") entry.status = "denied";
      }
      for (const p of entry.paths) uniqPush(record.evidence, `path:${p}`);
      if (entry.artifactRef) uniqPush(record.evidence, `${entry.artifactRef} call:${entry.callId}`);
      if (entry.status !== "completed" && entry.status !== "pending") {
        uniqPush(record.failures, `${entry.callId} ${entry.toolName} ${entry.status}: ${clip(entry.result || row?.denyReason || "", 160)}`);
      }
    }
  }
  if (!record.goal && firstUserGoal) record.goal = clip(firstUserGoal, MAX_TEXT);
  record.currentGoal = clip(lastUser || record.goal, MAX_TEXT);
  if (imageRefByArtifact.size > 0) {
    record.imageRefs = [...imageRefByArtifact.values()];
  }
  // Pending calls that are still open at the end of history.
  return record;
}

export function renderStructuredCompactionRecord(record: StructuredCompactionRecord): string {
  // Escape "<" so no message text can forge the closing tag inside the JSON.
  const json = JSON.stringify(record).split("<").join("\\u003c");
  return `${COMPACTION_RECORD_OPEN}\n${json}\n${COMPACTION_RECORD_CLOSE}`;
}

/** Human/model readable rendering of one message for the compaction input, keeping structure. */
export function renderStructuredTranscriptMessage(m: TaintedMessage): string {
  const tags: string[] = [m.role];
  if (m.toolName) tags.push(m.toolName);
  if (m.source === "steering") tags.push("source=steering");
  if (m.toolCallId) tags.push(`call_id=${m.toolCallId}`);
  if (m.incomplete) tags.push("incomplete");
  const lines = [`[${tags.join(" ")}]`];
  if (m.toolCalls && m.toolCalls.length > 0) {
    for (const c of m.toolCalls) lines.push(`tool_call id=${c.id} name=${c.name} args=${JSON.stringify(c.args ?? {})}`);
  }
  if (m.reasoning) lines.push("[reasoning omitted: provider reasoning is not context]");
  const imgs = messageImageParts(m);
  if (imgs.length > 0) {
    for (const img of imgs) {
      lines.push(`image_ref artifact=${img.artifactId} mime=${img.mimeType}${img.width && img.height ? ` size=${img.width}x${img.height}` : ""}`);
    }
  }
  lines.push(m.content);
  return lines.join("\n");
}
