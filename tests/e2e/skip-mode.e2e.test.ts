import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness(): { home: string; cfg: string; ws: string; runtime: (mode?: "ask" | "plan" | "skip") => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-skip-e2e-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-skip-e2e-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
  return {
    home,
    cfg,
    ws,
    runtime: (mode = "ask") => createRuntime({ workspaceRoot: ws, env: { ...process.env, HOME: home, CAPSA_HOME: cfg, NO_COLOR: "1" }, approvalMode: mode }),
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

test("TUI: skip mode auto-allows ASK tools but still blocks hard policy denies", async () => {
  const h = harness();
  const rt = h.runtime("skip");
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await session.handleIntent({ type: "send", text: 'run\nTOOL_CALL run_command {"command":"echo skip-ok"}' });
    for (let i = 0; i < 300 && session.render().includes("Thinking…"); i++) await new Promise((r) => setTimeout(r, 10));
    const screen = session.render();
    assert.equal(screen.includes("Approval required"), false, "skip mode shows no approval card");
    assert.match(screen, /skip-ok/);

    // A hard deny (writing a denied path) is not bypassed by skip mode.
    await session.handleIntent({ type: "send", text: 'write\nTOOL_CALL write_file {"path":".env","content":"x"}' });
    for (let i = 0; i < 300 && session.render().includes("Thinking…"); i++) await new Promise((r) => setTimeout(r, 10));
    assert.match(session.render(), /denied|✗/);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI: /skip toggles the mode and the status bar shows it", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    assert.equal(session.render().includes("EXEC:SKIP"), false);
    await session.handleIntent({ type: "send", text: "/skip on" });
    assert.equal(rt.approvalMode, "skip");
    assert.match(session.render(), /EXEC:SKIP/);
    await session.handleIntent({ type: "send", text: "/skip off" });
    assert.equal(rt.approvalMode, "ask");
  } finally {
    rt.close();
    h.cleanup();
  }
});
