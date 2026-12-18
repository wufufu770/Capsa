export type { CasObject } from "./cas.js";
export { assertSha256, CasStore, casRelativePath } from "./cas.js";
export {
  CasIntegrityError,
  MigrationFailedError,
  StateStoreError,
  WorkspaceLockError,
} from "./errors.js";
export type {
  MigrateFileOptions,
  MigrationFailureInjection,
  MigrationReport,
  SqlMigration,
} from "./migrate.js";
export { builtinMigrations, migrateFile, migrateHandle } from "./migrate.js";
export type {
  AuditRow,
  CheckpointRow,
  GrantRow,
  MessageRow,
  TaskRow,
  ToolCallRow,
} from "./records.js";
export {
  addTaskCost,
  countRunningSlots,
  finishToolCall,
  getCheckpoint,
  getTask,
  getToolCall,
  insertArtifact,
  insertAudit,
  insertCheckpoint,
  insertGrant,
  insertMessage,
  insertTask,
  insertToolCall,
  latestAudit,
  listAudit,
  listCheckpoints,
  listGrants,
  listMessages,
  listTasks,
  listToolCallsByStatus,
  nextCallSeq,
  nextMessageSeq,
  revokeGrant,
  revokeSessionGrants,
  sumCostSince,
  updateCheckpointManifest,
  updateTaskStatus,
} from "./records.js";
export type { SqliteHandle } from "./sqlite.js";
export type { DatabaseSnapshot } from "./store.js";
export {
  execSql,
  openStateStore,
  querySql,
  readDatabaseSnapshot,
  STATE_STORE,
  StateStore,
} from "./store.js";
export type {
  AcquireWorkspaceLockOptions,
  WorkspaceLock,
  WorkspaceLockKey,
} from "./workspace-lock.js";
export { acquireWorkspaceLock } from "./workspace-lock.js";
