import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import { createBuiltinTools } from "@capsa/agent-core";
import type { ModelProvider, RuntimeEvent, ToolDefinition } from "@capsa/shared-types";

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  return {
    home,
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa"), NO_COLOR: "1" } as NodeJS.ProcessEnv,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const usage = { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };
function reply(text: string, toolCalls: { id: string; name: string; args: Record<string, unknown> }[] = []) {
  return {
    text,
    toolCalls,
    usage,
    finishReason: toolCalls.length > 0 ? ("tool_calls" as const) : ("stop" as const),
    providerId: "local_mock",
    modelId: "capsa-local-default",
    egressClass: "local" as const,
  };
}
type Msg = { role: string; content: string; toolCalls?: { id: string }[]; toolCallId?: string };
function providerOf(fn: (turn: number, messages: Msg[]) => ReturnType<typeof reply>) {
  let turn = 0;
  const turns: Msg[][] = [];
  const provider = {
    id: "local_mock",
    egressClass: "local" as const,
    turns,
    complete: async (req: { messages: Msg[] }) => {
      turn++;
      turns.push(req.messages.map((m) => ({ ...m })));
      return fn(turn, req.messages);
    },
  };
  return provider as unknown as ModelProvider & { turns: Msg[][] };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Every assistant tool call must have a matching tool result afterwards. */
function pendingToolCalls(rows: { role: string; tool_calls_json: string | null; tool_call_id: string | null }[]): string[] {
  const pending = new Set<string>();
  for (const r of rows) {
    if (r.role === "assistant" && r.tool_calls_json) {
      for (const c of JSON.parse(r.tool_calls_json) as { id: string }[]) pending.add(c.id);
    }
    if (r.role === "tool" && r.tool_call_id) pending.delete(r.tool_call_id);
  }
  return [...pending];
}

test("builtin tools declare cancellation support accurately", () => {
  const tools = createBuiltinTools({
    workspaceRoot: "/tmp",
    resolvePath: (p: string) => p,
    redact: (t: string) => ({ text: t, redactedLines: 0 }),
  } as never);
  const decl = Object.fromEntries(tools.map((t) => [t.name, t.cancellable]));
  assert.equal(decl.run_command, true);
  for (const name of ["read_file", "list_dir", "search_text", "write_file", "edit_file", "artifact_read", "todo_update", "record_decision", "propose_constraint", "load_skill"]) {
    assert.equal(decl[name], false, `${name} must declare cancellable: false`);
  }
});

test("cancellable run_command stops on AbortSignal and records a cancelled tool result", async () => {
  const h = harness();
  const provider = providerOf((turn) =>
    turn === 1 ? reply("sleeping", [{ id: "cmd1", name: "run_command", args: { command: "sleep 30" } }]) : reply("after cancel"),
  );
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]) });
  const ac = new AbortController();
  const events: RuntimeEvent[] = [];
  try {
    const t0 = Date.now();
    const run = runHeadless(rt, {
      instruction: "sleep",
      output: "text",
      signal: ac.signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "tool_start" && e.toolName === "run_command") setTimeout(() => ac.abort(), 300);
      },
      write: () => undefined,
      warn: () => undefined,
    });
    const res = await run;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 15_000, `command must really stop, took ${elapsed}ms`);
    assert.equal(res.error, "cancelled by user");
    const rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const toolRow = rows.find((r) => r.role === "tool" && r.tool_call_id === "cmd1");
    assert.ok(toolRow, "cancelled tool result recorded");
    const parsed = JSON.parse(toolRow!.content_text ?? "") as { status: string };
    assert.equal(parsed.status, "cancelled");
    assert.deepEqual(pendingToolCalls(rows), []);
    assert.ok(events.some((e) => e.type === "notice" && e.text.includes("cancelling run_command")));
    const calls = rt.repos.toolCalls.pendingForTask(res.taskId).filter((c) => c.status === "pending_exec");
    assert.equal(calls.length, 0, "no pending_exec rows left");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("non-cancellable tool is not pretended stopped, emits a notice, and its real result is recorded", async () => {
  const h = harness();
  const started = deferred();
  const gate = deferred();
  let sawAbort = false;
  const stubborn: ToolDefinition = {
    name: "stubborn_tool",
    description: "cannot be cancelled",
    jsonSchema: { type: "object" },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    cancellable: false,
    execute: async (ctx) => {
      ctx.signal.addEventListener("abort", () => (sawAbort = true));
      started.resolve();
      await gate.promise;
      return "STUBBORN_REAL_RESULT";
    },
  };
  const provider = providerOf((turn) => (turn === 1 ? reply("run", [{ id: "s1", name: "stubborn_tool", args: {} }]) : reply("next")));
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]), extraTools: [stubborn] });
  const ac = new AbortController();
  const events: RuntimeEvent[] = [];
  try {
    const run = runHeadless(rt, {
      instruction: "go",
      output: "text",
      signal: ac.signal,
      onEvent: (e) => events.push(e),
      write: () => undefined,
      warn: () => undefined,
    });
    await started.promise;
    ac.abort();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(
      events.some((e) => e.type === "notice" && e.text.includes("stubborn_tool does not support cancellation")),
      "explicit notice for non-cancellable tool",
    );
    assert.ok(!events.some((e) => e.type === "tool_end"), "tool must not be reported as ended before it returns");
    gate.resolve();
    const res = await run;
    assert.equal(res.error, "cancelled by user");
    const rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const toolRow = rows.find((r) => r.role === "tool" && r.tool_call_id === "s1");
    assert.ok(toolRow);
    assert.ok((toolRow!.content_text ?? "").includes("STUBBORN_REAL_RESULT"), "real result preserved");
    assert.ok(!(toolRow!.content_text ?? "").includes('"status":"cancelled"'));
    assert.deepEqual(pendingToolCalls(rows), []);
    void sawAbort;
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("cancelling mid-turn records cancelled results for not-yet-started calls and the next turn continues normally", async () => {
  const h = harness();
  const started = deferred();
  const slowCancel: ToolDefinition = {
    name: "slow_cancel_tool",
    description: "cancellable",
    jsonSchema: { type: "object" },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    cancellable: true,
    execute: async (ctx) => {
      started.resolve();
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 20_000);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      });
      return "SLOW_DONE";
    },
  };
  let secondCallRan = false;
  const later: ToolDefinition = { ...slowCancel, name: "later_tool", execute: async () => ((secondCallRan = true), "LATER") };
  const provider = providerOf((turn, messages) => {
    if (turn === 1)
      return reply("two", [
        { id: "a1", name: "slow_cancel_tool", args: {} },
        { id: "a2", name: "later_tool", args: {} },
      ]);
    return reply(`continued ${messages.length}`);
  });
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]), extraTools: [slowCancel, later] });
  const ac = new AbortController();
  try {
    const run = runHeadless(rt, { instruction: "go", output: "text", signal: ac.signal, write: () => undefined, warn: () => undefined });
    await started.promise;
    ac.abort();
    const res = await run;
    assert.equal(res.error, "cancelled by user");
    assert.equal(secondCallRan, false, "later call must not start after cancellation");
    let rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    for (const id of ["a1", "a2"]) {
      const row = rows.find((r) => r.role === "tool" && r.tool_call_id === id);
      assert.ok(row, `result for ${id}`);
      assert.equal((JSON.parse(row!.content_text ?? "") as { status: string }).status, "cancelled");
    }
    assert.deepEqual(pendingToolCalls(rows), []);

    // Continue: a new instruction on the same task runs normally.
    const res2 = await runHeadless(rt, { instruction: "continue please", taskId: res.taskId, output: "text", write: () => undefined, warn: () => undefined });
    assert.equal(res2.exitCode, 0, res2.error);
    assert.match(res2.output, /continued/);
    rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    assert.deepEqual(pendingToolCalls(rows), []);
    const resumeSeen = provider.turns[provider.turns.length - 1]!;
    const a2 = resumeSeen.find((m) => m.toolCallId === "a2");
    assert.ok(a2 && a2.content.includes("cancelled"), "resumed history keeps cancelled results");
  } finally {
    rt.close();
    h.cleanup();
  }
});
