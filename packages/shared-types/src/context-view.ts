import { budgetBand } from "./compaction.js";
import { ASSERTION_BADGE, OBSERVATION_BADGE } from "./ledger-graph.js";
import type { TaintLevel } from "./unions.js";

export interface ContextPanelModel {
  readonly windowTokens: number;
  readonly effectiveTokens: number;
  readonly qualityTokens: number;
  readonly band: "green" | "yellow" | "orange" | "red";
  readonly utilization: number;
  readonly systemTokens: number;
  readonly l0Tokens: number;
  readonly dTokens: number;
  readonly l2Tokens: number;
  readonly fTokens: number;
  readonly l3Tokens: number;
  readonly cacheHitRate: number;
  readonly prefixStable: boolean;
  readonly prefixHash: string;
  readonly observationCount: number;
  readonly assertionCount: number;
  readonly artifactCount: number;
  readonly maxTaint: TaintLevel;
  readonly taintSources: readonly string[];
}

export function formatTokens(value: number): string {
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}K`;
  return String(value);
}

function bandLabel(band: ContextPanelModel["band"]): string {
  return band.slice(0, 1).toUpperCase() + band.slice(1);
}

function share(tokens: number, windowTokens: number): string {
  if (windowTokens <= 0) return "0.0%";
  return `${((tokens / windowTokens) * 100).toFixed(1)}%`;
}

export function renderContextText(model: ContextPanelModel): string[] {
  const percent = Math.round(model.utilization * 100);
  const nextAt = Math.floor(model.windowTokens * 0.7);
  const sources = model.taintSources.length > 0 ? model.taintSources.join(", ") : "(none)";
  const prefix = model.prefixStable ? "prefix stable" : "prefix shifted";
  return [
    `── /context · window ${formatTokens(model.windowTokens)} (effective ${formatTokens(model.effectiveTokens)}, quality ${formatTokens(model.qualityTokens)}) · ${bandLabel(model.band)} ${percent}% ──`,
    `System + static tools  ${model.systemTokens} tok  (${share(model.systemTokens, model.windowTokens)})`,
    `L0 user instructions  ${model.l0Tokens} tok  (${share(model.l0Tokens, model.windowTokens)})`,
    `D constraints & decisions  ${model.dTokens} tok  (${share(model.dTokens, model.windowTokens)})`,
    `F verified facts (${model.observationCount + model.assertionCount} active)  ${model.fTokens} tok  (${share(model.fTokens, model.windowTokens)})`,
    `L2 task instructions  ${model.l2Tokens} tok  (${share(model.l2Tokens, model.windowTokens)})`,
    `L3 untrusted data  ${model.l3Tokens} tok  (${share(model.l3Tokens, model.windowTokens)})`,
    `F observation ${OBSERVATION_BADGE} × ${model.observationCount}`,
    `F assertion ${ASSERTION_BADGE} × ${model.assertionCount}`,
    `Artifact manifest · ${model.artifactCount}`,
    `Prompt cache hit rate: ${(model.cacheHitRate * 100).toFixed(1)}% · ${prefix} · ${model.prefixHash}`,
    `Next compaction at 70% (Orange, ${formatTokens(nextAt)})`,
    `max taint ${model.maxTaint} · sources ${sources}`,
    "[c] Compact now   [r] Review Ledger   [Esc] Close",
  ];
}

export { budgetBand };
