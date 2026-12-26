import { wrapWithTrust } from "./prompts.ts";
import type {
  ModelCompleteRequest,
  ModelGateway,
  ModelResponse,
  ModelToolCall,
  RuntimeEvent,
  TaintedMessage,
  SteeringInput,
  ToolDefinition,
  ToolGateway,
} from "@capsa/shared-types";
import { maxTaintOf } from "@capsa/shared-types";
import { computeHeadroom, shouldCompact, type HeadroomState } from "./headroom.ts";
import { buildContextSnapshot } from "./context-builder.ts";
import { formatIntegrityFailures, type CompactionAnchor, type CompactionResult, type CompactionToolRow, type NativeCompactor } from "./compaction.ts";

export interface AgentLoopDeps {
  modelGateway: ModelGateway;
  toolGateway: ToolGateway;
  tools: ToolDefinition[];
  emit?: (event: RuntimeEvent) => void;
  compactor?: NativeCompactor;
  /** Constraints re-injected after compaction. */
  constraints?: () => import("@capsa/shared-types").LedgerItem[];
  /** Decisions re-injected after compaction. */
  decisions?: () => import("@capsa/shared-types").LedgerItem[];
  /** Optional dynamic system prompt builder (re-evaluated per turn so new verified ledger facts flow into Main). */
  systemPromptProvider?: () => string;
  /** Optional read-only Task Anchor provider for compaction re-injection. */
  anchor?: () => CompactionAnchor;
  /** Optional section texts embedded in systemPrompt for /context breakdown attribution. */
  contextSections?: () => { skillIndexText?: string; ledgerText?: string };
  /** Optional callback invoked after automatic compaction (e.g. for provenance recording). */
  onCompacted?: (result: CompactionResult) => Promise<void> | void;
  /** Optional tool-call rows (status + CAS artifact ids) for the structured compaction record. */
  compactionToolRows?: () => CompactionToolRow[];
  /** Called when compaction integrity verification rejects the candidate (original history kept). */
  onCompactionRejected?: (result: CompactionResult) => Promise<void> | void;
  /** Optional steering queue drained at safe message boundaries (after completed tool results). */
  drainSteering?: () => (string | SteeringInput)[];
  /**
   * Called at the safe message boundary after every tool result of the turn is
   * in history and BEFORE queued steering is drained, so the runtime can persist
   * the tool results first.
   */
  beforeSteeringDrain?: () => Promise<void> | void;
  /** Called after steering inputs were injected into history (still at the safe boundary). */
  onSteeringInjected?: (inputs: readonly SteeringInput[]) => Promise<void> | void;
  now?: () => number;
}

export interface AgentLoopConfig {
  taskId: string;
  agentId: string;
  role: "main" | "branch" | "stage_b";
  /** Execution mode enforced by the Tool Gateway (plan is read-only). */
  mode?: "plan" | "exec";
  providerId: string;
  modelId: string;
  egressClass: ModelCompleteRequest["egressClass"];
  window: number;
  systemPrompt: string;
  maxTurns?: number;
  maxOutputTokens?: number;
  reservedOutput?: number;
  /** Cooperative cancellation; checked before each model/tool call. */
  signal?: AbortSignal;
  /** Tool names safe to run concurrently when emitted together in one turn (e.g. read-only "delegate"). */
  parallelToolNames?: readonly string[];
  /** Maximum concurrent tool invocations for parallelToolNames (derived from slot limit). */
  maxParallelTools?: number;
}

export interface TurnResult {
  text: string;
  toolCalls: ModelToolCall[];
  usage: ModelResponse["usage"];
  finishReason: ModelResponse["finishReason"];
  headroom: HeadroomState;
  compacted: boolean;
}

/** Runtime control decisions made between turns (never by the model). */
export type LoopCheckpoint = "continue" | "stop" | "pause";

export interface AgentLoopHooks {
  /** Called between turns; the runtime (not the model) decides to stop. */
  checkpoint?: (turn: number) => Promise<LoopCheckpoint> | LoopCheckpoint;
  /** Called before a tool is dispatched (e.g. for delegation gating). */
  beforeTool?: (call: ModelToolCall) => Promise<"proceed" | "skip"> | "proceed" | "skip";
}

/**
 * Agent Loop (spec §6.2): Think -> Act -> Observe, single-turn per iteration.
 * The loop only stops on: no tool calls, max turns, an explicit runtime
 * checkpoint, or a red headroom band after a failed compaction.
 */
