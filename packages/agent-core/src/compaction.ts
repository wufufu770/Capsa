import { wrapWithTrust } from "./prompts.ts";
import type { LedgerItem, ModelCompleteRequest, ModelGateway, ModelResponse, TaintedMessage } from "@capsa/shared-types";
import { maxTaintOf } from "@capsa/shared-types";
import {
  buildStructuredCompactionRecord,
  renderStructuredCompactionRecord,
  renderStructuredTranscriptMessage,
  type CompactionToolRow,
  type StructuredCompactionRecord,
} from "./compaction-record.ts";
import {
  formatIntegrityFailures,
  pendingToolCallIds,
  verifyCompactionIntegrity,
  type CompactionIntegrityFailure,
  type CompactionIntegrityReport,
} from "./compaction-integrity.ts";

export * from "./compaction-record.ts";
export * from "./compaction-integrity.ts";

/**
 * Native compaction (spec §6.1) - context is summarized by the model itself
 * (routed to the `compaction` model role), never by a lossy local heuristic.
 *
 * Invariants:
 *  - Constraints (D: constraint/decision) are NEVER summarized. They are
 *    re-injected verbatim after compaction.
 *  - Recent turns are kept whole (tail).
 *  - Assistant reasoning blocks are stripped (they are not context).
 *  - Open tool calls are preserved so the loop never loses a pending call.
 *  - Taint is inherited: the summary carries the max taint of the summarized
 *    messages (a summary of restricted data is restricted).
 */
export interface CompactionAnchor {
  goal: string;
  constraintsVersion: number;
  ledgerVersion: number;
  verifiedFacts?: LedgerItem[];
  todos?: { content: string; status: string }[];
}

export interface CompactionInput {
  taskId: string;
  agentId: string;
  messages: TaintedMessage[];
  constraints: LedgerItem[];
  /** Active user/main decisions (D) re-injected verbatim alongside constraints. */
  decisions?: LedgerItem[];
  window: number;
  /** Keep the most recent N messages untouched (default 6). */
  keepTail?: number;
  /** Provider/model routing for the compaction role. */
  providerId: string;
  modelId: string;
  egressClass: ModelCompleteRequest["egressClass"];
  /** Optional focus hint for a manual `/compact <focus>`. */
  focus?: string;
  /** Optional read-only Task Anchor projection (tasks + ledger + todos) re-injected after compaction. */
  anchor?: CompactionAnchor;
  /** Optional tool-call rows (status + CAS artifact ids) used to make tool results traceable. */
  toolRows?: CompactionToolRow[];
  /**
   * Test seam: transform the candidate before integrity verification, to prove
   * that a lossy candidate is rejected. Never set by the runtime.
   */
  candidateTransform?: (messages: TaintedMessage[]) => TaintedMessage[];
}

export interface CompactionResult {
  messages: TaintedMessage[];
  summary: TaintedMessage;
  beforeTokens: number;
  afterTokens: number;
  reinjectedTokens: number;
  strippedReasoning: number;
  /** Messages that were summarized into `summary` (for provenance tracking). */
  summarizedCount: number;
  /** False when integrity verification rejected the candidate; `messages` is then the original history. */
  accepted: boolean;
  integrity: CompactionIntegrityReport;
  /** Structured record built before compaction and embedded in the summary when accepted. */
  record: StructuredCompactionRecord;
}

export type { CompactionIntegrityFailure };

export const COMPACTION_SYSTEM_PROMPT = `You are the context compactor of a coding agent.
Summarize the conversation below into a compact working brief.
Keep: the user's goal, files touched, decisions made, current state, failing tests and exact errors, open questions, and the next concrete step.
Drop: pleasantries, repeated output, long file contents (refer to them by path and line range), and your own reasoning.
Never invent facts. Never restate constraints - they are re-injected separately.
Output plain text, at most 400 words.`;

export class NativeCompactor {
  constructor(
    private readonly gateway: ModelGateway,
    private readonly estimate: (text: string) => number,
  ) {}

  /** Split messages into the part to summarize and the tail to keep. */
  split(messages: TaintedMessage[], keepTail: number): { head: TaintedMessage[]; tail: TaintedMessage[] } {
    // Never split an assistant tool_call from its tool result.
    let cut = Math.max(0, messages.length - keepTail);
    while (cut > 0 && messages[cut]?.role === "tool") cut--;
    // Never summarize an assistant turn whose tool calls are still pending.
    const pending = new Set(pendingToolCallIds(messages));
    if (pending.size > 0) {
      for (let i = 0; i < cut; i++) {
        const m = messages[i]!;
        if (m.role === "assistant" && m.toolCalls?.some((c) => pending.has(c.id))) {
          cut = i;
          break;
        }
      }
    }
    return { head: messages.slice(0, cut), tail: messages.slice(cut) };
  }

