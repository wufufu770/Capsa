import { gateModelEgress } from "@capsa/gateway";
import {
  assertTaintFitsEgress,
  EGRESS_CLASSES,
  egressCeiling,
  InvalidEgressLabelError,
  inheritContextTaint,
  inheritTaint,
  maxTaint,
  parseProviderEgressLabel,
  TAINT_LEVELS,
  TaintBlockedError,
  taintFitsEgress,
} from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("taint and egress", () => {
  it("inherits the highest taint and records only tainted sources", () => {
    expect(maxTaint([])).toBe("none");
    expect(maxTaint(["none", "internal", "restricted", "internal"])).toBe("restricted");
    expect(
      inheritTaint([
        { sourceId: "msg_b", taintLevel: "internal" },
        { sourceId: "msg_a", taintLevel: "none" },
        { sourceId: "msg_b", taintLevel: "restricted" },
        { sourceId: "msg_c", taintLevel: "internal" },
      ]),
    ).toEqual({
      taintLevel: "restricted",
      taintSources: ["msg_b", "msg_c"],
    });
    expect(
      inheritContextTaint([
        { id: "msg_2", taintLevel: "internal", taintSources: ["art_9", "msg_2"] },
        { id: "msg_1", taintLevel: "none", taintSources: ["ignored"] },
      ]),
    ).toEqual({
      taintLevel: "internal",
      taintSources: ["art_9", "msg_2"],
    });
  });

  it("blocks taint above the egress ceiling and allows the ceiling", () => {
    expect(egressCeiling("local")).toBe("restricted");
    expect(egressCeiling("private_enterprise")).toBe("internal");
    expect(egressCeiling("public_cloud")).toBe("none");

    const allowed = new Set([
      "local:none",
      "local:internal",
      "local:restricted",
      "private_enterprise:none",
      "private_enterprise:internal",
      "public_cloud:none",
    ]);
    for (const egressClass of EGRESS_CLASSES) {
      for (const taintLevel of TAINT_LEVELS) {
        const key = `${egressClass}:${taintLevel}`;
        expect(taintFitsEgress(taintLevel, egressClass)).toBe(allowed.has(key));
        if (allowed.has(key)) {
          expect(() => assertTaintFitsEgress({ taintLevel, egressClass })).not.toThrow();
          expect(() => gateModelEgress({ taintLevel, egressClass })).not.toThrow();
        } else {
          expect(() => gateModelEgress({ taintLevel, egressClass })).toThrow(TaintBlockedError);
        }
      }
    }
  });

  it("maps provider labels onto the egress lattice", () => {
    expect(parseProviderEgressLabel("local")).toBe("local");
    expect(parseProviderEgressLabel("private_enterprise")).toBe("private_enterprise");
    expect(parseProviderEgressLabel("public_cloud")).toBe("public_cloud");
    expect(parseProviderEgressLabel("vendor_cloud:anthropic")).toBe("public_cloud");
    expect(parseProviderEgressLabel("vendor_cloud:openai")).toBe("public_cloud");
    expect(() => parseProviderEgressLabel("vendor_cloud:")).toThrow(InvalidEgressLabelError);
    expect(() => parseProviderEgressLabel("somewhere")).toThrow(InvalidEgressLabelError);
  });
});