export class AgentLoop {
  private readonly history: TaintedMessage[] = [];
  private turn = 0;

  constructor(
    private readonly deps: AgentLoopDeps,
    private readonly config: AgentLoopConfig,
  ) {}

  get messages(): readonly TaintedMessage[] {
    return this.history;
  }

  push(message: TaintedMessage): void {
    this.history.push(message);
  }

  /** Replace the whole history in place (manual compaction keeps the array identity). */
  replaceMessages(messages: readonly TaintedMessage[]): void {
    this.history.splice(0, this.history.length, ...messages);
  }

  /**
   * Drain queued steering without altering the text: order is preserved and only
   * empty strings are dropped (no trim, so indentation / trailing newlines in
   * code blocks survive).
   */
  takeSteering(): SteeringInput[] {
    const raw = this.deps.drainSteering?.() ?? [];
    const out: SteeringInput[] = [];
    for (const item of raw) {
      const input: SteeringInput = typeof item === "string" ? { text: item, source: "steering" } : item;
      if (typeof input.text !== "string" || input.text.length === 0) continue;
      out.push({ ...input, source: "steering" });
    }
    return out;
  }

  /** Inject steering inputs as independent L0 user messages (never as tool results). */
  injectSteering(inputs: readonly SteeringInput[]): void {
    for (const input of inputs) {
      this.history.push({
        role: "user",
        trustClass: "L0",
        taintLevel: "none",
        taintSources: [],
        content: input.text,
        source: "steering",
      });
    }
  }

  headroom(extraText = ""): HeadroomState {
    const activeSystemPrompt = this.deps.systemPromptProvider ? this.deps.systemPromptProvider() : this.config.systemPrompt;
    const sections = this.deps.contextSections?.();
    const built = buildContextSnapshot({
      systemPrompt: activeSystemPrompt,
      tools: this.deps.tools,
      messages: this.history,
      ...(sections?.skillIndexText ? { skillIndexText: sections.skillIndexText } : {}),
      ...(sections?.ledgerText ? { ledgerText: sections.ledgerText } : {}),
      ...(extraText ? { extraText } : {}),
    });
    return computeHeadroom({
      window: this.config.window,
      used: built.totalTokens,
      reservedOutput: this.config.reservedOutput ?? this.config.maxOutputTokens ?? 2048,
      breakdown: built.breakdown,
    });
  }

