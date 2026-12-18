import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, runCli } from "@capsa/cli";
import { idempotencyKey } from "@capsa/shared-types";
import { getToolCall, insertTask, insertToolCall, openStateStore } from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const envKeys = [
  "CAPSA_STATE_DIR",
  "CAPSA_CONFIG_DIR",
  "CAPSA_AUDIT_CHAIN",
  "CAPSA_MOCK_SCRIPT",
] as const;
const previous = new Map<string, string | undefined>();

function rememberEnv(): void {
  for (const key of envKeys) previous.set(key, process.env[key]);
}

function restoreEnv(): void {
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function capture(
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  return { code: await runCli(argv, io), stdout: out.join(""), stderr: err.join("") };
}

describe("headless capsa commands", () => {
  afterEach(() => {
    restoreEnv();
  });

  it("runs, reports status, undoes a write, and blocks resume on a non-idempotent outcome", async () => {
    rememberEnv();
    const dir = mkdtempSync(join(tmpdir(), "capsa-cli-"));
    const workspace = join(dir, "workspace");
    const state = join(dir, "state");
    const config = join(dir, "config");
    mkdirSync(workspace);
    mkdirSync(state);
    mkdirSync(config);
    process.env.CAPSA_STATE_DIR = state;
    process.env.CAPSA_CONFIG_DIR = config;
    process.env.CAPSA_AUDIT_CHAIN = join(dir, "audit.log");
    const script = join(dir, "script.json");
    writeFileSync(
      script,
      JSON.stringify([
        { kind: "tool", name: "write_file", arguments: { path: "hello.txt", content: "hi\n" } },
        { kind: "final", text: "wrote hello" },
      ]),
    );
    process.env.CAPSA_MOCK_SCRIPT = script;
    try {
      const run = await capture([
        "run",
        "-p",
        "write hello",
        "--output",
        "jsonl",
        "--workspace",
        workspace,
        "--provider",
        "mock",
      ]);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe("");
      const events = run.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; taskId?: string; status?: string });
      expect(events.some((event) => event.type === "tool" && event.status === "completed")).toBe(
        true,
      );
      expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hi\n");
      const taskId = events.find((event) => event.type === "task")?.taskId ?? "";
      const status = await capture(["status", taskId, "--output", "jsonl"]);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain(taskId);
      writeFileSync(join(workspace, "hello.txt"), "user edit\n");
      const conflict = await capture(["undo", taskId, "--output", "jsonl"]);
      expect(conflict.code).toBe(4);
      expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("user edit\n");
      writeFileSync(join(workspace, "hello.txt"), "hi\n");
      const undone = await capture(["undo", taskId, "--output", "jsonl"]);
      expect(undone.code).toBe(0);
      expect(() => readFileSync(join(workspace, "hello.txt"), "utf8")).toThrow();

      const opened = openStateStore(join(state, "state.sqlite"));
      const pendingTask = "task_pending";
      const now = new Date().toISOString();
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: pendingTask,
          title: "pending",
          workspaceRealpath: workspace,
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "pending",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        insertToolCall(db, {
          callId: "call_pending",
          taskId: pendingTask,
          agentId: "agent_main",
          callSeq: 0,
          idempotencyKey: idempotencyKey(pendingTask, "agent_main", 0),
          idempotencyClass: "non_idempotent",
          toolName: "run_command",
          argsJson: JSON.stringify({ argv: ["echo", "nope"] }),
          status: "pending_exec",
          taintLevel: "none",
          now,
        });
      });
      opened.store.close();
      const blocked = await capture([
        "resume",
        pendingTask,
        "--output",
        "jsonl",
        "--workspace",
        workspace,
      ]);
      expect(blocked.code).toBe(4);
      expect(blocked.stdout).toContain("require_human_decision");
      const resolved = await capture([
        "resume",
        pendingTask,
        "--confirm",
        "call_pending=skip",
        "--output",
        "jsonl",
        "--workspace",
        workspace,
      ]);
      expect(resolved.code).toBe(0);
      const check = openStateStore(join(state, "state.sqlite"));
      const row = await check.store.immediate((db) => getToolCall(db, "call_pending"));
      check.store.close();
      expect(row?.status).toBe("failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
