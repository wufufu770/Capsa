import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinMigrations,
  execSql,
  MigrationFailedError,
  migrateFile,
  openStateStore,
  querySql,
  readDatabaseSnapshot,
} from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const EXPECTED_TABLES = [
  "artifacts",
  "audit",
  "checkpoints",
  "grants",
  "handoffs",
  "ledger_items",
  "provenance_edges",
  "session_messages",
  "slots",
  "tasks",
  "todos",
  "tool_calls",
];

const NOW = "2026-12-18T00:00:00.000Z";
const SHA = "a".repeat(64);

describe("0001_initial migration", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  function databasePath(): string {
    const directory = mkdtempSync(join(tmpdir(), "capsa-migration-"));
    directories.push(directory);
    return join(directory, "state.sqlite");
  }

  it("builds the 12-table schema at user_version 1", () => {
    const sql = builtinMigrations()[0]?.sql ?? "";
    expect(sql.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(12);
    expect(sql).toContain("PRAGMA user_version = 1;");
    expect(sql).toContain("PRAGMA journal_mode = WAL;");
    expect(sql).toContain("PRAGMA foreign_keys = ON;");

    const dbPath = databasePath();
    const report = migrateFile(dbPath);
    expect(report).toMatchObject({ fromVersion: 0, toVersion: 1, applied: ["0001_initial"] });
    const backupPath = report.backupPath;
    if (backupPath === null) throw new Error("expected a pre-migration backup");
    const backup = readDatabaseSnapshot(backupPath);
    expect(backup.userVersion).toBe(0);
    expect(backup.tables).toEqual([]);
    expect(backup.integrityCheck).toBe("ok");

    const opened = openStateStore(dbPath);
    try {
      expect(opened.migration.applied).toEqual([]);
      expect(opened.store.userVersion()).toBe(1);
      expect(opened.store.integrityCheck()).toBe("ok");
      expect(opened.store.foreignKeyViolations()).toEqual([]);
      expect([...opened.store.tableNames()]).toEqual(EXPECTED_TABLES);
      expect(opened.store.pragma("journal_mode")).toBe("wal");
      expect(opened.store.pragma("foreign_keys")).toBe(1);
      expect(opened.store.pragma("busy_timeout")).toBe(5000);
    } finally {
      opened.store.close();
    }
  });

  it("rejects illegal status, ledger kind, and foreign keys", async () => {
    const dbPath = databasePath();
    const { store } = openStateStore(dbPath);
    try {
      await store.exec(
        `INSERT INTO tasks (task_id, workspace_realpath, workspace_dev, workspace_ino, created_at, updated_at)
         VALUES ('task_1', '/work', 1, 1, '${NOW}', '${NOW}')`,
      );
      await store.exec(
        `INSERT INTO ledger_items (
           item_id, task_id, trust_class, kind, text_content, merged_by, created_at, updated_at
         ) VALUES (
           'item_ok', 'task_1', 'D', 'constraint', 'keep the tests', 'user', '${NOW}', '${NOW}'
         )`,
      );

      await expect(
        store.exec("UPDATE tasks SET status = 'not-a-status' WHERE task_id = 'task_1'"),
      ).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_CHECK" });

      await expect(
        store.exec(
          `INSERT INTO ledger_items (
             item_id, task_id, trust_class, kind, text_content, merged_by, created_at, updated_at
           ) VALUES (
             'item_bad', 'task_1', 'D', 'observation', 'illegal pair', 'user', '${NOW}', '${NOW}'
           )`,
        ),
      ).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_CHECK" });

      await expect(
        store.exec(
          `INSERT INTO artifacts (
             artifact_id, task_id, kind, sha256, byte_size, trust_class, origin, created_at
           ) VALUES (
             'art_missing', 'missing-task', 'other', '${SHA}', 1, 'L3', 'test', '${NOW}'
           )`,
        ),
      ).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_FOREIGNKEY" });

      expect(store.foreignKeyViolations()).toEqual([]);
      expect(store.integrityCheck()).toBe("ok");
      const rows = await store.select("SELECT status FROM tasks WHERE task_id = 'task_1'");
      expect(rows).toEqual([{ status: "created" }]);
    } finally {
      store.close();
    }
  });

  it("restores the VACUUM INTO backup when migration fails", () => {
    const dbPath = databasePath();
    execSql(
      dbPath,
      "CREATE TABLE phase0_sentinel (note TEXT NOT NULL); INSERT INTO phase0_sentinel (note) VALUES ('keep-me');",
    );

    let caught: unknown;
    try {
      migrateFile(dbPath, { injectFailure: { version: 1, beforeSchemaStatement: 2 } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationFailedError);
    if (!(caught instanceof MigrationFailedError)) return;
    expect(caught.restored).toBe(true);

    const restored = readDatabaseSnapshot(dbPath);
    expect(restored.userVersion).toBe(0);
    expect(restored.integrityCheck).toBe("ok");
    expect(restored.foreignKeyViolations).toEqual([]);
    expect(restored.tables).toEqual(["phase0_sentinel"]);
    expect(querySql(dbPath, "SELECT note FROM phase0_sentinel")).toEqual([{ note: "keep-me" }]);

    const backup = readDatabaseSnapshot(caught.backupPath);
    expect(backup.userVersion).toBe(0);
    expect(backup.tables).toEqual(["phase0_sentinel"]);
    expect(querySql(caught.backupPath, "SELECT note FROM phase0_sentinel")).toEqual([
      { note: "keep-me" },
    ]);
  });

  it("refuses a database newer than this build", () => {
    const dbPath = databasePath();
    execSql(dbPath, "PRAGMA user_version = 2");
    expect(() => migrateFile(dbPath)).toThrow(/newer than this build/);
    expect(readDatabaseSnapshot(dbPath).userVersion).toBe(2);
  });
});
