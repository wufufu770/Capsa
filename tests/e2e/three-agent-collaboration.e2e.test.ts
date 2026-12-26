import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelGateway, ModelResponse } from "@capsa/shared-types";
import {
  HandoffOrchestrator,
  StageAVerifier,
  StageBReconciler,
} from "@capsa/fork-join";
import { ScriptedProvider } from "@capsa/agent-core";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "alpha.ts"), "export const ALPHA = 101;\nexport const ALPHA_MODE = 'safe';\n");
  writeFileSync(join(ws, "src", "beta.ts"), "export const BETA = 202;\nexport const BETA_MODE = 'fast';\n");
  writeFileSync(join(ws, "src", "gamma.ts"), "export const GAMMA = 303;\n");
  writeFileSync(join(ws, "src", "secret.env"), "API_TOKEN=sk-supersecretvalue1234567890\n");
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

const usage = (i: number, o: number) => ({
  inputTokens: i,
  outputTokens: o,
  reasoningTokens: 0,
  cachedTokens: 0,
  retryTokens: 0,
  costUsd: 0,
});

function fakeStageBGateway(decisions: { claim_id: string; verdict: string; rationale: string }[]): ModelGateway {
  const resp: ModelResponse = {
    text: "",
    toolCalls: [{ id: "sb_1", name: "reconcile", args: { decisions } }],
    usage: usage(40, 15),
    finishReason: "tool_calls",
    providerId: "local_mock",
    modelId: "mock",
    egressClass: "local",
  };
  return {
    complete: async () => resp,
  };
}

