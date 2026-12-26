import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, StateStore, defaultMigrationsDir, createRepositories } from "@capsa/state-store";

function tempDir(prefix = "capsa-mig-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("migration: a legacy user_version=0 database upgrades forward cleanly and stays queryable", async () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, "state.db");
    // Historical fixture: empty v0 DB with a legacy app table already present.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE legacy_meta (k TEXT PRIMARY KEY, v TEXT); INSERT INTO legacy_meta VALUES ('origin','v0');");
    legacy.exec("PRAGMA user_version = 0;");
    legacy.close();

    const store = StateStore.open({ dbPath });
    try {
      assert.equal(store.schemaVersion(), SCHEMA_VERSION);
      const report = store.integrityCheck();
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.equal(report.foreignKeyViolations, 0);
      const tables = store.read((db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]);
      const names = tables.map((t) => t.name);
      for (const required of ["tasks", "artifacts", "session_messages", "tool_calls", "audit", "grants", "checkpoints", "slots", "ledger_items", "handoffs", "provenance_edges", "todos"]) {
        assert.ok(names.includes(required), `expected table ${required}`);
      }
      // Legacy data preserved by the forward migration.
      const legacyRow = store.read((db) => db.prepare("SELECT v FROM legacy_meta WHERE k='origin'").get() as { v: string });
      assert.equal(legacyRow.v, "v0");
      // schema_migrations recorded checksummed row.
      const applied = store.read((db) => db.prepare("SELECT version, checksum FROM schema_migrations").all() as { version: number; checksum: string }[]);
      assert.equal(applied.length, SCHEMA_VERSION);
      assert.deepEqual(applied.map((a) => a.version), Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
      assert.match(applied[0]!.checksum, /^[0-9a-f]{64}$/);
      // Repositories work against the migrated schema.
      const repos = createRepositories(store);
      await repos.tasks.create({ taskId: "task_mig", workspaceRealpath: dir, workspaceDev: 1, workspaceIno: 2, userGoal: "migration smoke" });
      assert.equal(repos.tasks.get("task_mig")?.user_goal, "migration smoke");
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration: checksum mismatch refuses to open a database migrated with different SQL", async () => {
  const dir = tempDir();
  try {
    const migrationsA = join(dir, "mig-a");
    const migrationsB = join(dir, "mig-b");
    cpSync(defaultMigrationsDir(), migrationsA, { recursive: true });
    cpSync(defaultMigrationsDir(), migrationsB, { recursive: true });
    const fileB = join(migrationsB, "0001_init.sql");
    writeFileSync(fileB, `${readFileSync(fileB, "utf8")}\n-- tampered copy\n`);

    const dbPath = join(dir, "state.db");
    const store = StateStore.open({ dbPath, migrationsDir: migrationsA });
    await store.close();

    assert.throws(() => StateStore.open({ dbPath, migrationsDir: migrationsB }), /checksum mismatch/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration: a failing migration rolls back atomically and leaves the prior version intact", async () => {
  const dir = tempDir();
  try {
    const migrations = join(dir, "mig");
    cpSync(defaultMigrationsDir(), migrations, { recursive: true });
    writeFileSync(join(migrations, "0002_broken.sql"), "CREATE TABLE broken_a (id INTEGER);\nINSERT INTO missing_table VALUES (1);\n");

    const dbPath = join(dir, "state.db");
    assert.throws(() => StateStore.open({ dbPath, migrationsDir: migrations }));

    // Inspect with a raw connection: v1 applied, v2 rolled back, no partial table.
    const raw = new DatabaseSync(dbPath);
    try {
      const uv = raw.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(uv.user_version, 1, "user_version stays at last successful migration");
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
      assert.ok(tables.includes("tasks"));
      assert.equal(tables.includes("broken_a"), false, "failed migration DDL is rolled back");
      const versions = (raw.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map((v) => v.version);
      assert.deepEqual(versions, [1]);
    } finally {
      raw.close();
    }

    // Removing the broken migration lets the DB reopen cleanly at the latest version.
    rmSync(join(migrations, "0002_broken.sql"));
    const reopened = StateStore.open({ dbPath, migrationsDir: migrations });
    try {
      assert.equal(reopened.integrityCheck().ok, true);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration: a v1 database upgrades to v2 keeping tasks and defaulting scope to empty", async () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, "state.db");
    const v1Only = join(dir, "mig-v1");
    cpSync(defaultMigrationsDir(), v1Only, { recursive: true });
    for (const entry of readdirSync(v1Only)) {
      if (Number.parseInt(entry.slice(0, 4), 10) > 1) rmSync(join(v1Only, entry));
    }
    const v1 = StateStore.open({ dbPath, migrationsDir: v1Only });
    try {
      assert.equal(v1.schemaVersion(), 1);
      await v1.write((db) =>
        db
          .prepare("INSERT INTO tasks (task_id,workspace_realpath,workspace_dev,workspace_ino,created_at,updated_at) VALUES ('task_old',?,?,?,?,?)")
          .run(dir, 1, 2, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
      );
    } finally {
      await v1.close();
    }

    const v2 = StateStore.open({ dbPath });
    try {
      assert.equal(v2.schemaVersion(), SCHEMA_VERSION);
      const row = v2.read((db) => db.prepare("SELECT scope_json, user_goal, failure_code FROM tasks WHERE task_id='task_old'").get() as { scope_json: string; user_goal: string; failure_code: string | null });
      assert.equal(row.scope_json, "[]", "existing tasks get an empty scope");
      assert.equal(row.user_goal, "", "old columns keep their defaults");
      assert.equal(row.failure_code, null, "the failure migration adds nullable columns to existing tasks");
      const repos = createRepositories(v2);
      assert.deepEqual(repos.tasks.getScope("task_old"), []);
    } finally {
      await v2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 0004 -> 0005 adds tool_calls_json, preserves legacy rows, and passes integrity_check", async () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, "state.db");
    const v4Only = join(dir, "mig-v4");
    cpSync(defaultMigrationsDir(), v4Only, { recursive: true });
    for (const entry of readdirSync(v4Only)) {
      if (Number.parseInt(entry.slice(0, 4), 10) > 4) rmSync(join(v4Only, entry));
    }
    const v4 = StateStore.open({ dbPath, migrationsDir: v4Only });
    try {
      assert.equal(v4.schemaVersion(), 4);
      await v4.write((db) => {
        db.prepare("INSERT INTO tasks (task_id,workspace_realpath,workspace_dev,workspace_ino,created_at,updated_at) VALUES ('task_v4',?,?,?,?,?)")
          .run(dir, 1, 2, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
        db.prepare(
          "INSERT INTO session_messages (message_id,task_id,agent_id,seq,role,trust_class,taint_level,taint_sources_json,content_text,tool_call_id,tool_name,is_active_branch,created_at) VALUES ('m_legacy','task_v4','main',0,'assistant','L0','none','[]','legacy text',NULL,NULL,1,'2026-01-01T00:00:00Z')",
        ).run();
      });
    } finally {
      await v4.close();
    }

    const v5 = StateStore.open({ dbPath });
    try {
      assert.equal(v5.schemaVersion(), SCHEMA_VERSION);
      assert.equal(v5.integrityCheck().ok, true);
      const repos = createRepositories(v5);
      const legacy = repos.messages.listForAgent("task_v4", "main", true);
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0]!.content_text, "legacy text");
      assert.equal(legacy[0]!.tool_calls_json, null);

      await repos.messages.append({
        messageId: "m_new",
        taskId: "task_v4",
        agentId: "main",
        seq: 1,
        role: "assistant",
        trustClass: "L0",
        contentText: "",
        toolCalls: [{ id: "tc_1", name: "read_file", args: { path: "a.ts" } }],
      });
      const after = repos.messages.listForAgent("task_v4", "main", true);
      assert.equal(after.length, 2);
      assert.deepEqual(JSON.parse(after[1]!.tool_calls_json!), [{ id: "tc_1", name: "read_file", args: { path: "a.ts" } }]);
    } finally {
      await v5.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
