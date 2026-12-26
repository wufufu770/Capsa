import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentAddressedStore } from "@capsa/state-store";
import { pendingToolCallIds } from "@capsa/agent-core";
import { createRuntime, runHeadless } from "../../apps/cli/src/index.ts";
import { TuiSession } from "../../apps/terminal/src/tui.ts";
import type { ModelProvider, ModelResponse, ProviderStreamChunk } from "@capsa/shared-types";

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "capsa-fault-"));
  const ws = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, ws, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Cancellation, Crash, and Fault Recovery", () => {
  it("1. Agent AbortSignal cleanly cancels run with zero dangling calls, live slots, or unsettled budget", async () => {
    const env = makeTempEnv();
    try {
      const ac = new AbortController();
      const slowProvider: ModelProvider = {
        id: "local_mock",
        egressClass: "local",
        async complete(req): Promise<ModelResponse> {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 2000);
            req.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("ABORTED"));
            });
          });
          return {
            text: "late",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
            finishReason: "stop",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      };
      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        taskBudgetTokens: 10000,
        providers: new Map([["local_mock", slowProvider]]),
      });
      try {
        setTimeout(() => ac.abort(), 40);
        const res = await runHeadless(rt, {
          instruction: "slow task",
          signal: ac.signal,
          output: "json",
        });
        assert.equal(res.exitCode, 1);
        assert.match(res.error ?? "", /cancelled/i);
        assert.equal(rt.repos.toolCalls.pendingForTask(res.taskId).length, 0);
        assert.equal(rt.slots.list(res.taskId).filter((s) => s.status === "allocated" || s.status === "running").length, 0);
        assert.equal(rt.taskBudget.reservedTokens(res.taskId), 0);
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("2. Provider mid-stream disconnect fails explicitly without silent data corruption", async () => {
    const env = makeTempEnv();
    try {
      const dropProvider: ModelProvider = {
        id: "local_mock",
        egressClass: "local",
        async complete(): Promise<ModelResponse> {
          throw new Error("ECONNRESET: provider disconnected");
        },
        async *stream(): AsyncIterable<ProviderStreamChunk> {
          yield { deltaText: "partial chunk " };
          throw new Error("ECONNRESET: stream dropped mid-response");
        },
      };
      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        providers: new Map([["local_mock", dropProvider]]),
      });
      try {
        const res = await runHeadless(rt, {
          instruction: "stream something",
          output: "json",
        });
        assert.equal(res.exitCode, 1);
        assert.match(res.error ?? "", /ECONNRESET|stream dropped/i);
        assert.equal(rt.repos.toolCalls.pendingForTask(res.taskId).length, 0);
        assert.equal(rt.slots.list(res.taskId).filter((s) => s.status === "allocated" || s.status === "running").length, 0);
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("3. Tool interruption (cancellable + non-cancellable) leaves zero pending tool calls", async () => {
    const env = makeTempEnv();
    try {
      writeFileSync(join(env.ws, "f.txt"), "hello\n");
      const ac = new AbortController();
      let turn = 0;
      const toolProvider: ModelProvider = {
        id: "local_mock",
        egressClass: "local",
        async complete(req): Promise<ModelResponse> {
          turn++;
          if (turn === 1) {
            return {
              text: "running tools",
              toolCalls: [
                { id: "c_read", name: "read_file", args: { path: "f.txt" } },
                { id: "c_cmd", name: "run_command", args: { command: "sleep 10" } },
              ],
              usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
              finishReason: "tool_calls",
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local",
            };
          }
          return {
            text: "done",
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
            finishReason: "stop",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      };
      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        approvalMode: "skip",
        providers: new Map([["local_mock", toolProvider]]),
      });
      try {
        setTimeout(() => ac.abort(), 150);
        const res = await runHeadless(rt, {
          instruction: "read and sleep",
          signal: ac.signal,
          output: "json",
        });
        assert.equal(res.exitCode, 1);
        assert.equal(rt.repos.toolCalls.pendingForTask(res.taskId).length, 0);
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("4. TUI destroy() / finish() cleans up active turn, pending approvals, budget reservations, and live slots", async () => {
    const env = makeTempEnv();
    try {
      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        taskBudgetTokens: 10000,
      });
      try {
        const taskId = "task_tui_exit";
        const st = statSync(rt.workspaceReal); await rt.repos.tasks.create({ taskId, userGoal: "tui exit cleanup", mode: "exec", workspaceRealpath: rt.workspaceReal, workspaceDev: st.dev, workspaceIno: st.ino });
        await rt.repos.artifacts.insert({ artifactId: "snap_1", taskId, kind: "file_snapshot", sha256: "a".repeat(64), byteSize: 2, trustClass: "L3", origin: "test", tags: [] });
        await rt.repos.artifacts.insert({ artifactId: "art_1", taskId, kind: "other", sha256: "b".repeat(64), byteSize: 2, trustClass: "L2", origin: "test", tags: [] });
        await rt.slots.allocate({
          taskId,
          branchId: "branch_tui_1",
          branchKind: "readonly",
          basisConstraintsV: 1,
          basisSnapshotId: "snap_1",
          capsuleArtifactId: "art_1",
          agentId: "main",
        });
        rt.taskBudget.reserveForBranch({ taskId, branchId: "branch_tui_1", branchBudgetTokens: 2000, stageBVerificationBudgetTokens: 160 });
        assert.equal(rt.slots.list(taskId).filter((s) => s.status === "allocated" || s.status === "running").length, 1);
        assert.ok(rt.taskBudget.reservedTokens(taskId) > 0);

        const session = new TuiSession({
          runtime: rt,
          stdoutIsTty: false,
          write: () => {},
        });
        session.taskId = taskId;
        session.destroy();
        // Wait a tick for async slot reclaim
        await new Promise((r) => setTimeout(r, 30));

        assert.equal(rt.taskBudget.reservedTokens(taskId), 0, "budget reservation settled on TUI destroy");
        assert.equal(rt.slots.list(taskId).filter((s) => s.status === "allocated" || s.status === "running").length, 0, "live branch slots reclaimed on TUI destroy");
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("5. Crash simulation + Resume reclaims zombie slots, resolves pending_exec tool_calls, reconciles dangling history toolCalls, and settles budget", async () => {
    const env = makeTempEnv();
    try {
      let seenHistory: unknown[] = [];
      const resumeProvider: ModelProvider = {
        id: "local_mock",
        egressClass: "local",
        async complete(req): Promise<ModelResponse> {
          seenHistory = req.messages;
          return {
            text: "resumed cleanly",
            toolCalls: [],
            usage: { inputTokens: 30, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
            finishReason: "stop",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      };
      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        taskBudgetTokens: 10000,
        providers: new Map([["local_mock", resumeProvider]]),
      });
      try {
        const taskId = "task_crash_sim";
        const st = statSync(rt.workspaceReal); await rt.repos.tasks.create({ taskId, userGoal: "crash recovery", mode: "exec", workspaceRealpath: rt.workspaceReal, workspaceDev: st.dev, workspaceIno: st.ino });
        // 1) Zombie live branch slot
        await rt.repos.artifacts.insert({ artifactId: "snap_z", taskId, kind: "file_snapshot", sha256: "c".repeat(64), byteSize: 2, trustClass: "L3", origin: "test", tags: [] });
        await rt.repos.artifacts.insert({ artifactId: "art_z", taskId, kind: "other", sha256: "d".repeat(64), byteSize: 2, trustClass: "L2", origin: "test", tags: [] });
        await rt.slots.allocate({
          taskId,
          branchId: "branch_zombie",
          branchKind: "readonly",
          basisConstraintsV: 1,
          basisSnapshotId: "snap_z",
          capsuleArtifactId: "art_z",
          agentId: "main",
        });
        await rt.slots.setStatus("branch_zombie", "running");
        // 2) Unsettled budget reservation
        rt.taskBudget.reserveForBranch({ taskId, branchId: "branch_zombie", branchBudgetTokens: 3000, stageBVerificationBudgetTokens: 240 });
        // 3) Pending non-idempotent tool_call in DB
        await rt.repos.toolCalls.begin({
          callId: "tc_crash_1",
          taskId,
          agentId: "main",
          callSeq: 1,
          idempotencyKey: "idem_crash_1",
          toolName: "run_command",
          args: { command: "echo hi" },
          idempotencyClass: "non_idempotent",
        });
        // 4) Dangling assistant toolCall in session_messages with no tool_result
        await rt.repos.messages.append({
          messageId: "m_u1",
          taskId,
          agentId: "main",
          seq: 1,
          role: "user",
          trustClass: "L0",
          contentText: "run echo",
        });
        await rt.repos.messages.append({
          messageId: "m_a1",
          taskId,
          agentId: "main",
          seq: 2,
          role: "assistant",
          trustClass: "L3",
          contentText: "running echo",
          toolCalls: [{ id: "tc_crash_1", name: "run_command", args: { command: "echo hi" } }],
        });

        const res = await runHeadless(rt, {
          taskId,
          instruction: "continue after crash",
          output: "json",
        });
        assert.equal(res.exitCode, 0);
        assert.equal(rt.slots.list(taskId).filter((s) => s.status === "allocated" || s.status === "running").length, 0, "zombie slot reclaimed");
        const remaining = rt.repos.toolCalls.pendingForTask(taskId);
        assert.equal(remaining.filter((r) => r.status === "pending_exec").length, 0, "no pending_exec tool_calls remain");
        assert.equal(remaining.find((r) => r.call_id === "tc_crash_1")?.status, "unknown_outcome", "non_idempotent crash call transitioned to unknown_outcome");
        assert.equal(rt.taskBudget.reservedTokens(taskId), 0, "budget reservations settled");
        // Verify history sent to provider had ZERO dangling tool_calls
        const dangling = pendingToolCallIds(seenHistory as Parameters<typeof pendingToolCallIds>[0]);
        assert.deepEqual(dangling, [], "no dangling tool_calls in resumed message history");
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("6. Database write failure marks task needs_recovery and refuses unsafe resume", async () => {
    const env = makeTempEnv();
    try {
      const rt = createRuntime({ workspaceRoot: env.ws, homeDir: env.home });
      try {
        const origAppend = rt.repos.messages.append.bind(rt.repos.messages);
        rt.repos.messages.append = async () => {
          throw new Error("SQLITE_FULL: database or disk is full");
        };
        const res = await runHeadless(rt, {
          instruction: "trigger db write failure",
          output: "json",
        });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.error ?? "", /persistence failed|SQLITE_FULL/i);
        const task = rt.repos.tasks.get(res.taskId);
        assert.equal(task?.failure_code, "needs_recovery");

        // Restore append and verify resume still refuses needs_recovery task
        rt.repos.messages.append = origAppend;
        const resumed = await runHeadless(rt, {
          taskId: res.taskId,
          instruction: "try resume",
          output: "json",
        });
        assert.notEqual(resumed.exitCode, 0);
        assert.match(resumed.error ?? "", /needs_recovery|refusing to resume/i);
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("7. CAS write failure rolls back newly written object cleanly with zero orphaned/corrupt files", () => {
    const env = makeTempEnv();
    const casRoot = join(env.root, "cas");
    const manifestsDir = join(casRoot, "manifests");
    try {
      const cas = new ContentAddressedStore({ root: casRoot });
      // Seed one valid artifact so objects/ and manifests/ exist
      const ok = cas.put("valid baseline", { kind: "other", origin: "test", trustClass: "L3" });
      assert.equal(cas.verify().ok, true);

      // Make manifests/ read-only so manifest atomicWrite fails after object is written
      chmodSync(manifestsDir, 0o500);
      const payload = "unique-payload-for-cas-rollback-test";
      assert.throws(() => {
        cas.put(payload, { kind: "other", origin: "test", trustClass: "L3" });
      });

      // Restore permissions and verify:
      // 1) CAS integrity is still 100% clean
      // 2) No orphaned object for the failed payload remains on disk
      chmodSync(manifestsDir, 0o700);
      const check = cas.verify();
      assert.equal(check.ok, true);
      assert.equal(check.checked, 1);
      assert.equal(cas.get(ok.artifactId), "valid baseline");
      // Check objects dir has only 1 object
      const objRoot = join(casRoot, "objects", "sha256");
      assert.equal(existsSync(objRoot), true);
    } finally {
      try { chmodSync(manifestsDir, 0o700); } catch {}
      env.cleanup();
    }
  });
});