  async compact(input: CompactionInput): Promise<CompactionResult> {
    const { head, tail } = this.split(input.messages, input.keepTail ?? 6);
    const stripped = head.filter((m) => m.reasoning !== undefined).length;
    const beforeTokens = input.messages.reduce((sum, m) => sum + this.estimate(m.content), 0);

    const record = buildStructuredCompactionRecord({
      taskId: input.taskId,
      agentId: input.agentId,
      messages: input.messages,
      constraints: input.constraints,
      decisions: input.decisions ?? [],
      ...(input.anchor ? { anchor: input.anchor } : {}),
      ...(input.toolRows ? { toolRows: input.toolRows } : {}),
    });
    const recordText = renderStructuredCompactionRecord(record);

    const transcript = head.map(renderStructuredTranscriptMessage).join("\n\n");

    const response: ModelResponse = await this.gateway.complete({
      taskId: input.taskId,
      agentId: input.agentId,
      role: "compaction",
      providerId: input.providerId,
      modelId: input.modelId,
      egressClass: input.egressClass,
      messages: [
        {
          role: "user",
          trustClass: "L3",
          taintLevel: maxTaintOf(head.map((m) => m.taintLevel)),
          taintSources: [...new Set(head.flatMap((m) => m.taintSources))],
          content: `<structured_record>
${recordText}
</structured_record>
<conversation>
${transcript}
</conversation>`,
        },
      ],
      maxTaintInContext: maxTaintOf(head.map((m) => m.taintLevel)),
      taintSources: [...new Set(head.flatMap((m) => m.taintSources))],
      systemPrompt: input.focus ? `${COMPACTION_SYSTEM_PROMPT}
The user asked to focus on: ${input.focus}` : COMPACTION_SYSTEM_PROMPT,
      tools: [],
      maxOutputTokens: 1200,
    });

    const summaryHasUntrusted = head.some((m) => m.trustClass === "L3");
    const summary: TaintedMessage = {
      role: "user",
      trustClass: summaryHasUntrusted ? "L3" : "L2",
      taintLevel: maxTaintOf(head.map((m) => m.taintLevel)),
      taintSources: [...new Set(head.flatMap((m) => m.taintSources))],
      content: `<context_summary>\n${recordText}\n${response.text.trim()}\n</context_summary>`,
    };

    // Re-inject active constraints and decisions verbatim (never summarized) in D ledger_directive tags.
    const seenIds = new Set<string>();
    const directives = [...input.constraints, ...(input.decisions ?? [])].filter((c) => {
      if (c.status !== "active" || (c.kind !== "constraint" && c.kind !== "decision")) return false;
      if (seenIds.has(c.itemId)) return false;
      seenIds.add(c.itemId);
      return true;
    });
    const anchorLines: string[] = [];
    if (input.anchor) {
      anchorLines.push(`Task Anchor (constraints_v=${input.anchor.constraintsVersion}, ledger_v=${input.anchor.ledgerVersion})`);
      if (input.anchor.goal) anchorLines.push(`Goal: ${input.anchor.goal}`);
    }
    for (const c of directives) {
      anchorLines.push(`- (${c.kind}) ${c.textContent}`);
    }
    if (input.anchor?.verifiedFacts && input.anchor.verifiedFacts.length > 0) {
      for (const f of input.anchor.verifiedFacts.slice(0, 15)) {
        const clipped = f.textContent.length > 300 ? `${f.textContent.slice(0, 297)}...` : f.textContent;
        anchorLines.push(`- (${f.kind}) ${clipped}`);
      }
    }
    if (input.anchor?.todos && input.anchor.todos.length > 0) {
      for (const t of input.anchor.todos) {
        anchorLines.push(`- [todo:${t.status}] ${t.content}`);
      }
    }
    const directiveText = anchorLines.join("\n");
    const anchorFactTaint = maxTaintOf((input.anchor?.verifiedFacts ?? []).map((f) => f.taintLevel));
    const anchorFactSources = [...new Set((input.anchor?.verifiedFacts ?? []).flatMap((f) => f.taintSources))];
    const reinjected: TaintedMessage[] = directiveText
      ? [
          {
            role: "user",
            trustClass: "D",
            taintLevel: anchorFactTaint,
            taintSources: anchorFactSources,
            content: wrapWithTrust(directiveText, "D", { origin: "compaction" }),
          },
        ]
      : [];

    let messages = [summary, ...reinjected, ...tail.map((m) => ({ ...m, reasoning: undefined }))];
    if (input.candidateTransform) messages = input.candidateTransform(messages);
    const integrity = verifyCompactionIntegrity(messages, { taskId: input.taskId, record, original: input.messages });
    if (!integrity.ok) {
      // Reject: hand back the untouched original history.
      return {
        messages: [...input.messages],
        summary,
        beforeTokens,
        afterTokens: beforeTokens,
        reinjectedTokens: 0,
        strippedReasoning: 0,
        summarizedCount: 0,
        accepted: false,
        integrity,
        record,
      };
    }
    const afterTokens = messages.reduce((sum, m) => sum + this.estimate(m.content), 0);
    const reinjectedTokens = reinjected.reduce((sum, m) => sum + this.estimate(m.content), 0);

    return { messages, summary, beforeTokens, afterTokens, reinjectedTokens, strippedReasoning: stripped, summarizedCount: head.length, accepted: true, integrity, record };
  }
}
