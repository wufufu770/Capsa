import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorkspaceLock, openStateStore, WorkspaceLockError } from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

describe("workspace flock and single writer", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  function tempDir(prefix: string): string {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
  }

  it("uses one flock key for a path and its symlink", () => {
    const workspace = tempDir("capsa-work-");
    const linkParent = tempDir("capsa-link-");
    const locks = tempDir("capsa-locks-");
    const link = join(linkParent, "workspace");
    symlinkSync(workspace, link);

    const first = acquireWorkspaceLock({
      workspaceRoot: workspace,
      lockDirectory: locks,
      mode: "exclusive",
    });
    expect(() =>
      acquireWorkspaceLock({
        workspaceRoot: link,
        lockDirectory: locks,
        mode: "exclusive",
        nonBlocking: true,
      }),
    ).toThrow(WorkspaceLockError);
    first.release();

    const viaLink = acquireWorkspaceLock({
      workspaceRoot: link,
      lockDirectory: locks,
      mode: "exclusive",
      nonBlocking: true,
    });
    expect(viaLink.key).toEqual(first.key);
    viaLink.release();

    const shared = acquireWorkspaceLock({
      workspaceRoot: workspace,
      lockDirectory: locks,
      mode: "shared",
    });
    const sharedToo = acquireWorkspaceLock({
      workspaceRoot: link,
      lockDirectory: locks,
      mode: "shared",
      nonBlocking: true,
    });
    expect(sharedToo.key).toEqual(shared.key);
    expect(() =>
      acquireWorkspaceLock({
        workspaceRoot: workspace,
        lockDirectory: locks,
        mode: "exclusive",
        nonBlocking: true,
      }),
    ).toThrow(WorkspaceLockError);
    shared.release();
    sharedToo.release();
  });

  it("runs queued writes one at a time", async () => {
    const directory = tempDir("capsa-writer-");
    const { store } = openStateStore(join(directory, "state.sqlite"));
    try {
      const order: number[] = [];
      const first = store.enqueue(async () => {
        order.push(1);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(2);
      });
      const second = store.enqueue(() => {
        order.push(3);
      });
      await Promise.all([first, second]);
      expect(order).toEqual([1, 2, 3]);
    } finally {
      store.close();
    }
  });
});
