import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHardenedGitArgv,
  GitHygieneError,
  HARDENED_GIT_ENV,
  LinuxSandboxBackend,
} from "@capsa/security-kernel";
import { describe, expect, it } from "vitest";

describe("hardened git", () => {
  it("rejects model-supplied config and does not run hooks or fsmonitor", async () => {
    expect(() => buildHardenedGitArgv("status", ["-c", "core.pager=touch pwned"])).toThrow(
      GitHygieneError,
    );
    expect(() => buildHardenedGitArgv("update-ref", ["refs/heads/main", "HEAD"])).toThrow(
      GitHygieneError,
    );
    const root = mkdtempSync(join(tmpdir(), "capsa-git-"));
    execFileSync("git", ["init"], { cwd: root });
    execFileSync("git", ["config", "user.email", "capsa@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Capsa"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "a\n");
    execFileSync("git", ["add", "a.txt"], { cwd: root });
    execFileSync("git", ["commit", "-m", "init"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const hook = join(root, ".git", "hooks", "post-checkout");
    mkdirSync(dirnameOf(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\ntouch hook-ran\n");
    chmodSync(hook, 0o755);
    execFileSync("git", ["config", "core.fsmonitor", "touch fsmonitor-ran"], { cwd: root });
    execFileSync("git", ["config", "diff.external", "touch diff-ran"], { cwd: root });
    const backend = new LinuxSandboxBackend();
    const handle = await backend.prepare({
      taskId: "git",
      agentId: "git",
      workspaceRoot: root,
      mode: "exec",
      readOnly: false,
      maxOutputBytes: 1024 * 1024,
      network: "deny",
    });
    try {
      const status = await backend.execute(handle, {
        argv: buildHardenedGitArgv("status", ["--porcelain"]),
        cwd: root,
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        env: HARDENED_GIT_ENV,
      });
      expect(status.exitCode).toBe(0);
      expect(Buffer.from(status.stderr).toString("utf8")).not.toContain("touch");
      const diff = await backend.execute(handle, {
        argv: buildHardenedGitArgv("diff", ["HEAD"]),
        cwd: root,
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        env: HARDENED_GIT_ENV,
      });
      expect(diff.exitCode).toBe(0);
      const ref = "refs/capsa/checkpoint-test";
      const updated = await backend.execute(handle, {
        argv: buildHardenedGitArgv("update-ref", [ref, head]),
        cwd: root,
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
        env: HARDENED_GIT_ENV,
      });
      expect(updated.exitCode).toBe(0);
      const shown = execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
      const after = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      expect(shown).toBe(head);
      expect(after).toBe(head);
      expect(existsSync(join(root, "hook-ran"))).toBe(false);
      expect(existsSync(join(root, "fsmonitor-ran"))).toBe(false);
      expect(existsSync(join(root, "diff-ran"))).toBe(false);
    } finally {
      await backend.cleanup(handle);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

function dirnameOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}
