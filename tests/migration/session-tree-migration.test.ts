import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { cpSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, StateStore, defaultMigrationsDir, createRepositories } from "@capsa/state-store";

function tempDir(prefix = "capsa-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function migrationsUpTo(dir: string, version: number): string {
  const out = join(dir, "mig-v" + version);
  cpSync(defaultMigrationsDir(), out, { recursive: true });
  for (const entry of readdirSync(out)) {
    if (Number.parseInt(entry.slice(0, 4), 10) > version) rmSync(join(out, entry));
  }
  return out;
}

test("a v7 database with legacy sessions and image attachments upgrades to v8 keeping every row", async () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, "state.db");
    const v7 = StateStore.open({ dbPath, migrationsDir: migrationsUpTo(dir, 7) });
    try {
      assert.equal(v7.schemaVersion(), 7);
      await v7.write((db) => {
        db.prepare("INSERT INTO tasks (task_id,title,workspace_realpath,workspace_dev,workspace_ino,created_at,updated_at) VALUES ('task_legacy','legacy',?,?,?,?,?)")
          .run(dir, 1, 2, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
        db.prepare("INSERT INTO tasks (task_id,title,workspace_realpath,workspace_dev,workspace_ino,created_at,updated_at) VALUES ('task_legacy_fork','legacy (fork)',?,?,?,?,?)")
          .run(dir, 1, 2, "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z");
        db.prepare(
          "INSERT INTO session_messages (message_id,task_id,agent_id,seq,role,trust_class,content_text,content_parts_json,is_active_branch,created_at) VALUES ('m1','task_legacy','main',0,'user','L0','look at this','[{\"type\":\"image\",\"artifactId\":\"art_img\"}]',1,'2026-01-01T00:00:00Z')",
        ).run();
        db.prepare(
          "INSERT INTO session_messages (message_id,task_id,agent_id,seq,role,trust_class,content_text,is_active_branch,created_at) VALUES ('m2','task_legacy','main',1,'assistant','L0','rewound away',0,'2026-01-01T00:00:01Z')",
        ).run();
        db.prepare(
          "INSERT INTO image_attachments (attachment_id,task_id,message_id,artifact_id,mime_type,size_bytes,sha256,created_at) VALUES ('att1','task_legacy','m1','art_img','image/png',10,?,1)",
        ).run("a".repeat(64));
      });
    } finally {
      await v7.close();
    }

    assert.equal(SCHEMA_VERSION, 8);
    const v8 = StateStore.open({ dbPath });
    try {
      assert.equal(v8.schemaVersion(), 8);
      const report = v8.integrityCheck();
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.equal(report.foreignKeyViolations, 0);
      const repos = createRepositories(v8);
      assert.equal(repos.tasks.get("task_legacy")?.title, "legacy");
      assert.equal(repos.tasks.get("task_legacy_fork")?.title, "legacy (fork)");
      const all = repos.messages.listForAgent("task_legacy", "main", false);
      assert.equal(all.length, 2, "active and rewound messages are both preserved");
      assert.equal(repos.messages.listForAgent("task_legacy", "main", true).length, 1);
      assert.equal(all[0]!.content_parts_json, '[{"type":"image","artifactId":"art_img"}]');
      assert.equal(repos.images.listByTask("task_legacy").length, 1);
      // Legacy sessions have no session_tree row: they are implicit roots.
      assert.equal(repos.sessionTree.get("task_legacy"), undefined);
      assert.equal(repos.sessionTree.listAll().length, 0);

      await repos.sessionTree.insertIfMissing({ sessionId: "task_legacy_fork", parentSessionId: "task_legacy", forkFromSeq: 0, branchName: "b1", createdAt: 5 });
      await repos.sessionTree.insertIfMissing({ sessionId: "task_legacy_fork", parentSessionId: null, createdAt: 9 });
      const node = repos.sessionTree.get("task_legacy_fork");
      assert.equal(node?.parent_session_id, "task_legacy");
      assert.equal(node?.fork_from_seq, 0);
      assert.equal(node?.branch_name, "b1");
      assert.equal(node?.status, "active");
      assert.equal(repos.sessionTree.children("task_legacy").length, 1);
      await repos.sessionTree.setStatus("task_legacy_fork", "archived", 10);
      assert.equal(repos.sessionTree.get("task_legacy_fork")?.status, "archived");
      assert.throws(() =>
        v8.db.prepare("INSERT INTO session_tree (session_id,status,created_at) VALUES ('task_legacy','deleted',1)").run(),
      /CHECK/);
    } finally {
      await v8.close();
    }

    // Reopening does not re-run or alter anything.
    const again = StateStore.open({ dbPath });
    try {
      assert.equal(again.schemaVersion(), 8);
      assert.equal(createRepositories(again).sessionTree.get("task_legacy_fork")?.status, "archived");
    } finally {
      await again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 0008 SQL is idempotent when executed repeatedly", () => {
  const dir = tempDir();
  try {
    const db = new DatabaseSync(join(dir, "raw.db"));
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      for (const f of readdirSync(defaultMigrationsDir()).sort()) {
        db.exec(readFileSync(join(defaultMigrationsDir(), f), "utf8"));
      }
      const sql = readFileSync(join(defaultMigrationsDir(), "0008_session_tree.sql"), "utf8");
      db.exec("INSERT INTO tasks (task_id,workspace_realpath,workspace_dev,workspace_ino,created_at,updated_at) VALUES ('t1','/w',1,2,'x','x')");
      db.exec("INSERT INTO session_tree (session_id,created_at) VALUES ('t1',1)");
      db.exec(sql);
      db.exec(sql);
      const row = db.prepare("SELECT status FROM session_tree WHERE session_id='t1'").get() as { status: string };
      assert.equal(row.status, "active");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
