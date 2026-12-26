import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { ConnectionService } from "@capsa/cli/services";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

const STRONG_KEY = "sk-test-0123456789abcdef0123456789abcdef";

function harness(): { home: string; cfg: string; ws: string; env: NodeJS.ProcessEnv; runtime: () => CliRuntime; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "capsa-connect-e2e-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-connect-e2e-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: cfg, NO_COLOR: "1" };
  return {
    home,
    cfg,
    ws,
    env,
    runtime: () => createRuntime({ workspaceRoot: ws, env }),
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

test("connect service stores a provider key without exposing it in status", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const service = new ConnectionService(rt);
    await service.setProviderKey("test_provider", STRONG_KEY);
    const status = await service.providerStatus();
    const row = status.find((s) => s.provider === "test_provider");
    assert.equal(row?.hasStoredCredential, true);
    assert.equal(JSON.stringify(status).includes(STRONG_KEY), false, "status never contains the key");
    assert.equal(await rt.secretBroker.getSecret("test_provider"), STRONG_KEY);

    await service.setProviderKey("test_provider", "");
    const after = (await service.providerStatus()).find((s) => s.provider === "test_provider");
    assert.equal(after?.hasStoredCredential ?? false, false);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI secret input: pasted keys stay masked and Ctrl+C cancels", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    await session.handleIntent({ type: "send", text: "/connect" });
    await session.handleIntent({ type: "overlay_select" });
    await session.handleIntent({ type: "overlay_select" });

    // A bracketed paste of the key must not emit a paste event (which would put
    // the plaintext key into the transcript and the next prompt context).
    session.typeKey(`\x1b[200~${STRONG_KEY}\x1b[201~`);
    const screen = session.render();
    assert.equal(screen.includes(STRONG_KEY), false, "pasted secret stays masked");
    assert.match(screen, /•/);

    // Ctrl+C cancels the prompt instead of being swallowed.
    session.typeKey("\x03");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rt.secretBroker ? (await rt.secretBroker.getSecret("anthropic")) === null : true, true);
    assert.equal(session.render().includes(STRONG_KEY), false);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("TUI secret input is masked and never reaches the transcript", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    await session.handleIntent({ type: "send", text: "/connect" });
    assert.match(session.render(), /Providers · credentials/);

    // Enter the provider submenu and pick the first provider.
    await session.handleIntent({ type: "overlay_select" });
    const providers = session.render();
    assert.match(providers, /\/connect · providers/);
    await session.handleIntent({ type: "overlay_select" });

    // Type a secret: the screen shows bullets only.
    for (const ch of STRONG_KEY) session.typeKey(ch);
    const masked = session.render();
    assert.match(masked, /API key/);
    assert.equal(masked.includes(STRONG_KEY), false, "secret is masked on screen");
    assert.match(masked, /•/);
    assert.equal(masked.includes(STRONG_KEY.slice(0, 6)), false);

    session.typeKey("\r");
    const start = Date.now();
    let done = "";
    while (Date.now() - start < 3000) {
      done = session.render();
      if (done.includes("stored ")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(done.includes(STRONG_KEY), false, "secret never lands in the transcript");
    assert.match(done, /stored /);
  } finally {
    rt.close();
    h.cleanup();
  }
});
