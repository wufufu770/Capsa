import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import type { ModelProvider } from "@capsa/shared-types";
import { SessionService, SessionTreeService } from "@capsa/interactive";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ESC = "\x1b";

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  return {
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa"), NO_COLOR: "1" } as NodeJS.ProcessEnv,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const usage = { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };
function provider(): ModelProvider {
  return {
    id: "local_mock",
    egressClass: "local",
    complete: async () => ({ text: "ok reply", toolCalls: [], usage, finishReason: "stop", providerId: "local_mock", modelId: "capsa-local-default", egressClass: "local" }),
  } as unknown as ModelProvider;
}

async function waitUntil(pred: () => boolean, ms = 4000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function runTurn(session: TuiSession, text: string) {
  session.setInput(text);
  await key(session, "\r");
  await waitUntil(() => !session.busy);
}

async function slash(session: TuiSession, line: string) {
  await session.handleSlash(line);
}

/** Key intents are dispatched asynchronously by the engine; let them settle. */
async function key(session: TuiSession, data: string) {
  session.typeKey(data);
  await new Promise((r) => setTimeout(r, 30));
}

for (const noColor of [true, false]) {
  test("/tree panel shows hierarchy, current marker, origin and status; arrows + Enter switch branches (noColor=" + noColor + ")", async () => {
    const h = harness();
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider()]]) });
    try {
      const session = new TuiSession({ runtime: rt, columns: 160, rows: 40, noColor, stdoutIsTty: false });
      await runTurn(session, "first instruction");
      const root = session.taskId!;
      assert.ok(root);
      await slash(session, "/tree new feature");
      await slash(session, "/tree new other");
      const tree = new SessionTreeService(rt.repos, new SessionService(rt.repos));
      const kids = tree.tree(root).flat.filter((e) => e.parentSessionId === root);
      assert.equal(kids.length, 2);
      const feature = kids.find((k) => k.branchName === "feature")!;
      const other = kids.find((k) => k.branchName === "other")!;

      await slash(session, "/tree");
      assert.equal(session.overlay?.kind, "tree");
      let screen = session.render();
      assert.match(screen, /\/tree · session branches/);
      assert.match(screen, /\* current/);
      assert.match(screen, /feature/);
      assert.match(screen, new RegExp("from " + root + "@\\d+"));
      assert.match(screen, /active/);
      assert.match(screen, /└─ /);
      if (noColor) assert.ok(!screen.includes("\x1b["), "NO_COLOR output has no ANSI escapes");

      // Root is index 0 and current; Down selects the first child.
      await key(session, DOWN);
      screen = session.render();
      const selectedLine = screen.split("\n").find((l) => l.includes("▸"))!;
      assert.ok(selectedLine.includes(feature.id), "down arrow moves selection to feature:\n" + screen);
      await key(session, DOWN);
      await key(session, UP);
      await key(session, "\r");
      assert.equal(session.overlay, undefined, "Enter closes the panel after switching");
      assert.equal(session.taskId, feature.id);

      // Write in the child, then go back to the root: histories stay separate.
      await runTurn(session, "child only message");
      const childTexts = rt.repos.messages.listForAgent(feature.id, "main", true).map((m) => m.content_text);
      assert.ok(childTexts.includes("child only message"));
      const rootTexts = rt.repos.messages.listForAgent(root, "main", true).map((m) => m.content_text);
      assert.ok(!rootTexts.includes("child only message"));
      const otherTexts = rt.repos.messages.listForAgent(other.id, "main", true).map((m) => m.content_text);
      assert.ok(!otherTexts.includes("child only message"));

      await slash(session, "/tree");
      screen = session.render();
      const currentLine = screen.split("\n").find((l) => l.includes("* current"))!;
      assert.ok(currentLine.includes(feature.id));
      await key(session, ESC);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(session.overlay, undefined, "Esc closes the /tree panel");
      assert.equal(session.taskId, feature.id, "Esc does not change branch");
    } finally {
      h.cleanup();
    }
  });
}

