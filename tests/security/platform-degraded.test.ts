import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertStrongIsolation,
  createSandboxBackend,
  nativeSessionBadge,
} from "@capsa/security-kernel";
import { SandboxCapabilityError } from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("cross-platform honest degradation", () => {
  it("never reports Native Secure on macOS or Windows", async () => {
    for (const platform of ["macos", "windows"] as const) {
      const backend = createSandboxBackend({ platform });
      const caps = await backend.capabilities();
      expect(caps.platform).toBe(platform);
      expect(caps.badge).toBe("Limited");
      expect(caps.badge).not.toBe("Native Secure");
      expect(["degraded", "limited", "none"]).toContain(caps.level);
      expect(caps.missing.length).toBeGreaterThan(0);
      expect(nativeSessionBadge(caps)).toBe("Limited");
      expect(() => assertStrongIsolation(caps)).toThrow(SandboxCapabilityError);
    }
  });

  it("fail-closes when strong isolation is required on a degraded platform", async () => {
    const backend = createSandboxBackend({ platform: "macos", requireStrong: true });
    const caps = await backend.capabilities();
    expect(caps.level).toBe("none");
    expect(caps.badge).toBe("Limited");
    const root = mkdtempSync(join(tmpdir(), "capsa-deg-"));
    try {
      await expect(
        backend.prepare({
          taskId: "deg",
          agentId: "deg",
          workspaceRoot: root,
          mode: "exec",
          readOnly: false,
          maxOutputBytes: 1024,
        }),
      ).rejects.toBeInstanceOf(SandboxCapabilityError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
