import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteToolGateway } from "@capsa/gateway";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import { idempotencyKey, type SandboxBackend, type ToolDefinition } from "@capsa/shared-types";
import {
  CasStore,
  getToolCall,
  insertTask,
  insertToolCall,
  openStateStore,
} from "@capsa/state-store";
import { describe, expect, it } from "vitest";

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

describe("pending_exec recovery", () => {
  it("follows the four idempotency classes and does not retry unknown outcomes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-crash-"));
    const opened = openStateStore(join(dir, "state.sqlite"));
    const counts = { read: 0, write: 0, external: 0, shell: 0 };
    const keys: string[] = [];
    const tools = new Map<string, ToolDefinition>([
      tool("read_file", "pure_read", false, async () => {
        counts.read += 1;
        return "data";
      }),
      tool(
        "write_file",
        "locally_idempotent",
        true,
        async () => {
          counts.write += 1;
          return "wrote";
        },
        async (args) => args.achieved === true,
      ),
      tool("remote_put", "externally_idempotent", true, async (ctx) => {
        counts.external += 1;
        keys.push(ctx.idempotencyKey);
        return "remote";
      }),
      tool("run_command", "non_idempotent", true, async () => {
        counts.shell += 1;
        return "ran";
      }),
    ]);
    const policy = builtinPolicy();
    const gateway = new SqliteToolGateway({
      store: opened.store,
      cas: new CasStore(join(dir, "cas")),
      registry: tools,
      policy,
      policySha256: policySha256(policy),
      sandbox: fakeSandbox,
      sandboxHandle: { handleId: "fake", level: "strong", badge: "Native Secure" },
      workspaceRoot: "/work",
      home: "/home/me",
      auditChainPath: join(dir, "chain.log"),
      writeLockHeld: true,
    });
    const taskId = "task_crash";
    const agentId = "agent_main";
    const now = new Date().toISOString();
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId,
          title: "crash",
          workspaceRealpath: "/work",
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "crash",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        insertPending(db, taskId, agentId, 0, "read_file", "pure_read", {}, now);
        insertPending(
          db,
          taskId,
          agentId,
          1,
          "write_file",
          "locally_idempotent",
          { achieved: true },
          now,
        );
        insertPending(
          db,
          taskId,
          agentId,
          2,
          "write_file",
          "locally_idempotent",
          { achieved: false },
          now,
        );
        insertPending(
          db,
          taskId,
          agentId,
          3,
          "remote_put",
          "externally_idempotent",
          { id: "row" },
          now,
        );
        insertPending(
          db,
          taskId,
          agentId,
          4,
          "run_command",
          "non_idempotent",
          { argv: ["echo", "hi"] },
          now,
        );
      });
      const plans = await gateway.recoverPendingExecutions(taskId);
      expect(plans.map((plan) => plan.action)).toEqual([
        "auto_retry",
        "verify_local_post_state",
        "verify_local_post_state",
        "retry_with_remote_idempotency_key",
        "require_human_decision",
      ]);
      expect(plans[4]?.requiresHuman).toBe(true);
      expect(counts).toEqual({ read: 1, write: 1, external: 1, shell: 0 });
      expect(keys).toEqual([idempotencyKey(taskId, agentId, 3)]);
      const unknown = await opened.store.immediate((db) => getToolCall(db, plans[4]?.callId ?? ""));
      expect(unknown?.status).toBe("unknown_outcome");
      await gateway.recoverPendingExecutions(taskId);
      expect(counts.shell).toBe(0);
      await gateway.resolveUnknown(plans[4]?.callId ?? "", "retry");
      expect(counts.shell).toBe(1);
    } finally {
      opened.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function tool(
  name: string,
  idempotencyClass: ToolDefinition["idempotencyClass"],
  requiresWriteLock: boolean,
  execute: ToolDefinition["execute"],
  verifyLocalPostState?: ToolDefinition["verifyLocalPostState"],
): [string, ToolDefinition] {
  return [
    name,
    {
      name,
      description: name,
      jsonSchema: {},
      idempotencyClass,
      requiresWriteLock,
      allowedInPlanMode: idempotencyClass === "pure_read",
      allowedInReadonlyBranch: idempotencyClass === "pure_read",
      ...(verifyLocalPostState === undefined ? {} : { verifyLocalPostState }),
      execute,
    },
  ];
}

function insertPending(
  db: Parameters<typeof insertToolCall>[0],
  taskId: string,
  agentId: string,
  callSeq: number,
  toolName: string,
  idempotencyClass: ToolDefinition["idempotencyClass"],
  args: Record<string, unknown>,
  now: string,
): void {
  insertToolCall(db, {
    taskId,
    agentId,
    callSeq,
    idempotencyKey: idempotencyKey(taskId, agentId, callSeq),
    idempotencyClass,
    toolName,
    argsJson: JSON.stringify(args),
    status: "pending_exec",
    taintLevel: "none",
    now,
  });
}
