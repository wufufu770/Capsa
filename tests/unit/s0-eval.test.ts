import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { g2SampleSize } from "../../eval/runners/g2-power.js";
import { loadS0Tasks, runDeterministicS0 } from "../../eval/runners/s0-conditions.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

describe("S0 evaluation infrastructure", () => {
  it("computes the G2 power formula and leaves N unfrozen when s_d is unknown", () => {
    expect(g2SampleSize(12)).toBe(40);
    expect(g2SampleSize(18)).toBe(81);
    const draft = readFileSync(join(root, "eval/s0-preregistration-DRAFT.md"), "utf8");
    expect(draft).toContain("DRAFT");
    expect(draft).toContain("NOT FROZEN");
    expect(draft).toMatch(/not measured/i);
    expect(draft).toContain("N = max(40, ceil((z_{1-α} + z_{1-β})^2 · s_d^2 / Δ^2))");
    const report = readFileSync(join(root, "eval/reports/s0-g0.md"), "utf8");
    expect(report).toMatch(/not measured/);
    expect(report).toMatch(/G0 overall[\s\S]*not passed/i);
    expect(report).not.toMatch(/measured s_d\s*[:=]\s*\d/);
    expect(report).not.toContain("G2 passed");
  });

  it("keeps the hold-out tree disjoint and reports ITT plus the gate subset", async () => {
    const s0 = loadS0Tasks(join(root, "eval/fixtures-s0")).map((task) => task.id);
    const benchDir = join(root, "eval/fixtures-bench");
    const benchFiles = readdirSync(benchDir).filter((name) => name.endsWith(".json"));
    const benchIds = benchFiles.map((name) => {
      const parsed = JSON.parse(readFileSync(join(benchDir, name), "utf8")) as { id?: string };
      return parsed.id ?? name;
    });
    expect(s0.filter((id) => benchIds.includes(id))).toEqual([]);
    expect(new Set(s0).size).toBe(s0.length);
    const report = await runDeterministicS0(join(root, "eval/fixtures-s0"));
    expect(report.modelCalled).toBe(false);
    expect(report.quality).toEqual({ eVersusA: null, eVersusBPrime: null, sd: null });
    expect(report.controlPlaneTokenShare).toBeNull();
    expect(report.itt.ids).toEqual([...s0].sort());
    expect(report.gateAdmitted.ids).not.toContain("s0-small-note");
    expect(report.gateAdmitted.ids).toContain("s0-pool-timeout");
    expect(report.itt.ids.length).toBeGreaterThan(report.gateAdmitted.ids.length);
    const pool = report.rows.find((row) => row.id === "s0-pool-timeout");
    const critical = report.rows.find((row) => row.id === "s0-critical-config");
    const small = report.rows.find((row) => row.id === "s0-small-note");
    expect(pool?.B).toBe("stored_unverified");
    expect(pool?.E).toBe("observation_recorded");
    expect(critical?.E).toBe("pending");
    expect(small?.admitted).toBe(false);
    expect(report.rows.filter((row) => row.distractor).length).toBeGreaterThan(0);
  }, 180_000);
});
