
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskBudgetLedger, stageBVerificationBudget, contextWindowView } from "@capsa/fork-join";
import { ScriptedProvider } from "@capsa/agent-core";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";

function harness(policyYaml?: string) {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  if (policyYaml) {
    mkdirSync(join(home, ".config", "capsa"), { recursive: true });
    writeFileSync(join(home, ".config", "capsa", "policy.yaml"), policyYaml);
  }
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "export const ALPHA = 101;\n");
  writeFileSync(join(ws, "src", "b.ts"), "export const BETA = 202;\n");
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

const usage = (i: number, o: number) => ({ inputTokens: i, outputTokens: o, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 });

type Mode = "ok" | "branch_throw" | "branch_abort";

/** Main issues `delegates` parallel delegate calls (each budget_tokens=4000 -> reserve 4320). */
function provider(delegates: number, mode: Mode, ac?: AbortController) {
  return new ScriptedProvider({
    id: "local_mock",
    handler: async (req) => {
      const base = { providerId: "local_mock", modelId: req.modelId, egressClass: "local" as const };
      if (req.role === "branch") {
        if (mode === "branch_throw") throw new Error("branch exploded");
        if (mode === "branch_abort" && ac) {
          ac.abort();
          throw new Error("ABORTED");
        }
        await new Promise((r) => setTimeout(r, 60));
        const last = req.messages[req.messages.length - 1];
        if (last?.role === "tool") return { ...base, text: "branch done", toolCalls: [], usage: usage(100, 20), finishReason: "stop" as const };
        const snapId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
        const isAlpha = req.systemPrompt.includes("src/a.ts");
        const file = isAlpha ? "src/a.ts" : "src/b.ts";
        return {
          ...base,
          text: "",
          toolCalls: [
            {
              id: "b_" + req.agentId,
              name: "submit_handoff",
              args: {
                schema_version: 2,
                branch_id: req.agentId,
                summary: "s",
                claims: [
                  {
                    claim_id: "c_" + req.agentId,
                    claim_type: "observed",
                    statement: "value",
                    quote: isAlpha ? "export const ALPHA = 101;" : "export const BETA = 202;",
                    evidence_refs: ["snapshot://" + snapId + "/" + file + "#L1-L1"],
                    depends_on: [],
                    declared_impact: "low",
                  },
                ],
              },
            },
          ],
          usage: usage(200, 50),
          finishReason: "tool_calls" as const,
        };
      }
      if (req.messages.some((m) => m.role === "tool")) return { ...base, text: "integrated", toolCalls: [], usage: usage(30, 10), finishReason: "stop" as const };
      const calls = [
        { id: "d1", name: "delegate", args: { objective: "Inspect ALPHA", brief: "Read src/a.ts", read_set: ["src/a.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
        { id: "d2", name: "delegate", args: { objective: "Inspect BETA", brief: "Read src/b.ts", read_set: ["src/b.ts"], write_set: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } },
      ].slice(0, delegates);
      return { ...base, text: "", toolCalls: calls, usage: usage(50, 10), finishReason: "tool_calls" as const };
    },
  });
}

async function run(opts: { taskBudgetTokens?: number; delegates: number; mode?: Mode; policyYaml?: string; maxLiveAgents?: number }) {
  const h = harness(opts.policyYaml);
  const ac = new AbortController();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, maxLiveAgents: opts.maxLiveAgents ?? 3, ...(opts.taskBudgetTokens !== undefined ? { taskBudgetTokens: opts.taskBudgetTokens } : {}) });
  try {
    rt.providers.set("local_mock", provider(opts.delegates, opts.mode ?? "ok", ac));
    const res = await runHeadless(rt, {
      instruction: "Please explore ALPHA and BETA in parallel",
      approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      output: "json",
      write: () => undefined,
      warn: () => undefined,
      ...(opts.mode === "branch_abort" ? { signal: ac.signal } : {}),
    });
    const toolResults = rt.repos.messages.listForAgent(res.taskId, "main", true).filter((m) => m.role === "tool").map((m) => m.content_text ?? "");
    const audit = rt.store.read((db) => db.prepare("SELECT event_type, payload_json FROM audit WHERE task_id=? ORDER BY audit_seq").all(res.taskId) as { event_type: string; payload_json: string }[]);
    return { res, snap: rt.taskBudget.snapshot(res.taskId), slots: rt.slots.list(res.taskId), toolResults, audit };
  } finally {
    rt.close();
    h.cleanup();
  }
}

test("unit: ledger formula, atomic reservation, drawdown and settlement", () => {
  const l = new TaskBudgetLedger(10_000);
  assert.equal(l.remainingTokens("t"), 10_000);
  l.recordUsage("t", "main", "main", 1_000);
  assert.equal(l.remainingTokens("t"), 9_000);
  assert.equal(stageBVerificationBudget(4000), 320);
  const a = l.reserveForBranch({ taskId: "t", branchId: "A", branchBudgetTokens: 4000, stageBVerificationBudgetTokens: 320 });
  assert.equal(a.ok, true);
  assert.equal(l.remainingTokens("t"), 9_000 - 4320);
  // branch usage draws down its own reservation: no double counting
  l.recordUsage("t", "A", "branch", 1000);
  assert.equal(l.remainingTokens("t"), 9_000 - 4320);
  l.recordUsage("t", "A", "stage_b", 100);
  assert.equal(l.remainingTokens("t"), 9_000 - 4320);
  const s = l.settleBranch("t", "A", "completed");
  assert.equal(s?.consumedTokens, 1100);
  assert.equal(l.snapshot("t").reservedTokens, 0);
  assert.equal(l.remainingTokens("t"), 10_000 - 1000 - 1100);
  l.settleBranch("t", "A", "completed");
  assert.equal(l.remainingTokens("t"), 7900, "settle is idempotent");

  // concurrent reservations cannot reuse the same remaining budget
  const l2 = new TaskBudgetLedger(5000);
  const r1 = l2.reserveForBranch({ taskId: "t", branchId: "A", branchBudgetTokens: 4000, stageBVerificationBudgetTokens: 320 });
  const r2 = l2.reserveForBranch({ taskId: "t", branchId: "B", branchBudgetTokens: 4000, stageBVerificationBudgetTokens: 320 });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, "budget_insufficient");

  // failure / cancellation releases reservation
  for (const outcome of ["failed", "cancelled", "timed_out"] as const) {
    const l3 = new TaskBudgetLedger(5000);
    l3.reserveForBranch({ taskId: "t", branchId: "A", branchBudgetTokens: 4000, stageBVerificationBudgetTokens: 320 });
    l3.recordUsage("t", "A", "branch", 200);
    l3.settleBranch("t", "A", outcome);
    assert.equal(l3.snapshot("t").reservedTokens, 0, outcome);
    assert.equal(l3.remainingTokens("t"), 4800, outcome);
  }
  // overrun beyond reservation is charged to the task
  const l4 = new TaskBudgetLedger(5000);
  l4.reserveForBranch({ taskId: "t", branchId: "A", branchBudgetTokens: 1000, stageBVerificationBudgetTokens: 80 });
  l4.recordUsage("t", "A", "branch", 1500);
  l4.settleBranch("t", "A", "completed");
  assert.equal(l4.remainingTokens("t"), 3500);

  // unbounded when unconfigured; never negative
  const l5 = new TaskBudgetLedger(null);
  assert.equal(l5.remainingTokens("t"), Number.POSITIVE_INFINITY);
  const l6 = new TaskBudgetLedger(100);
  l6.recordUsage("t", "main", "main", 500);
  assert.equal(l6.remainingTokens("t"), 0);

  // invalid reservation rejected
  const bad = l.reserveForBranch({ taskId: "t", branchId: "X", branchBudgetTokens: Number.NaN, stageBVerificationBudgetTokens: 1 });
  assert.equal(bad.ok, false);

  const cw = contextWindowView(200_000, 150_000);
  assert.deepEqual(cw, { modelContextWindowTokens: 200_000, contextUsedTokens: 150_000, contextRemainingTokens: 50_000 });
});

