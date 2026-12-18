import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReadOnlyArgv, planSandboxMount, SqliteToolGateway } from "@capsa/gateway";
import {
  applyInterrupt,
  BUILTIN_MODELS,
  completeAt,
  createTodo,
  dispatchSlash,
  editTodo,
  expandAtFiles,
  forkSession,
  parseComposer,
  queueMessage,
  readTodos,
  removeTodo,
  rewindSession,
  stripReasoningForCompaction,
  switchModel,
  THINKING_TOKEN_BUDGET,
  tagShellOutput,
  toolsForMode,
  transitionMode,
} from "@capsa/interactive";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import type { SandboxBackend, ToolDefinition } from "@capsa/shared-types";
import {
  CasStore,
  getTask,
  insertMessage,
  insertTask,
  listMessages,
  openStateStore,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

describe("plan mode, sessions, model controls, and todos", () => {
  it("blocks mutating tools in plan mode unless the process is read-only on a read-only mount", async () => {
    expect(planSandboxMount("plan")).toEqual({ mode: "plan", readOnly: true });
    expect(planSandboxMount("exec").readOnly).toBe(false);
    expect(transitionMode("plan", "exec", false).error).toContain("explicit confirmation");
    expect(transitionMode("plan", "exec", true).mode).toBe("exec");
    expect(isReadOnlyArgv(["ls", "-la"])).toBe(true);
    expect(isReadOnlyArgv(["rm", "-rf", "src"])).toBe(false);
    expect(isReadOnlyArgv(["git", "status"])).toBe(true);
    expect(isReadOnlyArgv(["git", "-c", "core.pager=sh", "status"])).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "capsa-plan-"));
    dirs.push(dir);
    const opened = openStateStore(join(dir, "state.sqlite"));
    const calls: string[] = [];
    const tools = new Map<string, ToolDefinition>([
      tool("write_file", "locally_idempotent", false, async () => {
        calls.push("write_file");
        return "wrote";
      }),
      tool("edit_file", "locally_idempotent", false, async () => {
        calls.push("edit_file");
        return "edited";
      }),
      tool("run_command", "non_idempotent", false, async (_ctx, args) => {
        calls.push(String((args.argv as string[])[0]));
        return "ran";
      }),
      tool("read_file", "pure_read", true, async () => {
        calls.push("read_file");
        return "data";
      }),
    ]);
    const policy = builtinPolicy();
    const gateway = new SqliteToolGateway({
      store: opened.store,
      cas: new CasStore(join(dir, "cas")),
      registry: tools,
      policy,
      policySha256: policySha256(policy),
      sandbox: fakeSandbox,
      sandboxHandle: { handleId: "fake", level: "strong", badge: "Native Secure" },
      workspaceRoot: dir,
      home: dir,
      auditChainPath: join(dir, "chain.log"),
      writeLockHeld: true,
      sandboxReadOnly: true,
    });
    const now = new Date().toISOString();
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_plan",
          title: "plan",
          workspaceRealpath: dir,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "plan",
          mode: "plan",
          securityBadge: "Native Secure",
          now,
        });
      });
      const denied = await gateway.invoke({
        taskId: "task_plan",
        agentId: "agent_main",
        callSeq: 0,
        toolName: "write_file",
        args: { path: "a.ts", content: "nope" },
        mode: "plan",
        signal: AbortSignal.timeout(5_000),
      });
      const edited = await gateway.invoke({
        taskId: "task_plan",
        agentId: "agent_main",
        callSeq: 1,
        toolName: "edit_file",
        args: { path: "a.ts" },
        mode: "plan",
        signal: AbortSignal.timeout(5_000),
      });
      const removed = await gateway.invoke({
        taskId: "task_plan",
        agentId: "agent_main",
        callSeq: 2,
        toolName: "run_command",
        args: { argv: ["rm", "-rf", "a.ts"] },
        mode: "plan",
        signal: AbortSignal.timeout(5_000),
      });
      const listed = await gateway.invoke({
        taskId: "task_plan",
        agentId: "agent_main",
        callSeq: 3,
        toolName: "run_command",
        args: { argv: ["ls"] },
        mode: "plan",
        signal: AbortSignal.timeout(5_000),
      });
      expect(denied.status).toBe("denied");
      expect(edited.status).toBe("denied");
      expect(removed.status).toBe("denied");
      expect(listed.status).toBe("completed");
      expect(calls).toEqual(["ls"]);
      const readOnlyTools = toolsForMode([...tools.values()], "plan").map((item) => item.name);
      expect(readOnlyTools).toEqual(["read_file"]);
    } finally {
      opened.store.close();
    }
  });

  it("persists sessions, rewind, and fork without touching files by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-session-"));
    dirs.push(dir);
    const file = join(dir, "note.txt");
    writeFileSync(file, "kept");
    const opened = openStateStore(join(dir, "state.sqlite"));
    const now = new Date().toISOString();
    try {
      const messageId = await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_s",
          title: "pool timeout",
          workspaceRealpath: dir,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "find the leak",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        insertMessage(db, {
          taskId: "task_s",
          agentId: "agent_main",
          seq: 0,
          role: "user",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          contentText: "first",
          now,
        });
        return insertMessage(db, {
          taskId: "task_s",
          agentId: "agent_main",
          seq: 1,
          role: "assistant",
          trustClass: "L2",
          taintLevel: "none",
          taintSources: [],
          contentText: "second",
          now,
        });
      });
      const rewind = await rewindSession(opened.store, { taskId: "task_s", messageId });
      expect(rewind.rewound).toBe(true);
      expect(rewind.deactivated).toBe(0);
      const later = await opened.store.immediate((db) => {
        return insertMessage(db, {
          taskId: "task_s",
          agentId: "agent_main",
          seq: 2,
          role: "user",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          contentText: "third",
          now,
        });
      });
      const rolled = await rewindSession(opened.store, { taskId: "task_s", messageId: later });
      expect(rolled.deactivated).toBe(0);
      const back = await rewindSession(opened.store, {
        taskId: "task_s",
        messageId,
      });
      expect(back.deactivated).toBe(1);
      const active = await opened.store.immediate((db) => listMessages(db, "task_s", "agent_main"));
      expect(
        active.filter((row) => row.is_active_branch !== 0).map((row) => row.content_text),
      ).toEqual(["first", "second"]);
      expect(readFileSync(file, "utf8")).toBe("kept");
      const forked = await forkSession(opened.store, { taskId: "task_s", title: "pool fork" });
      const copy = await opened.store.immediate((db) =>
        listMessages(db, forked.taskId, "agent_main"),
      );
      expect(copy.map((row) => row.content_text)).toEqual(["first", "second"]);
      const listed = await dispatchSlash(opened.store, session(dir), "/sessions pool");
      expect(listed.text).toContain("pool");
    } finally {
      opened.store.close();
    }
  });

  it("blocks a tainted cross-provider model switch and accounts for thinking", async () => {
    const blocked = switchModel({
      modelId: "claude-sonnet-4-6",
      registry: BUILTIN_MODELS,
      contextTaint: "restricted",
      messages: [{ id: "secret", taintLevel: "restricted", content: "restricted block" }],
      confirmAsk: false,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.needsAsk).toBe(true);
    const confirmed = switchModel({
      modelId: "claude-sonnet-4-6",
      registry: BUILTIN_MODELS,
      contextTaint: "restricted",
      messages: [
        { id: "secret", taintLevel: "restricted", content: "restricted block" },
        { id: "ok", taintLevel: "none", content: "public note" },
      ],
      confirmAsk: true,
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.stripped).toBe(1);
      expect(confirmed.messages.map((item) => item.id)).toEqual(["ok"]);
      expect(confirmed.cacheReset).toBe(true);
    }
    expect(THINKING_TOKEN_BUDGET).toEqual({ off: 0, low: 2048, medium: 8192, high: 24576 });
    const stripped = stripReasoningForCompaction([
      {
        role: "assistant",
        content: "answer <thinking>hidden</thinking>",
        reasoning: "hidden",
        reasoningTokens: 12,
        finalized: true,
      },
    ]);
    expect(stripped[0]?.content).toBe("answer");
    expect(stripped[0]?.reasoning).toBeUndefined();
  });

  it("stores todos and dispatches slash commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-todo-"));
    dirs.push(dir);
    const opened = openStateStore(join(dir, "state.sqlite"));
    const now = new Date().toISOString();
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_todo",
          title: "todos",
          workspaceRealpath: dir,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "start",
          mode: "exec",
          securityBadge: "Limited",
          now,
        });
      });
      const created = await createTodo(opened.store, { taskId: "task_todo", content: "read pool" });
      await editTodo(opened.store, { todoId: created.todo_id, status: "completed" });
      const second = await createTodo(opened.store, { taskId: "task_todo", content: "write test" });
      await removeTodo(opened.store, "task_todo", second.todo_id);
      const rows = await readTodos(opened.store, "task_todo");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ content: "read pool", status: "completed", position: 0 });
      const planned = await dispatchSlash(opened.store, session(dir, "task_todo"), "/plan");
      expect(planned.session.mode).toBe("plan");
      const exec = await dispatchSlash(opened.store, planned.session, "/exec");
      expect(exec.session.mode).toBe("plan");
      expect(exec.text).toContain("explicit confirmation");
      const confirmed = await dispatchSlash(opened.store, planned.session, "/exec confirm");
      expect(confirmed.session.mode).toBe("exec");
      const task = await opened.store.immediate((db) => getTask(db, "task_todo"));
      expect(task?.mode).toBe("exec");
      const goal = await dispatchSlash(opened.store, confirmed.session, "/goal ship the fix");
      expect(goal.text).toContain("constraints_version");
      const thinking = await dispatchSlash(opened.store, confirmed.session, "/thinking high");
      expect(thinking.session.thinking).toBe("high");
      const model = await dispatchSlash(
        opened.store,
        { ...thinking.session, contextTaint: "restricted" },
        "/model claude-sonnet-4-6",
      );
      expect(model.session.modelId).not.toBe("claude-sonnet-4-6");
      expect(model.data).toMatchObject({ ok: false, reason: "taint_blocked" });
      expect(parseComposer("!git status").kind).toBe("shell");
      expect(tagShellOutput("ok").origin).toBe("user_shell");
      expect(tagShellOutput("ok").trustClass).toBe("L3");
      const refs = expandAtFiles("see @pool.ts", ["src/pool.ts", "node_modules/pkg/index.js"]);
      expect(refs.refs[0]).toMatchObject({ path: "src/pool.ts", trustClass: "L3" });
      expect(completeAt("node_modules", ["node_modules/pkg/index.js"])).toEqual([]);
      const steered = applyInterrupt(
        {
          phase: "streaming",
          input: "",
          queued: [],
          strikes: 0,
          taskStatus: "running",
          branchesCancelled: false,
        },
        "escape",
      );
      expect(steered.effect).toBe("steer");
      expect(steered.state.taskStatus).toBe("running");
      const queued = queueMessage({ ...steered.state, phase: "tool" }, "look at the other file");
      expect(queued.queued).toEqual(["look at the other file"]);
      const cancelled = applyInterrupt(
        { ...queued, phase: "streaming", input: "", strikes: 1 },
        "ctrl-c",
      );
      expect(cancelled.effect).toBe("cancel-task");
      expect(cancelled.state.branchesCancelled).toBe(true);
    } finally {
      opened.store.close();
    }
  });
});

function session(configDir: string, taskId = "task_s") {
  return {
    taskId,
    agentId: "agent_main",
    mode: "exec" as const,
    modelId: "qwen2.5-coder-32b-local",
    thinking: "medium" as const,
    contextTaint: "none" as const,
    configDir,
  };
}

function tool(
  name: string,
  idempotencyClass: ToolDefinition["idempotencyClass"],
  allowedInPlanMode: boolean,
  execute: ToolDefinition["execute"],
): [string, ToolDefinition] {
  return [
    name,
    {
      name,
      description: name,
      jsonSchema: {},
      idempotencyClass,
      requiresWriteLock: !allowedInPlanMode,
      allowedInPlanMode,
      allowedInReadonlyBranch: allowedInPlanMode,
      execute,
    },
  ];
}

const fakeSandbox: SandboxBackend = {
  async capabilities() {
    return { level: "strong", badge: "Native Secure", platform: "linux", missing: [] };
  },
  async prepare() {
    return { handleId: "fake", level: "strong", badge: "Native Secure" };
  },
  async execute() {
    return {
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      truncated: false,
      timedOut: false,
    };
  },
  async verifyFullLineQuote() {
    return [];
  },
  async terminate() {},
  async cleanup() {},
};