test("archiving from the /tree panel needs an explicit y confirmation; n / other keys never archive", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider()]]) });
  try {
    const session = new TuiSession({ runtime: rt, columns: 160, rows: 40, noColor: true, stdoutIsTty: false });
    await runTurn(session, "start");
    const root = session.taskId!;
    await slash(session, "/tree new doomed");
    const tree = session.sessionTree;
    const child = tree.tree(root).flat.find((e) => e.branchName === "doomed")!;
    const before = rt.repos.messages.listForAgent(child.id, "main", false).length;

    await slash(session, "/tree");
    await key(session, DOWN);
    await key(session, "a");
    let screen = session.render();
    assert.match(screen, /\[confirm y\/N\]/);
    assert.equal(tree.node(child.id)?.status, "active", "pressing a alone does not archive");
    await key(session, "n");
    assert.equal(tree.node(child.id)?.status, "active");
    assert.match(session.render(), /cancelled; nothing was changed/);

    await key(session, "a");
    await key(session, "x");
    assert.equal(tree.node(child.id)?.status, "active", "any key other than y cancels");

    await key(session, "a");
    await key(session, ESC);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(session.overlay?.kind, "tree", "Esc cancels the confirmation but keeps the panel");
    assert.equal(tree.node(child.id)?.status, "active");

    await key(session, "a");
    await key(session, "y");
    assert.equal(tree.node(child.id)?.status, "archived");
    screen = session.render();
    assert.match(screen, /archived/);
    assert.equal(rt.repos.messages.listForAgent(child.id, "main", false).length, before, "archive keeps history");

    // Enter on an archived branch asks to restore; declining keeps it archived.
    await key(session, "\r");
    assert.match(session.render(), /Restore archived branch .*\[confirm y\/N\]/);
    assert.equal(session.taskId, root);
    await key(session, "n");
    assert.equal(tree.node(child.id)?.status, "archived");
    assert.equal(session.taskId, root);

    await key(session, "r");
    await key(session, "y");
    assert.equal(tree.node(child.id)?.status, "active");

    // Archive the current branch: confirmation text says it is current.
    await slash(session, "/tree");
    assert.equal(session.overlay?.kind, "tree");
    await key(session, "a");
    assert.match(session.render(), /CURRENT branch/);
    await key(session, "n");
    assert.equal(tree.node(root)?.status, "active");
  } finally {
    h.cleanup();
  }
});

test("/tree subcommands create, refuse unconfirmed archive, restore and show origin; /fork records lineage", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip", providers: new Map([["local_mock", provider()]]) });
  try {
    const session = new TuiSession({ runtime: rt, columns: 160, rows: 40, noColor: true, stdoutIsTty: false });
    await runTurn(session, "one");
    await runTurn(session, "two");
    const root = session.taskId!;
    await slash(session, "/tree new early 1");
    const tree = session.sessionTree;
    const early = tree.tree(root).flat.find((e) => e.branchName === "early")!;
    assert.equal(early.forkFromSeq, 1);
    assert.equal(rt.repos.messages.listForAgent(early.id, "main", true).length, 2);
    assert.equal(session.taskId, root, "/tree new does not switch implicitly");

    await slash(session, "/tree archive " + early.id);
    assert.equal(tree.node(early.id)?.status, "active", "archive without confirm is refused");
    await slash(session, "/tree archive " + early.id + " confirm");
    assert.equal(tree.node(early.id)?.status, "archived");
    await slash(session, "/tree restore " + early.id);
    assert.equal(tree.node(early.id)?.status, "active");
    await slash(session, "/tree origin " + early.id);
    const transcript = session.render();
    assert.match(transcript, new RegExp("origin of " + early.id + ": from " + root + "@1"));

    await slash(session, "/fork");
    const forked = session.taskId!;
    assert.notEqual(forked, root);
    assert.equal(tree.node(forked)?.parentSessionId, root);
    await slash(session, "/tree");
    assert.match(session.render(), new RegExp("from " + root + "@"));
    await key(session, "o");
    assert.match(session.render(), new RegExp("origin of " + forked));
  } finally {
    h.cleanup();
  }
});
