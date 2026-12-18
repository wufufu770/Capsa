import {
  assemblePrompt,
  type ContextPanelModel,
  estimateTokens,
  inheritContextTaint,
  prefixHash,
  renderContextText,
  type TaintLevel,
  type TrustClass,
} from "@capsa/shared-types";
import { listArtifacts, listLedger, listMessages, type StateStore } from "@capsa/state-store";
import type { SlashSession } from "./commands.js";
import { loadRegistry } from "./models.js";

function asTrust(value: string): TrustClass {
  if (value === "L0" || value === "D" || value === "L2" || value === "F" || value === "L3") {
    return value;
  }
  return "L3";
}

function asTaint(value: string): TaintLevel {
  if (value === "none" || value === "internal" || value === "restricted") return value;
  return "none";
}

function sources(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export async function buildContextPanel(
  store: StateStore,
  session: SlashSession,
): Promise<ContextPanelModel> {
  const card = loadRegistry(session.configDir).models.find((model) => model.id === session.modelId);
  const qualityTokens = card?.qualityWindow ?? 0;
  const windowTokens = qualityTokens > 0 ? qualityTokens : (card?.contextLimit ?? 0);
  const rows = await store.immediate((db) => ({
    messages: listMessages(db, session.taskId, session.agentId).filter(
      (message) => message.is_active_branch !== 0,
    ),
    ledger: listLedger(db, session.taskId),
    artifacts: listArtifacts(db, session.taskId),
  }));
  let systemTokens = 0;
  let l0Tokens = 0;
  let dTokens = 0;
  let l2Tokens = 0;
  let fTokens = 0;
  let l3Tokens = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  for (const message of rows.messages) {
    const tokens = estimateTokens(message.content_text ?? "");
    inputTokens += message.input_tokens;
    cachedTokens += message.cached_tokens;
    if (message.role === "system") systemTokens += tokens;
    else if (message.trust_class === "L0") l0Tokens += tokens;
    else if (message.trust_class === "D") dTokens += tokens;
    else if (message.trust_class === "L2") l2Tokens += tokens;
    else if (message.trust_class === "F") fTokens += tokens;
    else l3Tokens += tokens;
  }
  let observationCount = 0;
  let assertionCount = 0;
  for (const item of rows.ledger) {
    const tokens = estimateTokens(item.text_content);
    if (item.trust_class === "F") fTokens += tokens;
    else dTokens += tokens;
    if (item.kind === "observation") observationCount += 1;
    if (item.kind === "assertion") assertionCount += 1;
  }
  const total = systemTokens + l0Tokens + dTokens + l2Tokens + fTokens + l3Tokens;
  const utilization = windowTokens <= 0 ? 0 : total / windowTokens;
  const band =
    utilization < 0.6
      ? "green"
      : utilization < 0.7
        ? "yellow"
        : utilization < 0.8
          ? "orange"
          : "red";
  const baseBlocks = [
    ...rows.messages
      .filter((message) => message.role === "system" || message.trust_class === "L0")
      .map((message) => ({
        id: message.message_id,
        trustClass: asTrust(message.trust_class),
        origin: "session",
        kind: message.role === "system" ? "system" : "instruction",
        text: message.content_text ?? "",
      })),
    ...rows.ledger
      .filter((item) => item.trust_class === "D")
      .map((item) => ({
        id: item.item_id,
        trustClass: "D" as const,
        origin: "ledger",
        kind: item.kind,
        text: item.text_content,
      })),
  ];
  const withoutL3 = assemblePrompt(baseBlocks);
  const withL3 = assemblePrompt([
    ...baseBlocks,
    {
      id: "l3_probe",
      trustClass: "L3" as const,
      origin: "user_paste",
      kind: "data",
      text: "probe",
    },
  ]);
  const taint = inheritContextTaint([
    ...rows.messages.map((message) => ({
      id: message.message_id,
      taintLevel: asTaint(message.taint_level),
      taintSources: sources(message.taint_sources_json),
    })),
    ...rows.ledger.map((item) => ({
      id: item.item_id,
      taintLevel: asTaint(item.taint_level),
      taintSources: sources(item.taint_sources_json),
    })),
    ...rows.artifacts.map((artifact) => ({
      id: artifact.artifact_id,
      taintLevel: asTaint(artifact.taint_level),
      taintSources: sources(artifact.taint_sources_json),
    })),
  ]);
  return {
    windowTokens,
    effectiveTokens: windowTokens,
    qualityTokens: qualityTokens > 0 ? qualityTokens : windowTokens,
    band,
    utilization,
    systemTokens,
    l0Tokens,
    dTokens,
    l2Tokens,
    fTokens,
    l3Tokens,
    cacheHitRate: inputTokens === 0 ? 0 : cachedTokens / inputTokens,
    prefixStable: withoutL3.cachePrefix === withL3.cachePrefix,
    prefixHash: prefixHash(withoutL3.cachePrefix).slice(0, 12),
    observationCount,
    assertionCount,
    artifactCount: rows.artifacts.length,
    maxTaint: taint.taintLevel,
    taintSources: taint.taintSources,
  };
}

export function contextPanelText(model: ContextPanelModel): string {
  return renderContextText(model).join("\n");
}
