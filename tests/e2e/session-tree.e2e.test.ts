import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import { SessionService, SessionTreeService, SessionTreeError } from "@capsa/interactive";

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  const env = { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa") } as NodeJS.ProcessEnv;
  const rt = createRuntime({ workspaceRoot: ws, env, approvalMode: "skip" });
  const sessions = new SessionService(rt.repos);
  const tree = new SessionTreeService(rt.repos, sessions);
  return {
    rt, sessions, tree, ws,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

async function seed(h: ReturnType<typeof harness>, taskId: string, texts: string[]) {
  const st = { dev: 1, ino: 2 };
  await h.rt.repos.tasks.create({ taskId, title: taskId, workspaceRealpath: h.rt.workspaceReal, workspaceDev: st.dev, workspaceIno: st.ino, userGoal: "goal" });
  for (let i = 0; i < texts.length; i++) {
    await h.rt.repos.messages.append({
      messageId: taskId + "_m" + i,
      taskId,
      agentId: "main",
      seq: i,
      role: i % 2 === 0 ? "user" : "assistant",
      trustClass: "L0",
      contentText: texts[i]!,
    });
  }
}

const texts = (h: ReturnType<typeof harness>, id: string) => h.rt.repos.messages.listForAgent(id, "main", true).map((m) => m.content_text);

test("multi-level branches record parent and forkFromSeq, and origin traces the ancestor chain", async () => {
  const h = harness();
  try {
    await seed(h, "root", ["u0", "a1", "u2", "a3"]);
    const b1 = await h.tree.createBranch("root", { branchName: "feature", forkFromSeq: 1 });
    assert.equal(b1.forkFromSeq, 1);
    assert.deepEqual(texts(h, b1.newSessionId), ["u0", "a1"]);
    assert.deepEqual(texts(h, "root"), ["u0", "a1", "u2", "a3"], "parent history untouched");

    const b2 = await h.tree.createBranch(b1.newSessionId, { branchName: "feature-sub" });
    assert.equal(b2.forkFromSeq, 1, "default branch point is the latest active message");
    const b3 = await h.tree.createBranch("root", {});
    assert.match(b3.branchName, /^branch-/);

    const o = h.tree.origin(b2.newSessionId);
    assert.equal(o.session.parentSessionId, b1.newSessionId);
    assert.deepEqual(o.ancestors.map((a) => a.id), [b1.newSessionId, "root"]);
    assert.equal(o.rootId, "root");
    assert.equal(o.depth, 2);
    assert.equal(o.ancestors[0]!.forkFromSeq, 1);

    const view = h.tree.tree(b2.newSessionId, b2.newSessionId);
    assert.equal(view.rootId, "root");
    assert.deepEqual(view.flat.map((e) => [e.id, e.depth]), [
      ["root", 0],
      [b1.newSessionId, 1],
      [b2.newSessionId, 2],
      [b3.newSessionId, 1],
    ]);
    const feature = view.flat.find((e) => e.id === b1.newSessionId)!;
    assert.equal(feature.branchName, "feature");
    assert.equal(feature.parentSessionId, "root");
    assert.equal(feature.forkFromSeq, 1);
    assert.equal(feature.messageCount, 2);
    assert.equal(feature.status, "active");
    assert.equal(view.flat.find((e) => e.isCurrent)?.id, b2.newSessionId);

    await assert.rejects(() => h.tree.createBranch("root", { forkFromSeq: 99 }), (e: unknown) => e instanceof SessionTreeError && e.code === "invalid_fork_point");
    await assert.rejects(() => h.tree.createBranch("missing", {}), (e: unknown) => e instanceof SessionTreeError && e.code === "not_found");
  } finally {
    h.cleanup();
  }
});

test("writes in a child branch never leak into the parent or sibling branches, image refs stay shared and protected", async () => {
  const h = harness();
  try {
    await seed(h, "root", ["u0", "a1"]);
    await h.rt.repos.images.insert({ id: "att_root", taskId: "root", messageId: "root_m0", artifactId: "art_shared", mimeType: "image/png", sizeBytes: 10, sha256: "b".repeat(64), createdAt: 1 });
    const a = await h.tree.createBranch("root", { branchName: "A" });
    const b = await h.tree.createBranch("root", { branchName: "B" });
    assert.equal(h.rt.repos.images.listByTask(a.newSessionId)[0]?.artifact_id, "art_shared");

    await h.rt.repos.messages.append({ messageId: "child_new", taskId: a.newSessionId, agentId: "main", seq: 2, role: "user", trustClass: "L0", contentText: "only in A" });
    await h.sessions.rewind(b.newSessionId, "main", { toSeq: 0 });

    assert.deepEqual(texts(h, "root"), ["u0", "a1"]);
    assert.deepEqual(texts(h, a.newSessionId), ["u0", "a1", "only in A"]);
    assert.deepEqual(texts(h, b.newSessionId), ["u0"]);
    const ids = new Set(h.rt.repos.messages.listForTask(a.newSessionId, false).map((m) => m.message_id));
    for (const m of h.rt.repos.messages.listForTask("root", false)) assert.equal(ids.has(m.message_id), false, "message rows are not shared");

    // Archiving B keeps B's references counted; the shared artifact stays referenced.
    const before = h.rt.repos.images.countArtifactReferences("art_shared");
    assert.ok(before >= 3);
    const archived = await h.tree.archiveBranch(b.newSessionId, { confirm: true });
    assert.equal(archived.ok, true);
    assert.equal(h.rt.repos.images.countArtifactReferences("art_shared"), before, "archiving never drops references");
    assert.equal(h.rt.repos.images.isArtifactReferenced("art_shared"), true);
    assert.equal(h.rt.repos.images.listByTask(a.newSessionId)[0]?.artifact_id, "art_shared");
  } finally {
    h.cleanup();
  }
});

test("archive requires explicit confirmation, keeps history, and restore reactivates the branch", async () => {
  const h = harness();
  try {
    await seed(h, "root", ["u0", "a1", "u2"]);
    const c = await h.tree.createBranch("root", { branchName: "C" });
    const id = c.newSessionId;

    const refused = await h.tree.archiveBranch(id, { currentSessionId: id });
    assert.equal(refused.ok, false);
    assert.equal((refused as { reason: string }).reason, "confirmation_required");
    assert.equal(h.tree.node(id)?.status, "active", "unconfirmed archive changes nothing");
    const refusedFalse = await h.tree.archiveBranch(id, { confirm: false });
    assert.equal(refusedFalse.ok, false);

    const ok = await h.tree.archiveBranch(id, { confirm: true, currentSessionId: "root" });
    assert.equal(ok.ok, true);
    assert.equal(h.tree.node(id)?.status, "archived");
    assert.deepEqual(texts(h, id), ["u0", "a1", "u2"], "archive never deletes history");
    assert.equal(h.rt.repos.messages.listForAgent(id, "main", false).length, 3);

    const sw = await h.tree.switchBranch(id);
    assert.equal(sw.ok, false);
    assert.equal((sw as { reason: string }).reason, "archived_needs_confirmation");
    assert.equal(h.tree.node(id)?.status, "archived");

    const swBusy = await h.tree.switchBranch("root", { busy: true });
    assert.equal((swBusy as { reason: string }).reason, "busy");

    const restoredSwitch = await h.tree.switchBranch(id, { confirmRestore: true });
    assert.equal(restoredSwitch.ok, true);
    assert.equal((restoredSwitch as { restored: boolean }).restored, true);
    assert.equal(h.tree.node(id)?.status, "active");
    assert.deepEqual(texts(h, id), ["u0", "a1", "u2"]);

    await h.tree.archiveBranch(id, { confirm: true });
    const r = await h.tree.restoreBranch(id);
    assert.equal(r.changed, true);
    assert.equal(h.tree.node(id)?.status, "active");
    assert.equal((await h.tree.restoreBranch(id)).changed, false);

    await h.tree.archiveBranch(id, { confirm: true });
    await assert.rejects(() => h.tree.createBranch(id, {}), (e: unknown) => e instanceof SessionTreeError && e.code === "source_archived");
    const view = h.tree.tree("root", "root");
    assert.equal(view.flat.find((e) => e.id === id)?.status, "archived", "archived branches stay visible in the tree");
  } finally {
    h.cleanup();
  }
});

test("legacy sessions without tree rows behave as active roots; /fork lineage can be recorded", async () => {
  const h = harness();
  try {
    await seed(h, "legacy", ["u0"]);
    const n = h.tree.node("legacy")!;
    assert.equal(n.status, "active");
    assert.equal(n.parentSessionId, undefined);
    const f = await h.sessions.fork("legacy");
    await h.tree.recordFork("legacy", f.newTaskId, "fork");
    await h.tree.recordFork("legacy", f.newTaskId, "clone");
    const o = h.tree.origin(f.newTaskId);
    assert.equal(o.session.parentSessionId, "legacy");
    assert.equal(o.session.forkFromSeq, 0);
    assert.equal(o.ancestors[0]!.id, "legacy");
    const sw = await h.tree.switchBranch("legacy");
    assert.equal(sw.ok, true);
  } finally {
    h.cleanup();
  }
});
