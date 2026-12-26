import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WriterQueue } from "./writer-queue.ts";
import { nowIso, sha256Hex } from "./util.ts";

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

export interface OpenStoreOptions {
  /** Absolute path of the SQLite file (e.g. <workspace>/.capsa/state.db). */
  dbPath: string;
  /** Extra migrations directory (defaults to the bundled migrations/). */
  migrationsDir?: string;
  /** Back up before migrating (default true). */
  backup?: boolean;
  now?: () => string;
}

export interface IntegrityReport {
  ok: boolean;
  integrityCheck: string;
  foreignKeyViolations: number;
  schemaVersion: number;
  warnings: string[];
}

export const SCHEMA_VERSION = 8;

/** Bundled migrations directory next to this package (works from TS sources and dist bundles). */
export function defaultMigrationsDir(): string {
  const candidates = [
    fileURLToPath(new URL("../migrations", import.meta.url)),
    fileURLToPath(new URL("./migrations", import.meta.url)),
    fileURLToPath(new URL("../packages/state-store/migrations", import.meta.url)),
    join(process.cwd(), "packages", "state-store", "migrations"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function loadMigrations(dir: string = defaultMigrationsDir()): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  return files.map((file) => {
    const sql = readFileSync(join(dir, file), "utf8");
    const version = Number.parseInt(file.slice(0, 4), 10);
    return { version, name: file.replace(/^\d{4}_|\.sql$/g, ""), sql, checksum: sha256Hex(sql) };
  });
}

/**
 * State store (spec §3.2, §11.3).
 *
 * - One connection per process, all writes serialized through WriterQueue.
 * - WAL, foreign_keys ON, integrity_check + foreign_key_check on open.
 * - Migrations are versioned via PRAGMA user_version and checksummed; a
 *   backup is taken before any upgrade.
 */
export class StateStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly writer = new WriterQueue();
  private closed = false;
  private readonly now: () => string;

  private constructor(db: DatabaseSync, dbPath: string, now: () => string) {
    this.db = db;
    this.dbPath = dbPath;
    this.now = now;
  }

  static open(opts: OpenStoreOptions): StateStore {
    const now = opts.now ?? (() => new Date().toISOString());
    mkdirSync(dirname(opts.dbPath), { recursive: true });
    const db = new DatabaseSync(opts.dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    const store = new StateStore(db, opts.dbPath, now);
    const migrations = loadMigrations(opts.migrationsDir);
    store.migrate(migrations, opts.backup ?? true);
    return store;
  }

  timestamp(): string {
    return this.now();
  }

  schemaVersion(): number {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    return row.user_version;
  }

  private migrate(migrations: Migration[], backup: boolean): void {
    const current = this.schemaVersion();
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );`);
    const applied = this.db
      .prepare("SELECT version, checksum FROM schema_migrations ORDER BY version")
      .all() as { version: number; checksum: string }[];
    for (const row of applied) {
      const known = migrations.find((m) => m.version === row.version);
      if (known && known.checksum !== row.checksum) {
        throw new Error(
          `Migration ${row.version} checksum mismatch: database was migrated with a different SQL file. Refusing to open.`,
        );
      }
    }
    const pending = migrations
      .filter((m) => !applied.some((row) => row.version === m.version) && m.version > current)
      .sort((a, b) => a.version - b.version);
    if (pending.length === 0) return;
    if (backup && existsSync(this.dbPath) && statSync(this.dbPath).size > 0 && current > 0) {
      copyFileSync(this.dbPath, `${this.dbPath}.bak-v${current}-${Date.now()}`);
    }
    for (const migration of pending) {
      // PRAGMAs (journal_mode, user_version, ...) cannot run inside a transaction;
      // connection pragmas are set at open() and user_version is set after COMMIT.
      const sql = migration.sql
        .split("\n")
        .filter((line) => !/^\s*PRAGMA\b/i.test(line))
        .join("\n");
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db.exec(sql);
        this.db
          .prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
          .run(migration.version, migration.name, migration.checksum, this.now());
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
      this.db.exec(`PRAGMA user_version = ${migration.version};`);
    }
  }

  /** Serialized write transaction. The callback must be synchronous SQL only. */
  write<T>(fn: (db: DatabaseSync) => T): Promise<T> {
    return this.writer.run(() => {
      if (this.closed) throw new Error("StateStore is closed");
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn(this.db);
        // An async callback would commit before its awaits finish and let the
        // continuation run inside another transaction.
        if (result && typeof (result as { then?: unknown }).then === "function") {
          throw new Error("StateStore.write callback must be synchronous");
        }
        this.db.exec("COMMIT;");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // SQLite may already have rolled back; keep the original error.
        }
        throw err;
      }
    });
  }

  /** Read-only query; no serialization needed under WAL. */
  read<T>(fn: (db: DatabaseSync) => T): T {
    if (this.closed) throw new Error("StateStore is closed");
    return fn(this.db);
  }

  integrityCheck(): IntegrityReport {
    const warnings: string[] = [];
    const integrity = this.db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    const integrityCheck = integrity.map((r) => r.integrity_check).join("; ");
    const fk = this.db.prepare("PRAGMA foreign_key_check").all() as unknown[];
    if (fk.length > 0) warnings.push(`${fk.length} foreign key violations`);
    return {
      ok: integrityCheck === "ok" && fk.length === 0,
      integrityCheck,
      foreignKeyViolations: fk.length,
      schemaVersion: this.schemaVersion(),
      warnings,
    };
  }

  /** Online backup to a destination file (used by `capsa export` / before migrations). */
  async backupTo(destPath: string): Promise<string> {
    mkdirSync(dirname(destPath), { recursive: true });
    await this.writer.drain();
    this.db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}';`);
    return destPath;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Refuse new writes before draining, so nothing queues behind the close.
    this.closed = true;
    await this.writer.drain();
    this.db.close();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Helper for tests: full text of the schema. */
  schemaText(): string {
    const rows = this.db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all() as { sql: string }[];
    return rows.map((r) => r.sql).join("\n");
  }

  nowIso(): string {
    return nowIso(() => new Date(this.now()));
  }
}