  async run(hooks: AgentLoopHooks = {}): Promise<TurnResult[]> {
    const results: TurnResult[] = [];
    const maxTurns = this.config.maxTurns ?? 40;
    while (this.turn < maxTurns) {
      if (this.config.signal?.aborted) throw new Error("ABORTED");
      const checkpoint = await hooks.checkpoint?.(this.turn);
      if (checkpoint === "stop" || checkpoint === "pause") break;

      // 1. Headroom + compaction at a safe boundary.
      let compacted = false;
      let state = this.headroom();
      if (shouldCompact(state) && this.deps.compactor) {
        const constraints = this.deps.constraints?.() ?? [];
        const decisions = this.deps.decisions?.() ?? [];
        const anchor = this.deps.anchor?.();
        const result = await this.deps.compactor.compact({
          taskId: this.config.taskId,
          agentId: this.config.agentId,
          messages: this.history,
          constraints,
          decisions,
          window: this.config.window,
          providerId: this.config.providerId,
          modelId: this.config.modelId,
          egressClass: this.config.egressClass,
          ...(anchor ? { anchor } : {}),
          ...(this.deps.compactionToolRows ? { toolRows: this.deps.compactionToolRows() } : {}),
        });
        if (result.accepted) {
          this.history.splice(0, this.history.length, ...result.messages);
          await this.deps.onCompacted?.(result);
          compacted = true;
        } else {
          // Integrity verification failed: keep the original history unchanged.
          await this.deps.onCompactionRejected?.(result);
          const reason = formatIntegrityFailures(result.integrity.failures);
          this.deps.emit?.({
            type: "notice",
            level: "warn",
            text: `compaction rejected, original history kept: ${reason}`,
          });
          this.deps.emit?.({
            type: "compaction",
            agentId: this.config.agentId,
            beforeTokens: result.beforeTokens,
            afterTokens: result.afterTokens,
            reinjectedTokens: 0,
            status: "rejected",
            reason,
          });
        }
        state = this.headroom();
        if (result.accepted) {
          this.deps.emit?.({
            type: "compaction",
            agentId: this.config.agentId,
            beforeTokens: result.beforeTokens,
            afterTokens: result.afterTokens,
            reinjectedTokens: result.reinjectedTokens,
            status: "committed",
          });
        }
      }
      this.deps.emit?.({
        type: "headroom",
        agentId: this.config.agentId,
        used: state.used,
        window: state.window,
        band: state.band,
        ...(state.breakdown ? { breakdown: state.breakdown } : {}),
      });

      // 2. Think: stream through the Model Gateway when supported, else fall back to complete().
      this.deps.emit?.({ type: "message_start", agentId: this.config.agentId, role: "assistant" });
      const req: ModelCompleteRequest = {
        taskId: this.config.taskId,
        agentId: this.config.agentId,
        role: this.config.role === "branch" ? "branch" : this.config.role === "stage_b" ? "stage_b" : "main",
        providerId: this.config.providerId,
        modelId: this.config.modelId,
        egressClass: this.config.egressClass,
        messages: this.history,
        maxTaintInContext: maxTaintOf(this.history.map((m) => m.taintLevel)),
        taintSources: [...new Set(this.history.flatMap((m) => m.taintSources))],
        systemPrompt: this.deps.systemPromptProvider ? this.deps.systemPromptProvider() : this.config.systemPrompt,
        tools: this.deps.tools.map((t) => ({ name: t.name, description: t.description, jsonSchema: t.jsonSchema })),
        maxOutputTokens: this.config.maxOutputTokens,
        ...(this.config.signal ? { signal: this.config.signal } : {}),
      };

      let response: ModelResponse;
      const invalidToolCalls: { id: string; name: string; error: string }[] = [];

      if (this.deps.modelGateway.stream) {
        let text = "";
        let reasoning = "";
        let thinkingStarted = false;
        let thinkingStartedAt = 0;
        const partialCalls = new Map<number, { id?: string; name?: string; argsText: string }>();
        const usage: ModelResponse["usage"] = {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          retryTokens: 0,
          costUsd: 0,
        };
        let finishReason: ModelResponse["finishReason"] = "stop";
        let streamDone = false;

        try {
          for await (const chunk of this.deps.modelGateway.stream(req)) {
            if (this.config.signal?.aborted) throw new Error("ABORTED");
            if (chunk.deltaReasoning) {
              if (!thinkingStarted) {
                thinkingStarted = true;
                thinkingStartedAt = (this.deps.now ?? Date.now)();
                this.deps.emit?.({ type: "thinking_start", agentId: this.config.agentId });
              }
              reasoning += chunk.deltaReasoning;
              this.deps.emit?.({ type: "thinking_delta", agentId: this.config.agentId, text: chunk.deltaReasoning });
            }
            if (chunk.deltaText) {
              text += chunk.deltaText;
              this.deps.emit?.({ type: "text_delta", agentId: this.config.agentId, text: chunk.deltaText });
            }
            if (chunk.toolCallDelta) {
              const { index, id, name, argsText } = chunk.toolCallDelta;
              const entry = partialCalls.get(index) ?? { argsText: "" };
              if (id) entry.id = id;
              if (name) entry.name = name;
              if (argsText) entry.argsText += argsText;
              partialCalls.set(index, entry);
            }
            if (chunk.usage) {
              if (chunk.usage.inputTokens !== undefined) usage.inputTokens = chunk.usage.inputTokens;
              if (chunk.usage.outputTokens !== undefined) usage.outputTokens = chunk.usage.outputTokens;
              if (chunk.usage.reasoningTokens !== undefined) usage.reasoningTokens = chunk.usage.reasoningTokens;
              if (chunk.usage.cachedTokens !== undefined) usage.cachedTokens = chunk.usage.cachedTokens;
              if (chunk.usage.cachedTokensMeasured !== undefined) usage.cachedTokensMeasured = chunk.usage.cachedTokensMeasured;
              if (chunk.usage.retryTokens !== undefined) usage.retryTokens = chunk.usage.retryTokens;
              if (chunk.usage.costUsd !== undefined) usage.costUsd = chunk.usage.costUsd;
            }
            if (chunk.finishReason) finishReason = chunk.finishReason;
            if (chunk.done) streamDone = true;
          }
          if (!streamDone && this.config.signal?.aborted) throw new Error("ABORTED");
        } catch (err) {
          if (thinkingStarted) {
            this.deps.emit?.({
              type: "thinking_end",
              agentId: this.config.agentId,
              durationMs: Math.max(0, (this.deps.now ?? Date.now)() - thinkingStartedAt),
              tokens: usage.reasoningTokens,
            });
          }
          // Stream interrupted: preserve any partial text marked incomplete, and NEVER execute half-received tool calls.
          if (text.length > 0 || reasoning.length > 0) {
            this.history.push({
              role: "assistant",
              trustClass: "L0",
              taintLevel: "none",
              taintSources: [],
              content: text,
              ...(reasoning ? { reasoning } : {}),
              incomplete: true,
            });
          }
          throw err;
        }

        if (thinkingStarted) {
          this.deps.emit?.({
            type: "thinking_end",
            agentId: this.config.agentId,
            durationMs: Math.max(0, (this.deps.now ?? Date.now)() - thinkingStartedAt),
            tokens: usage.reasoningTokens,
          });
        }

        // Validate assembled tool calls against JSON syntax & tool schema before executing.
        const toolCalls: ModelToolCall[] = [];
        const sortedIndices = [...partialCalls.keys()].sort((a, b) => a - b);
        for (const idx of sortedIndices) {
          const entry = partialCalls.get(idx)!;
          const callId = entry.id || `call_${this.turn}_${idx}`;
          const callName = entry.name?.trim() || "";
          if (!callName) {
            invalidToolCalls.push({ id: callId, name: "(missing)", error: "tool call missing function name" });
            continue;
          }
          let parsedArgs: unknown;
          try {
            parsedArgs = entry.argsText.trim() ? JSON.parse(entry.argsText) : {};
          } catch (e) {
            invalidToolCalls.push({
              id: callId,
              name: callName,
              error: `invalid tool call JSON arguments: ${e instanceof Error ? e.message : String(e)}`,
            });
            continue;
          }
          if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
            invalidToolCalls.push({ id: callId, name: callName, error: "tool call arguments must be a JSON object" });
            continue;
          }
          const argsObj = parsedArgs as Record<string, unknown>;
          const toolDef = this.deps.tools.find((t) => t.name === callName);
          const reqFields = Array.isArray(toolDef?.jsonSchema?.required)
            ? (toolDef!.jsonSchema.required as unknown[]).filter((k): k is string => typeof k === "string")
            : [];
          const missing = reqFields.filter((k) => argsObj[k] === undefined);
          if (missing.length > 0) {
            invalidToolCalls.push({
              id: callId,
              name: callName,
              error: `missing required argument(s): ${missing.join(", ")}`,
            });
            continue;
          }
          toolCalls.push({ id: callId, name: callName, args: argsObj });
        }

        response = {
          text,
          ...(reasoning ? { reasoning } : {}),
          toolCalls,
          usage,
          finishReason: toolCalls.length > 0 ? "tool_calls" : finishReason,
          providerId: this.config.providerId,
          modelId: this.config.modelId,
          egressClass: this.config.egressClass,
        };
        const ctxTaint = maxTaintOf(this.history.map((m) => m.taintLevel));
        const ctxTaintSources = [...new Set(this.history.filter((m) => m.taintLevel !== "none").flatMap((m) => m.taintSources))];
        this.history.push({
          role: "assistant",
          trustClass: "L3",
          taintLevel: ctxTaint,
          taintSources: ctxTaintSources,
          content: response.text,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
          ...(response.reasoning ? { reasoning: response.reasoning } : {}),
        });
        this.deps.emit?.({ type: "usage", agentId: this.config.agentId, usage: response.usage });
      } else {
        response = await this.deps.modelGateway.complete(req);
        const ctxTaint = maxTaintOf(this.history.map((m) => m.taintLevel));
        const ctxTaintSources = [...new Set(this.history.filter((m) => m.taintLevel !== "none").flatMap((m) => m.taintSources))];
        this.history.push({
          role: "assistant",
          trustClass: "L3",
          taintLevel: ctxTaint,
          taintSources: ctxTaintSources,
          content: response.text,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
          ...(response.reasoning ? { reasoning: response.reasoning } : {}),
        });
        if (response.reasoning) {
          this.deps.emit?.({ type: "thinking_start", agentId: this.config.agentId });
          this.deps.emit?.({ type: "thinking_delta", agentId: this.config.agentId, text: response.reasoning });
          this.deps.emit?.({ type: "thinking_end", agentId: this.config.agentId, durationMs: 0, tokens: response.usage.reasoningTokens });
        }
        if (response.text) this.deps.emit?.({ type: "text_delta", agentId: this.config.agentId, text: response.text });
        this.deps.emit?.({ type: "usage", agentId: this.config.agentId, usage: response.usage });
      }

      // Report any schema-invalid tool calls without executing them.
      for (const bad of invalidToolCalls) {
        this.deps.emit?.({ type: "notice", level: "warn", text: `skipped invalid tool call ${bad.name}: ${bad.error}` });
      }

      // 3. Act + Observe: tools go through the Tool Gateway only.
      // Consecutive read-only parallelizable calls (e.g. `delegate`) run concurrently up to
      // `maxParallelTools` while preserving deterministic result order in history.
      const parallelSet = new Set(this.config.parallelToolNames ?? []);
      const maxParallel = Math.max(1, this.config.maxParallelTools ?? 1);
      const signal = this.config.signal;
      const isCancellable = (name: string): boolean => this.deps.tools.find((t) => t.name === name)?.cancellable === true;
      const cancelledMessage = (call: ModelToolCall, detail: string): TaintedMessage => ({
        role: "tool",
        trustClass: "L0",
        taintLevel: "none",
        taintSources: [],
        content: JSON.stringify({ status: "cancelled", tool: call.name, reason: "cancelled by user", detail }),
        toolCallId: call.id,
        toolName: call.name,
      });
      const skippedMessage = (call: ModelToolCall): TaintedMessage => ({
        role: "tool",
        trustClass: "L0",
        taintLevel: "none",
        taintSources: [],
        content: JSON.stringify({ status: "skipped", tool: call.name, reason: "skipped by runtime gate" }),
        toolCallId: call.id,
        toolName: call.name,
      });

      const executeOneCall = async (call: ModelToolCall): Promise<TaintedMessage | null> => {
        if (signal?.aborted) {
          // Not started: record a cancelled result so the call never stays pending.
          this.deps.emit?.({ type: "tool_end", agentId: this.config.agentId, callId: call.id, toolName: call.name, ok: false, durationMs: 0, summary: "cancelled before start", outcomeStatus: "cancelled" });
          return cancelledMessage(call, "cancelled before the tool started");
        }
        const gate = (await hooks.beforeTool?.(call)) ?? "proceed";
        if (gate === "skip") {
          this.deps.emit?.({ type: "tool_end", agentId: this.config.agentId, callId: call.id, toolName: call.name, ok: false, durationMs: 0, summary: "skipped", outcomeStatus: "skipped" });
          return skippedMessage(call);
        }
        const startedAt = Date.now();
        const cancellable = isCancellable(call.name);
        let abortNoticed = false;
        const onAbort = (): void => {
          if (abortNoticed) return;
          abortNoticed = true;
          if (cancellable) {
            this.deps.emit?.({ type: "notice", level: "info", text: `cancelling ${call.name} (supports cancellation)` });
          } else {
            this.deps.emit?.({
              type: "notice",
              level: "warn",
              text: `${call.name} does not support cancellation; waiting for it to finish (not stopped)`,
            });
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.deps.emit?.({ type: "tool_start", agentId: this.config.agentId, callId: call.id, toolName: call.name, args: call.args });
        let outcome;
        try {
          outcome = await this.deps.toolGateway.invoke({
            taskId: this.config.taskId,
            agentId: this.config.agentId,
            callSeq: this.turn,
            toolName: call.name,
            args: call.args,
            mode: this.config.mode ?? "exec",
            signal: signal ?? new AbortController().signal,
          });
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
        const abortedNow = signal?.aborted === true;
        // A cancellable tool that did not complete after a cancel request is recorded as cancelled.
        // A non-cancellable tool always keeps its real result (it was never stopped).
        const cancelled =
          abortedNow &&
          ((cancellable && outcome.status !== "completed") ||
            (outcome.status === "denied" && (outcome.denyReason ?? "") === "cancelled"));
        const ok = outcome.status === "completed" && !cancelled;
        const outcomeStatus: "completed" | "failed" | "cancelled" | "denied" = cancelled
          ? "cancelled"
          : outcome.status === "completed"
            ? "completed"
            : outcome.status === "denied"
              ? "denied"
              : "failed";
        this.deps.emit?.({
          type: "tool_end",
          agentId: this.config.agentId,
          callId: call.id,
          toolName: call.name,
          ok,
          durationMs: Date.now() - startedAt,
          summary: cancelled ? "cancelled" : ok ? (outcome.outputText ?? "").slice(0, 200) : (outcome.denyReason ?? outcome.status),
          outcomeStatus,
        });
        if (cancelled) {
          const partial = outcome.outputText ?? outcome.denyReason ?? "";
          return cancelledMessage(call, partial ? `stopped after cancellation request: ${partial.slice(0, 1500)}` : "stopped after cancellation request");
        }
        if (abortedNow && !cancellable) {
          this.deps.emit?.({
            type: "notice",
            level: "info",
            text: `${call.name} finished normally after the cancellation request; its real result was recorded`,
          });
        }
        const denied = outcome.status === "denied";
        let toolContent: string;
        if (denied) {
          toolContent = outcome.denyReason ?? outcome.outputText ?? "";
        } else {
          const rawOutput =
            outcome.status === "completed" && outcome.replayed && (!outcome.outputText || outcome.outputText.length === 0)
              ? `[replay_miss: cached output for ${call.name} was unavailable]`
              : (outcome.outputText ?? outcome.denyReason ?? "");
          // load_skill carries its own trust wrapper (builtin vs L3); all other tool outputs are L3 untrusted data.
          toolContent =
            call.name === "load_skill"
              ? rawOutput
              : wrapWithTrust(rawOutput, "L3", { origin: "tool", tool: call.name });
        }
        return {
          role: "tool",
          // Denial reasons (policy / plan mode / "Deny with reason") are runtime-authored
          // instructions and must reach the model as L0, not as untrusted tool data.
          trustClass: denied ? "L0" : "L3",
          taintLevel: denied ? "none" : outcome.taintLevel,
          taintSources: denied ? [] : outcome.taintLevel === "none" ? [] : [`tool:${call.name}`],
          content: toolContent,
          toolCallId: call.id,
          toolName: call.name,
        };
      };

      let idx = 0;
      while (idx < response.toolCalls.length) {
        const first = response.toolCalls[idx]!;
        if (maxParallel > 1 && parallelSet.has(first.name)) {
          const batch: ModelToolCall[] = [first];
          let j = idx + 1;
          while (j < response.toolCalls.length && parallelSet.has(response.toolCalls[j]!.name)) {
            batch.push(response.toolCalls[j]!);
            j++;
          }
          if (batch.length > 1) {
            const ordered: (TaintedMessage | null)[] = new Array(batch.length).fill(null);
            let cursor = 0;
            const worker = async (): Promise<void> => {
              while (true) {
                const pos = cursor++;
                if (pos >= batch.length) return;
                try {
                  ordered[pos] = await executeOneCall(batch[pos]!);
                } catch (err) {
                  if (!(signal?.aborted || (err instanceof Error && err.message === "ABORTED"))) throw err;
                  ordered[pos] = cancelledMessage(batch[pos]!, `tool execution aborted: ${err instanceof Error ? err.message : String(err)}`);
                }
              }
            };
            const workers = Array.from({ length: Math.min(maxParallel, batch.length) }, () => worker());
            const settled = await Promise.allSettled(workers);
            for (let k = 0; k < ordered.length; k++) {
              const msg = ordered[k] ?? cancelledMessage(batch[k]!, "not executed");
              this.history.push(msg);
            }
            const rejected = settled.find((x) => x.status === "rejected");
            if (rejected && rejected.status === "rejected") throw rejected.reason;
            idx = j;
            continue;
          }
        }
        const msg = await executeOneCall(first);
        if (msg) this.history.push(msg);
        idx++;
      }

      // 4. Safe message boundary: drain queued steering inputs as L0 user messages
      //    AFTER all tool results of this turn are recorded (never dropping tool outputs).
      await this.deps.beforeSteeringDrain?.();
      const steered = this.takeSteering();
      this.injectSteering(steered);
      if (steered.length > 0) await this.deps.onSteeringInjected?.(steered);
      // Cancellation is honoured only after every tool call of this turn has a recorded result.
      if (this.config.signal?.aborted) throw new Error("ABORTED");

      results.push({ text: response.text, toolCalls: response.toolCalls, usage: response.usage, finishReason: response.finishReason, headroom: state, compacted });
      this.turn++;
      this.deps.emit?.({ type: "turn_end", agentId: this.config.agentId, finishReason: response.finishReason });
      if (response.toolCalls.length === 0 && steered.length === 0) break;
      if (state.band === "red" && !compacted) break;
    }
    return results;
  }
}
