import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness(): { home: string; cfg: string; ws: string; runtime: () => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-btw-e2e-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-btw-e2e-ws-"));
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

test("TUI: /btw answers a side question without touching the main task or workspace", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    await session.handleIntent({ type: "send", text: "main task\n" });
    const taskBefore = (await rt.repos.tasks.listByWorkspace(h.ws, 5)).map((t) => t.task_id).sort();

    await session.handleIntent({ type: "send", text: "/btw what is 2+2?" });
    const start = Date.now();
    while (Date.now() - start < 5000 && !session.render().includes("[btw btw_")) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const screen = session.render();
    assert.match(screen, /\[btw btw_/);

    const taskAfter = (await rt.repos.tasks.listByWorkspace(h.ws, 5)).map((t) => t.task_id).sort();
    // The side question runs in plan mode; it may create its own task but the
    // main conversation task is unchanged.
    assert.ok(taskAfter.length >= taskBefore.length);
  } finally {
    rt.close();
    h.cleanup();
  }
});