test("branch.ts no longer passes the context window as remaining task budget", () => {
  const src = readFileSync(new URL("../../apps/cli/src/branch.ts", import.meta.url), "utf8");
  assert.ok(!/budgetRemainingTokens:\s*mainWindow/.test(src));
  assert.ok(/budgetRemainingTokens:\s*runtime\.taskBudget\.remainingTokens\(taskId\)/.test(src));
});

test("insufficient task budget rejects delegation even though the context window is large", async () => {
  const r = await run({ taskBudgetTokens: 1000, delegates: 1 });
  assert.equal(r.slots.length, 0, "no branch slot allocated");
  assert.ok(r.toolResults.some((t) => t.includes("budget_insufficient")), r.toolResults.join("\n"));
  assert.equal(r.snap.reservedTokens, 0);
  assert.equal(r.snap.reservations.length, 0);
});

test("policy budget.maxTokensPerTask is honoured", async () => {
  const r = await run({ policyYaml: "budget:\n  max_tokens_per_task: 1000\n", delegates: 1 });
  assert.equal(r.slots.length, 0);
  assert.ok(r.toolResults.some((t) => t.includes("budget_insufficient")), r.toolResults.join("\n"));
});

test("sufficient budget allows one branch and settles its reservation", async () => {
  const r = await run({ taskBudgetTokens: 5000, delegates: 1 });
  assert.equal(r.slots.length, 1, r.toolResults.join("\n"));
  assert.equal(r.snap.reservedTokens, 0, "reservation released after completion");
  assert.equal(r.snap.reservations.length, 1);
  assert.equal(r.snap.reservations[0]!.settled, true);
  assert.ok(r.snap.reservations[0]!.consumedTokens > 0, "branch usage attributed");
  assert.ok(r.snap.consumedTokens >= r.snap.reservations[0]!.consumedTokens);
  assert.ok(r.audit.some((a) => a.event_type === "budget.settle"));
});

