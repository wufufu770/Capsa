import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import type { ModelProvider, SteeringInput, ToolDefinition } from "@capsa/shared-types";
import { STEERING_SOURCE_TAG } from "@capsa/shared-types";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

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

type Msg = { role: string; content: string; trustClass: string; toolCallId?: string; source?: string };

function providerOf(fn: (turn: number, messages: Msg[]) => ReturnType<typeof reply> | Promise<ReturnType<typeof reply>>) {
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

function slowTool(name: string, onStart: () => void, gate: Promise<void>, output: string): ToolDefinition {
  return {
    name,
    description: name,
    jsonSchema: { type: "object" },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    execute: async () => {
      onStart();
      await gate;
      return output;
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const sourcesOf = (json: string) => JSON.parse(json) as string[];

test("consecutive steering inputs keep their order, exact text and steering source", async () => {
  const h = harness();
  const queue: string[] = [];
  const gate = deferred();
  const started = deferred();
  const provider = providerOf((turn) => (turn === 1 ? reply("working", [{ id: "c1", name: "slow_tool", args: {} }]) : reply("done")));
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", provider]]),
    extraTools: [slowTool("slow_tool", started.resolve, gate.promise, "SLOW_OK")],
  });
  try {
    const injected: SteeringInput[] = [];
    const run = runHeadless(rt, {
      instruction: "start",
      output: "text",
      drainSteering: () => queue.splice(0),
      onSteeringInjected: (inputs) => injected.push(...inputs),
      write: () => undefined,
      warn: () => undefined,
    });
    await started.promise;
    queue.push("first guidance", "second guidance", "third guidance");
    gate.resolve();
    const res = await run;
    assert.equal(res.exitCode, 0, res.error);
    const second = provider.turns[1]!;
    const idx = second.map((m, i) => (m.role === "user" && m.source === "steering" ? i : -1)).filter((i) => i >= 0);
    assert.equal(idx.length, 3);
    assert.deepEqual(idx.map((i) => second[i]!.content), ["first guidance", "second guidance", "third guidance"]);
    assert.ok(idx[1] === idx[0]! + 1 && idx[2] === idx[1]! + 1, "consecutive steering messages stay adjacent and ordered");
    for (const i of idx) assert.equal(second[i]!.trustClass, "L0");
    assert.deepEqual(injected.map((s) => s.text), ["first guidance", "second guidance", "third guidance"]);
    const rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const stored = rows.filter((r) => sourcesOf(r.taint_sources_json).includes(STEERING_SOURCE_TAG));
    assert.deepEqual(stored.map((r) => r.content_text), ["first guidance", "second guidance", "third guidance"]);
    assert.ok(stored.every((r) => r.role === "user"));
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("steering queued while tools run is injected only after every tool result is recorded and persisted, never as a tool result", async () => {
  const h = harness();
  const queue: string[] = [];
  const gate = deferred();
  const started = deferred();
  const provider = providerOf((turn) =>
    turn === 1
      ? reply("two calls", [
          { id: "c1", name: "slow_tool", args: {} },
          { id: "c2", name: "fast_tool", args: {} },
        ])
      : reply("done"),
  );
  const fast = { ...slowTool("fast_tool", () => undefined, Promise.resolve(), "FAST_OK") };
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", provider]]),
    extraTools: [slowTool("slow_tool", started.resolve, gate.promise, "SLOW_OK"), fast],
  });
  try {
    let persistedAtInjection: string[] | undefined;
    const run = runHeadless(rt, {
      instruction: "start",
      output: "text",
      drainSteering: () => queue.splice(0),
      onSteeringInjected: () => {
        const taskId = rt.repos.tasks.list(5)[0]!.task_id;
        persistedAtInjection = rt.repos.messages.listForAgent(taskId, "main", true).map((r) => `${r.role}:${r.content_text ?? ""}`);
      },
      write: () => undefined,
      warn: () => undefined,
    });
    await started.promise;
    queue.push("please focus on tests");
    gate.resolve();
    const res = await run;
    assert.equal(res.exitCode, 0, res.error);
    assert.ok(persistedAtInjection, "injection observed");
    assert.ok(persistedAtInjection!.some((m) => m.startsWith("tool:") && m.includes("SLOW_OK")), "slow tool result persisted before injection");
    assert.ok(persistedAtInjection!.some((m) => m.startsWith("tool:") && m.includes("FAST_OK")), "fast tool result persisted before injection");
    assert.ok(!persistedAtInjection!.some((m) => m.includes("please focus on tests")), "steering not yet persisted at injection callback start");

    const rows = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const slowIdx = rows.findIndex((r) => r.role === "tool" && (r.content_text ?? "").includes("SLOW_OK"));
    const fastIdx = rows.findIndex((r) => r.role === "tool" && (r.content_text ?? "").includes("FAST_OK"));
    const steerIdx = rows.findIndex((r) => r.content_text === "please focus on tests");
    assert.ok(slowIdx >= 0 && fastIdx >= 0 && steerIdx >= 0);
    assert.ok(steerIdx > slowIdx && steerIdx > fastIdx, "steering stored after every tool result of the turn");
    assert.equal(rows[steerIdx]!.role, "user", "steering is an independent user message");
    assert.equal(rows[steerIdx]!.tool_call_id, null);
    assert.ok(sourcesOf(rows[steerIdx]!.taint_sources_json).includes(STEERING_SOURCE_TAG));
    assert.equal(rows.filter((r) => r.role === "tool" && (r.content_text ?? "").includes("please focus on tests")).length, 0);
    const second = provider.turns[1]!;
    const tIdx = second.findIndex((m) => m.role === "tool" && m.content.includes("FAST_OK"));
    const sIdx = second.findIndex((m) => m.content === "please focus on tests");
    assert.ok(tIdx >= 0 && sIdx > tIdx);
    assert.equal(second[sIdx]!.role, "user");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("steering text with code blocks, multiple lines and special characters is preserved verbatim (TUI Esc)", async () => {
  const h = harness();
  const code = "  ```ts\n    const x = \"<a>&'\"; // 注释 \\\\ end\n    if (x) {\n      run();\n    }\n  ```\n";
  const gate = deferred();
  const started = deferred();
  const provider = providerOf((turn) => (turn === 1 ? reply("working", [{ id: "c1", name: "slow_tool", args: {} }]) : reply("done")));
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", provider]]),
    extraTools: [slowTool("slow_tool", started.resolve, gate.promise, "SLOW_OK")],
  });
  try {
    const session = new TuiSession({ runtime: rt, columns: 120, rows: 40, noColor: true, stdoutIsTty: false });
    session.render();
    session.setInput("start");
    session.typeKey("\r");
    await started.promise;
    session.setInput(code);
    session.typeKey("\x1b");
    assert.deepEqual(session.steeringQueue, [code], "TUI keeps steering text exactly as typed");
    gate.resolve();
    await session.waitForIdle();
    const second = provider.turns[1]!;
    const steer = second.find((m) => m.source === "steering");
    assert.ok(steer, "steering injected");
    assert.equal(steer!.content, code);
    assert.equal(steer!.role, "user");
    const row = rt.repos.messages.listForAgent(session.taskId!, "main", true).find((r) => r.content_text === code);
    assert.ok(row, "verbatim steering persisted");
  } finally {
    rt.close();
    h.cleanup();
  }
});
