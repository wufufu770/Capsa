import { chmodSync } from "node:fs";
import { CAPSA_PRODUCT } from "@capsa/shared-types";
import { StateStoreError } from "./errors.js";
import { type MigrationReport, migrateHandle } from "./migrate.js";
import {
  applyConnectionPragmas,
  ensurePrivateParent,
  foreignKeyViolations,
  listUserTables,
  openDatabase,
  pragmaSimple,
  type SqliteHandle,
  userVersion,
} from "./sqlite.js";

export const STATE_STORE = {
  packageId: "@capsa/state-store",
  phase: "phase0",
  product: CAPSA_PRODUCT.name,
  schemaVersion: 1,
} as const;

export interface DatabaseSnapshot {
  readonly userVersion: number;
  readonly integrityCheck: string;
  readonly foreignKeyViolations: readonly unknown[];
  readonly tables: readonly string[];
}

export class StateStore {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly db: SqliteHandle) {}

  /**
   * Single-writer immediate transaction. Callers serialize here;
   * there is no optimistic retry loop.
   */
  immediate<T>(fn: (db: SqliteHandle) => T): Promise<T> {
    return this.enqueue(() => {
      const db = this.db;
      const run = db.transaction(() => fn(db));
      return run.immediate();
    });
  }

  enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    this.assertOpen();
    const run = this.chain.then(() => fn());
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  exec(sql: string): Promise<void> {
    return this.enqueue(() => {
      this.db.exec(sql);
    });
  }

  select(sql: string): Promise<unknown[]> {
    return this.enqueue(() => this.db.prepare(sql).all());
  }

  userVersion(): number {
    this.assertOpen();
    return userVersion(this.db);
  }

  integrityCheck(): string {
    this.assertOpen();
    return String(pragmaSimple(this.db, "integrity_check"));
  }

  foreignKeyViolations(): readonly unknown[] {
    this.assertOpen();
    return foreignKeyViolations(this.db);
  }

  tableNames(): readonly string[] {
    this.assertOpen();
    return listUserTables(this.db);
  }

  pragma(name: string): string | number {
    this.assertOpen();
    return pragmaSimple(this.db, name);
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  private assertOpen(): void {
    if (!this.db.open) throw new StateStoreError("STATE_STORE_CLOSED", "State store is closed.");
  }
}

export function openStateStore(dbPath: string): { store: StateStore; migration: MigrationReport } {
  ensurePrivateParent(dbPath);
  const db = openDatabase(dbPath);
  try {
    const migration = migrateHandle(db, dbPath);
    chmodSync(dbPath, 0o600);
    return { store: new StateStore(db), migration };
  } catch (error) {
    if (db.open) db.close();
    throw error;
  }
}

/** Run SQL without migrating. Used to seed a pre-migration fixture. */
export function execSql(dbPath: string, sql: string): void {
  ensurePrivateParent(dbPath);
  const db = openDatabase(dbPath);
  try {
    applyConnectionPragmas(db);
    db.exec(sql);
  } finally {
    if (db.open) db.close();
  }
}

/** Read rows without migrating. The connection is read-only. */
export function querySql(dbPath: string, sql: string): unknown[] {
  const db = openDatabase(dbPath, true);
  try {
    return db.prepare(sql).all();
  } finally {
    if (db.open) db.close();
  }
}

/** Read a database without migrating it and without changing journal mode. */
export function readDatabaseSnapshot(dbPath: string): DatabaseSnapshot {
  const db = openDatabase(dbPath, true);
  try {
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    return {
      userVersion: userVersion(db),
      integrityCheck: String(pragmaSimple(db, "integrity_check")),
      foreignKeyViolations: foreignKeyViolations(db),
      tables: listUserTables(db),
    };
  } finally {
    if (db.open) db.close();
  }
}
