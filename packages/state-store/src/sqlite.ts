import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type SqliteHandle = Database.Database;

export function openDatabase(dbPath: string, readonly = false): SqliteHandle {
  return new Database(dbPath, { readonly, fileMustExist: readonly });
}

/** Connection flags from §11.3. `journal_mode` is persistent; the others are per connection. */
export function applyConnectionPragmas(db: SqliteHandle): void {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
}

export function pragmaSimple(db: SqliteHandle, source: string): string | number {
  const value: unknown = db.pragma(source, { simple: true });
  if (typeof value === "string" || typeof value === "number") return value;
  throw new Error(`Unexpected pragma result for ${source}.`);
}

export function userVersion(db: SqliteHandle): number {
  const version = pragmaSimple(db, "user_version");
  if (typeof version !== "number") throw new Error("PRAGMA user_version did not return a number.");
  return version;
}

export function listUserTables(db: SqliteHandle): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export function foreignKeyViolations(db: SqliteHandle): readonly unknown[] {
  const rows: unknown = db.pragma("foreign_key_check");
  return Array.isArray(rows) ? rows : [];
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function ensurePrivateParent(filePath: string): void {
  ensurePrivateDir(dirname(filePath));
}
