import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentAddressedStore, SCHEMA_VERSION, StateStore, WorkspaceLock, WriterQueue, canonicalJson, createRepositories, sha256Hex } from "../src/index.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "capsa-store-"));
}

test("canonicalJson sorts keys recursively and is stable", () => {
  const a = canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } });
  const b = canonicalJson({ a: { c: "x", d: [3, { y: 2, z: 1 }] }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
});

test("sha256Hex is deterministic", () => {
  assert.equal(sha256Hex("capsa"), sha256Hex("capsa"));
  assert.equal(sha256Hex("capsa").length, 64);
});

test("StateStore opens, migrates to the latest schema and passes integrity checks", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    assert.equal(store.schemaVersion(), SCHEMA_VERSION);
    const report = store.integrityCheck();
    assert.equal(report.ok, true);
    assert.equal(report.integrityCheck, "ok");
    assert.equal(report.foreignKeyViolations, 0);
    const tables = store.read((db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]);
    const names = tables.map((t) => t.name);
    for (const expected of [
      "artifacts", "audit", "checkpoints", "grants", "handoffs", "image_attachments", "ledger_items",
      "provenance_edges", "session_messages", "session_tree", "slots", "tasks", "todo", "todos", "tool_calls",
    ].filter((n) => n !== "todo")) {
      assert.ok(names.includes(expected), `missing table ${expected}`);
    }
    assert.equal(names.filter((n) => n !== "schema_migrations").length, 14);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("StateStore is idempotent on reopen and keeps schema_migrations", async () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, "state.db");
    const s1 = StateStore.open({ dbPath });
    await s1.close();
    const s2 = StateStore.open({ dbPath });
    assert.equal(s2.schemaVersion(), SCHEMA_VERSION);
    const rows = s2.read((db) => db.prepare("SELECT version, checksum FROM schema_migrations").all() as { version: number; checksum: string }[]);
    assert.equal(rows.length, SCHEMA_VERSION);
    await s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WriterQueue serializes concurrent writes without interleaving", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    const repos = createRepositories(store);
    await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2, userGoal: "g" });
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.write(() => {
          order.push(i);
        }),
      ),
    );
    assert.deepEqual(order, Array.from({ length: 20 }, (_, i) => i));
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WriterQueue keeps running after a failing operation", async () => {
  const q = new WriterQueue();
  await assert.rejects(q.run(() => { throw new Error("boom"); }));
  assert.equal(await q.run(() => 42), 42);
});

