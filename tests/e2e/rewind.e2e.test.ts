import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness(): { home: string; ws: string; env: NodeJS.ProcessEnv; runtime: () => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-rewind-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-rewind-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: cfg, NO_COLOR: "1" };
  return {
    home,
    ws,
    env,
    runtime: () => createRuntime({ workspaceRoot: ws, env }),
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

test("TUI /rewind opens a history picker and never drops messages without a choice", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    const send = async (text: string): Promise<void> => {
      session.setInput(text);
      session.typeKey("\r");
      await session.waitForIdle();
    };
    await send("first");
    await send("second");
    const taskId = rt.repos.tasks.list(1)[0]!.task_id;
    const activeBefore = rt.repos.messages.listForAgent(taskId, "main", true).length;

    // A bare /rewind opens the picker: nothing is deactivated yet.
    await send("/rewind");
    assert.match(session.render(), /── Rewind to message/);
    assert.equal(rt.repos.messages.listForAgent(taskId, "main", true).length, activeBefore, "opening the picker changes nothing");

    // Esc closes the picker: still nothing dropped.
    session.typeKey("\x1b");
    await session.waitForIdle();
    assert.equal(rt.repos.messages.listForAgent(taskId, "main", true).length, activeBefore);

    // Pick the first entry (#0): everything after it is deactivated.
    await send("/rewind");
    session.typeKey("\r");
    await session.waitForIdle();
    const activeAfter = rt.repos.messages.listForAgent(taskId, "main", true);
    assert.equal(activeAfter.length, 1, "only the chosen message stays active");
    assert.equal(activeAfter[0]!.seq, 0);
    assert.match(session.render(), /message\(s\) deactivated/);

    // A negative seq is rejected with a usage hint (nothing changes).
    await send("/rewind -1");
    assert.match(session.render(), /usage: \/rewind/);
    assert.equal(rt.repos.messages.listForAgent(taskId, "main", true).length, 1);

    // A seq beyond the latest message is reported as "nothing to rewind"
    // instead of claiming a successful rewind.
    await send("/rewind 999999");
    assert.match(session.render(), /Nothing to rewind/);
    assert.equal(rt.repos.messages.listForAgent(taskId, "main", true).length, 1);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI /rewind offers a workspace rollback after a checkpointed write", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    const send = async (text: string): Promise<void> => {
      session.setInput(text);
      session.typeKey("\r");
      await session.waitForIdle();
    };
    await send('write\nTOOL_CALL write_file {"path":"rw.txt","content":"written"}');
    assert.equal(readFileSync(join(h.ws, "rw.txt"), "utf8"), "written");
    session.setInput("/rewind 0");
    session.typeKey("\r");
    // The confirm overlay asks before touching files (waitForIdle would block on it).
    for (let i = 0; i < 300 && !session.render().includes("Also roll back workspace files"); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.match(session.render(), /Also roll back workspace files/);
    // Choose "Yes" (first entry) and confirm the force prompt if it appears.
    session.typeKey("\r");
    for (let i = 0; i < 300 && !session.render().includes("force restore?"); i += 1) await new Promise((r) => setTimeout(r, 10));
    if (session.render().includes("force restore?")) {
      session.typeKey("\r");
    }
    for (let i = 0; i < 300 && existsSync(join(h.ws, "rw.txt")); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(existsSync(join(h.ws, "rw.txt")), false, "the created file was rolled back");
  } finally {
    rt.close();
    h.cleanup();
  }
});
