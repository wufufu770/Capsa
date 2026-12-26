import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentAddressedStore, StateStore, createRepositories, type Repositories } from "@capsa/state-store";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ModelCompleteRequest,
  ModelProvider,
  ModelResponse,
  PolicyVerdict,
  ToolDefinition,
  ToolInvokeRequest,
  TaintedMessage,
} from "@capsa/shared-types";
import {
  DefaultModelGateway,
  DefaultToolGateway,
  EgressBlockedError,
  RetryExhaustedError,
  SimpleBudgetGuard,
  StaticToolRegistry,
  computeIdempotencyKey,
  recoveryAction,
} from "../src/index.ts";

async function withStore(fn: (repos: Repositories, store: StateStore, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "capsa-gw-"));
  const store = StateStore.open({ dbPath: join(dir, "state.db") });
  const repos = createRepositories(store);
  await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2 });
  try {
    await fn(repos, store, dir);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function echoTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "echo args",
    jsonSchema: { type: "object" },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    execute: async (_ctx, args) => ({ echoed: args }),
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ToolInvokeRequest> = {}): ToolInvokeRequest {
  return {
    taskId: "tsk_1",
    agentId: "main",
    callSeq: 0,
    toolName: "echo",
    args: { a: 1 },
    mode: "exec",
    signal: new AbortController().signal,
    ...overrides,
  };
}

test("registry is static and rejects duplicates", () => {
  assert.throws(() => new StaticToolRegistry([echoTool(), echoTool()]), /duplicate/);
  const reg = new StaticToolRegistry([echoTool()]);
  assert.equal(reg.has("echo"), true);
  assert.equal(reg.has("nope"), false);
  assert.deepEqual(reg.names(), ["echo"]);
});

test("idempotency key is stable and distinguishes call sequence", () => {
  const a = computeIdempotencyKey({ taskId: "t", agentId: "m", callSeq: 0, toolName: "echo", args: { x: 1, y: 2 } });
  const b = computeIdempotencyKey({ taskId: "t", agentId: "m", callSeq: 0, toolName: "echo", args: { y: 2, x: 1 } });
  const c = computeIdempotencyKey({ taskId: "t", agentId: "m", callSeq: 1, toolName: "echo", args: { x: 1, y: 2 } });
  assert.equal(a, b, "canonical args order must not matter");
  assert.notEqual(a, c);
});

test("recovery action maps the four idempotency classes", () => {
  assert.equal(recoveryAction("pure_read"), "retry");
  assert.equal(recoveryAction("locally_idempotent"), "verify_local");
  assert.equal(recoveryAction("externally_idempotent"), "retry_with_key");
  assert.equal(recoveryAction("non_idempotent"), "manual_verify");
});

test("tool gateway executes, persists output and records a completed row", async () => {
  await withStore(async (repos) => {
    await repos.artifacts.insert({ artifactId: "art_1", taskId: "tsk_1", kind: "tool_output", sha256: "a".repeat(64), byteSize: 10, trustClass: "L3", origin: "test" });
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool()]),
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    const out = await gw.invoke(baseRequest());
    assert.equal(out.status, "completed");
    assert.equal(out.artifactId, "art_1");
    // The stored key is the physical call identity (DB-assigned seq).
    const row = repos.toolCalls.listForTask("tsk_1")[0];
    assert.equal(row?.status, "completed");
    assert.equal(row?.result_artifact_id, "art_1");
  });
});

test("tool gateway denies by policy without executing", async () => {
  await withStore(async (repos) => {
    let executed = false;
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool({ execute: async () => { executed = true; return {}; } })]),
      evaluate: (): PolicyVerdict => ({ decision: "deny", reason: "blocked path", dangerous: true }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    const out = await gw.invoke(baseRequest());
    assert.equal(out.status, "denied");
    assert.equal(out.denyReason, "blocked path");
    assert.equal(executed, false);
  });
});

test("tool gateway asks approval and honours deny", async () => {
  await withStore(async (repos) => {
    let approvals = 0;
    let executed = false;
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool({ execute: async () => { executed = true; return {}; } })]),
      evaluate: () => ({ decision: "ask", reason: "write outside allowlist", dangerous: true, matchedRule: "write:**" }),
      requestApproval: async (req: ApprovalRequest): Promise<ApprovalDecision> => {
        approvals++;
        assert.equal(req.allowTtl, false, "dangerous ops must not offer allow-30m");
        return { requestId: req.requestId, decision: "deny", reason: "nope" };
      },
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    const out = await gw.invoke(baseRequest());
    assert.equal(approvals, 1);
    assert.equal(out.status, "denied");
    assert.equal(out.denyReason, "nope");
    assert.equal(executed, false);
  });
});

