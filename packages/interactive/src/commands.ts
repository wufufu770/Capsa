import { applyMainCompaction, loadUserSkill } from "@capsa/agent-core";
import {
  deactivateAllMessages,
  getTask,
  insertMessage,
  listMessages,
  nextMessageSeq,
  type StateStore,
  updateTaskGoal,
  updateTaskMode,
  updateTaskStatus,
} from "@capsa/state-store";
import { expandAtFiles, expandAtImages, parseComposer, tagShellOutput } from "./composer.js";
import { buildContextPanel, contextPanelText } from "./context-panel.js";
import type { ControlPlane } from "./control.js";
import { loadRegistry, switchModel } from "./models.js";
import { sandboxForMode, transitionMode } from "./plan.js";
import { forkSession, rewindSession, searchSessions } from "./sessions.js";
import { cycleThinking, reasoningBudget, THINKING_LEVELS, type ThinkingLevel } from "./thinking.js";

export interface SlashSession {
  taskId: string;
  agentId: string;
  mode: "plan" | "exec";
  modelId: string;
  thinking: ThinkingLevel;
  contextTaint: "none" | "internal" | "restricted";
  configDir: string;
}

export type SlashResult = {
  readonly session: SlashSession;
  readonly text: string;
  readonly data?: unknown;
};

const HELP = [
  "/plan  /exec   plan is read-only until you confirm exec",
  "/model <id>    switch model (restricted context blocks a cloud switch)",
  "/thinking off|low|medium|high",
  "/sessions  /rewind <message-id>  /fork",
  "/context  /compact  /goal  /undo  /clear  /skill <name>  /help",
].join("\n");

export async function dispatchSlash(
  store: StateStore,
  session: SlashSession,
  line: string,
  hooks: {
    plane?: ControlPlane;
    confirmExec?: boolean;
    confirmModelAsk?: boolean;
    rollback?: (checkpointId: string) => Promise<void>;
    undo?: () => Promise<string>;
    files?: readonly string[];
  } = {},
): Promise<SlashResult> {
  const parsed = parseComposer(line.trim());
  if (parsed.kind === "shell") {
    const tagged = tagShellOutput(parsed.command);
    return {
      session,
      text: `[L3 shell · ${tagged.origin}] ${tagged.text}`,
      data: tagged,
    };
  }
  if (parsed.kind === "prompt") {
    const images = expandAtImages(parsed.text);
    const expanded = expandAtFiles(images.text, hooks.files ?? []);
    return { session, text: expanded.text, data: { files: expanded.refs, images: images.refs } };
  }
  const [command, ...rest] = parsed.line.split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (command) {
    case "/help":
      return { session, text: HELP };
    case "/plan":
      return setMode(store, session, "plan", true, hooks.plane);
    case "/exec":
      return setMode(
        store,
        session,
        "exec",
        hooks.confirmExec === true || arg === "confirm",
        hooks.plane,
      );
    case "/thinking":
      return setThinking(session, arg, hooks.plane);
    case "/model":
      return setModel(session, arg, hooks);
    case "/sessions": {
      const tasks = await searchSessions(store, arg);
      hooks.plane?.publish({ type: "message", role: "system", text: "/sessions" });
      return {
        session,
        text: tasks.map((task) => `${task.task_id}  ${task.title}`).join("\n"),
        data: tasks,
      };
    }
    case "/rewind": {
      const result = await rewindSession(store, {
        taskId: session.taskId,
        messageId: arg,
        agentId: session.agentId,
        ...(hooks.confirmExec === undefined ? {} : { rollbackCheckpoint: hooks.confirmExec }),
        ...(hooks.rollback === undefined ? {} : { rollback: hooks.rollback }),
      });
      const text = result.needsCheckpointConfirm
        ? "Conversation rewound. Confirm before rolling back the workspace checkpoint."
        : result.rewound
          ? "Conversation rewound. Workspace files were left unchanged unless you confirmed a checkpoint."
          : "No matching message.";
      return { session, text, data: result };
    }
    case "/fork": {
      const forked = await forkSession(store, {
        taskId: session.taskId,
        agentId: session.agentId,
        ...(arg.length === 0 ? {} : { title: arg }),
      });
      return { session, text: `Forked ${forked.taskId}`, data: forked };
    }
    case "/context": {
      const panel = await buildContextPanel(store, session);
      return { session, text: contextPanelText(panel), data: panel };
    }
    case "/compact": {
      const card = loadRegistry(session.configDir).models.find(
        (model) => model.id === session.modelId,
      );
      const windowTokens = card?.qualityWindow || card?.contextLimit || 160_000;
      const result = await applyMainCompaction(store, {
        taskId: session.taskId,
        agentId: session.agentId,
        windowTokens,
        ...(arg.length > 0 ? { focus: arg } : {}),
      });
      return {
        session,
        text: `Compacted. Reinjection ${result.reinjectedTokens}/${result.budgetTokens} tok. Thinking stripped ${result.thinkingStripped}. Taint ${result.taintLevel}.`,
        data: result,
      };
    }
    case "/goal": {
      if (arg.length === 0) {
        const task = await store.immediate((db) => getTask(db, session.taskId));
        return { session, text: task?.user_goal ?? "" };
      }
      const version = await store.immediate((db) =>
        updateTaskGoal(db, session.taskId, arg, new Date().toISOString()),
      );
      return { session, text: `Goal updated. constraints_version ${version}`, data: { version } };
    }
    case "/undo": {
      const text = hooks.undo ? await hooks.undo() : "undo is available from capsa undo.";
      return { session, text };
    }
    case "/clear": {
      const cleared = await store.immediate((db) => deactivateAllMessages(db, session.taskId));
      return {
        session,
        text: `Cleared ${cleared} messages from the active context.`,
        data: { cleared },
      };
    }
    case "/skill": {
      if (arg.length === 0) return { session, text: "Usage: /skill <name>" };
      const skill = loadUserSkill(session.configDir, arg);
      return {
        session,
        text: skill.body,
        data: { name: skill.name, trustClass: skill.trustClass },
      };
    }
    case "/connect":
      return {
        session,
        text: "Provider credentials are stored with capsa connect. They are not shown here.",
      };
    default:
      return { session, text: `Unknown command ${command ?? ""}. ${HELP}` };
  }
}

