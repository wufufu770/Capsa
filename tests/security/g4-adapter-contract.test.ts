import {
  acceptVerificationEvidence,
  countAcceptedHarnessReported,
  listHarnessAdapters,
  negotiateCapabilities,
  sandboxAllowsExternalWrite,
  sessionBadgeForAdapter,
} from "@capsa/harness-adapters";
import { describe, expect, it } from "vitest";

describe("G4 外部 Harness Adapter contract", () => {
  it("lists native and external adapters and locks External Isolated", async () => {
    const adapters = listHarnessAdapters();
    expect(adapters.map((adapter) => adapter.id).sort()).toEqual(
      ["claude-code", "codex", "native", "opencode"].sort(),
    );
    for (const adapter of adapters) {
      const negotiated = negotiateCapabilities(adapter);
      expect(negotiated.adapterId).toBe(adapter.id);
      expect(adapter.capabilities.cancel_guarantee).toBe("graceful_then_kill");
      const handle = await adapter.start({
        taskId: "g4",
        workspaceRoot: "/tmp",
        instruction: "contract",
      });
      await adapter.send(handle, { text: "hello", trustClass: "L0" });
      const events = [];
      for await (const event of adapter.stream(handle)) events.push(event);
      expect(events.some((event) => event.type === "started")).toBe(true);
      await adapter.cancel(handle);
      await adapter.close(handle);
      if (adapter.id === "native") {
        expect(sessionBadgeForAdapter(adapter.id, "Native Secure")).toBe("Native Secure");
      } else {
        expect(sessionBadgeForAdapter(adapter.id, "Native Secure")).toBe("External Isolated");
        expect(sessionBadgeForAdapter(adapter.id, "Limited")).toBe("External Isolated");
      }
    }
  });

  it("accepts zero harness_reported claims as verification evidence", () => {
    const claims = [
      {
        source: "harness_reported" as const,
        kind: "command",
        text: "exit 0",
        independentlyVerified: true,
      },
      {
        source: "runtime_observed" as const,
        kind: "git_diff",
        text: "diff --git",
        independentlyVerified: true,
      },
      {
        source: "runtime_observed" as const,
        kind: "snapshot",
        text: "hash",
        independentlyVerified: false,
      },
    ];
    expect(countAcceptedHarnessReported(claims)).toBe(0);
    const reported = claims[0];
    const observed = claims[1];
    const unverified = claims[2];
    if (reported === undefined || observed === undefined || unverified === undefined) {
      throw new Error("evidence fixtures missing");
    }
    expect(acceptVerificationEvidence(reported).accepted).toBe(false);
    expect(acceptVerificationEvidence(observed).asObservation).toBe(true);
    expect(acceptVerificationEvidence(unverified).accepted).toBe(false);
  });

  it("blocks high-risk writes when permission enforcement and sandbox are weak", () => {
    expect(
      sandboxAllowsExternalWrite({
        permissionEnforcement: "best_effort",
        sandboxLevel: "limited",
        risk: "write",
      }),
    ).toBe(false);
    expect(
      sandboxAllowsExternalWrite({
        permissionEnforcement: "enforced",
        sandboxLevel: "strong",
        risk: "write",
      }),
    ).toBe(true);
  });
});