test("tool gateway plan mode blocks write tools", async () => {
  await withStore(async (repos) => {
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool({ allowedInPlanMode: false })]),
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    const out = await gw.invoke(baseRequest({ mode: "plan" }));
    assert.equal(out.status, "denied");
    assert.equal(out.denyReason, "plan_mode_read_only");
  });
});

test("replayed call returns cached result instead of re-executing", async () => {
  await withStore(async (repos) => {
    await repos.artifacts.insert({ artifactId: "art_1", taskId: "tsk_1", kind: "tool_output", sha256: "a".repeat(64), byteSize: 10, trustClass: "L3", origin: "test" });
    let executions = 0;
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool({ execute: async () => { executions++; return { n: executions }; } })]),
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    const first = await gw.invoke(baseRequest());
    const second = await gw.invoke(baseRequest());
    assert.equal(executions, 1, "an identical pure read is replayed");
    assert.equal(first.artifactId, second.artifactId);
    assert.equal(second.callId, first.callId);
    assert.equal(second.replayed, true);
  });
});

test("write tools never replay: identical writes execute every time", async () => {
  await withStore(async (repos) => {
    await repos.artifacts.insert({ artifactId: "art_1", taskId: "tsk_1", kind: "tool_output", sha256: "a".repeat(64), byteSize: 10, trustClass: "L3", origin: "test" });
    let executions = 0;
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([echoTool({ idempotencyClass: "locally_idempotent", execute: async () => { executions++; return { n: executions }; } })]),
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    await gw.invoke(baseRequest());
    await gw.invoke(baseRequest());
    assert.equal(executions, 2, "two identical writes must both run");
  });
});

test("crash recovery retries pure_read, verifies local, escalates non-idempotent", async () => {
  await withStore(async (repos) => {
    const registry = new StaticToolRegistry([
      echoTool({ name: "reader", idempotencyClass: "pure_read" }),
      echoTool({ name: "writer", idempotencyClass: "locally_idempotent", verifyLocalPostState: async () => true }),
      echoTool({ name: "poster", idempotencyClass: "non_idempotent" }),
    ]);
    const gw = new DefaultToolGateway({
      repos,
      registry,
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async () => ({ artifactId: "art_1", taintLevel: "none" }),
    });
    for (const [i, name] of ["reader", "writer", "poster"].entries()) {
      await repos.toolCalls.begin({
        callId: `c_${name}`, taskId: "tsk_1", agentId: "main", callSeq: i, idempotencyKey: `k_${name}`,
        idempotencyClass: registry.get(name)!.idempotencyClass, toolName: name, args: {},
      });
    }
    const plans = await gw.recoverPendingExecutions("tsk_1");
    assert.deepEqual(plans.map((p) => [p.toolName, p.action]).sort(), [
      ["poster", "manual_verify"],
      ["reader", "retry"],
    ]);
    // locally_idempotent with a positive post-state check is marked completed
    assert.equal(repos.toolCalls.get("c_writer")?.status, "completed");
  });
});

function msg(taint: TaintedMessage["taintLevel"], sources: string[] = []): TaintedMessage {
  return { role: "user", trustClass: "L3", taintLevel: taint, taintSources: sources, content: "hello" };
}

function modelReq(overrides: Partial<ModelCompleteRequest> = {}): ModelCompleteRequest {
  return {
    taskId: "t", agentId: "main", role: "main", providerId: "local", modelId: "m1",
    egressClass: "public_cloud", messages: [msg("none")], maxTaintInContext: "none", taintSources: [],
    systemPrompt: "sys", tools: [], ...overrides,
  };
}

function fakeProvider(id: string, behavior: (attempt: number) => ModelResponse | Error): ModelProvider & { attempts: number } {
  let attempts = 0;
  return {
    id,
    egressClass: "public_cloud",
    get attempts() { return attempts; },
    async complete() {
      attempts++;
      const result = behavior(attempts);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

const okResponse: ModelResponse = {
  text: "hi", toolCalls: [], finishReason: "stop", providerId: "local", modelId: "m1", egressClass: "public_cloud",
  usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0.001 },
};

test("model gateway blocks tainted context from public cloud egress (strictest field)", async () => {
  const provider = fakeProvider("local", () => okResponse);
  const gw = new DefaultModelGateway({ providers: new Map([["local", provider]]), registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } } });
  await assert.rejects(
    gw.complete(modelReq({ messages: [msg("restricted", ["web:pasted"])] })),
    (err: unknown) => err instanceof EgressBlockedError && err.sources.includes("web:pasted"),
  );
  assert.equal(provider.attempts, 0, "provider must never be called when egress is blocked");
});

