import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMainCompaction } from "@capsa/agent-core";
import { dispatchSlash } from "@capsa/interactive";
import { ASSERTION_BADGE, OBSERVATION_BADGE } from "@capsa/shared-types";
import {
  insertArtifact,
  insertLedger,
  insertMessage,
  insertTask,
  listMessages,
  openStateStore,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

describe("context panel and compaction", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("shows trust classes, badges, cache, and taint, then compacts without keeping thinking", async () => {
    const directory = mkdtempSync(join(tmpdir(), "capsa-context-"));
    directories.push(directory);
    const opened = openStateStore(join(directory, "state.sqlite"));
    const now = "2026-12-18T00:00:00.000Z";
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_ctx",
          title: "context",
          workspaceRealpath: directory,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "context",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        insertMessage(db, {
          messageId: "sys",
          taskId: "task_ctx",
          agentId: "agent_main",
          seq: 0,
          role: "system",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          contentText: "system rules",
          inputTokens: 100,
          cachedTokens: 80,
          now,
        });
        insertMessage(db, {
          messageId: "user",
          taskId: "task_ctx",
          agentId: "agent_main",
          seq: 1,
          role: "user",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          contentText: "inspect the pool",
          now,
        });
        insertMessage(db, {
          messageId: "tool",
          taskId: "task_ctx",
          agentId: "agent_main",
          seq: 2,
          role: "tool",
          trustClass: "L3",
          taintLevel: "restricted",
          taintSources: ["pii"],
          contentText: "<thinking>hidden</thinking>\ncustomer record",
          now,
        });
        insertLedger(db, {
          itemId: "fact_obs",
          taskId: "task_ctx",
          trustClass: "F",
          kind: "observation",
          text: "engine: postgres",
          dependsOn: [],
          mergedBy: "runtime",
          now,
        });
        insertLedger(db, {
          itemId: "fact_assert",
          taskId: "task_ctx",
          trustClass: "F",
          kind: "assertion",
          text: "the pool leaks",
          dependsOn: ["fact_obs"],
          mergedBy: "stage_b",
          now,
        });
        insertArtifact(db, {
          artifactId: "art_ctx",
          taskId: "task_ctx",
          kind: "file_snapshot",
          sha256: "b".repeat(64),
          byteSize: 32,
          trustClass: "L3",
          taintLevel: "none",
          taintSources: [],
          origin: "config/db.yaml",
          now,
        });
      });
      const session = {
        taskId: "task_ctx",
        agentId: "agent_main",
        mode: "exec" as const,
        modelId: "claude-sonnet-4-6",
        thinking: "medium" as const,
        contextTaint: "restricted" as const,
        configDir: directory,
      };
      const panel = await dispatchSlash(opened.store, session, "/context");
      expect(panel.text).toContain("L0 user instructions");
      expect(panel.text).toContain("D constraints & decisions");
      expect(panel.text).toContain("L2 task instructions");
      expect(panel.text).toContain("F verified facts");
      expect(panel.text).toContain("L3 untrusted data");
      expect(panel.text).toContain(`${OBSERVATION_BADGE} × 1`);
      expect(panel.text).toContain(`${ASSERTION_BADGE} × 1`);
      expect(panel.text).not.toContain("[ASSERT · VERIFIED]");
      const assertionLine = panel.text.split("\n").find((line) => line.includes("assertion"));
      expect(assertionLine).toContain(ASSERTION_BADGE);
      expect(assertionLine).not.toContain("VERIFIED");
      expect(panel.text).toContain("Prompt cache hit rate: 80.0%");
      expect(panel.text).toContain("prefix stable");
      expect(panel.text).toContain("max taint restricted");
      expect(panel.text).toContain("pii");
      expect(panel.text).toContain("Artifact manifest · 1");
      expect(panel.text).toContain("Next compaction at 70%");

      const compacted = await dispatchSlash(opened.store, session, "/compact focus the pool");
      expect(compacted.text).toContain("Compacted");
      expect(compacted.text).toContain("Taint restricted");
      const messages = await opened.store.immediate((db) =>
        listMessages(db, "task_ctx", "agent_main"),
      );
      const active = messages.filter((message) => message.is_active_branch !== 0);
      expect(active.some((message) => (message.content_text ?? "").includes("<thinking>"))).toBe(
        false,
      );
      expect(active.some((message) => message.message_id === "tool")).toBe(false);
      expect(active.some((message) => message.message_id === "user")).toBe(true);
      const summary = active.find((message) => (message.content_text ?? "").includes("Compacted"));
      expect(summary?.taint_level).toBe("restricted");
      expect(summary?.taint_sources_json).toContain("pii");
      const again = await applyMainCompaction(opened.store, {
        taskId: "task_ctx",
        agentId: "agent_main",
        windowTokens: 160_000,
      });
      expect(again.taintLevel).toBe("restricted");
      const after = await opened.store.immediate((db) =>
        listMessages(db, "task_ctx", "agent_main"),
      );
      const stillActive = after.filter((message) => message.is_active_branch !== 0);
      expect(stillActive.length).toBeLessThanOrEqual(active.length);
    } finally {
      opened.store.close();
    }
  });
});
