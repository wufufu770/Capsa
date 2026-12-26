import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { LocalMockProvider } from "@capsa/agent-core";
import type { ModelCompleteRequest, ModelProvider } from "@capsa/shared-types";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function harness(): { home: string; ws: string; env: NodeJS.ProcessEnv; runtime: () => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-compact-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-compact-ws-"));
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

test("TUI /compact really compacts at the next turn and forwards the focus hint", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const base = new LocalMockProvider();
    const captured: ModelCompleteRequest[] = [];
    const spy: ModelProvider = {
      id: "local_mock",
      egressClass: "local",
      async complete(req) {
        captured.push({ ...req, messages: [...req.messages] });
        return base.complete(req);
      },
    };
    rt.providers.set("local_mock", spy);

    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    const send = async (text: string): Promise<void> => {
      session.setInput(text);
      session.typeKey("\r");
      await session.waitForIdle();
    };

    await send("first turn builds history");
    await send("/compact focus on the database layer");
    const afterCompact = session.render();
    assert.match(afterCompact, /Compacting context \(focus: focus on the database layer\)/);
    assert.match(afterCompact, /start of your next/);

    const before = captured.length;
    await send("second turn");
    const turnRequests = captured.slice(before);
    // The first request of the turn is the compaction call (role "compaction"),
    // followed by the normal agent call.
    assert.equal(turnRequests[0]!.role, "compaction", "compaction runs before the model call");
    assert.match(turnRequests[0]!.systemPrompt, /focus on: focus on the database layer/);
    assert.equal(turnRequests.some((r) => r.role !== "compaction"), true, "the turn still runs afterwards");
    assert.match(session.render(), /Compacted context/);

    // A second plain turn must not compact again (the request is one-shot).
    const again = captured.length;
    await send("third turn");
    assert.equal(captured.slice(again).some((r) => r.role === "compaction"), false, "/compact applies once");
  } finally {
    rt.close();
    h.cleanup();
  }
});
