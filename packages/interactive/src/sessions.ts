import { randomUUID } from "node:crypto";
import {
  deactivateMessagesAfter,
  getTask,
  insertLedger,
  insertMessage,
  insertTask,
  listCheckpoints,
  listLedger,
  listMessages,
  listTasks,
  parseDependsOnJson,
  parseEvidencePinsJson,
  type StateStore,
  type TaskRow,
  updateTaskTitle,
} from "@capsa/state-store";

const AGENT = "agent_main";

export async function searchSessions(store: StateStore, query: string): Promise<TaskRow[]> {
  const needle = query.trim().toLowerCase();
  const tasks = await store.immediate((db) => listTasks(db));
  if (needle.length === 0) return tasks;
  return tasks.filter((task) => {
    const haystack =
      `${task.title}\n${task.user_goal}\n${task.workspace_realpath}\n${task.task_id}`.toLowerCase();
    return haystack.includes(needle);
  });
}

export interface RewindResult {
  readonly rewound: boolean;
  readonly deactivated: number;
  readonly needsCheckpointConfirm: boolean;
  readonly checkpointIds: readonly string[];
}

export async function rewindSession(
  store: StateStore,
  input: {
    taskId: string;
    messageId: string;
    agentId?: string;
    rollbackCheckpoint?: boolean;
    rollback?: (checkpointId: string) => Promise<void>;
  },
): Promise<RewindResult> {
  const agentId = input.agentId ?? AGENT;
  const found = await store.immediate((db) => {
    const messages = listMessages(db, input.taskId, agentId);
    const message = messages.find((item) => item.message_id === input.messageId);
    const checkpoints = listCheckpoints(db, input.taskId);
    return { message, checkpoints };
  });
  if (!found.message) {
    return { rewound: false, deactivated: 0, needsCheckpointConfirm: false, checkpointIds: [] };
  }
  const later = found.checkpoints.filter(
    (row) => row.created_at >= (found.message?.created_at ?? ""),
  );
  const checkpointIds = later.map((row) => row.checkpoint_id);
  if (checkpointIds.length > 0 && input.rollbackCheckpoint !== true) {
    const deactivated = await store.immediate((db) =>
      deactivateMessagesAfter(db, input.taskId, agentId, found.message?.seq ?? 0),
    );
    return {
      rewound: true,
      deactivated,
      needsCheckpointConfirm: true,
      checkpointIds,
    };
  }
  const deactivated = await store.immediate((db) =>
    deactivateMessagesAfter(db, input.taskId, agentId, found.message?.seq ?? 0),
  );
  if (input.rollbackCheckpoint === true && checkpointIds[0] !== undefined && input.rollback) {
    await input.rollback(checkpointIds[0]);
  }
  return {
    rewound: true,
    deactivated,
    needsCheckpointConfirm: false,
    checkpointIds,
  };
}

export async function forkSession(
  store: StateStore,
  input: { taskId: string; agentId?: string; title?: string },
): Promise<{ taskId: string; messages: number; ledgerItems: number }> {
  const agentId = input.agentId ?? AGENT;
  const taskId = randomUUID();
  const now = new Date().toISOString();
  return store.immediate((db) => {
    const task = getTask(db, input.taskId);
    if (!task) throw new Error(`No task ${input.taskId}.`);
    insertTask(db, {
      taskId,
      title: input.title ?? `${task.title} fork`,
      workspaceRealpath: task.workspace_realpath,
      workspaceDev: task.workspace_dev,
      workspaceIno: task.workspace_ino,
      userGoal: task.user_goal,
      mode: task.mode,
      securityBadge: task.security_badge,
      now,
    });
    const messages = listMessages(db, input.taskId, agentId).filter(
      (message) => message.is_active_branch !== 0,
    );
    for (const message of messages) {
      insertMessage(db, {
        taskId,
        agentId,
        seq: message.seq,
        role: message.role,
        trustClass: message.trust_class,
        taintLevel: message.taint_level,
        taintSources: parseSources(message.taint_sources_json),
        contentText: message.content_text,
        ...(message.content_artifact_id === null
          ? {}
          : { contentArtifactId: message.content_artifact_id }),
        ...(message.provider_id === null ? {} : { providerId: message.provider_id }),
        ...(message.model_id === null ? {} : { modelId: message.model_id }),
        ...(message.egress_class === null ? {} : { egressClass: message.egress_class }),
        inputTokens: message.input_tokens,
        outputTokens: message.output_tokens,
        reasoningTokens: message.reasoning_tokens,
        cachedTokens: message.cached_tokens,
        retryTokens: message.retry_tokens,
        costUsd: message.cost_usd,
        now: message.created_at,
      });
    }
    const ledger = listLedger(db, input.taskId);
    for (const item of ledger) {
      const trust = item.trust_class === "F" ? "F" : "D";
      const kind = ledgerKind(item.kind);
      insertLedger(db, {
        taskId,
        trustClass: trust,
        kind,
        text: item.text_content,
        taintLevel: item.taint_level,
        taintSources: parseSources(item.taint_sources_json),
        mergedBy: mergedBy(item.merged_by),
        dependsOn: parseDependsOnJson(item.depends_on_json),
        evidencePins: parseEvidencePinsJson(item.evidence_pins_json),
        now,
      });
    }
    return { taskId, messages: messages.length, ledgerItems: ledger.length };
  });
}

export async function renameSession(
  store: StateStore,
  taskId: string,
  title: string,
): Promise<void> {
  await store.immediate((db) => {
    updateTaskTitle(db, taskId, title, new Date().toISOString());
  });
}

function parseSources(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function ledgerKind(kind: string): "constraint" | "decision" | "observation" | "assertion" {
  if (
    kind === "constraint" ||
    kind === "decision" ||
    kind === "observation" ||
    kind === "assertion"
  ) {
    return kind;
  }
  return "decision";
}

function mergedBy(value: string): "user" | "main" | "runtime" | "stage_b" {
  if (value === "user" || value === "main" || value === "runtime" || value === "stage_b")
    return value;
  return "runtime";
}
