import { shortId } from "@capsa/state-store";
import type { MessageRole, TaintLevel, TrustClass, TaskStatus } from "@capsa/shared-types";
import type { Repositories, TaskRow } from "@capsa/state-store";

/**
 * Session management (spec §9.4).
 *
 *  - list / search / rename / resume live over the existing `tasks` and
 *    `session_messages` tables (no new tables).
 *  - rewind (`/rewind`) marks messages after a point inactive (kept for audit)
 *    and NEVER touches workspace files; existing checkpoints require explicit
 *    user confirmation to roll back.
 *  - fork (`/fork`) copies the conversation up to the current point and active
 *    ledger items into a brand-new task.
 *
 * The CLI package re-exports this implementation through its service layer so
 * the TUI and the CLI share exactly one session semantics.
 */

export interface RewindResult {
  taskId: string;
  agentId: string;
  deactivated: number;
  newSeq: number;
  /** Checkpoints exist for this task after the rewind target. */
  checkpointsExist: boolean;
  requiresFileConfirmation: boolean;
  hint: string;
}

export interface ForkResult {
  sourceTaskId: string;
  newTaskId: string;
  copiedMessages: number;
  copiedLedgerItems: number;
}

export interface SessionDiagnostic {
  task: TaskRow;
  messageCount: number;
  toolCallCount: number;
  failedToolCallCount: number;
  pendingToolCallCount: number;
  activeTaint: TaintLevel;
  lastMessagePreview?: string;
  recoveryHint?: string;
}

export class SessionService {
  constructor(private readonly repos: Repositories) {}

  list(limit = 20, workspaceRealpath?: string): TaskRow[] {
    return workspaceRealpath ? this.repos.tasks.listByWorkspace(workspaceRealpath, limit) : this.repos.tasks.list(limit);
  }

  search(query: string, workspaceRealpath?: string, limit = 20): TaskRow[] {
    const q = query.trim().toLowerCase();
    const tasks = workspaceRealpath ? this.repos.tasks.listByWorkspace(workspaceRealpath, 100) : this.repos.tasks.list(100);
    const filtered = q
      ? tasks.filter((t) =>
          [t.title, t.user_goal, t.task_id, t.failure_code ?? "", t.failure_message ?? "", t.failed_tool ?? ""].some((value) =>
            value.toLowerCase().includes(q),
          ),
        )
      : tasks;
    return filtered.slice(0, limit);
  }

  diagnostic(taskId: string): SessionDiagnostic | undefined {
    const task = this.repos.tasks.get(taskId);
    if (!task) return undefined;
    const messages = this.repos.messages.listForTask(taskId, true);
    const calls = this.repos.toolCalls.listForTask(taskId);
    let activeTaint: TaintLevel = "none";
    for (const row of messages) {
      if (row.taint_level === "restricted" || (row.taint_level === "internal" && activeTaint === "none")) activeTaint = row.taint_level;
    }
    const last = messages[messages.length - 1];
    const pending = calls.filter((call) => call.status === "pending_exec" || call.status === "unknown_outcome");
    const failed = calls.filter((call) => call.status === "failed" || call.status === "denied");
    const recoveryHint = pending.length > 0
      ? `${pending.length} tool call(s) need recovery or manual verification`
      : task.failure_code === "provider_rate_limited"
        ? "provider rate limited; retry later or switch model"
        : task.failure_code === "sandbox_runtime"
          ? "sandbox runtime unavailable; inspect doctor before retrying"
          : task.status === "failed"
            ? "retry the task or fork it after reviewing the failure"
            : undefined;
    return {
      task,
      messageCount: messages.length,
      toolCallCount: calls.length,
      failedToolCallCount: failed.length,
      pendingToolCallCount: pending.length,
      activeTaint,
      ...(last?.content_text ? { lastMessagePreview: last.content_text.replace(/\s+/g, " ").slice(0, 180) } : {}),
      ...(recoveryHint ? { recoveryHint } : {}),
    };
  }

