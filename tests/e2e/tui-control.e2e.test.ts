import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness(): { home: string; cfg: string; ws: string; runtime: () => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-ctrl-e2e-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ctrl-e2e-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
  return {
    home,
    cfg,
    ws,
    runtime: () => createRuntime({ workspaceRoot: ws, env: { ...process.env, HOME: home, CAPSA_HOME: cfg, NO_COLOR: "1" } }),
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

async function runTurn(session: TuiSession, text: string): Promise<void> {
  await session.handleIntent({ type: "send", text });
  for (let i = 0; i < 600; i++) {
    if (!session.render().includes("Thinking…")) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("TUI: /constraint add, list and revoke are audited end to end", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await runTurn(session, "start a task\n");
    const taskId = (await rt.repos.tasks.listByWorkspace(h.ws, 1))[0]?.task_id;
    assert.ok(taskId, "a task was created by the first turn");

    await session.handleIntent({ type: "send", text: '/constraint add "never delete files"' });
    await session.handleIntent({ type: "send", text: "/constraint list" });
    const listScreen = session.render();
    assert.match(listScreen, /never delete files/);

    const snap = rt.ledger.snapshot(taskId);
    const constraint = snap.constraints.find((c) => c.textContent.includes("never delete files"));
    assert.ok(constraint, "constraint is in the ledger");
    const audit = rt.repos.audit.list(taskId).map((r) => r.event_type);
    assert.ok(audit.includes("constraint.add"), "constraint.add is audited");

    await session.handleIntent({ type: "send", text: `/constraint revoke ${constraint.itemId}` });
    assert.equal(rt.ledger.snapshot(taskId).constraints.some((c) => c.itemId === constraint.itemId), false);
    assert.ok(rt.repos.audit.list(taskId).some((r) => r.event_type === "ledger.revoke"));
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /breaker shows and resets the tripped breaker", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await runTurn(session, "start a task\n");
    const task = (await rt.repos.tasks.listByWorkspace(h.ws, 1))[0]!;
    await rt.slots.tripBreaker(task.task_id, "test");
    await session.handleIntent({ type: "send", text: "/breaker status" });
    assert.match(session.render(), /tripped/);
    await session.handleIntent({ type: "send", text: "/breaker reset" });
    assert.equal(rt.slots.isBreakerTripped(task.task_id), false);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /docs lists and pins a reviewed project doc", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    writeFileSync(join(h.ws, "CAPSA.md"), "# Project rules\nNever touch secrets.\n");
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    await session.handleIntent({ type: "send", text: "/docs" });
    assert.match(session.render(), /unpinned/);
    await session.handleIntent({ type: "send", text: "/docs confirm CAPSA.md" });
    const pins = join(h.cfg, "pins.yaml");
    const text = (await import("node:fs")).readFileSync(pins, "utf8");
    assert.match(text, /CAPSA\.md/);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /export saves the rendered task to a user-provided path", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await runTurn(session, "start a task\n");
    const task = (await rt.repos.tasks.listByWorkspace(h.ws, 1))[0]!;
    const out = join(h.ws, "export.json");
    await session.handleIntent({ type: "send", text: "/export json" });
    for (const ch of out) session.typeKey(ch);
    session.typeKey("\r");
    const start = Date.now();
    while (Date.now() - start < 3000 && !(await import("node:fs")).existsSync(out)) await new Promise((r) => setTimeout(r, 10));
    const parsed = JSON.parse((await import("node:fs")).readFileSync(out, "utf8")) as { task: { task_id: string }; audit: unknown[] };
    assert.equal(parsed.task.task_id, task.task_id);
    assert.ok(parsed.audit.length > 0);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: Alt+Enter while idle runs the message instead of queueing it forever", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    session.setInput("idle follow-up");
    session.typeKey("\x1b\r");
    for (let i = 0; i < 300 && rt.repos.tasks.listByWorkspace(h.ws, 1).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(rt.repos.tasks.listByWorkspace(h.ws, 5).length, 1, "the idle follow-up created a task");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: parallel approval requests are queued instead of overwriting each other", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    const ac = new AbortController();
    const first = session.approvalHandlerForTest({ requestId: "req_a", toolName: "write_file" } as never, ac.signal);
    const second = session.approvalHandlerForTest({ requestId: "req_b", toolName: "run_command" } as never, ac.signal);
    await session.handleIntent({ type: "approval", decision: "allow_once" });
    assert.deepEqual(await first, { requestId: "req_a", decision: "allow_once" });
    await session.handleIntent({ type: "approval", decision: "deny" });
    assert.deepEqual(await second, { requestId: "req_b", decision: "deny" });
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /plan on|off sets the requested mode instead of inverting", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    await session.handleIntent({ type: "send", text: "/plan on" });
    assert.match(session.render(), /\[PLAN\]/);
    await session.handleIntent({ type: "send", text: "/plan on" });
    assert.match(session.render(), /\[PLAN\]/, "repeating /plan on stays in plan");
    await session.handleIntent({ type: "send", text: "/plan off" });
    assert.match(session.render(), /\[EXEC\]/);
    await session.handleIntent({ type: "send", text: "/plan off" });
    assert.match(session.render(), /\[EXEC\]/, "repeating /plan off stays in exec");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /review is an actionable panel, not a static list", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await runTurn(session, "start a task\n");
    await session.handleIntent({ type: "send", text: '/constraint add "keep audit intact"' });
    await session.handleIntent({ type: "send", text: "/review" });
    const screen = session.render();
    assert.match(screen, /\/review/);
    assert.match(screen, /Pending tool calls/);
    assert.match(screen, /Verify audit chain/);
    assert.match(screen, /Workspace diff/);
    assert.match(screen, /keep audit intact/);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI line mode: /audit and /doctor produce real content, not a stub", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const { runTerminalSession } = await import("../../apps/terminal/src/index.ts");
    const lines = ["/audit verify", "/doctor", "/exit"];
    let output = "";
    const input = {
      async *[Symbol.asyncIterator]() {
        for (const line of lines) yield line;
      },
    };
    await runTerminalSession({
      runtime: rt,
      input,
      write: (chunk) => {
        output += chunk;
      },
      columns: 100,
      mode: "line",
    });
    assert.match(output, /policy_sha256/);
    assert.doesNotMatch(output, /Opening runtime diagnostics/);
  } finally {
    rt.close();
    h.cleanup();
  }
});