test("Scenario 1: single-agent execution (Main only, no branch slots)", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 20_000 });
  try {
    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => ({
          providerId: "local_mock",
          modelId: req.modelId,
          egressClass: "local" as const,
          text: "Main handled it directly.",
          toolCalls: [],
          usage: usage(50, 20),
          finishReason: "stop" as const,
        }),
      }),
    );
    const res = await runHeadless(rt, {
      instruction: "Answer directly without delegation",
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /Main handled it directly/);
    assert.equal(rt.slots.list(res.taskId).length, 0, "no branch slots allocated");
    assert.equal(rt.slots.usedLiveAgents(res.taskId), 1, "only Main is counted");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 2 + Main + 1 Branch with independent session, output isolation & structured handoff", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 30_000 });
  try {
    let branchIdSeen = "";
    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            branchIdSeen = req.agentId;
            const last = req.messages[req.messages.length - 1];
            if (last?.role === "tool") {
              return { ...base, text: "BRANCH_INTERNAL_MONOLOGUE_SHOULD_NOT_LEAK", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
            }
            const snapId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
            return {
              ...base,
              text: "BRANCH_PRE_TOOL_TEXT_SHOULD_NOT_LEAK",
              toolCalls: [
                {
                  id: "sub_1",
                  name: "submit_handoff",
                  args: {
                    schema_version: 2,
                    branch_id: req.agentId,
                    summary: "Inspected ALPHA constant",
                    basis: "Direct inspection of src/alpha.ts line 1 in subset snapshot",
                    unverified_assumptions: ["Runtime caller might override ALPHA via env"],
                    open_items: ["Verify downstream consumers of ALPHA"],
                    claims: [
                      {
                        claim_id: "c_alpha",
                        claim_type: "observed",
                        statement: "ALPHA is 101",
                        quote: "export const ALPHA = 101;",
                        evidence_refs: [`snapshot://${snapId}/src/alpha.ts#L1-L1`],
                        depends_on: [],
                        declared_impact: "low",
                      },
                    ],
                  },
                },
              ],
              usage: usage(120, 40),
              finishReason: "tool_calls" as const,
            };
          }
          if (req.messages.some((m) => m.role === "tool")) {
            return { ...base, text: "MAIN_FINAL_ANSWER", toolCalls: [], usage: usage(40, 15), finishReason: "stop" as const };
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              {
                id: "del_1",
                name: "delegate",
                args: {
                  objective: "Inspect ALPHA",
                  brief: "Check src/alpha.ts",
                  read_set: ["src/alpha.ts"],
                  write_set: [],
                  capsule_budget_tokens: 4000,
                  budget_tokens: 4000,
                },
              },
            ],
            usage: usage(50, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      instruction: "Please delegate inspection of ALPHA",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.ok(branchIdSeen.startsWith("branch_"), "branch ran with its own branchId");
    // Branch text_delta must NOT pollute Main's output
    assert.equal(res.output, "MAIN_FINAL_ANSWER");
    assert.ok(!res.output.includes("BRANCH_INTERNAL_MONOLOGUE"), "branch output isolated from Main");
    // Independent persisted session for Branch vs Main
    const mainMsgs = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const branchMsgs = rt.repos.messages.listForAgent(res.taskId, branchIdSeen, true);
    assert.ok(mainMsgs.length >= 3, "Main has its own persisted session");
    assert.ok(branchMsgs.length >= 3, "Branch has its own independent persisted session");
    assert.ok(mainMsgs.every((m) => m.agent_id === "main"));
    assert.ok(branchMsgs.every((m) => m.agent_id === branchIdSeen));
    assert.ok(
      mainMsgs.some((m) => m.role === "tool" && (m.content_text ?? "").includes("unverified_assumptions:") && (m.content_text ?? "").includes("open_items:")),
      "structured handoff assumptions & open_items surfaced to Main",
    );
    // Verified observation entered Task Anchor
    const anchor = rt.ledger.anchor(res.taskId);
    assert.equal(anchor.verifiedFacts.length, 1);
    assert.match(anchor.verifiedFacts[0]!.textContent, /export const ALPHA = 101;/);
    // Slot and budget cleanly released
    assert.equal(rt.slots.liveBranchCount(res.taskId), 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservedTokens, 0);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 3 & 9: Main + 2 concurrent Branches (3 Agents total) with atomic simultaneous handoff submission", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 40_000 });
  try {
    let activeBranches = 0;
    let peakLiveAgents = 1;
    let releaseBarrier!: () => void;
    let arrived = 0;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            const last = req.messages[req.messages.length - 1];
            if (last?.role === "tool") {
              return { ...base, text: "done", toolCalls: [], usage: usage(20, 10), finishReason: "stop" as const };
            }
            activeBranches++;
            peakLiveAgents = Math.max(peakLiveAgents, 1 + activeBranches);
            arrived++;
            if (arrived === 2) releaseBarrier();
            await bothArrived;
            activeBranches--;

            const snapId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
            const isAlpha = req.systemPrompt.includes("src/alpha.ts");
            const file = isAlpha ? "src/alpha.ts" : "src/beta.ts";
            const quote = isAlpha ? "export const ALPHA = 101;" : "export const BETA = 202;";
            return {
              ...base,
              text: "",
              toolCalls: [
                {
                  id: "sub_" + req.agentId,
                  name: "submit_handoff",
                  args: {
                    schema_version: 2,
                    branch_id: req.agentId,
                    summary: `Inspected ${file}`,
                    basis: `Read ${file} line 1`,
                    claims: [
                      {
                        claim_id: isAlpha ? "c_a" : "c_b",
                        claim_type: "observed",
                        statement: `Found constant in ${file}`,
                        quote,
                        evidence_refs: [`snapshot://${snapId}/${file}#L1-L1`],
                        depends_on: [],
                        declared_impact: "low",
                      },
                    ],
                  },
                },
              ],
              usage: usage(100, 30),
              finishReason: "tool_calls" as const,
            };
          }
          if (req.messages.some((m) => m.role === "tool")) {
            return { ...base, text: "both integrated", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              { id: "d1", name: "delegate", args: { objective: "Inspect ALPHA", brief: "Read alpha", read_set: ["src/alpha.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
              { id: "d2", name: "delegate", args: { objective: "Inspect BETA", brief: "Read beta", read_set: ["src/beta.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: usage(50, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      instruction: "Please delegate parallel inspection of ALPHA and BETA",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(peakLiveAgents, 3, "Main + 2 Branches ran concurrently (3 live agents)");
    const slots = rt.slots.list(res.taskId);
    assert.equal(slots.length, 2);
    assert.ok(slots.every((s) => s.status === "completed"));
    assert.equal(rt.slots.liveBranchCount(res.taskId), 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservedTokens, 0);
    const anchor = rt.ledger.anchor(res.taskId);
    assert.equal(anchor.verifiedFacts.length, 2, "both simultaneous handoffs committed cleanly without clobbering");
    assert.ok(anchor.verifiedFacts.some((f) => f.textContent.includes("ALPHA = 101")));
    assert.ok(anchor.verifiedFacts.some((f) => f.textContent.includes("BETA = 202")));
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 4: insufficient slot rejects 3rd Branch (4th Agent) and releases cleanly", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
  try {
    const taskId = "task_slot_cap";
    await rt.repos.tasks.create({
      taskId,
      title: "slot cap",
      workspaceRealpath: h.ws,
      workspaceDev: 0,
      workspaceIno: 0,
      userGoal: "test slot limit",
      mode: "exec",
      securityBadge: "Limited",
      maxSpawns: 10,
    });
    const a1 = await rt.slots.allocate({ taskId, branchId: "br_1", branchKind: "readonly", basisConstraintsV: 1 });
    const a2 = await rt.slots.allocate({ taskId, branchId: "br_2", branchKind: "readonly", basisConstraintsV: 1 });
    const a3 = await rt.slots.allocate({ taskId, branchId: "br_3", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(a3.ok, false);
    if (!a3.ok) assert.equal(a3.code, "no_free_slot");
    assert.equal(rt.slots.usedLiveAgents(taskId), 3);

    // Release one slot -> idempotent second release is a no-op; setStatus cannot resurrect it
    assert.equal(await rt.slots.release("br_1", "completed"), true);
    assert.equal(await rt.slots.release("br_1", "failed"), false, "second release is idempotent no-op");
    assert.equal(await rt.slots.setStatus("br_1", "running"), false, "cannot resurrect released slot");
    assert.equal(rt.slots.usedLiveAgents(taskId), 2);

    // Now br_3 can be allocated
    const a3Retry = await rt.slots.allocate({ taskId, branchId: "br_3", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(a3Retry.ok, true);
    assert.equal(rt.slots.usedLiveAgents(taskId), 3);

    // Reclaim all live slots on task end
    const reclaimed = await rt.slots.reclaimLiveSlots(taskId, "completed", "test_cleanup");
    assert.deepEqual(reclaimed, ["br_2", "br_3"]);
    assert.equal(rt.slots.liveBranchCount(taskId), 0);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 5: Branch failure releases Slot and budget; Main continues cleanly", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 20_000 });
  try {
    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            throw new Error("simulated branch crash");
          }
          if (req.messages.some((m) => m.role === "tool")) {
            return { ...base, text: "Main recovered from branch crash", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              { id: "d1", name: "delegate", args: { objective: "Crash test", brief: "Read alpha", read_set: ["src/alpha.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: usage(40, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      instruction: "Please delegate crash test",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.match(res.output, /Main recovered from branch crash/);
    const slots = rt.slots.list(res.taskId);
    assert.equal(slots.length, 1);
    assert.equal(slots[0]!.status, "failed");
    assert.equal(rt.slots.liveBranchCount(res.taskId), 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservedTokens, 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservations[0]?.outcome, "failed");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 6: Branch timeout aborts hung Branch, releases Slot & budget with no leak", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 20_000 });
  try {
    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            // Wait until aborted by branchTimeoutMs
            await new Promise<void>((_, reject) => {
              const t = setTimeout(() => reject(new Error("never aborted")), 5000);
              req.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  reject(new Error("ABORTED"));
                },
                { once: true },
              );
            });
          }
          if (req.messages.some((m) => m.role === "tool")) {
            return { ...base, text: "Main continued after timeout", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              { id: "d1", name: "delegate", args: { objective: "Slow branch", brief: "Read alpha", read_set: ["src/alpha.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: usage(40, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      instruction: "Please delegate slow branch",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      branchTimeoutMs: 120,
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.match(res.output, /Main continued after timeout/);
    const slots = rt.slots.list(res.taskId);
    assert.equal(slots.length, 1);
    assert.equal(slots[0]!.status, "timed_out");
    assert.equal(rt.slots.liveBranchCount(res.taskId), 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservedTokens, 0);
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservations[0]?.outcome, "timed_out");
    const timedOutAudit = rt.store.read((db) =>
      db.prepare("SELECT event_type FROM audit WHERE task_id=? AND event_type='delegate.timed_out'").all(res.taskId),
    );
    assert.equal(timedOutAudit.length, 1, "delegate.timed_out audited");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 7: Main cancellation aborts running Branches with zero zombie Slots and zero unpaired Pending Tool Calls", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 30_000 });
  const ac = new AbortController();
  try {
    let started = 0;
    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            started++;
            if (started === 2) {
              setTimeout(() => ac.abort(), 30);
            }
            await new Promise<void>((_, reject) => {
              const t = setTimeout(() => reject(new Error("not cancelled")), 5000);
              if (req.signal?.aborted) {
                clearTimeout(t);
                reject(new Error("ABORTED"));
                return;
              }
              req.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  reject(new Error("ABORTED"));
                },
                { once: true },
              );
            });
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              { id: "d1", name: "delegate", args: { objective: "Cancel A", brief: "Read alpha", read_set: ["src/alpha.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
              { id: "d2", name: "delegate", args: { objective: "Cancel B", brief: "Read beta", read_set: ["src/beta.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: usage(40, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      instruction: "Please delegate two long branches",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      signal: ac.signal,
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 1);
    assert.equal(rt.slots.liveBranchCount(res.taskId), 0, "zero zombie slots after Main cancellation");
    const slots = rt.slots.list(res.taskId);
    assert.equal(slots.length, 2);
    assert.ok(slots.every((s) => s.status === "cancelled"));
    assert.equal(rt.taskBudget.snapshot(res.taskId).reservedTokens, 0, "all reservations released");

    // Verify ZERO unpaired pending tool calls in Main session_messages
    const mainMsgs = rt.repos.messages.listForAgent(res.taskId, "main", true);
    const requestedIds = new Set<string>();
    const answeredIds = new Set<string>();
    for (const m of mainMsgs) {
      if (m.role === "assistant" && m.tool_calls_json) {
        for (const tc of JSON.parse(m.tool_calls_json) as { id: string }[]) requestedIds.add(tc.id);
      }
      if (m.role === "tool" && m.tool_call_id) answeredIds.add(m.tool_call_id);
    }
    for (const id of requestedIds) {
      assert.ok(answeredIds.has(id), `tool call ${id} must have a paired tool result after cancellation`);
    }
    const pendingToolRows = rt.repos.toolCalls.listForTask(res.taskId).filter((r) => r.status === "pending_exec");
    assert.equal(pendingToolRows.length, 0, "zero pending_exec tool_calls left behind");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 8: Task recovery reclaims stale zombie Branch slots and allows new delegation", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, taskBudgetTokens: 30_000 });
  try {
    const taskId = "task_crash_recovery";
    await rt.repos.tasks.create({
      taskId,
      title: "crash recovery",
      workspaceRealpath: h.ws,
      workspaceDev: 0,
      workspaceIno: 0,
      userGoal: "recover stale slots",
      mode: "exec",
      securityBadge: "Limited",
      maxSpawns: 10,
    });
    // Simulate a previous crashed process that left 2 live slots in SQLite (saturating maxLiveAgents=3)
    await rt.slots.allocate({ taskId, branchId: "zombie_1", branchKind: "readonly", basisConstraintsV: 1 });
    await rt.slots.setStatus("zombie_1", "running");
    await rt.slots.allocate({ taskId, branchId: "zombie_2", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(rt.slots.usedLiveAgents(taskId), 3, "slots saturated by zombies before recovery");

    rt.providers.set(
      "local_mock",
      new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
          if (req.role === "branch") {
            const last = req.messages[req.messages.length - 1];
            if (last?.role === "tool") return { ...base, text: "ok", toolCalls: [], usage: usage(20, 10), finishReason: "stop" as const };
            const snapId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
            return {
              ...base,
              text: "",
              toolCalls: [
                {
                  id: "sub_rec",
                  name: "submit_handoff",
                  args: {
                    schema_version: 2,
                    branch_id: req.agentId,
                    summary: "Recovered branch inspection",
                    claims: [
                      {
                        claim_id: "c_rec",
                        claim_type: "observed",
                        statement: "GAMMA is 303",
                        quote: "export const GAMMA = 303;",
                        evidence_refs: [`snapshot://${snapId}/src/gamma.ts#L1-L1`],
                        depends_on: [],
                        declared_impact: "low",
                      },
                    ],
                  },
                },
              ],
              usage: usage(60, 20),
              finishReason: "tool_calls" as const,
            };
          }
          if (req.messages.some((m) => m.role === "tool")) {
            return { ...base, text: "delegation succeeded after recovery", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
          }
          return {
            ...base,
            text: "",
            toolCalls: [
              { id: "d_rec", name: "delegate", args: { objective: "Inspect GAMMA", brief: "Read gamma", read_set: ["src/gamma.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: usage(40, 10),
            finishReason: "tool_calls" as const,
          };
        },
      }),
    );

    const res = await runHeadless(rt, {
      taskId,
      instruction: "Please delegate inspection of GAMMA after resume",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      output: "json",
      write: () => undefined,
      warn: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.match(res.output, /delegation succeeded after recovery/);
    const slots = rt.slots.list(taskId);
    assert.equal(slots.length, 3, "2 reclaimed zombies + 1 fresh branch");
    assert.equal(slots.find((s) => s.branch_id === "zombie_1")?.status, "failed");
    assert.equal(slots.find((s) => s.branch_id === "zombie_2")?.status, "failed");
    assert.equal(slots[2]!.status, "completed");
    assert.equal(rt.slots.liveBranchCount(taskId), 0);
    assert.equal(rt.ledger.anchor(taskId).verifiedFacts.length, 1);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("Scenario 10 + duplicate Handoff idempotency & evidence-less Claim blocked from TaskAnchor", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
  try {
    const taskId = "task_p5_reconcile";
    await rt.repos.tasks.create({
      taskId,
      title: "reconcile",
      workspaceRealpath: h.ws,
      workspaceDev: 0,
      workspaceIno: 0,
      userGoal: "verify handoff integrity",
      mode: "exec",
      securityBadge: "Limited",
      maxSpawns: 10,
    });
    await rt.slots.allocate({ taskId, branchId: "br_verify", branchKind: "readonly", basisConstraintsV: 1 });
    const snap = rt.snapshots.create({
      snapshotId: "snap_reconcile",
      taskId,
      files: [
        { path: "src/alpha.ts", content: "export const ALPHA = 101;\nexport const ALPHA_MODE = 'safe';" },
        { path: "src/secret.env", content: "API_TOKEN=sk-supersecretvalue1234567890" },
      ],
    });

    // Stage B tries to ACCEPT everything — runtime MUST still block claims without verified evidence pins!
    const gw = fakeStageBGateway([
      { claim_id: "c_no_ev", verdict: "ACCEPT_ASSERTION", rationale: "sounds plausible" },
      { claim_id: "c_redacted_infer", verdict: "ACCEPT_ASSERTION", rationale: "looks like a secret" },
      { claim_id: "c_valid_infer", verdict: "ACCEPT_ASSERTION", rationale: "backed by pinned snapshot line" },
    ]);
    const orchestrator = new HandoffOrchestrator({
      repos: rt.repos,
      ledger: rt.ledger,
      snapshots: rt.snapshots,
      cas: rt.cas,
      stageB: new StageBReconciler(gw),
      verifier: new StageAVerifier({ snapshots: rt.snapshots }),
    });

    const capsule = { snapshotId: snap.snapshotId, constraintsVersion: 1, criticalScope: [], readSet: ["src/**"] };
    const rawPayload = {
      schema_version: 2,
      branch_id: "br_verify",
      summary: "Analyzed alpha and secret files",
      basis: "Reviewed snapshot lines in src/",
      unverified_assumptions: ["Production uses same ALPHA value"],
      open_items: ["Check staging config"],
      claims: [
        {
          claim_id: "c_obs",
          claim_type: "observed",
          statement: "ALPHA is 101",
          quote: "export const ALPHA = 101;",
          evidence_refs: [`snapshot://${snap.snapshotId}/src/alpha.ts#L1-L1`],
          depends_on: [],
          declared_impact: "low",
        },
        {
          claim_id: "c_no_ev",
          claim_type: "inferred",
          statement: "Database pool size is 999 (no evidence)",
          evidence_refs: [],
          depends_on: [],
          declared_impact: "low",
        },
        {
          claim_id: "c_redacted_infer",
          claim_type: "inferred",
          statement: "API_TOKEN is expired (points at redacted line)",
          evidence_refs: [`snapshot://${snap.snapshotId}/src/secret.env#L1-L1`],
          depends_on: [],
          declared_impact: "low",
        },
        {
          claim_id: "c_valid_infer",
          claim_type: "inferred",
          statement: "ALPHA operates in safe mode",
          evidence_refs: [`snapshot://${snap.snapshotId}/src/alpha.ts#L2-L2`],
          depends_on: [],
          declared_impact: "low",
        },
      ],
    };

    const first = await orchestrator.submit({
      taskId,
      branchId: "br_verify",
      handoffId: "ho_001",
      raw: rawPayload,
      capsule,
      userInstruction: "verify handoff integrity",
      providerId: "local_mock",
      modelId: "mock",
      egressClass: "local",
    });

    assert.equal(first.schemaOk, true);
    assert.equal(first.duplicate, undefined);
    assert.equal(first.basis, "Reviewed snapshot lines in src/");
    assert.deepEqual(first.openItems, ["Check staging config"]);

    const byId = new Map(first.dispositions.map((d) => [d.claimId, d]));
    assert.equal(byId.get("c_obs")?.disposition, "AUTO_ACCEPT_OBSERVATION");
    assert.equal(byId.get("c_valid_infer")?.disposition, "STAGE_B_ACCEPTED");
    // Hard invariant: evidence-less & redacted-unverifiable claims NEVER enter TaskAnchor
    assert.equal(byId.get("c_no_ev")?.disposition, "AUTO_DEFER");
    assert.equal(byId.get("c_no_ev")?.ruleId, "AUTO_DEF_NO_EVIDENCE");
    assert.equal(byId.get("c_redacted_infer")?.disposition, "STAGE_B_MORE_EVIDENCE");
    assert.ok(first.unverifiedAssumptions.some((a) => a.includes("c_no_ev")), "evidence-less claim downgraded to unverified assumption");
    assert.ok(first.unverifiedAssumptions.some((a) => a.includes("c_redacted_infer")), "redacted claim downgraded to unverified assumption");

    const anchorFacts = rt.ledger.anchor(taskId).verifiedFacts;
    assert.equal(anchorFacts.length, 2, "only the 2 evidence-backed claims entered TaskAnchor");
    assert.ok(!anchorFacts.some((f) => f.textContent.includes("pool size is 999")));
    assert.ok(!anchorFacts.some((f) => f.textContent.includes("API_TOKEN is expired")));

    // Defense in depth at LedgerService boundary
    await assert.rejects(
      () => rt.ledger.addObservation(taskId, { textContent: "unbacked", evidencePins: [], dependsOn: [] }),
      /without evidence pins/,
    );
    await assert.rejects(
      () => rt.ledger.addAssertion(taskId, { textContent: "unbacked", evidencePins: [], dependsOn: [], mergedBy: "stage_b" }),
      /without evidence pins/,
    );

    // Scenario 10a: Duplicate handoffId replay -> idempotent, zero extra writes
    const dupById = await orchestrator.submit({
      taskId,
      branchId: "br_verify",
      handoffId: "ho_001",
      raw: rawPayload,
      capsule,
      userInstruction: "verify handoff integrity",
      providerId: "local_mock",
      modelId: "mock",
      egressClass: "local",
    });
    assert.equal(dupById.duplicate, true);
    assert.equal(dupById.ledgerItems.length, 0);

    // Scenario 10b: Different handoffId, same (taskId, branchId, payload) replay -> idempotent, zero extra writes
    const dupByPayload = await orchestrator.submit({
      taskId,
      branchId: "br_verify",
      handoffId: "ho_002_replay",
      raw: rawPayload,
      capsule,
      userInstruction: "verify handoff integrity",
      providerId: "local_mock",
      modelId: "mock",
      egressClass: "local",
    });
    assert.equal(dupByPayload.duplicate, true);
    assert.equal(dupByPayload.handoffId, "ho_001");
    assert.equal(rt.repos.handoffs.list(taskId).length, 1, "zero duplicate handoff rows");
    assert.equal(rt.ledger.anchor(taskId).verifiedFacts.length, 2, "zero duplicate ledger items");
  } finally {
    rt.close();
    h.cleanup();
  }
});
