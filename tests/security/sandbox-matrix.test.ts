import { spawnSync } from "node:child_process";
import {
  LINUX_STRONG_MATRIX,
  Phase0SandboxBackend,
  runSandboxMatrixScaffold,
  SANDBOX_ENFORCEMENT_GAP,
  STRONG_PRIMITIVES,
} from "@capsa/security-kernel";
import { SandboxCapabilityError } from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("Linux Strong sandbox scaffold", () => {
  it("reports host primitives without claiming enforcement", async () => {
    const backend = new Phase0SandboxBackend();
    const capabilities = await backend.capabilities();
    expect(capabilities.level).toBe("none");
    expect(capabilities.badge).toBe("Limited");
    expect(capabilities.enforcement).toBe("not_implemented");
    expect(capabilities.platform).toBe(
      process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
    );
    expect(capabilities.missing).toContain(SANDBOX_ENFORCEMENT_GAP);

    const bwrap = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" });
    expect(capabilities.hostPrimitives.bwrap.present).toBe(
      bwrap.status === 0 && bwrap.stdout.trim().length > 0,
    );

    for (const primitive of STRONG_PRIMITIVES) {
      const probe = capabilities.hostPrimitives[primitive];
      expect(probe.evidence.length).toBeGreaterThan(0);
      if (!probe.present) expect(capabilities.missing).toContain(primitive);
    }
    expect(capabilities.level).not.toBe("strong");

    await expect(
      backend.prepare({
        taskId: "task_1",
        agentId: "agent_main",
        workspaceRoot: "/work",
        mode: "exec",
        readOnly: true,
        maxOutputBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(SandboxCapabilityError);
  });

  it("freezes six matrix dimensions and does not mark them passed", async () => {
    const report = await runSandboxMatrixScaffold();
    expect(report.executed).toBe(false);
    expect(report.gate).toBe("G1");
    expect(report.dimensions).toHaveLength(6);
    expect(report.dimensions.map((dimension) => dimension.id)).toEqual(
      LINUX_STRONG_MATRIX.map((dimension) => dimension.id),
    );
    expect(report.dimensions.every((dimension) => dimension.status === "not_run")).toBe(true);
    expect(new Set(report.dimensions.map((dimension) => dimension.id)).size).toBe(6);
    expect(report.capabilities.badge).toBe("Limited");
  });
});