  get(taskId: string): TaskRow | undefined {
    return this.repos.tasks.get(taskId);
  }

  async rename(taskId: string, title: string): Promise<void> {
    const clean = title.trim().slice(0, 200);
    if (!clean) throw new Error("title must not be empty");
    const task = this.repos.tasks.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    await this.repos.tasks.setTitle(taskId, clean);
  }

  /**
   * Conversation-level rewind. Deactivates messages with seq > toSeq (or > the
   * latest active seq minus `drop` when toSeq is omitted). Workspace files are
   * untouched unless the user explicitly confirms checkpoint rollback.
   */
  async rewind(taskId: string, agentId: string, opts: { toSeq?: number; drop?: number } = {}): Promise<RewindResult> {
    const task = this.repos.tasks.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const active = this.repos.messages.listForAgent(taskId, agentId, true);
    let toSeq: number;
    if (opts.toSeq !== undefined) {
      toSeq = opts.toSeq;
    } else {
      const drop = opts.drop ?? 3;
      const lastSeq = active.length > 0 ? active[active.length - 1]!.seq : -1;
      toSeq = negativeSafe(lastSeq - drop);
    }
    if (!Number.isInteger(toSeq) || toSeq < -1) throw new Error("invalid rewind target seq");
    const lastActiveSeq = active.length > 0 ? active[active.length - 1]!.seq : -1;
    if (toSeq > lastActiveSeq) {
      // Nothing exists after the target: report it instead of claiming a rewind.
      return {
        taskId,
        agentId,
        deactivated: 0,
        newSeq: this.repos.messages.nextSeq(taskId, agentId),
        checkpointsExist: this.repos.checkpoints.list(taskId).length > 0,
        requiresFileConfirmation: false,
        hint: `Nothing to rewind: the latest active message is #${lastActiveSeq}.`,
      };
    }
    const deactivated = await this.repos.messages.truncateAfter(taskId, agentId, toSeq);
    const newSeq = this.repos.messages.nextSeq(taskId, agentId);
    const checkpoints = this.repos.checkpoints.list(taskId);
    return {
      taskId,
      agentId,
      deactivated,
      newSeq,
      checkpointsExist: checkpoints.length > 0,
      requiresFileConfirmation: checkpoints.length > 0,
      hint:
        checkpoints.length > 0
          ? `Conversation rewound (files untouched). ${checkpoints.length} checkpoint(s) exist after this point: run 'capsa undo' or confirm to also roll back workspace files.`
          : "Conversation rewound. Workspace files were not modified.",
    };
  }