test("model gateway allows restricted taint to a local provider", async () => {
  const provider = fakeProvider("local", () => okResponse);
  const gw = new DefaultModelGateway({ providers: new Map([["local", provider]]), registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } } });
  const res = await gw.complete(modelReq({ egressClass: "local", messages: [msg("restricted")] }));
  assert.equal(res.text, "hi");
});

test("private enterprise egress allows internal but not restricted", async () => {
  const provider = fakeProvider("local", () => okResponse);
  const gw = new DefaultModelGateway({ providers: new Map([["local", provider]]), registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } } });
  await gw.complete(modelReq({ egressClass: "private_enterprise", messages: [msg("internal")] }));
  await assert.rejects(gw.complete(modelReq({ egressClass: "private_enterprise", messages: [msg("restricted")] })), EgressBlockedError);
});

test("model gateway retries with backoff then succeeds", async () => {
  const provider = fakeProvider("local", (attempt) => (attempt < 3 ? new Error("503") : okResponse));
  const retries: number[] = [];
  const gw = new DefaultModelGateway({
    providers: new Map([["local", provider]]),
    registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } },
    sleep: async () => {},
    onRetry: (info) => retries.push(info.delayMs),
  });
  const res = await gw.complete(modelReq());
  assert.equal(res.text, "hi");
  assert.deepEqual(retries, [250, 500]);
  assert.equal(provider.attempts, 3);
});

test("model gateway exhausts retries", async () => {
  const provider = fakeProvider("local", () => new Error("down"));
  const gw = new DefaultModelGateway({
    providers: new Map([["local", provider]]),
    registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } },
    maxRetries: 2,
    sleep: async () => {},
  });
  await assert.rejects(gw.complete(modelReq()), (err: unknown) => err instanceof RetryExhaustedError && err.attempts === 3);
});

test("model gateway enforces budget", async () => {
  const provider = fakeProvider("local", () => ({ ...okResponse, usage: { ...okResponse.usage, costUsd: 1 } }));
  const budget = new SimpleBudgetGuard(0.5);
  budget.record({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0.5 });
  const gw = new DefaultModelGateway({
    providers: new Map([["local", provider]]),
    registry: { models: [], routing: { main: "m1", branch: "m1", stageB: "m1", compaction: "m1" } },
    budget,
  });
  await assert.rejects(gw.complete(modelReq()), /budget exhausted/);
  assert.equal(provider.attempts, 0, "no provider call once the budget is exhausted");
});

test("pure_read replay hydrates outputText from CAS, and CAS miss/corruption falls back to re-execution", async () => {
  await withStore(async (repos, _store, dir) => {
    const cas = new ContentAddressedStore({ root: join(dir, "cas") });
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "L1: hello world", "utf8");
    let executions = 0;
    const misses: { toolName: string; reason: string }[] = [];
    const readFile = echoTool({
      name: "read_file",
      execute: async () => {
        executions++;
        return "L1: hello world";
      },
    });
    const gw = new DefaultToolGateway({
      repos,
      registry: new StaticToolRegistry([readFile]),
      workspaceRoot: dir,
      evaluate: () => ({ decision: "allow", reason: "ok", dangerous: false }),
      requestApproval: async () => ({ requestId: "x", decision: "allow_once" }),
      persistOutput: async (input) => {
        const m = cas.put(input.content, { kind: "tool_output", origin: "test", trustClass: "L3" });
        await repos.artifacts.insert({
          artifactId: m.artifactId,
          taskId: input.taskId,
          kind: "tool_output",
          sha256: m.sha256,
          byteSize: m.byteSize,
          trustClass: "L3",
          origin: "test",
        });
        return { artifactId: m.artifactId, taintLevel: "none", contextText: input.content };
      },
      readArtifact: (artifactId) => cas.get(artifactId),
      onReplayMiss: (info) => misses.push({ toolName: info.toolName, reason: info.reason }),
    });

    const first = await gw.invoke(baseRequest({ toolName: "read_file", args: { path: "sample.txt" } }));
    const second = await gw.invoke(baseRequest({ toolName: "read_file", args: { path: "sample.txt" } }));
    assert.equal(executions, 1);
    assert.equal(second.replayed, true);
    assert.equal(second.outputText, "L1: hello world");
    assert.equal(second.outputText, first.outputText);
    assert.equal(misses.length, 0);

    // Corrupt the cached CAS object: replay must detect hash mismatch, record replay_miss, and re-execute.
    const manifest = cas.getManifest(first.artifactId!)!;
    const objPath = join(dir, "cas", "objects", "sha256", manifest.sha256.slice(0, 2), manifest.sha256.slice(2, 4), manifest.sha256);
    writeFileSync(objPath, "TAMPERED_CONTENT", "utf8");
    const third = await gw.invoke(baseRequest({ toolName: "read_file", args: { path: "sample.txt" } }));
    assert.equal(executions, 2, "corrupt CAS artifact must trigger re-execution instead of empty replay");
    assert.equal(third.replayed, undefined);
    assert.equal(third.outputText, "L1: hello world");
    assert.equal(misses.length, 1);
    assert.match(misses[0]!.reason, /hash_mismatch/);
  });
});

