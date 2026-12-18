export class StateStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class MigrationFailedError extends StateStoreError {
  readonly migrationId: string;
  readonly backupPath: string;
  readonly restored: boolean;

  constructor(migrationId: string, backupPath: string, restored: boolean, cause: unknown) {
    super(
      "MIGRATION_FAILED",
      restored
        ? `Migration ${migrationId} failed. The database was restored from ${backupPath}.`
        : `Migration ${migrationId} failed and the backup at ${backupPath} could not be restored.`,
      { cause },
    );
    this.migrationId = migrationId;
    this.backupPath = backupPath;
    this.restored = restored;
  }
}

export class CasIntegrityError extends StateStoreError {
  readonly sha256: string;

  constructor(sha256: string, message?: string) {
    super("CAS_INTEGRITY", message ?? `CAS object ${sha256} failed hash verification.`);
    this.sha256 = sha256;
  }
}

export class WorkspaceLockError extends StateStoreError {
  constructor(message: string) {
    super("WORKSPACE_LOCKED", message);
  }
}
