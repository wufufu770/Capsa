import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinSnapshot, snapshotManifest, storeRedactedSnapshot } from "@capsa/agent-core";
import { SqliteToolGateway } from "@capsa/gateway";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import type { SandboxBackend, ToolDefinition } from "@capsa/shared-types";
import { assessPin, fileLines, manifestHandle } from "@capsa/shared-types";
import {
  CasStore,
  getArtifact,
  insertLedger,
  insertTask,
  invalidateLedgerItems,
  listLedgerAll,
  listProvenanceEdges,
  openStateStore,
  readCasLineRange,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const fakeSandbox: SandboxBackend = {
  async capabilities() {
    return { level: "strong", badge: "Native Secure", platform: "linux", missing: [] };
  },
  async prepare() {
    return { handleId: "fake", level: "strong", badge: "Native Secure" };
  },
  async execute() {
    return {
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      truncated: false,
      timedOut: false,
    };
  },
  async verifyFullLineQuote() {
    return [];
  },
  async terminate() {},
  async cleanup() {},
};

describe("evidence pins and artifact manifest", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("pins a redacted snapshot, spills large output to a handle, and cascades when the hash changes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "capsa-evidence-"));
    directories.push(directory);
    const opened = openStateStore(join(directory, "state.sqlite"));
    const cas = new CasStore(join(directory, "cas"));
    const now = "2026-12-18T00:00:00.000Z";
    const secret = `sk-ant-${"a".repeat(24)}`;
    const body = `name: primary\n${secret}\nUNIQUE_BODY_SENTENCE_SHOULD_NOT_BE_IN_HANDLE\n`;
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_pin",
          title: "pin",
          workspaceRealpath: directory,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "pin",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
      });
      const stored = await storeRedactedSnapshot(opened.store, cas, {
        taskId: "task_pin",
        path: "config/db.yaml",
        text: body,
        commitRef: "abc123",
        now,
      });
      expect(stored.redactedText).not.toContain(secret);
      expect(stored.redactedText).toContain("UNIQUE_BODY_SENTENCE_SHOULD_NOT_BE_IN_HANDLE");
      expect(stored.redactedLines).toContain(2);
      const pin = pinSnapshot({
        artifactId: stored.artifactId,
        path: "config/db.yaml",
        redactedText: stored.redactedText,
        startLine: 1,
        endLine: 3,
        commitRef: "abc123",
      });
      expect(pin.commitRef).toBe("abc123");
      const fresh = assessPin(pin, {
        lines: fileLines(stored.redactedText),
        redactedLines: [],
      });
      expect(fresh).toBe("fresh");
      expect(assessPin(pin, { lines: fileLines(stored.redactedText), redactedLines: [2] })).toBe(
        "unverifiable",
      );
      const view = snapshotManifest({
        artifactId: stored.artifactId,
        path: "config/db.yaml",
        sha256: stored.sha256,
        byteSize: stored.byteSize,
      });
      expect(view.handle).toBe(manifestHandle(view.entry));
      expect(view.handle).not.toContain("UNIQUE_BODY_SENTENCE_SHOULD_NOT_BE_IN_HANDLE");
      expect(view.handle).toContain("read on demand");
      expect(readCasLineRange(cas, stored.sha256, 3, 3)).toBe(
        "UNIQUE_BODY_SENTENCE_SHOULD_NOT_BE_IN_HANDLE",
      );

      await opened.store.immediate((db) => {
        insertLedger(db, {
          itemId: "fact_pin",
          taskId: "task_pin",
          trustClass: "F",
          kind: "observation",
          text: "name: primary",
          evidencePins: [pin],
          dependsOn: [],
          mergedBy: "runtime",
          now,
        });
        insertLedger(db, {
          itemId: "dec_pin",
          taskId: "task_pin",
          trustClass: "D",
          kind: "decision",
          text: "use the pinned name",
          dependsOn: ["fact_pin"],
          mergedBy: "main",
          now,
        });
      });
      const edges = await opened.store.immediate((db) => listProvenanceEdges(db, "task_pin"));
      expect(
        edges.some(
          (edge) =>
            edge.relation === "verified_by" &&
            edge.src_id === stored.artifactId &&
            edge.dst_id === "fact_pin",
        ),
      ).toBe(true);
      const stale = assessPin(pin, {
        lines: fileLines(
          "name: replica\nvalue: changed\nUNIQUE_BODY_SENTENCE_SHOULD_NOT_BE_IN_HANDLE\n",
        ),
        redactedLines: [],
      });
      expect(stale).toBe("stale");
      await opened.store.immediate((db) => {
        invalidateLedgerItems(db, "task_pin", ["fact_pin"], "needs_reverify", {
          now,
          reason: "range hash changed",
        });
      });
      const rows = await opened.store.immediate((db) => listLedgerAll(db, "task_pin"));
      expect(rows.find((row) => row.item_id === "fact_pin")?.status).toBe("needs_reverify");
      expect(rows.find((row) => row.item_id === "dec_pin")?.status).toBe("needs_reverify");

      const marker = `MARKER_${"z".repeat(9000)}`;
      const policy = builtinPolicy();
      const tools = new Map<string, ToolDefinition>([
        [
          "read_file",
          {
            name: "read_file",
            description: "read",
            jsonSchema: {},
            idempotencyClass: "pure_read",
            requiresWriteLock: false,
            allowedInPlanMode: true,
            allowedInReadonlyBranch: true,
            async execute() {
              return marker;
            },
          },
        ],
      ]);
      const gateway = new SqliteToolGateway({
        store: opened.store,
        cas,
        registry: tools,
        policy,
        policySha256: policySha256(policy),
        sandbox: fakeSandbox,
        sandboxHandle: { handleId: "fake", level: "strong", badge: "Native Secure" },
        workspaceRoot: directory,
        home: directory,
        auditChainPath: join(directory, "chain.log"),
        writeLockHeld: true,
      });
      const outcome = await gateway.invoke({
        taskId: "task_pin",
        agentId: "agent_main",
        callSeq: 0,
        toolName: "read_file",
        args: { path: "config/db.yaml" },
        mode: "exec",
        signal: AbortSignal.timeout(5_000),
      });
      expect(outcome.outputText).toContain("read on demand");
      expect(outcome.outputText).not.toContain("MARKER_");
      const artifact = await opened.store.immediate((db) =>
        getArtifact(db, outcome.resultArtifactId ?? ""),
      );
      expect(artifact?.kind).toBe("tool_output");
      expect(readCasLineRange(cas, artifact?.sha256 ?? "", 1, 1)).toContain("MARKER_");
    } finally {
      opened.store.close();
    }
  });
});
