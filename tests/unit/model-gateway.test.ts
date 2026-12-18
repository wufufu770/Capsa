import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BudgetExhaustedError,
  MockModelProvider,
  redactSecrets,
  SqliteModelGateway,
} from "@capsa/gateway";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import { TaintBlockedError } from "@capsa/shared-types";
import { insertTask, openStateStore } from "@capsa/state-store";
import { describe, expect, it } from "vitest";

async function gateway(provider: MockModelProvider, limits?: { taskUsd: number }) {
  const dir = mkdtempSync(join(tmpdir(), "capsa-model-"));
  const opened = openStateStore(join(dir, "state.sqlite"));
  const policy = builtinPolicy();
  await opened.store.immediate((db) => {
    insertTask(db, {
      taskId: "task_model",
      title: "model",
      workspaceRealpath: "/work",
      workspaceDev: 1,
      workspaceIno: 1,
      userGoal: "model",
      mode: "exec",
      securityBadge: "Native Secure",
      now: new Date().toISOString(),
    });
  });
  return {
    dir,
    store: opened.store,
    model: new SqliteModelGateway({
      store: opened.store,
      provider,
      policySha256: policySha256(policy),
      auditChainPath: join(dir, "chain.log"),
      limits: { dailyUsd: 20, projectUsd: 100, taskUsd: limits?.taskUsd ?? 20 },
      sleep: async () => undefined,
      random: () => 0,
    }),
  };
}

describe("model gateway", () => {
  it("redacts secrets before they reach the provider", async () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    expect(redactSecrets(`token ${secret}`).text).toBe("token [REDACTED]");
    const provider = new MockModelProvider([{ kind: "final", text: "ok" }], "public_cloud");
    const harness = await gateway(provider);
    try {
      await harness.model.complete({
        taskId: "task_model",
        agentId: "agent_main",
        role: "main",
        providerId: "mock",
        modelId: "mock",
        egressClass: "public_cloud",
        messages: [
          {
            messageId: "m1",
            role: "user",
            trustClass: "L0",
            contentText: `please use ${secret}`,
            taintLevel: "none",
            taintSources: [],
          },
        ],
        maxTaintInContext: "none",
        taintSources: [],
        signal: AbortSignal.timeout(5_000),
      });
      expect(provider.seen[0]).toContain("[REDACTED]");
      expect(provider.seen[0]).not.toContain(secret);
    } finally {
      harness.store.close();
      rmSync(harness.dir, { recursive: true, force: true });
    }
  });

  it("blocks tainted context that exceeds the provider ceiling", async () => {
    const provider = new MockModelProvider(
      [{ kind: "final", text: "should not send" }],
      "public_cloud",
    );
    const harness = await gateway(provider);
    try {
      await expect(
        harness.model.complete({
          taskId: "task_model",
          agentId: "agent_main",
          role: "main",
          providerId: "mock",
          modelId: "mock",
          egressClass: "public_cloud",
          messages: [
            {
              messageId: "restricted-file",
              role: "tool",
              trustClass: "L3",
              contentText: "customer record",
              taintLevel: "restricted",
              taintSources: ["pii"],
            },
          ],
          maxTaintInContext: "restricted",
          taintSources: ["pii"],
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toBeInstanceOf(TaintBlockedError);
      expect(provider.seen).toEqual([]);
    } finally {
      harness.store.close();
      rmSync(harness.dir, { recursive: true, force: true });
    }
  });

  it("retries transient provider failures and enforces the task budget", async () => {
    const provider = new MockModelProvider(
      [
        { kind: "transient", status: 503 },
        { kind: "transient", status: 429, retryAfterMs: 5 },
        { kind: "final", text: "recovered", usage: { costUsd: 0.01 } },
      ],
      "local",
    );
    const harness = await gateway(provider, { taskUsd: 0.01 });
    try {
      const first = await harness.model.complete({
        taskId: "task_model",
        agentId: "agent_main",
        role: "main",
        providerId: "mock",
        modelId: "mock",
        egressClass: "local",
        messages: [
          {
            messageId: "m1",
            role: "user",
            trustClass: "L0",
            contentText: "hi",
            taintLevel: "none",
            taintSources: [],
          },
        ],
        maxTaintInContext: "none",
        taintSources: [],
        signal: AbortSignal.timeout(5_000),
      });
      expect(first.message.contentText).toBe("recovered");
      expect(first.usage.retryTokens).toBeGreaterThan(0);
      expect(provider.seen).toHaveLength(3);
      await expect(
        harness.model.complete({
          taskId: "task_model",
          agentId: "agent_main",
          role: "main",
          providerId: "mock",
          modelId: "mock",
          egressClass: "local",
          messages: [
            {
              messageId: "m2",
              role: "user",
              trustClass: "L0",
              contentText: "again",
              taintLevel: "none",
              taintSources: [],
            },
          ],
          maxTaintInContext: "none",
          taintSources: [],
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toBeInstanceOf(BudgetExhaustedError);
    } finally {
      harness.store.close();
      rmSync(harness.dir, { recursive: true, force: true });
    }
  });
});
