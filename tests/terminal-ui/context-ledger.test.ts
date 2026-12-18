import { ASSERTION_BADGE, type ContextPanelModel, OBSERVATION_BADGE } from "@capsa/shared-types";
import {
  containsAnsi,
  ledgerBadgeLine,
  renderContextPanel,
  renderWorkspace,
  resolveTheme,
  visibleWidth,
  type WorkspaceModel,
} from "@capsa/terminal-ui";
import { describe, expect, it } from "vitest";

function panel(): ContextPanelModel {
  return {
    windowTokens: 160_000,
    effectiveTokens: 160_000,
    qualityTokens: 160_000,
    band: "green",
    utilization: 0.38,
    systemTokens: 1420,
    l0Tokens: 380,
    dTokens: 290,
    l2Tokens: 0,
    fTokens: 860,
    l3Tokens: 57_850,
    cacheHitRate: 0.842,
    prefixStable: true,
    prefixHash: "abc123def456",
    observationCount: 2,
    assertionCount: 1,
    artifactCount: 4,
    maxTaint: "restricted",
    taintSources: ["pii", "art_9"],
  };
}

function workspace(columns: number, theme = resolveTheme({ requested: "dark" })): WorkspaceModel {
  return {
    columns,
    theme,
    project: "my-backend",
    branch: "main",
    badge: "Native Secure",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinking: "med",
    mode: "exec",
    spentUsd: 0.14,
    budgetUsd: 20,
    headroomUsed: 0.38,
    transcript: [{ role: "assistant", text: "Two facts are on record." }],
    todos: [],
    ledger: [
      { itemId: "fact_17", kind: "observation", detail: "config/db.yaml L12-L13" },
      { itemId: "fact_18", kind: "assertion", detail: "pool leak hypothesis" },
    ],
    input: "",
    contextPanel: panel(),
  };
}

describe("ledger badges and the context panel", () => {
  it("renders observation and assertion badges as different marks", () => {
    expect(ledgerBadgeLine({ itemId: "fact_17", kind: "observation", detail: "db.yaml" })).toBe(
      `F fact_17 ${OBSERVATION_BADGE} db.yaml`,
    );
    const assertion = ledgerBadgeLine({
      itemId: "fact_18",
      kind: "assertion",
      detail: "hypothesis",
    });
    expect(assertion).toContain(ASSERTION_BADGE);
    expect(assertion).not.toContain("VERIFIED");
    const lines = renderWorkspace(workspace(100));
    expect(lines.some((line) => visibleWidth(line) > 100)).toBe(false);
    const joined = lines.join("\n");
    expect(joined).toContain(OBSERVATION_BADGE);
    expect(joined).toContain(ASSERTION_BADGE);
    const assertionLine = lines.find((line) => line.includes("fact_18"));
    expect(assertionLine).toContain(ASSERTION_BADGE);
    expect(assertionLine).not.toContain("VERIFIED");
    const overlay = renderContextPanel(panel(), 100);
    const overlayText = overlay.join("\n");
    expect(overlayText).toContain("/context");
    expect(overlayText).toContain("L0 user instructions");
    expect(overlayText).toContain("Green 38%");
    expect(overlayText).toContain("Prompt cache hit rate: 84.2%");
    expect(overlayText).toContain("prefix stable");
    expect(overlayText).toContain("Artifact manifest · 4");
    expect(overlayText).toContain("max taint restricted");
    expect(overlayText).toContain(`${OBSERVATION_BADGE} × 2`);
    const asserted = overlay.find((line) => line.includes("assertion"));
    expect(asserted).toContain(`${ASSERTION_BADGE} × 1`);
    expect(asserted).not.toContain("VERIFIED");
  });

  it("keeps the badges readable without color escapes", () => {
    const theme = resolveTheme({ env: { NO_COLOR: "1" } });
    const lines = renderWorkspace(workspace(100, theme));
    const raw = lines.join("\n");
    expect(containsAnsi(raw)).toBe(false);
    expect(raw).toContain(OBSERVATION_BADGE);
    expect(raw).toContain(ASSERTION_BADGE);
    expect(lines.some((line) => visibleWidth(line) > 100)).toBe(false);
  });
});
