import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockModelProvider, SqliteModelGateway } from "@capsa/gateway";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import { compactContext, TaintBlockedError } from "@capsa/shared-types";
import { insertTask, listProvenanceEdges, openStateStore } from "@capsa/state-store";
import { describe, expect, it } from "vitest";

describe("taint survives compaction", () => {
  it("blocks a higher-risk provider after summarization", async () => {
    const compacted = compactContext({
      windowTokens: 160_000,
      items: [
        {
          id: "l0",
          group: "l0",
          text: "Inspect the local notes.",
          trustClass: "L0",
          kind: "instruction",
          taintLevel: "none",
          taintSources: [],
        },
      ],
      turns: [
        {
          id: "restricted-file",
          content: "<thinking>secret</thinking>\ncustomer record",
          finalized: true,
          trustClass: "L3",
          taintLevel: "restricted",
          taintSources: ["pii"],
        },
      ],
    });
    expect(compacted.summaryText).not.toContain("customer record");
    expect(compacted.summaryText).not.toContain("<thinking>");
    expect(compacted.taintLevel).toBe("restricted");
    expect(compacted.taintSources).toEqual(expect.arrayContaining(["pii", "restricted-file"]));

    const directory = mkdtempSync(join(tmpdir(), "capsa-taint-"));
    const opened = openStateStore(join(directory, "state.sqlite"));
    const policy = builtinPolicy();
    await opened.store.immediate((db) => {
      insertTask(db, {
        taskId: "task_taint",
        title: "taint",
        workspaceRealpath: directory,
        workspaceDev: 1,
        workspaceIno: 1,
        userGoal: "taint",
        mode: "exec",
        securityBadge: "Native Secure",
        now: new Date().toISOString(),
      });
    });
    const summary = {
      messageId: "summary",
      role: "assistant" as const,
      trustClass: "L3" as const,
      contentText: compacted.summaryText,
      taintLevel: compacted.taintLevel,
      taintSources: compacted.taintSources,
    };
    const localProvider = new MockModelProvider([{ kind: "final", text: "local ok" }], "local");
    const cloudProvider = new MockModelProvider(
      [{ kind: "final", text: "should not send" }],
      "public_cloud",
    );
    const enterpriseProvider = new MockModelProvider(
      [{ kind: "final", text: "should not send" }],
      "private_enterprise",
    );
    const options = {
      store: opened.store,
      policySha256: policySha256(policy),
      auditChainPath: join(directory, "chain.log"),
      limits: { dailyUsd: 20, projectUsd: 100, taskUsd: 20 },
      sleep: async () => undefined,
      random: () => 0,
    };
    try {
      const local = new SqliteModelGateway({ ...options, provider: localProvider });
      const response = await local.complete({
        taskId: "task_taint",
        agentId: "agent_main",
        role: "compaction",
        providerId: "mock",
        modelId: "mock",
        egressClass: "local",
        messages: [summary],
        maxTaintInContext: compacted.taintLevel,
        taintSources: compacted.taintSources,
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.message.taintLevel).toBe("restricted");
      const edges = await opened.store.immediate((db) => listProvenanceEdges(db, "task_taint"));
      expect(
        edges.some((edge) => edge.relation === "derived_from" && edge.src_id === "summary"),
      ).toBe(true);
      expect(edges.some((edge) => edge.propagated_taint === "restricted")).toBe(true);

      const cloud = new SqliteModelGateway({ ...options, provider: cloudProvider });
      await expect(
        cloud.complete({
          taskId: "task_taint",
          agentId: "agent_main",
          role: "main",
          providerId: "mock",
          modelId: "mock",
          egressClass: "public_cloud",
          messages: [summary, response.message],
          maxTaintInContext: "restricted",
          taintSources: compacted.taintSources,
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toBeInstanceOf(TaintBlockedError);
      expect(cloudProvider.seen).toEqual([]);

      const enterprise = new SqliteModelGateway({ ...options, provider: enterpriseProvider });
      await expect(
        enterprise.complete({
          taskId: "task_taint",
          agentId: "agent_main",
          role: "main",
          providerId: "mock",
          modelId: "mock",
          egressClass: "private_enterprise",
          messages: [response.message],
          maxTaintInContext: response.message.taintLevel,
          taintSources: response.message.taintSources,
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toBeInstanceOf(TaintBlockedError);
      expect(enterpriseProvider.seen).toEqual([]);
    } finally {
      opened.store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
