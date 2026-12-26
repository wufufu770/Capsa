import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateBudgetValue, isValidTokenCount } from "@capsa/shared-types";
import { resolvePolicy } from "@capsa/security-kernel";
import { evaluateDelegationGate, TaskBudgetLedger, type DelegateArgs } from "@capsa/fork-join";
import { numericFlag } from "../../apps/cli/src/commands/common.ts";
import { createRuntime } from "@capsa/cli/runtime";

test("validateBudgetValue rejects negative, NaN, Infinity, overflow, non-integer tokens, bad ratios and missing values", () => {
  const tok = { field: "x", unit: "tokens" as const, fallback: 0 };
  assert.deepEqual(validateBudgetValue(100, tok), { ok: true, value: 100 });
  assert.equal(validateBudgetValue(0, tok).ok, true);
  const cases: [unknown, string][] = [
    [-1, "negative"],
    [Number.NaN, "nan"],
    [Number.POSITIVE_INFINITY, "infinite"],
    [Number.NEGATIVE_INFINITY, "infinite"],
    [Number.MAX_SAFE_INTEGER + 2, "overflow"],
    [1.5, "not_integer"],
    ["100", "not_a_number"],
    [undefined, "missing"],
    [null, "missing"],
  ];
  for (const [raw, code] of cases) {
    const v = validateBudgetValue(raw, tok);
    assert.equal(v.ok, false, String(raw));
    assert.equal(v.code, code, String(raw));
    assert.equal(v.value, 0);
    assert.ok(v.warning && v.warning.includes("(tokens)"), v.warning);
  }
  const usd = { field: "budget.maxUsdPerTask", unit: "usd" as const, fallback: 0 };
  assert.equal(validateBudgetValue(0.25, usd).ok, true, "USD may be fractional");
  assert.equal(validateBudgetValue(-0.1, usd).code, "negative");
  const ratio = { field: "delegation.gateRatio", unit: "ratio" as const, fallback: 0 };
  assert.equal(validateBudgetValue(0, ratio).ok, true);
  assert.equal(validateBudgetValue(1, ratio).ok, true);
  assert.equal(validateBudgetValue(0.4, ratio).ok, true);
  assert.equal(validateBudgetValue(1.01, ratio).code, "ratio_out_of_range");
  assert.equal(validateBudgetValue(-0.01, ratio).code, "negative");
  assert.equal(isValidTokenCount(5), true);
  assert.equal(isValidTokenCount(5.5), false);
  assert.equal(isValidTokenCount(Number.POSITIVE_INFINITY), false);
});

test("policy budget fields are validated and safely tightened with warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "capsa-"));
  try {
    const base = resolvePolicy({ workspaceRoot: dir, homeDir: dir });
    assert.equal(base.budget.maxUsdPerTask, 5);
    assert.equal(base.delegation.gateRatio, 0.4);
    assert.equal(base.budget.maxTokensPerTask, undefined);

    const neg = resolvePolicy({ workspaceRoot: dir, homeDir: dir, user: "budget:\n  per_task_usd: -1\n  daily_usd: .nan\n  max_tokens_per_task: -5\n" });
    assert.equal(neg.budget.maxUsdPerTask, 0);
    assert.equal(neg.budget.maxUsdPerDay, 0);
    assert.equal(neg.budget.maxTokensPerTask, 0);
    assert.ok(neg.warnings.some((w) => w.includes("budget.maxUsdPerTask") && w.includes("negative")));
    assert.ok(neg.warnings.some((w) => w.includes("budget.maxUsdPerDay") && w.includes("NaN")));
    assert.ok(neg.warnings.some((w) => w.includes("budget.maxTokensPerTask")));

    const inf = resolvePolicy({ workspaceRoot: dir, homeDir: dir, user: "budget:\n  project_usd: .inf\n  max_tokens_per_task: .inf\ncollaboration:\n  spawn_token_budget_ratio: 1.5\n  gate_cap_tokens: -2\n  max_spawns_per_task: 2.5\n" });
    assert.equal(inf.budget.maxUsdPerProject, 0);
    assert.equal(inf.budget.maxTokensPerTask, 0);
    assert.equal(inf.delegation.gateRatio, 0);
    assert.equal(inf.delegation.gateCapTokens, 0);
    assert.equal(inf.delegation.maxSpawnsPerTask, 0);
    assert.ok(inf.warnings.some((w) => w.includes("gateRatio") && w.includes("[0, 1]")));

    const str = resolvePolicy({ workspaceRoot: dir, homeDir: dir, user: { budget: { maxUsdPerTask: "lots" as unknown as number } } });
    assert.equal(str.budget.maxUsdPerTask, 0);
    assert.ok(str.warnings.some((w) => w.includes("not a number")));

    const ok = resolvePolicy({ workspaceRoot: dir, homeDir: dir, user: "budget:\n  max_tokens_per_task: 12345\n" });
    assert.equal(ok.budget.maxTokensPerTask, 12345);
    assert.equal(ok.warnings.filter((w) => w.includes("budget.")).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime taskBudgetTokens invalid values fail closed to 0 with warning", () => {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  const env = { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa") };
  try {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      const rt = createRuntime({ workspaceRoot: ws, env, taskBudgetTokens: bad });
      try {
        assert.equal(rt.taskBudget.budgetTokens, 0, String(bad));
        assert.ok(rt.taskBudgetWarnings.some((w) => w.includes("taskBudgetTokens")), String(bad));
      } finally {
        rt.close();
      }
    }
    const rt = createRuntime({ workspaceRoot: ws, env, taskBudgetTokens: 777 });
    try {
      assert.equal(rt.taskBudget.budgetTokens, 777);
    } finally {
      rt.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test("delegation gate rejects invalid budget inputs instead of silently allowing", () => {
  const delegate = { objective: "o", brief: "b", deliverables: [], prohibitions: [], readSet: ["src/**"], writeSet: [], criticalScope: [], includeFactIds: [] } as unknown as DelegateArgs;
  const base = {
    delegate,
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
  assert.equal(evaluateDelegationGate(base).allowed, true);
  assert.equal(evaluateDelegationGate({ ...base, budgetRemainingTokens: Number.POSITIVE_INFINITY }).allowed, true, "unbounded token budget");
  for (const bad of [Number.NaN, -1, Number.NEGATIVE_INFINITY]) {
    const v = evaluateDelegationGate({ ...base, budgetRemainingTokens: bad });
    assert.equal(v.allowed, false, "remaining " + bad);
    assert.equal(v.code, "budget_invalid");
  }
  for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY, 10.5]) {
    const v = evaluateDelegationGate({ ...base, branchBudgetTokens: bad });
    assert.equal(v.allowed, false, "branch " + bad);
    assert.equal(v.code, "budget_invalid");
  }
  assert.equal(evaluateDelegationGate({ ...base, stageBBudgetTokens: -1 }).code, "budget_invalid");
});

test("ledger rejects invalid configured budgets; CLI numeric flags reject overflow", () => {
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(() => new TaskBudgetLedger(bad), /taskBudgetTokens/);
  }
  const parsed = (v: string) => ({ flags: { max_usd: v }, positionals: [] }) as unknown as Parameters<typeof numericFlag>[0];
  assert.ok(numericFlag(parsed("1e300"), "max_usd", { min: 0 }).error);
  assert.ok(numericFlag(parsed("Infinity"), "max_usd", { min: 0 }).error);
  assert.ok(numericFlag(parsed("-1"), "max_usd", { min: 0 }).error);
  assert.equal(numericFlag(parsed("2.5"), "max_usd", { min: 0 }).value, 2.5);
});
