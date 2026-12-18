import {
  type CompactionResult,
  type CompactionTurn,
  compactContext,
  type ReinjectionItem,
  stripThinkingBlocks,
  type TaintLevel,
  type TrustClass,
} from "@capsa/shared-types";
import {
  deactivateMessage,
  insertMessage,
  insertProvenanceEdge,
  listLedger,
  listMessages,
  nextMessageSeq,
  type StateStore,
  updateMessageText,
} from "@capsa/state-store";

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

function parseSources(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export async function applyMainCompaction(
  store: StateStore,
  input: { taskId: string; agentId: string; windowTokens: number; focus?: string },
): Promise<CompactionResult & { summaryMessageId: string }> {
  return store.immediate((db) => {
    const messages = listMessages(db, input.taskId, input.agentId).filter(
      (message) => message.is_active_branch !== 0,
    );
    const ledger = listLedger(db, input.taskId);
    const pinned = messages.filter(
      (message) =>
        message.role === "system" || message.trust_class === "L0" || message.trust_class === "D",
    );
    const pinnedIds = new Set(pinned.map((message) => message.message_id));
    const turns: CompactionTurn[] = messages
      .filter((message) => !pinnedIds.has(message.message_id))
      .map((message) => ({
        id: message.message_id,
        content: message.content_text ?? "",
        finalized: true,
        trustClass: asTrust(message.trust_class),
        taintLevel: asTaint(message.taint_level),
        taintSources: parseSources(message.taint_sources_json),
      }));
    const items: ReinjectionItem[] = [
      ...pinned.map((message) => ({
        id: message.message_id,
        group: message.trust_class === "D" ? ("decision" as const) : ("l0" as const),
        text: message.content_text ?? "",
        trustClass: asTrust(message.trust_class),
        kind: message.role === "system" ? "system" : "instruction",
        taintLevel: asTaint(message.taint_level),
        taintSources: parseSources(message.taint_sources_json),
      })),
      ...ledger.map((item) => ({
        id: item.item_id,
        group:
          item.kind === "constraint"
            ? ("constraint" as const)
            : item.kind === "observation" || item.kind === "assertion"
              ? ("fact" as const)
              : ("decision" as const),
        text: item.text_content,
        trustClass: item.trust_class === "F" ? ("F" as const) : ("D" as const),
        kind: item.kind,
        taintLevel: asTaint(item.taint_level),
        taintSources: parseSources(item.taint_sources_json),
      })),
    ];
    const result = compactContext({
      windowTokens: input.windowTokens,
      items,
      turns,
    });
    for (const message of pinned) {
      const stripped = stripThinkingBlocks(message.content_text ?? "");
      if (stripped.stripped) updateMessageText(db, message.message_id, stripped.text);
    }
    for (const turn of turns) deactivateMessage(db, turn.id);
    const focus = input.focus?.slice(0, 200);
    const note = [
      focus && focus.length > 0 ? `Focus: ${focus}` : "",
      `Compacted ${turns.length} turns. Thinking blocks removed: ${result.thinkingStripped}.`,
      result.dropped.length > 0
        ? `Reinjection dropped ${result.dropped.length} lower-priority items.`
        : "",
    ]
      .filter((line) => line.length > 0)
      .join("\n");
    const now = new Date().toISOString();
    const summaryMessageId = insertMessage(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      seq: nextMessageSeq(db, input.taskId, input.agentId),
      role: "assistant",
      trustClass: "L3",
      taintLevel: result.taintLevel,
      taintSources: result.taintSources,
      contentText: note,
      now,
    });
    for (const turn of turns) {
      insertProvenanceEdge(db, {
        taskId: input.taskId,
        srcType: "message",
        srcId: turn.id,
        dstType: "message",
        dstId: summaryMessageId,
        relation: "summarized_into",
        propagatedTaint: result.taintLevel,
        now,
      });
    }
    for (const item of ledger) {
      insertProvenanceEdge(db, {
        taskId: input.taskId,
        srcType: "ledger_item",
        srcId: item.item_id,
        dstType: "message",
        dstId: summaryMessageId,
        relation: "summarized_into",
        propagatedTaint: result.taintLevel,
        now,
      });
    }
    return { ...result, summaryMessageId };
  });
}
