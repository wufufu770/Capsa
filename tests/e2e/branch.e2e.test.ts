import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceLock } from "@capsa/state-store";
import { ScriptedProvider } from "@capsa/agent-core";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";

interface H {
  home: string;
  ws: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

function harness(): H {
  const home = mkdtempSync(join(tmpdir(), "capsa-branch-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-branch-ws-"));
  return {
    home,
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa"), NO_COLOR: "1" },
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const zeroUsage = { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };

test("V0.1b read-only branch: delegate -> capsule -> snapshot tools -> handoff -> full-line observation", async () => {
  const h = harness();
  try {
    mkdirSync(join(h.ws, "src"), { recursive: true });
    writeFileSync(join(h.ws, "src", "db.ts"), "// DO NOT USE: engine: postgres\n// helper line\nexport const x = 1;\n");
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      let snapshotId = "";
      const provider = new ScriptedProvider({
        id: "local_mock",
        handler: (req) => {
          if (req.role === "branch") {
            const last = req.messages[req.messages.length - 1];
            if (last?.role === "tool") {
              return { text: "branch done", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
            }
            const m = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt);
            snapshotId = m?.[1] ?? "";
            assert.ok(snapshotId, "capsule carries the snapshot id into the branch prompt");
            return {
              text: "",
              toolCalls: [
                {
                  id: "b1",
                  name: "submit_handoff",
                  args: {
                    schema_version: 2,
                    branch_id: "branch_test",
                    summary: "engine is postgres",
                    claims: [
                      {
                        claim_id: "c1",
                        claim_type: "observed",
                        statement: "The db engine is postgres (but marked DO NOT USE)",
                        quote: "engine: postgres",
                        evidence_refs: [`snapshot://${snapshotId}/src/db.ts#L1-L1`],
                        depends_on: [],
                        declared_impact: "low",
                      },
                    ],
                  },
                },
              ],
              usage: zeroUsage,
              finishReason: "tool_calls",
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local",
            };
          }
          // Main
          const sawTool = req.messages.some((m) => m.role === "tool");
          if (sawTool) {
            return { text: "Main integrated the branch result.", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "m1",
                name: "delegate",
                args: {
                  objective: "Find the database engine",
                  brief: "Read src/db.ts and report the engine as an observation.",
                  deliverables: ["engine"],
                  prohibitions: ["no writes"],
                  read_set: ["src/db.ts"],
                  write_set: [],
                  critical_scope: [],
                  capsule_budget_tokens: 4000,
                  budget_tokens: 4000,
                },
              },
            ],
            usage: zeroUsage,
            finishReason: "tool_calls",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      });
      rt.providers.set("local_mock", provider);

      const result = await runHeadless(rt, {
        instruction: "Please explore how the database layer is configured",
        output: "json",
        approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
        write: () => undefined,
        warn: () => undefined,
      });
      assert.equal(result.exitCode, 0, result.error);
      assert.equal(result.denied, 0);
      const handoffEvent = result.events.find((e) => e.type === "handoff") as { verdict: string; accepted: number } | undefined;
      assert.ok(handoffEvent, `handoff event emitted: ${JSON.stringify(result.events)}`);
      assert.equal(handoffEvent!.verdict, "accepted");
      assert.equal(handoffEvent!.accepted, 1);
      assert.ok(result.events.some((e) => e.type === "branch_status" && (e as { status: string }).status === "completed"));
      assert.ok(result.events.some((e) => e.type === "branch_status" && (e as { status: string }).status === "running"));

      // Ledger fact is the FULL original line (M4b), never just the substring.
      const facts = rt.repos.ledger.listAll(result.taskId).filter((i) => i.kind === "observation");
      assert.equal(facts.length, 1);
      assert.match(facts[0]!.textContent, /DO NOT USE: engine: postgres/);
      assert.equal(facts[0]!.mergedBy, "runtime");
      // Spawn budget consumed; slot released.
      const task = rt.repos.tasks.get(result.taskId)!;
      assert.equal(task.spawns_used, 1);
      const slots = rt.slots.list(result.taskId);
      assert.equal(slots.length, 1);
      assert.equal(slots[0]!.status, "completed");
      // Handoff row persisted with Stage A + verdict.
      const handoffs = rt.repos.handoffs.list(result.taskId);
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0]!.verdict, "accepted");
      assert.ok(handoffs[0]!.stage_a_json);
    } finally {
      await rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("workspace lock rejects a second writable task on the same workspace and releases afterwards", async () => {
  const h = harness();
  try {
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      const st = statSync(h.ws);
      const ident = `${rt.workspaceReal}:${st.dev}:${st.ino}`;
      const held = WorkspaceLock.forWorkspaceIdentity(rt.paths.stateDir, ident, "other-task");
      assert.equal(held.tryAcquire().acquired, true);
      await assert.rejects(
        async () => runHeadless(rt, { instruction: "blocked by lock", output: "json", write: () => undefined, warn: () => undefined }),
        /workspace is locked by another writable task/,
      );
      held.release();
      const ok = await runHeadless(rt, { instruction: "now works", output: "json", write: () => undefined, warn: () => undefined });
      assert.equal(ok.exitCode, 0, ok.error);
    } finally {
      await rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("abort signal propagates to read-only branch AgentLoop and marks slot cancelled", async () => {
  const h = harness();
  try {
    writeFileSync(join(h.ws, "a.ts"), "export const x = 1;\n");
    const ac = new AbortController();
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      const slowBranchProvider = new ScriptedProvider({
        id: "local_mock",
        handler: (req) => {
          if (req.role === "branch") {
            assert.ok(req.signal, "branch model call must receive AbortSignal");
            ac.abort();
            if (req.signal.aborted) throw new Error("ABORTED");
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "del_1",
                name: "delegate",
                args: {
                  objective: "inspect a.ts",
                  brief: "check a.ts",
                  deliverables: ["summary"],
                  prohibitions: ["no writes"],
                  read_set: ["a.ts"],
                  write_set: [],
                  critical_scope: [],
                  capsule_budget_tokens: 4000,
                  budget_tokens: 4000,
                },
              },
            ],
            usage: zeroUsage,
            finishReason: "tool_calls",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      });
      rt.providers.set("local_mock", slowBranchProvider);
      const res = await runHeadless(rt, {
        instruction: "delegate work",
        output: "json",
        signal: ac.signal,
        approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
        write: () => undefined,
        warn: () => undefined,
      });
      assert.equal(ac.signal.aborted, true);
      const slots = rt.slots.list(res.taskId);
      assert.ok(slots.length >= 1, "branch slot was allocated");
      assert.equal(slots[0]!.status, "cancelled", "aborted branch slot must be marked cancelled");
    } finally {
      rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("read-only branches run concurrently when maxLiveAgents >= 3, match serial results, and cancel cleanly together", async () => {
  const runCase = async (maxLiveAgents: number) => {
    const h = harness();
    try {
      mkdirSync(join(h.ws, "src"), { recursive: true });
      writeFileSync(join(h.ws, "src", "a.ts"), "export const ALPHA = 101;\n");
      writeFileSync(join(h.ws, "src", "b.ts"), "export const BETA = 202;\n");
      const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, maxLiveAgents });
      try {
        let activeBranches = 0;
        let peakBranches = 0;
        const provider = new ScriptedProvider({
          id: "local_mock",
          handler: async (req) => {
            if (req.role === "branch") {
              activeBranches++;
              peakBranches = Math.max(peakBranches, activeBranches);
              try {
                await new Promise((r) => setTimeout(r, 120));
                const last = req.messages[req.messages.length - 1];
                if (last?.role === "tool") {
                  return { text: "branch done", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
                }
                const snapMatch = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt);
                const snapId = snapMatch?.[1] ?? "";
                const isAlpha = req.systemPrompt.includes("src/a.ts");
                const file = isAlpha ? "src/a.ts" : "src/b.ts";
                const quote = isAlpha ? "export const ALPHA = 101;" : "export const BETA = 202;";
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: isAlpha ? "ba" : "bb",
                      name: "submit_handoff",
                      args: {
                        schema_version: 2,
                        branch_id: req.agentId,
                        summary: isAlpha ? "ALPHA is 101" : "BETA is 202",
                        claims: [
                          {
                            claim_id: isAlpha ? "ca" : "cb",
                            claim_type: "observed",
                            statement: isAlpha ? "ALPHA equals 101" : "BETA equals 202",
                            quote,
                            evidence_refs: [`snapshot://${snapId}/${file}#L1-L1`],
                            depends_on: [],
                            declared_impact: "low",
                          },
                        ],
                      },
                    },
                  ],
                  usage: zeroUsage,
                  finishReason: "tool_calls",
                  providerId: "local_mock",
                  modelId: req.modelId,
                  egressClass: "local",
                };
              } finally {
                activeBranches--;
              }
            }
            const sawTool = req.messages.some((m) => m.role === "tool");
            if (sawTool) {
              return { text: "Both branches integrated.", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
            }
            return {
              text: "",
              toolCalls: [
                { id: "d1", name: "delegate", args: { objective: "Inspect ALPHA", brief: "Read src/a.ts", deliverables: ["ALPHA"], prohibitions: ["no writes"], read_set: ["src/a.ts"], write_set: [], critical_scope: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
                { id: "d2", name: "delegate", args: { objective: "Inspect BETA", brief: "Read src/b.ts", deliverables: ["BETA"], prohibitions: ["no writes"], read_set: ["src/b.ts"], write_set: [], critical_scope: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
              ],
              usage: zeroUsage,
              finishReason: "tool_calls",
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local",
            };
          },
        });
        rt.providers.set("local_mock", provider);
        const t0 = Date.now();
        const res = await runHeadless(rt, {
          instruction: "Please explore ALPHA and BETA in parallel",
          approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
          output: "json",
          write: () => undefined,
          warn: () => undefined,
        });
        const elapsedMs = Date.now() - t0;
        const facts = rt.ledger.snapshot(res.taskId).facts.map((f) => f.textContent).sort();
        const toolMsgs = rt.repos.messages.listForAgent(res.taskId, "main", true).filter((m) => m.role === "tool").map((m) => m.tool_call_id);
        return { exitCode: res.exitCode, error: res.error, elapsedMs, peakBranches, facts, toolMsgs };
      } finally {
        rt.close();
      }
    } finally {
      h.cleanup();
    }
  };

  const serial = await runCase(2);
  const parallel = await runCase(3);
  assert.equal(serial.exitCode, 0, `serial failed: ${serial.error}`);
  assert.equal(parallel.exitCode, 0, `parallel failed: ${parallel.error}`);
  assert.equal(serial.peakBranches, 1, "maxLiveAgents=2 must serialize branches");
  assert.equal(parallel.peakBranches, 2, "maxLiveAgents=3 must execute 2 read-only branches concurrently");
  assert.deepEqual(parallel.facts, serial.facts, "parallel branch ledger facts must match serial");
  assert.deepEqual(parallel.toolMsgs, ["d1", "d2"], "tool results must remain deterministically ordered");
  assert.ok(parallel.elapsedMs < serial.elapsedMs, `expected parallel (${parallel.elapsedMs}ms) faster than serial (${serial.elapsedMs}ms)`);

  // Cancellation propagates to ALL concurrent branches.
  const hCancel = harness();
  try {
    mkdirSync(join(hCancel.ws, "src"), { recursive: true });
    writeFileSync(join(hCancel.ws, "src", "a.ts"), "export const A = 1;\n");
    writeFileSync(join(hCancel.ws, "src", "b.ts"), "export const B = 2;\n");
    const rt = createRuntime({ workspaceRoot: hCancel.ws, env: hCancel.env, maxLiveAgents: 3 });
    try {
      const ac = new AbortController();
      let startedBranches = 0;
      const provider = new ScriptedProvider({
        id: "local_mock",
        handler: async (req) => {
          if (req.role === "branch") {
            startedBranches++;
            if (startedBranches >= 2) setTimeout(() => ac.abort(), 30);
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 5000);
              req.signal?.addEventListener("abort", () => {
                clearTimeout(t);
                reject(new Error("ABORTED"));
              }, { once: true });
            });
            return { text: "never", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
          }
          return {
            text: "",
            toolCalls: [
              { id: "c1", name: "delegate", args: { objective: "A", brief: "A", deliverables: ["A"], prohibitions: ["no writes"], read_set: ["src/a.ts"], write_set: [], critical_scope: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
              { id: "c2", name: "delegate", args: { objective: "B", brief: "B", deliverables: ["B"], prohibitions: ["no writes"], read_set: ["src/b.ts"], write_set: [], critical_scope: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
            ],
            usage: zeroUsage,
            finishReason: "tool_calls",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      });
      rt.providers.set("local_mock", provider);
      const res = await runHeadless(rt, {
        instruction: "Please explore and cancel both branches",
        signal: ac.signal,
        approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
        output: "json",
        write: () => undefined,
        warn: () => undefined,
      });
      assert.equal(startedBranches, 2);
      assert.notEqual(res.exitCode, 0);
      const slots = rt.slots.list(res.taskId);
      assert.equal(slots.length, 2);
      assert.ok(slots.every((s) => s.status === "cancelled"), `all concurrent branches must be marked cancelled, got: ${slots.map((s) => s.status).join(",")}`);
    } finally {
      rt.close();
    }
  } finally {
    hCancel.cleanup();
  }
});
