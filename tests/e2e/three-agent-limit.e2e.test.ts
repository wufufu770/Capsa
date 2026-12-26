
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore, createRepositories } from "@capsa/state-store";
import { resolvePolicy, normalizePolicyDocument } from "@capsa/security-kernel";
import { MAX_LIVE_AGENTS_HARD_LIMIT, clampMaxLiveAgents } from "@capsa/shared-types";
import { SlotManager, evaluateDelegationGate, type DelegateArgs } from "@capsa/fork-join";
import { ScriptedProvider } from "@capsa/agent-core";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function slotEnv() {
  const dir = tempDir("capsa-");
  const store = StateStore.open({ dbPath: join(dir, "state.db") });
  const repos = createRepositories(store);
  return {
    store,
    repos,
    async task(id: string) {
      await repos.tasks.create({ taskId: id, workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 1, userGoal: "g", maxSpawns: 10 });
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function harness() {
  const home = tempDir("capsa-home-");
  const ws = tempDir("capsa-ws-");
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

const zeroUsage = { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };

function delegateArgs(): DelegateArgs {
  return {
    objective: "Find root cause",
    brief: "inspect",
    deliverables: [],
    prohibitions: [],
    readSet: ["src/**"],
    writeSet: [],
    criticalScope: [],
    includeFactIds: [],
  } as unknown as DelegateArgs;
}

test("hard limit constant is 3 and clamp handles 4, 10, Infinity, NaN, negatives", () => {
  assert.equal(MAX_LIVE_AGENTS_HARD_LIMIT, 3);
  assert.equal(clampMaxLiveAgents(undefined, "t").value, 3);
  assert.equal(clampMaxLiveAgents(1, "t").value, 1);
  assert.equal(clampMaxLiveAgents(2, "t").value, 2);
  assert.equal(clampMaxLiveAgents(3, "t").value, 3);
  for (const bad of [4, 10, Number.POSITIVE_INFINITY]) {
    const c = clampMaxLiveAgents(bad, "t");
    assert.equal(c.value, 3, String(bad));
    assert.ok(c.warning && c.warning.includes("hard safety limit"), String(bad));
  }
  for (const bad of [Number.NaN, 2.5, "4", null, Number.MAX_SAFE_INTEGER + 2]) {
    const c = clampMaxLiveAgents(bad, "t");
    assert.equal(c.value, 3, String(bad));
    assert.ok(c.warning, String(bad));
  }
  for (const bad of [0, -3, Number.NEGATIVE_INFINITY]) {
    const c = clampMaxLiveAgents(bad, "t");
    assert.equal(c.value, 1, String(bad));
    assert.ok(c.warning, String(bad));
  }
});

test("scenario 1: default startup has only Main (no branch slots), default limit is 3", async () => {
  const h = harness();
  try {
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      assert.equal(rt.policyEngine.resolved.delegation.maxLiveAgents, 3);
      assert.equal(rt.slots.maxLiveAgents, 3);
      rt.providers.set(
        "local_mock",
        new ScriptedProvider({
          id: "local_mock",
          handler: () => ({ text: "done", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: "m", egressClass: "local" }),
        }),
      );
      const res = await runHeadless(rt, { instruction: "just answer", output: "json", write: () => undefined, warn: () => undefined });
      assert.equal(res.exitCode, 0, res.error);
      assert.equal(rt.slots.list(res.taskId).length, 0, "no branch is spawned by default");
      assert.equal(rt.slots.usedLiveAgents(res.taskId), 1, "only Main is live");
    } finally {
      rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("scenarios 2-4: default SlotManager allows Main+A and Main+A+B, rejects Main+A+B+C", async () => {
  const env = slotEnv();
  try {
    await env.task("t1");
    const slots = new SlotManager(env.store);
    assert.equal(slots.maxLiveAgents, 3);
    assert.equal(slots.usedLiveAgents("t1"), 1, "Main only");
    const a = await slots.allocate({ taskId: "t1", branchId: "A", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(a.ok, true, "Main + A allowed");
    assert.equal(slots.usedLiveAgents("t1"), 2);
    const b = await slots.allocate({ taskId: "t1", branchId: "B", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(b.ok, true, "Main + A + B allowed");
    assert.equal(slots.usedLiveAgents("t1"), 3);
    const c = await slots.allocate({ taskId: "t1", branchId: "C", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(c.ok, false, "Main + A + B + C rejected");
    if (!c.ok) assert.equal(c.code, "no_free_slot");
    await slots.release("A", "completed");
    const c2 = await slots.allocate({ taskId: "t1", branchId: "C2", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(c2.ok, true, "slot reusable after release, still capped at 3");
    const d = await slots.allocate({ taskId: "t1", branchId: "D", branchKind: "readonly", basisConstraintsV: 1 });
    assert.equal(d.ok, false);
  } finally {
    env.cleanup();
  }
});

test("concurrent allocations never exceed Main + 2 Branches", async () => {
  const env = slotEnv();
  try {
    await env.task("t1");
    const slots = new SlotManager(env.store, { maxLiveAgents: 10 });
    const attempts = await Promise.all(
      Array.from({ length: 6 }, (_, i) => slots.allocate({ taskId: "t1", branchId: "b" + i, branchKind: "readonly", basisConstraintsV: 1 })),
    );
    assert.equal(attempts.filter((a) => a.ok).length, 2);
    assert.equal(slots.usedLiveAgents("t1"), 3);
  } finally {
    env.cleanup();
  }
});

test("delegation gate uses the same Main-inclusive counting and clamps oversized limits", () => {
  const base = {
    delegate: delegateArgs(),
    expandedFiles: [{ path: "src/a.ts", tokenEstimate: 40_000 }],
    window: 200_000,
    capsuleCoreTokens: 100,
    capsuleBudgetTokens: 4000,
    budgetRemainingTokens: 1_000_000,
    branchBudgetTokens: 4000,
    spawnsUsed: 0,
    maxSpawnsPerTask: 10,
    maxLiveAgents: 3,
    breakerTripped: false,
  };
  assert.equal(evaluateDelegationGate({ ...base, liveAgents: 1 }).allowed, true, "Main + A");
  assert.equal(evaluateDelegationGate({ ...base, liveAgents: 2 }).allowed, true, "Main + A + B");
  const third = evaluateDelegationGate({ ...base, liveAgents: 3 });
  assert.equal(third.allowed, false, "Main + A + B + C");
  assert.equal(third.code, "no_free_slot");
  for (const big of [4, 10, Number.POSITIVE_INFINITY]) {
    const v = evaluateDelegationGate({ ...base, liveAgents: 3, maxLiveAgents: big });
    assert.equal(v.allowed, false, "gate clamps " + big);
  }
});

test("scenario 5: Branch re-delegation is rejected (gate depth + branch tool set)", async () => {
  const base = {
    delegate: delegateArgs(),
    expandedFiles: [{ path: "src/a.ts", tokenEstimate: 40_000 }],
    window: 200_000,
    capsuleCoreTokens: 100,
    budgetRemainingTokens: 1_000_000,
    branchBudgetTokens: 4000,
    spawnsUsed: 0,
    maxSpawnsPerTask: 10,
    liveAgents: 1,
    maxLiveAgents: 3,
    breakerTripped: false,
  };
  for (const role of ["worker", "reviewer"] as const) {
    const v = evaluateDelegationGate({ ...base, callerRole: role });
    assert.equal(v.allowed, false);
    assert.equal(v.code, "delegation_depth_exceeded");
  }

  // End-to-end: a Branch that tries to call `DEL` cannot spawn a sub-branch.
  const h = harness();
  try {
    writeFileSync(join(h.ws, "a.ts"), "export const x = 1;\n");
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      let branchDelegateRejected = false;
      let branchSawDelegateResult = "";
      rt.providers.set(
        "local_mock",
        new ScriptedProvider({
          id: "local_mock",
          handler: (req) => {
            const resp = (toolCalls: { id: string; name: string; args: Record<string, unknown> }[], text = "") => ({
              text,
              toolCalls,
              usage: zeroUsage,
              finishReason: toolCalls.length ? ("tool_calls" as const) : ("stop" as const),
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local" as const,
            });
            if (req.role === "branch") {
              const toolMsgs = req.messages.filter((m) => m.role === "tool");
              if (toolMsgs.length === 0) {
                return resp([{ id: "bd1", name: "delegate", args: { objective: "sub", brief: "sub", read_set: ["a.ts"], write_set: [] } }]);
              }
              branchSawDelegateResult = toolMsgs.map((m) => m.content).join("\n");
              branchDelegateRejected = true;
              return resp([], "branch done");
            }
            if (req.messages.some((m) => m.role === "tool")) return resp([], "main done");
            return resp([{ id: "d1", name: "delegate", args: { objective: "inspect", brief: "inspect a.ts", read_set: ["a.ts"], write_set: [], capsule_budget_tokens: 4000 } }]);
          },
        }),
      );
      const res = await runHeadless(rt, {
        instruction: "please delegate the inspection",
        output: "json",
        approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
        write: () => undefined,
        warn: () => undefined,
      });
      const slots = rt.slots.list(res.taskId);
      assert.equal(slots.length, 1, "only the Main-created branch exists; branch cannot spawn sub-branches");
      assert.ok(branchDelegateRejected, "branch attempted delegate");
      assert.ok(!/branch_\w+ finished/.test(branchSawDelegateResult), "branch delegate call did not run a nested branch: " + branchSawDelegateResult);
    } finally {
      rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("scenario 6: policy layers cannot exceed the hard limit (user authoritative layer included)", () => {
  const h = harness();
  try {
    for (const v of ["4", "10", ".inf"]) {
      const user = resolvePolicy({ workspaceRoot: h.ws, homeDir: h.home, user: "collaboration:\n  max_live_agents: " + v + "\n" });
      assert.equal(user.delegation.maxLiveAgents, 3, "user " + v);
      assert.ok(user.warnings.some((w) => w.includes("maxLiveAgents")), "warning for user " + v + ": " + user.warnings.join("|"));
      const project = resolvePolicy({ workspaceRoot: h.ws, homeDir: h.home, project: "delegation:\n  maxLiveAgents: " + v + "\n" });
      assert.equal(project.delegation.maxLiveAgents, 3, "project " + v);
    }
    const camel = resolvePolicy({ workspaceRoot: h.ws, homeDir: h.home, user: { delegation: { maxLiveAgents: 10 } } });
    assert.equal(camel.delegation.maxLiveAgents, 3);
    const lower = resolvePolicy({ workspaceRoot: h.ws, homeDir: h.home, user: "collaboration:\n  max_live_agents: 2\n" });
    assert.equal(lower.delegation.maxLiveAgents, 2, "tightening below the limit is honoured");
    const doc = normalizePolicyDocument({ collaboration: { max_live_agents: Number.POSITIVE_INFINITY } });
    assert.equal(doc.delegation?.maxLiveAgents, Number.POSITIVE_INFINITY, "Infinity preserved for explicit clamping");
  } finally {
    h.cleanup();
  }
});

test("scenario 6: runtime override and SlotManager constructor cannot exceed 3", () => {
  const h = harness();
  try {
    for (const v of [4, 10, Number.POSITIVE_INFINITY]) {
      const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, maxLiveAgents: v });
      try {
        assert.equal(rt.slots.maxLiveAgents, 3, "runtime override " + v);
        assert.ok(rt.customizationWarnings.some((w) => w.includes("runtime option") && w.includes("maxLiveAgents")), "runtime warning " + v);
      } finally {
        rt.close();
      }
    }
    const env = slotEnv();
    try {
      for (const v of [4, 10, Number.POSITIVE_INFINITY, Number.NaN]) {
        const s = new SlotManager(env.store, { maxLiveAgents: v });
        assert.equal(s.maxLiveAgents, 3, "SlotManager " + v);
        assert.equal(s.configWarnings.length, 1);
      }
      assert.equal(new SlotManager(env.store, { maxLiveAgents: 2 }).maxLiveAgents, 2);
    } finally {
      env.cleanup();
    }
    // user policy file on disk
    mkdirSync(join(h.home, ".config", "capsa"), { recursive: true });
    writeFileSync(join(h.home, ".config", "capsa", "policy.yaml"), "collaboration:\n  max_live_agents: 10\n");
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
    try {
      assert.equal(rt.slots.maxLiveAgents, 3);
      assert.ok(rt.policyEngine.warnings.some((w) => w.includes("maxLiveAgents")));
    } finally {
      rt.close();
    }
  } finally {
    h.cleanup();
  }
});
