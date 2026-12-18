import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { MigrationFailedError } from "./errors.js";
import { classifyStatement, splitSql, sqlStringLiteral } from "./sql.js";
import {
  applyConnectionPragmas,
  ensurePrivateParent,
  openDatabase,
  type SqliteHandle,
  userVersion,
} from "./sqlite.js";

export interface SqlMigration {
  readonly version: number;
  readonly id: string;
  readonly sql: string;
}

export interface MigrationFailureInjection {
  /** Applies only to this migration version. */
  readonly version: number;
  /**
   * 1-based index among schema statements (CREATE / user_version), ignoring connection pragmas.
   * The statement is not executed.
   */
  readonly beforeSchemaStatement: number;
}

export interface MigrateFileOptions {
  readonly migrations?: readonly SqlMigration[];
  readonly injectFailure?: MigrationFailureInjection;
}

export interface MigrationReport {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly string[];
  readonly backupPath: string | null;
}

export function builtinMigrations(): readonly SqlMigration[] {
  const sql = readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8");
  return [{ version: 1, id: "0001_initial", sql }];
}

export function migrateFile(dbPath: string, options: MigrateFileOptions = {}): MigrationReport {
  ensurePrivateParent(dbPath);
  const db = openDatabase(dbPath);
  try {
    return migrateHandle(db, dbPath, options);
  } finally {
    if (db.open) db.close();
  }
}

export function migrateHandle(
  db: SqliteHandle,
  dbPath: string,
  options: MigrateFileOptions = {},
): MigrationReport {
  applyConnectionPragmas(db);
  const migrations = options.migrations ?? builtinMigrations();
  const fromVersion = userVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (fromVersion > latest) {
    throw new Error(`Database user_version ${fromVersion} is newer than this build (${latest}).`);
  }

  const applied: string[] = [];
  let backupPath: string | null = null;
  let current = fromVersion;
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    if (migration.version !== current + 1) {
      throw new Error(`Refusing to skip from user_version ${current} to ${migration.version}.`);
    }
    const appliedMigration = applyMigration(db, dbPath, migration, options.injectFailure);
    applied.push(migration.id);
    backupPath = appliedMigration.backupPath;
    current = migration.version;
  }

  return { fromVersion, toVersion: current, applied, backupPath };
}

function applyMigration(
  db: SqliteHandle,
  dbPath: string,
  migration: SqlMigration,
  injection: MigrationFailureInjection | undefined,
): { backupPath: string } {
  const schema = splitSql(migration.sql).filter(
    (statement) => classifyStatement(statement) === "schema",
  );
  const targeted = injection?.version === migration.version ? injection : undefined;
  if (targeted !== undefined) {
    if (
      !Number.isInteger(targeted.beforeSchemaStatement) ||
      targeted.beforeSchemaStatement < 1 ||
      targeted.beforeSchemaStatement > schema.length
    ) {
      throw new Error(
        `beforeSchemaStatement must be between 1 and ${schema.length} for ${migration.id}.`,
      );
    }
  }

  const backupPath = `${dbPath}.backup-${userVersion(db)}-to-${migration.version}-${randomUUID()}.sqlite`;
  db.exec(`VACUUM INTO ${sqlStringLiteral(backupPath)}`);
  chmodSync(backupPath, 0o600);

  let schemaIndex = 0;
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const statement of splitSql(migration.sql)) {
      if (classifyStatement(statement) !== "schema") continue;
      schemaIndex += 1;
      if (targeted !== undefined && schemaIndex === targeted.beforeSchemaStatement) {
        throw new Error(`Injected migration failure before schema statement ${schemaIndex}.`);
      }
      db.exec(statement);
    }
    db.exec("COMMIT");
    const version = userVersion(db);
    if (version !== migration.version) {
      throw new Error(
        `Migration ${migration.id} left user_version ${version}, expected ${migration.version}.`,
      );
    }
    return { backupPath };
  } catch (error) {
    const restored = restoreBackup(db, dbPath, backupPath);
    throw new MigrationFailedError(migration.id, backupPath, restored, error);
  }
}

function restoreBackup(db: SqliteHandle, dbPath: string, backupPath: string): boolean {
  try {
    db.exec("ROLLBACK");
  } catch {
    // The statement may have ended the transaction already.
  }
  try {
    if (db.open) db.close();
  } catch {
    // Replacement below is the recovery path.
  }
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      rmSync(dbPath + suffix, { force: true });
    }
    copyFileSync(backupPath, dbPath);
    chmodSync(dbPath, 0o600);
    return true;
  } catch {
    return false;
  }
}
