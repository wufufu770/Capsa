import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import type { ModelProvider, ToolDefinition } from "@capsa/shared-types";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  return {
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
  return { text, toolCalls, usage, finishReason: toolCalls.length > 0 ? "tool_calls" : "stop", providerId: "local_mock", modelId: "capsa-local-default", egressClass: "local" };
}
function providerOf(fn: (turn: number) => unknown) {
  let turn = 0;
  return { id: "local_mock", egressClass: "local", complete: async () => fn(++turn) } as unknown as ModelProvider;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
async function waitUntil(pred: () => boolean, ms = 3000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function slowTool(name: string, started: () => void, gate: Promise<void>, cancellable: boolean): ToolDefinition {
  return {
    name,
    description: name,
    jsonSchema: { type: "object" },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    cancellable,
    execute: async (ctx) => {
      started();
      if (!cancellable) {
        await gate;
        return "SLOW_OK";
      }
      await new Promise<void>((resolve, reject) => {
        gate.then(resolve);
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return "SLOW_OK";
    },
  };
}

for (const noColor of [true, false]) {
  test(`steering states typed -> waiting for safe boundary -> injected are displayed distinctly (noColor=${noColor})`, async () => {
    const h = harness();
    const gate = deferred();
    const started = deferred();
    const provider = providerOf((turn) => (turn === 1 ? reply("working", [{ id: "c1", name: "slow_tool", args: {} }]) : reply("steered done")));
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]), extraTools: [slowTool("slow_tool", started.resolve, gate.promise, false)] });
    try {
      const session = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor, stdoutIsTty: false });
      session.setInput("start");
      session.typeKey("\r");
      await started.promise;

      // typed / drafting
      session.setInput("focus on docs");
      const typed = session.render();
      assert.match(typed, /\[steering: typed\] draft not queued yet/);
      assert.doesNotMatch(typed, /\[steering: queued\]/);

      // queued while a tool runs => waiting for safe boundary
      session.typeKey("\x1b");
      await waitUntil(() => session.render().includes("[steering: waiting for safe boundary]"));
      const waiting = session.render();
      assert.match(waiting, /\[steering: waiting for safe boundary\] #1 focus on docs/);
      assert.match(waiting, /Steering queued · waiting for safe boundary/);
      assert.doesNotMatch(waiting, /\[steering: typed\]/);
      assert.equal(session.steeringLog[0]!.state, "waiting_boundary");

      gate.resolve();
      await session.waitForIdle();
      const injected = session.render();
      assert.match(injected, /\[steering: injected\] 1 applied: focus on docs/);
      assert.match(injected, /Steering injected \(applied at safe boundary\): focus on docs/);
      assert.doesNotMatch(injected, /\[steering: waiting for safe boundary\]/);
      assert.equal(session.steeringLog[0]!.state, "injected");
      if (noColor) assert.ok(!/\x1b\[[0-9;]*m/.test(injected), "NO_COLOR render has no ANSI colors");
    } finally {
      rt.close();
      h.cleanup();
    }
  });
}

test("steering queued while the model is thinking (no tool running) shows queued", async () => {
  const h = harness();
  const gate = deferred();
  let calls = 0;
  const provider = {
    id: "local_mock",
    egressClass: "local",
    complete: async () => {
      calls++;
      if (calls === 1) await gate.promise;
      return reply(calls === 1 ? "thinking done" : "after steering");
    },
  } as unknown as ModelProvider;
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]) });
  try {
    const session = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor: true, stdoutIsTty: false });
    session.setInput("start");
    session.typeKey("\r");
    await waitUntil(() => calls === 1 && session.busy);
    session.setInput("change direction");
    session.typeKey("\x1b");
    const queued = session.render();
    assert.match(queued, /\[steering: queued\] #1 change direction/);
    assert.doesNotMatch(queued, /waiting for safe boundary\] #/);
    gate.resolve();
    await session.waitForIdle();
    // The model stopped after turn 1, so the late steering is injected at the end boundary and applied.
    assert.equal(session.steeringLog[0]!.state, "injected");
    assert.equal(calls, 2, "late steering continues the loop");
    assert.match(session.render(), /\[steering: injected\]/);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("cancelling a running task with Ctrl+C marks queued steering cancelled, keeps the draft, stops cancellable tools, and continues with the next instruction", async () => {
  const h = harness();
  const gate = deferred();
  const started = deferred();
  const provider = providerOf((turn) => (turn === 1 ? reply("working", [{ id: "c1", name: "slow_cancel", args: {} }]) : reply("continued after cancel")));
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider]]), extraTools: [slowTool("slow_cancel", started.resolve, gate.promise, true)] });
  try {
    const session = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor: true, stdoutIsTty: false });
    session.setInput("start");
    session.typeKey("\r");
    await started.promise;
    session.setInput("queued guidance");
    session.typeKey("\x1b");
    session.setInput("draft guidance");
    session.typeKey("\x03");
    await session.waitForIdle();
    const screen = session.render();
    assert.equal(session.steeringLog.find((r) => r.text === "queued guidance")!.state, "cancelled");
    assert.match(screen, /\[steering: cancelled\] 1 not injected: queued guidance/);
    assert.match(screen, /Steering cancelled \(1 not injected\)/);
    assert.match(screen, /\[task: cancelled\] current task cancelled/);
    assert.equal(session.engine.inputText, "draft guidance", "draft is kept after cancelling a running turn");
    assert.deepEqual(session.steeringQueue, []);

    // Continue with a new instruction.
    session.setInput("next instruction");
    session.typeKey("\r");
    await session.waitForIdle();
    const after = session.render();
    assert.match(after, /continued after cancel/);
    assert.doesNotMatch(after, /\[task: cancelled\]/);
    const rows = rt.repos.messages.listForAgent(session.taskId!, "main", true);
    const cancelledRow = rows.find((r) => r.role === "tool" && r.tool_call_id === "c1");
    assert.ok(cancelledRow && (cancelledRow.content_text ?? "").includes('"status":"cancelled"'));
  } finally {
    gate.resolve();
    rt.close();
    h.cleanup();
  }
});

test("idle Ctrl+C still clears the input buffer", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip" });
  try {
    const session = new TuiSession({ runtime: rt, columns: 120, rows: 30, noColor: true, stdoutIsTty: false });
    session.setInput("something");
    session.typeKey("\x03");
    assert.equal(session.engine.inputText, "");
    assert.match(session.render(), /Input cleared/);
  } finally {
    rt.close();
    h.cleanup();
  }
});