async function setMode(
  store: StateStore,
  session: SlashSession,
  target: "plan" | "exec",
  confirmed: boolean,
  plane?: ControlPlane,
): Promise<SlashResult> {
  const next = transitionMode(session.mode, target, confirmed);
  if (next.error) return { session, text: next.error };
  const mount = sandboxForMode(next.mode);
  await store.immediate((db) => {
    updateTaskMode(db, session.taskId, next.mode, new Date().toISOString());
  });
  const updated = { ...session, mode: next.mode };
  plane?.publish({ type: "mode", mode: next.mode });
  return {
    session: updated,
    text: next.mode === "plan" ? "Plan mode. The sandbox mount is read-only." : "Exec mode.",
    data: mount,
  };
}

function setThinking(session: SlashSession, arg: string, plane?: ControlPlane): SlashResult {
  const level = (arg.length === 0 ? cycleThinking(session.thinking) : arg) as ThinkingLevel;
  if (!THINKING_LEVELS.includes(level)) {
    return { session, text: "thinking expects off, low, medium, or high." };
  }
  const updated = { ...session, thinking: level };
  plane?.publish({ type: "thinking", level });
  return {
    session: updated,
    text: `thinking ${level} · reasoning budget ${reasoningBudget(level)}`,
    data: { budget: reasoningBudget(level) },
  };
}

function setModel(
  session: SlashSession,
  modelId: string,
  hooks: { plane?: ControlPlane; confirmModelAsk?: boolean },
): SlashResult {
  const registry = loadRegistry(session.configDir);
  const messages = [
    {
      id: "context",
      taintLevel: session.contextTaint,
      content: session.contextTaint === "none" ? "context" : "restricted context",
    },
  ];
  const switched = switchModel({
    modelId,
    registry: registry.models,
    contextTaint: session.contextTaint,
    messages,
    confirmAsk: hooks.confirmModelAsk === true,
  });
  if (!switched.ok) {
    return {
      session,
      text:
        switched.reason === "unknown_model"
          ? `Unknown model ${modelId}.`
          : "That model cannot receive the current restricted context. Confirm to strip it first.",
      data: switched,
    };
  }
  const updated: SlashSession = {
    ...session,
    modelId: switched.model.id,
    contextTaint: switched.stripped > 0 ? "none" : session.contextTaint,
  };
  hooks.plane?.publish({ type: "model", modelId: switched.model.id });
  return {
    session: updated,
    text: `Model ${switched.model.id}. Prompt cache prefix will reset.`,
    data: switched,
  };
}

export async function rememberUserMessage(
  store: StateStore,
  session: SlashSession,
  text: string,
  trustClass: "L0" | "L3",
): Promise<void> {
  const now = new Date().toISOString();
  await store.immediate((db) => {
    const seq = nextMessageSeq(db, session.taskId, session.agentId);
    insertMessage(db, {
      taskId: session.taskId,
      agentId: session.agentId,
      seq,
      role: "user",
      trustClass,
      taintLevel: trustClass === "L3" ? "none" : "none",
      taintSources: [],
      contentText: text,
      now,
    });
  });
}

export async function activeTranscript(
  store: StateStore,
  session: SlashSession,
): Promise<string[]> {
  const rows = await store.immediate((db) => listMessages(db, session.taskId, session.agentId));
  return rows.filter((row) => row.is_active_branch !== 0).map((row) => row.content_text ?? "");
}

export async function cancelTask(store: StateStore, session: SlashSession): Promise<void> {
  await store.immediate((db) => {
    const task = getTask(db, session.taskId);
    if (!task) return;
    if (task.status === "cancelled" || task.status === "completed" || task.status === "failed")
      return;
    updateTaskStatus(db, session.taskId, "cancelled", new Date().toISOString());
  });
}