test("two concurrent branches cannot both spend the same remaining budget", async () => {
  const r = await run({ taskBudgetTokens: 5000, delegates: 2 });
  assert.equal(r.slots.length, 1, "only one of two concurrent branches may reserve: " + r.toolResults.join("\n"));
  assert.ok(r.toolResults.some((t) => t.includes("budget_insufficient")), r.toolResults.join("\n"));
  assert.equal(r.snap.reservedTokens, 0);
  assert.ok(r.snap.consumedTokens <= 5000);
});

test("two concurrent branches both run when the budget covers both", async () => {
  const r = await run({ taskBudgetTokens: 20_000, delegates: 2 });
  assert.equal(r.slots.length, 2, r.toolResults.join("\n"));
  assert.equal(r.snap.reservedTokens, 0);
  assert.equal(r.snap.reservations.length, 2);
});

test("branch failure releases the reservation", async () => {
  const r = await run({ taskBudgetTokens: 5000, delegates: 1, mode: "branch_throw" });
  assert.equal(r.slots.length, 1);
  assert.equal(r.slots[0]!.status, "failed");
  assert.equal(r.snap.reservedTokens, 0, "failed branch must not hold budget");
  assert.equal(r.snap.reservations[0]!.settled, true);
});

test("branch cancellation releases the reservation", async () => {
  const r = await run({ taskBudgetTokens: 5000, delegates: 1, mode: "branch_abort" });
  assert.equal(r.slots.length, 1);
  assert.equal(r.slots[0]!.status, "cancelled");
  assert.equal(r.snap.reservedTokens, 0, "cancelled branch must not hold budget");
});

test("without a configured token budget the ledger is unbounded and delegation still works", async () => {
  const r = await run({ delegates: 2 });
  assert.equal(r.slots.length, 2, r.toolResults.join("\n"));
  assert.equal(r.snap.taskBudgetTokens, null);
  assert.equal(r.snap.reservedTokens, 0);
  assert.ok(r.snap.consumedTokens > 0, "usage is still metered");
});
