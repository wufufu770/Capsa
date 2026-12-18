import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { WorkspaceLockError } from "./errors.js";
import { ensurePrivateDir } from "./sqlite.js";

export interface WorkspaceLockKey {
  readonly realpath: string;
  readonly dev: number;
  readonly ino: number;
}

export interface WorkspaceLock {
  readonly key: WorkspaceLockKey;
  readonly mode: "exclusive" | "shared";
  release(): void;
}

export interface AcquireWorkspaceLockOptions {
  readonly workspaceRoot: string;
  /** Control-plane directory. The lock file is not placed inside the workspace. */
  readonly lockDirectory: string;
  readonly mode?: "exclusive" | "shared";
  readonly nonBlocking?: boolean;
}

const FLOCK_SCRIPT = `
import fcntl, sys
fd = int(sys.argv[1])
mode = sys.argv[2]
blocking = sys.argv[3] == "block"
op = fcntl.LOCK_EX if mode == "exclusive" else fcntl.LOCK_SH
if not blocking:
    op |= fcntl.LOCK_NB
try:
    fcntl.flock(fd, op)
except BlockingIOError:
    sys.exit(2)
except OSError as exc:
    sys.stderr.write(str(exc))
    sys.exit(1)
`;

/**
 * Kernel `flock` on an open file description.
 * A short-lived helper locks the inherited descriptor and exits.
 * The caller keeps that descriptor open, so the lock survives the helper
 * and drops when the descriptor is closed or this process exits.
 */
export function acquireWorkspaceLock(options: AcquireWorkspaceLockOptions): WorkspaceLock {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new WorkspaceLockError(
      "Kernel flock is only implemented for Linux and macOS in Phase 0.",
    );
  }
  const realpath = realpathSync(options.workspaceRoot);
  const stat = statSync(realpath);
  if (!stat.isDirectory()) {
    throw new WorkspaceLockError(`Workspace root is not a directory: ${realpath}`);
  }
  const key: WorkspaceLockKey = { realpath, dev: stat.dev, ino: stat.ino };
  const mode = options.mode ?? "exclusive";
  const digest = createHash("sha256")
    .update(`${key.realpath}\0${key.dev}\0${key.ino}`)
    .digest("hex");
  ensurePrivateDir(options.lockDirectory);
  const lockPath = join(options.lockDirectory, `${digest}.lock`);
  const fd = openSync(lockPath, "a+", 0o600);
  const child = spawnSync(
    "python3",
    ["-c", FLOCK_SCRIPT, "3", mode, options.nonBlocking === true ? "nb" : "block"],
    { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8", timeout: 30_000 },
  );
  if (child.status === 2) {
    closeSync(fd);
    throw new WorkspaceLockError(`Workspace lock is already held for ${realpath}.`);
  }
  if (child.status !== 0) {
    closeSync(fd);
    const detail = child.stderr.trim() || child.error?.message || "flock helper failed";
    throw new WorkspaceLockError(detail);
  }

  let released = false;
  return {
    key,
    mode,
    release() {
      if (released) return;
      released = true;
      closeSync(fd);
    },
  };
}