test("approval grants bind full canonicalized args and agent_id (no git push -> git push --force or cross-agent reuse)", async () => {
  await withStore(async (repos, _store, dir) => {
    const cas = new ContentAddressedStore({ root: join(dir, "cas") });
    await repos.tasks.create({ taskId: "task_grant_bind", workspaceRealpath: "/tmp/ws", workspaceDev: 1, workspaceIno: 2, userGoal: "grant bind" });
    const runCmd: ToolDefinition = {
      name: "run_command",
      description: "run",
      jsonSchema: { type: "object" },
      idempotencyClass: "non_idempotent",
      requiresWriteLock: false,
      allowedInPlanMode: false,
      allowedInReadonlyBranch: false,
      execute: async (_ctx, args) => `ran:${String(args.command)}`,
    };
    const registry = new StaticToolRegistry([runCmd]);
    const asked: ApprovalRequest[] = [];
    const gw = new DefaultToolGateway({
      repos,
      registry,
      evaluate: () => ({ decision: "ask", reason: "git command requires approval", matchedRule: "git *", dangerous: false }),
      requestApproval: async (req) => {
        asked.push(req);
        return { requestId: req.requestId, decision: "allow_ttl", ttlMs: 600_000 };
      },
      persistOutput: async (input) => {
        const m = cas.put(input.content, { kind: "tool_output", origin: input.toolName, trustClass: "L3", taintLevel: "none" });
        await repos.artifacts.insert({ artifactId: m.artifactId, taskId: input.taskId, kind: "tool_output", sha256: m.sha256, byteSize: m.byteSize, trustClass: "L3", origin: input.toolName });
        return { artifactId: m.artifactId, taintLevel: "none" };
      },
    });

    // 1. Main approves `git push` with TTL grant.
    const r1 = await gw.invoke(baseRequest({ taskId: "task_grant_bind", agentId: "main", callSeq: 1, toolName: "run_command", args: { command: "git push" } }));
    assert.equal(r1.status, "completed");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.scopeSummary, "run_command:git push");

    // 2. Same agent + identical args reuses the TTL grant (no new approval).
    const r2 = await gw.invoke(baseRequest({ taskId: "task_grant_bind", agentId: "main", callSeq: 2, toolName: "run_command", args: { command: "git push" } }));
    assert.equal(r2.status, "completed");
    assert.equal(asked.length, 1, "identical args on same agent should reuse grant");

    // 3. Same agent + `git push --force` MUST request approval again!
    const r3 = await gw.invoke(baseRequest({ taskId: "task_grant_bind", agentId: "main", callSeq: 3, toolName: "run_command", args: { command: "git push --force" } }));
    assert.equal(r3.status, "completed");
    assert.equal(asked.length, 2, "git push --force must NOT reuse git push grant");
    assert.notEqual(asked[0]!.scopePattern, asked[1]!.scopePattern);

    // 4. Branch agent invoking `git push` MUST NOT reuse Main's grant!
    const r4 = await gw.invoke(baseRequest({ taskId: "task_grant_bind", agentId: "branch_1", callSeq: 1, toolName: "run_command", args: { command: "git push" } }));
    assert.equal(r4.status, "completed");
    assert.equal(asked.length, 3, "branch agent must NOT reuse main's session grant");
  });
});
