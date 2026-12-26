import { writeFileSync } from "node:fs";
import type { CliRuntime } from "../runtime.ts";

export type ExportFormat = "json" | "jsonl" | "md";

export interface ExportResult {
  taskId: string;
  format: ExportFormat;
  content: string;
}

/**
 * Task export shared by the CLI and the TUI.
 *
 * Collection reads the persisted task records; rendering is pure so both
 * front-ends produce byte-identical exports for the same format.
 */
export class ExportService {
  constructor(private readonly runtime: CliRuntime) {}

  collect(taskId: string): Record<string, unknown> {
    const task = this.runtime.repos.tasks.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    return {
      exported_at: new Date().toISOString(),
      task,
      messages: this.runtime.repos.messages.listForTask(taskId, false),
      ledger: this.runtime.repos.ledger.listAll(taskId),
      handoffs: this.runtime.repos.handoffs.list(taskId),
      artifacts: this.runtime.repos.artifacts.listByTask(taskId),
      todos: this.runtime.repos.todos.list(taskId),
      audit: this.runtime.repos.audit.list(taskId),
      checkpoints: this.runtime.repos.checkpoints.list(taskId),
      pending_tool_calls: this.runtime.repos.toolCalls.pendingForTask(taskId),
    };
  }

  render(taskId: string, format: ExportFormat = "json"): ExportResult {
    const payload = this.collect(taskId) as {
      task: { task_id: string; title: string; status: string; mode: string; user_goal: string; security_badge: string; total_cost_usd: number };
      messages: { seq: number; agent_id: string; role: string; trust_class: string; content_text: string | null }[];
      ledger: { trustClass: string; kind: string; itemId: string; status: string; rev: number; textContent: string }[];
      handoffs: { handoff_id: string; branch_id: string; verdict: string | null }[];
      artifacts: { artifact_id: string; kind: string; byte_size: number; taint_level: string; sha256: string }[];
      audit: { audit_seq?: number; agent_id: string; event_type: string; payload_json: string }[];
      checkpoints: unknown[];
      pending_tool_calls: unknown[];
    };
    let content: string;
    if (format === "json") {
      content = JSON.stringify(payload, null, 2);
    } else if (format === "jsonl") {
      const lines: string[] = [];
      const push = (kind: string, data: Record<string, unknown>): void => {
        lines.push(JSON.stringify({ kind, ...data }));
      };
      push("task", { task: payload.task });
      payload.messages.forEach((m) => push("message", { ...m }));
      payload.ledger.forEach((l) => push("ledger", { ...l }));
      payload.handoffs.forEach((h) => push("handoff", { ...h }));
      payload.artifacts.forEach((a) => push("artifact", { ...a }));
      payload.audit.forEach((a) => push("audit", { ...a }));
      payload.checkpoints.forEach((c) => push("checkpoint", { ...(c as Record<string, unknown>) }));
      content = `${lines.join("\n")}\n`;
    } else {
      const esc = (s: unknown): string => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      const md: string[] = [];
      md.push(`# Capsa task ${payload.task.task_id}`, "");
      md.push(`- title: ${payload.task.title || "(untitled)"}`);
      md.push(`- status: ${payload.task.status} (${payload.task.mode})`);
      md.push(`- goal: ${payload.task.user_goal}`);
      md.push(`- security badge: ${payload.task.security_badge}`);
      md.push(`- cost: $${payload.task.total_cost_usd.toFixed(4)}`, "");
      md.push("## Messages", "", "| seq | agent | role | trust | content |", "|---|---|---|---|---|");
      for (const m of payload.messages) md.push(`| ${m.seq} | ${esc(m.agent_id)} | ${m.role} | ${m.trust_class} | ${esc(m.content_text).slice(0, 300)} |`);
      md.push("", "## Ledger", "");
      for (const l of payload.ledger) md.push(`- [${l.trustClass}/${l.kind}] ${l.itemId} (${l.status}, rev ${l.rev}): ${esc(l.textContent).slice(0, 400)}`);
      md.push("", "## Audit", "", "| seq | agent | event | payload |", "|---|---|---|---|");
      for (const a of payload.audit) md.push(`| ${a.audit_seq ?? "-"} | ${esc(a.agent_id)} | ${a.event_type} | ${esc(a.payload_json).slice(0, 200)} |`);
      content = `${md.join("\n")}\n`;
    }
    return { taskId, format, content };
  }

  /** Render and write to a path; returns the byte size written. */
  save(taskId: string, format: ExportFormat, outFile: string): number {
    const { content } = this.render(taskId, format);
    writeFileSync(outFile, content, "utf8");
    return Buffer.byteLength(content);
  }
}