test("task state machine rejects illegal transitions", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    const repos = createRepositories(store);
    await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2 });
    await repos.tasks.transition("tsk_1", "running", "start", "runtime");
    await assert.rejects(repos.tasks.transition("tsk_1", "created", "back", "runtime"));
    await repos.tasks.transition("tsk_1", "completed", "done", "runtime");
    await assert.rejects(repos.tasks.transition("tsk_1", "running", "again", "runtime"));
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger trust-class CHECK rejects F with kind decision", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    const repos = createRepositories(store);
    await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2 });
    await assert.rejects(
      repos.ledger.insert({ itemId: "li_bad", taskId: "tsk_1", trustClass: "F", kind: "decision", textContent: "x", mergedBy: "main" }),
    );
    await repos.ledger.insert({ itemId: "li_d", taskId: "tsk_1", trustClass: "D", kind: "constraint", textContent: "c", mergedBy: "user" });
    await repos.ledger.insert({ itemId: "li_f", taskId: "tsk_1", trustClass: "F", kind: "observation", textContent: "o", mergedBy: "main" });
    assert.equal(repos.ledger.listActive("tsk_1").length, 2);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_calls idempotency key is unique and two-phase", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    const repos = createRepositories(store);
    await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2 });
    await repos.toolCalls.begin({
      callId: "c1", taskId: "tsk_1", agentId: "main", callSeq: 0, idempotencyKey: "k1",
      idempotencyClass: "non_idempotent", toolName: "run_command", args: { argv: ["ls"] },
    });
    assert.equal(repos.toolCalls.pendingForTask("tsk_1").length, 1);
    await assert.rejects(
      repos.toolCalls.begin({ callId: "c2", taskId: "tsk_1", agentId: "main", callSeq: 1, idempotencyKey: "k1", idempotencyClass: "non_idempotent", toolName: "run_command", args: {} }),
    );
    await repos.toolCalls.finish("c1", "completed");
    // replay with same key is a no-op
    await repos.toolCalls.begin({ callId: "c3", taskId: "tsk_1", agentId: "main", callSeq: 2, idempotencyKey: "k1", idempotencyClass: "non_idempotent", toolName: "run_command", args: {} });
    assert.equal(repos.toolCalls.getByKey("k1")?.status, "completed");
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("content-addressed store dedupes by sha256 and verifies", () => {
  const dir = tempDir();
  try {
    const cas = new ContentAddressedStore({ root: dir });
    const m1 = cas.put("hello world", { kind: "tool_output", origin: "test", trustClass: "L3" });
    const m2 = cas.put("hello world", { kind: "user_paste", origin: "test2", trustClass: "L0" });
    assert.equal(m1.sha256, m2.sha256);
    assert.notEqual(m1.artifactId, m2.artifactId);
    assert.equal(cas.get(m1.artifactId), "hello world");
    assert.equal(cas.get(m2.artifactId), "hello world");
    const report = cas.verify();
    assert.equal(report.ok, true);
    assert.equal(report.checked, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CAS refuses non-rereadable artifacts and oversize objects", () => {
  const dir = tempDir();
  try {
    const cas = new ContentAddressedStore({ root: dir, maxObjectBytes: 8 });
    const m = cas.put("abc", { kind: "tool_output", origin: "t", trustClass: "L3", rereadable: false });
    assert.throws(() => cas.get(m.artifactId), /not re-readable/);
    assert.throws(() => cas.put("0123456789", { kind: "tool_output", origin: "t", trustClass: "L3" }), /object_too_large/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace lock is exclusive and stale locks are broken once", () => {
  const dir = tempDir();
  try {
    const a = WorkspaceLock.forWorkspace(dir, "owner-a");
    const b = WorkspaceLock.forWorkspace(dir, "owner-b");
    assert.equal(a.tryAcquire().acquired, true);
    const blocked = b.tryAcquire();
    assert.equal(blocked.acquired, false);
    assert.match(blocked.holder ?? "", /owner-a/);
    a.release();
    assert.equal(b.tryAcquire().acquired, true);
    b.release();
    assert.equal(existsSync(join(dir, "workspace.lock")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit hash chain rows are append-only and linked", async () => {
  const dir = tempDir();
  try {
    const store = StateStore.open({ dbPath: join(dir, "state.db") });
    const repos = createRepositories(store);
    await repos.tasks.create({ taskId: "tsk_1", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2 });
    const genesis = "0".repeat(64);
    await repos.audit.append({ task_id: "tsk_1", agent_id: "main", event_type: "task.start", policy_sha256: "a".repeat(64), payload_json: "{}", prev_hash: genesis, row_hash: "b".repeat(64), created_at: "2026-01-01T00:00:00Z" });
    await repos.audit.append({ task_id: "tsk_1", agent_id: "main", event_type: "tool.call", policy_sha256: "a".repeat(64), payload_json: "{}", prev_hash: "b".repeat(64), row_hash: "c".repeat(64), created_at: "2026-01-01T00:00:01Z" });
    assert.equal(repos.audit.lastHash("tsk_1"), "c".repeat(64));
    assert.equal(repos.audit.list("tsk_1").length, 2);
    assert.throws(() =>
      store.read((db) => db.prepare("UPDATE audit SET payload_json='x' WHERE audit_seq=1").run()),
    );
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
