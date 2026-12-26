import { mkdirSync, openSync, closeSync, writeSync, readFileSync, unlinkSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

/**
 * Advisory single-writer lock (spec §3.2 / §11.3).
 *
 * Uses an O_EXCL lock file carrying pid + boot-ish start marker. A stale lock
 * (process gone, or older than staleMs) is broken once and retried. This is the
 * portable fallback; on Linux flock(2) would be used, but O_EXCL is atomic on
 * every filesystem we target (including NFS with proper semantics).
 */
export class WorkspaceLock {
  private readonly lockPath: string;
  private readonly ownerId: string;
  private held = false;

  constructor(lockPath: string, ownerId: string) {
    this.lockPath = lockPath;
    this.ownerId = ownerId;
  }

  static forWorkspace(stateDir: string, ownerId: string): WorkspaceLock {
    return new WorkspaceLock(`${stateDir}/workspace.lock`, ownerId);
  }

  /**
   * Per-workspace lock keyed by realpath + (dev, ino) (spec §7.9 / §13.10), so
   * two symlinked paths pointing at the same workspace share one lock.
   */
  static forWorkspaceIdentity(stateDir: string, identity: string, ownerId: string): WorkspaceLock {
    const key = createHash("sha256").update(identity).digest("hex").slice(0, 16);
    return new WorkspaceLock(`${stateDir}/workspace-${key}.lock`, ownerId);
  }

  tryAcquire(staleMs = 60_000): { acquired: boolean; holder?: string } {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify({ ownerId: this.ownerId, pid: process.pid, at: Date.now() }));
        } finally {
          closeSync(fd);
        }
        this.held = true;
        return { acquired: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const holder = this.readHolder();
        if (attempt === 0 && this.isStale(holder, staleMs)) {
          try {
            unlinkSync(this.lockPath);
          } catch {
            /* raced with another breaker */
          }
          continue;
        }
        return { acquired: false, holder: holder ? `${holder.ownerId} (pid ${holder.pid})` : undefined };
      }
    }
    return { acquired: false };
  }

  release(): void {
    if (!this.held) return;
    const holder = this.readHolder();
    if (holder?.ownerId === this.ownerId) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        /* already gone */
      }
    }
    this.held = false;
  }

  get isHeld(): boolean {
    return this.held;
  }

  private readHolder(): { ownerId: string; pid: number; at: number } | undefined {
    try {
      return JSON.parse(readFileSync(this.lockPath, "utf8")) as { ownerId: string; pid: number; at: number };
    } catch {
      return undefined;
    }
  }

  private isStale(holder: { ownerId: string; pid: number; at: number } | undefined, staleMs: number): boolean {
    if (!holder) {
      // Unreadable/partial lock file: stale if it is old enough.
      try {
        return Date.now() - statSync(this.lockPath).mtimeMs > staleMs;
      } catch {
        return true;
      }
    }
    // A live owner is never stale, regardless of lock age (long-running tasks).
    try {
      process.kill(holder.pid, 0);
      return false; // process alive
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM") return false; // alive, owned by another user
      return true; // ESRCH: process gone
    }
  }
}
