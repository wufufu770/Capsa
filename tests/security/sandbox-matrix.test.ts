import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINUX_STRONG_MATRIX,
  LinuxSandboxBackend,
  runLinuxStrongMatrix,
} from "@capsa/security-kernel";
import { SandboxCapabilityError } from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("Linux Strong sandbox", () => {
  it("reports Native Secure only after live enforcement and passes the six dimensions", async () => {
    const backend = new LinuxSandboxBackend();
    const capabilities = await backend.capabilities();
    expect(capabilities.platform).toBe("linux");
    expect(capabilities.level, capabilities.missing.join(" | ")).toBe("strong");
    expect(capabilities.badge).toBe("Native Secure");
    expect(capabilities.enforcement).toBe("active");
    expect(capabilities.missing).toEqual([]);
    const report = await runLinuxStrongMatrix(backend, (entry) => {
      expect(entry.dimension.length).toBeGreaterThan(0);
      expect(entry.outcome).toBe("passed");
    });
    expect(report.executed).toBe(true);
    expect(report.dimensions).toHaveLength(6);
    expect(report.dimensions.map((dimension) => dimension.id)).toEqual(
      LINUX_STRONG_MATRIX.map((dimension) => dimension.id),
    );
    expect(report.dimensions.every((dimension) => dimension.status === "passed")).toBe(true);
  }, 120_000);

  it("fails closed when landlock cannot be applied and does not run the command", async () => {
    const backend = new LinuxSandboxBackend({ fault: "landlock" });
    const capabilities = await backend.capabilities();
    expect(capabilities.level).not.toBe("strong");
    expect(capabilities.badge).toBe("Limited");
    const root = mkdtempSync(join(tmpdir(), "capsa-fail-"));
    const sentinel = join(root, "sentinel");
    try {
      await expect(
        backend.prepare({
          taskId: "fail",
          agentId: "fail",
          workspaceRoot: root,
          mode: "exec",
          readOnly: false,
          maxOutputBytes: 1024,
          network: "deny",
        }),
      ).rejects.toBeInstanceOf(SandboxCapabilityError);
      expect(() => readFileSync(sentinel, "utf8")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("caps streamed output and checks a full-line quote inside the sandbox", async () => {
    const backend = new LinuxSandboxBackend();
    const root = mkdtempSync(join(tmpdir(), "capsa-cap-"));
    writeFileSync(join(root, "quote.txt"), "alpha\nbeta\n");
    const handle = await backend.prepare({
      taskId: "cap",
      agentId: "cap",
      workspaceRoot: root,
      mode: "exec",
      readOnly: false,
      maxOutputBytes: 1024,
      network: "deny",
    });
    try {
      const capped = await backend.execute(handle, {
        argv: ["/bin/sh", "-c", 'python3 -c \'print("x" * 5000, end="")\''],
        cwd: root,
        timeoutMs: 10_000,
        maxOutputBytes: 100,
      });
      expect(capped.truncated).toBe(true);
      expect(capped.stdout.byteLength).toBeLessThanOrEqual(100);
      backend.registerSnapshot("snap", root, { "quote.txt": [2] });
      const redacted = await backend.verifyFullLineQuote({
        snapshotId: "snap",
        items: [{ path: "quote.txt", startLine: 2, endLine: 2, quote: "beta" }],
      });
      expect(redacted[0]?.status).toBe("unverifiable");
      const matched = await backend.verifyFullLineQuote({
        snapshotId: "snap",
        items: [{ path: "quote.txt", startLine: 1, endLine: 1, quote: "alpha" }],
      });
      expect(matched[0]?.status).toBe("matched");
    } finally {
      await backend.cleanup(handle);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