  /**
   * Fork the conversation into a new task. Copies active messages up to
   * `upToSeq` and active ledger items (with remapped item ids so depends_on
   * remains a DAG). No files are touched.
   */
  async fork(taskId: string, opts: { newTaskId?: string; upToSeq?: number; title?: string } = {}): Promise<ForkResult> {
    const source = this.repos.tasks.get(taskId);
    if (!source) throw new Error(`task not found: ${taskId}`);
    const newTaskId = opts.newTaskId ?? shortId("task");
    await this.repos.tasks.create({
      taskId: newTaskId,
      title: opts.title ?? `${source.title || source.task_id} (fork)`,
      workspaceRealpath: source.workspace_realpath,
      workspaceDev: source.workspace_dev,
      workspaceIno: source.workspace_ino,
      userGoal: source.user_goal,
      mode: source.mode,
      securityBadge: source.security_badge,
      maxSpawns: source.max_spawns,
    });

    // Copy active messages per agent, preserving relative seq order.
    const rows = this.repos.messages
      .listForTask(taskId, true)
      .filter((r) => opts.upToSeq === undefined || r.seq <= opts.upToSeq);
    // Group by agent so (task_id, agent_id, seq) stays valid even if agents overlap seqs.
    let copiedMessages = 0;
    for (const r of rows) {
      await this.repos.messages.append({
        messageId: `${newTaskId}_${r.message_id}`,
        taskId: newTaskId,
        agentId: r.agent_id,
        parentMessageId: r.parent_message_id ? `${newTaskId}_${r.parent_message_id}` : null,
        seq: r.seq,
        role: r.role as MessageRole,
        trustClass: r.trust_class as TrustClass,
        taintLevel: r.taint_level as TaintLevel,
        taintSources: JSON.parse(r.taint_sources_json) as string[],
        contentText: r.content_text,
        contentArtifactId: r.content_artifact_id,
        providerId: r.provider_id,
        modelId: r.model_id,
        egressClass: r.egress_class,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        reasoningTokens: r.reasoning_tokens,
        cachedTokens: r.cached_tokens,
        retryTokens: r.retry_tokens,
        costUsd: r.cost_usd,
        ...(r.tool_call_id ? { toolCallId: r.tool_call_id } : {}),
        ...(r.tool_name ? { toolName: r.tool_name } : {}),
        ...(r.tool_calls_json ? { toolCallsJson: r.tool_calls_json } : {}),
        ...(r.reasoning ? { reasoning: r.reasoning } : {}),
        ...(r.content_parts_json ? { contentPartsJson: r.content_parts_json } : {}),
      });
      copiedMessages++;
    }

    // Copy image attachment metadata pointing to the same immutable CAS artifacts (never shared mutable history).
    const copiedMessageIds = new Set(rows.map((r) => r.message_id));
    const sourceImages = this.repos.images.listByTask(taskId);
    for (const img of sourceImages) {
      if (img.message_id && !copiedMessageIds.has(img.message_id)) continue;
      await this.repos.images.insert({
        id: `${newTaskId}_${img.attachment_id}`,
        taskId: newTaskId,
        messageId: img.message_id ? `${newTaskId}_${img.message_id}` : null,
        artifactId: img.artifact_id,
        mimeType: img.mime_type,
        sizeBytes: img.size_bytes,
        ...(img.width !== null ? { width: img.width } : {}),
        ...(img.height !== null ? { height: img.height } : {}),
        sha256: img.sha256,
        ...(img.source_path !== null ? { sourcePath: img.source_path } : {}),
        createdAt: img.created_at,
      });
    }

    // Copy active ledger items with remapped ids.
    const activeLedger = this.repos.ledger.listActive(taskId).filter((i) => i.status === "active");
    const idMap = new Map<string, string>();
    const prefix = `${newTaskId}_`;
    activeLedger.forEach((item, idx) => idMap.set(item.itemId, `${prefix}${item.kind}_${idx + 1}`));
    for (const item of activeLedger) {
      await this.repos.ledger.insert({
        itemId: idMap.get(item.itemId)!,
        taskId: newTaskId,
        trustClass: item.trustClass,
        kind: item.kind,
        textContent: item.textContent,
        evidencePins: item.evidencePins,
        dependsOn: item.dependsOn.map((d) => idMap.get(d)).filter((d): d is string => !!d),
        taintLevel: item.taintLevel,
        taintSources: item.taintSources,
        mergedBy: item.mergedBy,
      });
    }
    if (activeLedger.length > 0) await this.repos.tasks.bumpLedger(newTaskId);
    return { sourceTaskId: taskId, newTaskId, copiedMessages, copiedLedgerItems: activeLedger.length };
  }

  /** Short summary of task state for `capsa resume`. */
  resumeSummary(taskId: string): { task: TaskRow; messageCount: number; activeTaint: TaintLevel; status: TaskStatus } | undefined {
    const task = this.repos.tasks.get(taskId);
    if (!task) return undefined;
    const rows = this.repos.messages.listForTask(taskId, true);
    let taint: TaintLevel = "none";
    for (const row of rows) {
      if (row.taint_level === "restricted" || (row.taint_level === "internal" && taint === "none")) taint = row.taint_level as TaintLevel;
    }
    return { task, messageCount: rows.length, activeTaint: taint, status: task.status };
  }
}

function negativeSafe(n: number): number {
  return n < -1 ? -1 : n;
}

