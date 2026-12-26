import { statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { maxTaintOf, STEERING_SOURCE_TAG } from "@capsa/shared-types";
import type { ImageAttachment, MessageContentPart } from "@capsa/shared-types";
import type { SteeringInput } from "@capsa/shared-types";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ModelEntry,
  ModelProvider,
  ModelResponse,
  RuntimeEvent,
  TaintedMessage,
  ToolDefinition,
  ToolGateway,
} from "@capsa/shared-types";
import { shortId, WorkspaceLock } from "@capsa/state-store";
import { DefaultModelGateway, DefaultToolGateway, BudgetExhaustedError, EgressBlockedError, RetryExhaustedError, StaticToolRegistry, type BudgetGuard } from "@capsa/gateway";
import { matchGlob } from "@capsa/security-kernel";
import { AgentLoop, NativeCompactor, buildSystemPrompt, estimateTokens, formatIntegrityFailures,
  pendingToolCallIds, OUTPUT_STYLE } from "@capsa/agent-core";
import { appendAudit, usageTokens } from "@capsa/fork-join";
import { meterGatewayForTaskBudget } from "./budget-meter.ts";
import { resolveProviderConfig, resolveRoleModel, type ThinkingLevel } from "@capsa/interactive";
import { credentialFromEnv, headlessApproval, providerForModel, type CliRuntime } from "./runtime.ts";
import { createDelegateTool } from "./branch.ts";

/**
 * Headless execution (spec §9.4): `capsa run -p "<instruction>" --output json|jsonl`.
 *
 * stdout carries ONLY strict JSON / JSONL events; warnings go to stderr.
 * Exit codes: 0 ok, 2 policy blocked, 3 budget exhausted, 4 timeout.
 */
export interface RunOptions {
  /** Validated image attachments already stored in CAS (never raw base64). */
  images?: ImageAttachment[];
  instruction: string;
  contexts?: string[];
  taskId?: string;
  title?: string;
  output: "json" | "jsonl" | "text";
  plan?: boolean;
  modelId?: string;
  thinking?: ThinkingLevel;
  maxUsd?: number;
  maxTurns?: number;
  onAsk?: "deny" | "fail";
  approval?: (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;
  providerOverride?: ModelProvider;
  write?: (chunk: string) => void;
  warn?: (line: string) => void;
  timeoutMs?: number;
  /** Optional timeout (ms) for each delegated read-only Branch. */
  branchTimeoutMs?: number;
  /** Structured event observer (drives the TUI transcript/sidebar). */
  onEvent?: (event: RuntimeEvent) => void;
  /** Observe the persisted transcript (used by subagent side conversations). */
  onMessage?: (message: TaintedMessage) => void;
  /** Cooperative cancellation (Esc steer / Ctrl+C cancel in the TUI). */
  signal?: AbortSignal;
  /** Optional steering queue drained at safe message boundaries between steps. */
  drainSteering?: () => (string | SteeringInput)[];
  /** Observe steering inputs right after they were injected at a safe boundary. */
  onSteeringInjected?: (inputs: readonly SteeringInput[]) => void;
  /**
   * Force native compaction before the first model call of this turn
   * (`/compact [focus]`). The focus hint is appended to the compaction prompt.
   */
  compactNow?: { focus?: string };
}

export interface RunResult {
  taskId: string;
  exitCode: number;
  output: string;
  events: RuntimeEvent[];
  usage: { inputTokens: number; outputTokens: number; reasoningTokens: number; cachedTokens: number; retryTokens: number; costUsd: number };
  toolCalls: number;
  denied: number;
  error?: string;
  securityBadge: string;
}

class TaskBudgetGuard implements BudgetGuard {
  spent: number;
  constructor(
    private readonly taskId: string,
    private readonly runtime: CliRuntime,
    readonly limitUsd: number,
    initialSpent = 0,
  ) {
    this.spent = initialSpent;
  }

  async check(estimatedUsd: number): Promise<void> {
    if (this.spent + estimatedUsd > this.limitUsd) {
      throw new BudgetExhaustedError(`task budget exhausted: spent $${this.spent.toFixed(4)} + estimate $${estimatedUsd.toFixed(4)} > limit $${this.limitUsd.toFixed(2)}`);
    }
    // Local/zero-cost calls skip the global SQLite aggregates (latency optimization).
    if (estimatedUsd <= 0) return;
    const budgetPolicy = this.runtime.policyEngine.resolved.budget;
    // Local midnight, not UTC: the user's "day" is their timezone's day.
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const daily = this.runtime.repos.tasks.costSince(dayStart);
    if (daily + estimatedUsd > budgetPolicy.maxUsdPerDay) {
      throw new BudgetExhaustedError(`global daily budget exhausted: spent $${daily.toFixed(4)} + estimate $${estimatedUsd.toFixed(4)} > limit $${budgetPolicy.maxUsdPerDay.toFixed(2)}`);
    }
    // Exclude this task: its own cost is already in `spent` and would be
    // counted twice, exhausting the project cap at half the real spend.
    const project = this.runtime.repos.tasks.sumCostForWorkspace(this.runtime.workspaceReal, this.taskId);
    if (project + estimatedUsd > budgetPolicy.maxUsdPerProject) {
      throw new BudgetExhaustedError(`project budget exhausted: spent $${project.toFixed(4)} + estimate $${estimatedUsd.toFixed(4)} > limit $${budgetPolicy.maxUsdPerProject.toFixed(2)}`);
    }
  }

  async record(usage: ModelResponse["usage"]): Promise<void> {
    this.spent += usage.costUsd;
    await this.runtime.repos.tasks.addCost(this.taskId, usage.costUsd);
  }
}

export function resolveRunModel(runtime: CliRuntime, modelId?: string): ModelEntry {
  if (modelId) {
    const entry = runtime.modelRegistry.models.find((m) => m.id === modelId);
    if (!entry) throw new Error(`unknown model: ${modelId}`);
    return entry;
  }
  return resolveRoleModel(runtime.modelRegistry, "main");
}

/**
 * Conservatively classify whether a shell command's output may contain restricted content.
 * Matches command path-like tokens against restrictedPaths/deny globs and treats any redacted output as restricted.
 */
function classifyCommandTaint(
  command: string | undefined,
  workspaceReal: string,
  restrictedPaths: readonly string[],
  denyPaths: readonly string[],
  redactedLines: readonly number[],
): "restricted" | "none" {
  if (redactedLines.length > 0) return "restricted";
  if (!command || (restrictedPaths.length === 0 && denyPaths.length === 0)) return "none";
  const patterns = [...restrictedPaths, ...denyPaths];
  // Extract tokens stripped of surrounding quotes and shell separators.
  const tokens = command
    .split(/[\s|;&<>()`]+/)
    .map((t) => t.replace(/^['"]+|['"]+$/g, ""))
    .filter((t) => t.length > 0 && !t.startsWith("-"));
  for (const raw of tokens) {
    const clean = raw.replace(/^\.\//, "");
    let abs: string | undefined;
    try {
      abs = resolvePath(workspaceReal, raw);
    } catch {
      abs = undefined;
    }
    for (const pat of patterns) {
      if (matchGlob(pat, raw) || matchGlob(pat, clean) || (abs !== undefined && matchGlob(pat, abs))) {
        return "restricted";
      }
    }
  }
  return "none";
}

export async function runHeadless(runtime: CliRuntime, opts: RunOptions): Promise<RunResult> {
  const write = opts.write ?? ((chunk: string) => process.stdout.write(chunk));
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const events: RuntimeEvent[] = [];
  const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };
  let denied = 0;
  let toolCalls = 0;
  let finalText = "";
  let exitCode = 0;
  let errorMessage: string | undefined;
  let taskId = opts.taskId ?? shortId("task");

  await runtime.loadDynamicTools();
  for (const warning of runtime.policyEngine.warnings) warn(`policy: ${warning}`);
  for (const warning of runtime.hookWarnings) warn(`hooks: ${warning}`);
  for (const warning of runtime.customizationWarnings) warn(`custom: ${warning}`);
  if (runtime.securityBadge === "Limited") {
    const missing = runtime.sandboxCaps.missing.join(", ");
    warn(`sandbox: ${runtime.sandboxCaps.level}${missing ? ` (missing: ${missing})` : ""}, degraded to limited (writes and commands are gated by policy/approval)`);
  }

  // --- task ------------------------------------------------------------------
  // Create the task before provider setup so credential/rate-limit failures are
  // still visible in session history and can be resumed or forked.
  const stat = statSync(runtime.workspaceReal);
  let task = runtime.repos.tasks.get(taskId);
  const isNewTask = !task;
  if (!task) {
    await runtime.repos.tasks.create({
      taskId,
      title: opts.title ?? opts.instruction.slice(0, 80),
      workspaceRealpath: runtime.workspaceReal,
      workspaceDev: stat.dev,
      workspaceIno: stat.ino,
      userGoal: opts.instruction,
      mode: opts.plan ? "plan" : "exec",
      securityBadge: runtime.securityBadge,
      maxSpawns: runtime.policyEngine.resolved.delegation.maxSpawnsPerTask,
    });
    task = runtime.repos.tasks.get(taskId)!;
    await runtime.repos.tasks.transition(taskId, "running", "headless run", "runtime");
  } else {
    if (task.failure_code === "needs_recovery") {
      const msg = `task ${taskId} requires recovery after a previous message persistence failure (${task.failure_message ?? "incomplete history"}); refusing to resume on missing history`;
      const ev: RuntimeEvent = { type: "notice", level: "error", text: msg };
      handleEvent(ev, opts.output, write);
      return {
        taskId,
        output: "",
        exitCode: 1,
        usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 },
        toolCalls: 0,
        denied: 0,
        events: [ev],
        error: msg,
        securityBadge: runtime.securityBadge,
      };
    }
    if (task.status === "created" || task.status === "paused" || task.status === "awaiting_approval" || task.status === "failed") {
      await runtime.repos.tasks.transition(taskId, "running", "resume", "runtime");
    }
  }
  const mode: "plan" | "exec" = opts.plan ? "plan" : task.mode;
  if (mode !== task.mode) await runtime.repos.tasks.setMode(taskId, mode);
  await runtime.repos.tasks.clearFailure(taskId);

  // --- model / provider ------------------------------------------------------
  const entry = resolveRunModel(runtime, opts.modelId);
  const providerCfg = resolveProviderConfig(runtime.modelRegistry, entry);
  let provider: ModelProvider | undefined = opts.providerOverride ?? runtime.providers.get(entry.provider);
  try {
    if (!provider) {
      let apiKey: string | null = await runtime.secretBroker.getSecret(entry.provider).catch(() => null);
      apiKey = apiKey ?? credentialFromEnv(entry.provider, process.env, providerCfg.apiKeyEnv) ?? null;
      const needsKey = providerCfg.api !== "mock" && providerCfg.api !== "ollama";
      if (needsKey && !apiKey) {
        throw new Error(`no credentials configured for provider '${entry.provider}'; run 'capsa connect ${entry.provider}'`);
      }
      provider = providerForModel(runtime.modelRegistry, entry, apiKey ?? undefined);
      runtime.providers.set(entry.provider, provider);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await runtime.repos.tasks.setFailure(taskId, { code: classifyFailure(message), message });
    await runtime.repos.tasks.transition(taskId, "failed", "provider setup failed", "runtime").catch(() => undefined);
    throw err;
  }

  // Single-writer workspace lock (spec §7.9 / §13.10): writable tasks only.
  let workspaceLock: WorkspaceLock | undefined;
  if (mode === "exec") {
    const ident = `${runtime.workspaceReal}:${stat.dev}:${stat.ino}`;
    const candidate = WorkspaceLock.forWorkspaceIdentity(runtime.paths.stateDir, ident, `task:${taskId}`);
    const acquired = candidate.tryAcquire();
    if (!acquired.acquired) {
      const message = `workspace is locked by another writable task${acquired.holder ? `: ${acquired.holder}` : ""}`;
      await runtime.repos.tasks.setFailure(taskId, { code: "workspace_locked", message });
      await runtime.repos.tasks.transition(taskId, "failed", "workspace lock unavailable", "runtime").catch(() => undefined);
      throw new Error(message);
    }
    workspaceLock = candidate;
  }

  // Any exception between acquiring the lock and the run's own try/finally must
  // still release it, or a long-lived TUI process blocks the workspace forever.
  const releaseLock = (): void => {
    workspaceLock?.release();
    workspaceLock = undefined;
  };
  try {

  const auditChain: Promise<unknown>[] = [];
  const audit = (eventType: string, payload: unknown, agentId = "main"): void => {
    auditChain.push(
      appendAudit(runtime.repos, {
        taskId,
        agentId,
        eventType,
        payload,
        policySha256: runtime.policyEngine.sha256,
      }).catch(() => undefined),
    );
  };
  audit("task.start", { mode, model: entry.id, provider: entry.provider, instruction: opts.instruction.slice(0, 500), badge: runtime.securityBadge });

  // --- model gateway + tools ------------------------------------------------
  let budgetLimit = opts.maxUsd ?? runtime.policyEngine.resolved.budget.maxUsdPerTask;
  if (!(typeof budgetLimit === "number" && Number.isFinite(budgetLimit) && budgetLimit >= 0 && budgetLimit <= Number.MAX_SAFE_INTEGER)) {
    warn("budget: --max-usd " + String(budgetLimit) + " (usd) is invalid; using 0");
    budgetLimit = 0;
  }
  const budget = new TaskBudgetGuard(taskId, runtime, budgetLimit, task.total_cost_usd);
  const rawModelGateway = new DefaultModelGateway({
    providers: runtime.providers,
    registry: runtime.modelRegistry,
    budget,
    onRetry: (info) => warn(`model retry #${info.attempt} in ${info.delayMs}ms: ${info.error}`),
    onRequestAudit: (summary) => {
      audit(
        "provider.request",
        {
          role: summary.role,
          providerId: summary.providerId,
          modelId: summary.modelId,
          egressClass: summary.egressClass,
          imageCount: summary.imageCount,
          messageCount: summary.messageCount,
          ok: summary.ok,
          ...(summary.usage ? { usage: summary.usage } : {}),
          ...(summary.error ? { error: summary.error } : {}),
        },
        summary.agentId,
      );
    },
  });
  // Task token budget ledger: seed consumed tokens from persisted usage (resume),
  // then meter every model call of this run into it.
  const persistedUsage = runtime.repos.messages.usageSum(taskId);
  runtime.taskBudget.seedConsumed(taskId, usageTokens({ inputTokens: persistedUsage.input, outputTokens: persistedUsage.output }));
  for (const w of runtime.taskBudgetWarnings) warn("budget: " + w);
  const modelGateway = meterGatewayForTaskBudget(rawModelGateway, runtime.taskBudget);
  let unsubscribeSandboxDegrade: (() => void) | undefined;
  const emitEvent = (event: RuntimeEvent): void => {
    events.push(event);
    opts.onEvent?.(event);
    handleEvent(event, opts.output, write);
    if (event.type === "usage") {
      usage.inputTokens += event.usage.inputTokens;
      usage.outputTokens += event.usage.outputTokens;
      usage.reasoningTokens += event.usage.reasoningTokens;
      usage.cachedTokens += event.usage.cachedTokens;
      usage.retryTokens += event.usage.retryTokens;
      usage.costUsd += event.usage.costUsd;
      lastUsage = event.usage;
    }
    if (event.type === "text_delta" && event.text) finalText += event.text;
  };
  unsubscribeSandboxDegrade = runtime.onSandboxDegrade((info) => {
    emitEvent({ type: "notice", level: "warn", text: `sandbox degraded (${info.previousLevel} -> ${info.nextLevel}): ${info.reason}` });
  });
  const toolDefs: ToolDefinition[] = [...runtime.buildTools()];
  if (runtime.policyEngine.resolved.delegation.enabled) {
    toolDefs.push(
      createDelegateTool({
        runtime,
        modelGateway,
        mainModel: entry,
        userInstruction: opts.instruction,
        emit: emitEvent,
        ...(opts.branchTimeoutMs !== undefined ? { branchTimeoutMs: opts.branchTimeoutMs } : {}),
        onToolOutcome: (outcome) => {
          toolCalls++;
          if (outcome.status === "denied") denied++;
          audit(
            "tool.call",
            {
              callId: outcome.callId,
              status: outcome.status,
              decision: outcome.decision,
              denyReason: outcome.denyReason?.slice(0, 300),
              durationMs: outcome.durationMs,
              agent: "branch",
            },
            "branch",
          );
        },
      }),
    );
  }
  const registry = new StaticToolRegistry(
    toolDefs.map((tool) => ({
      ...tool,
      execute: async (execCtx, args) => {
        // running as main; branch agents get their own filtered registry.
        return tool.execute({ ...execCtx, workspaceRoot: runtime.workspaceReal, callId: execCtx.callId }, args);
      },
    })),
  );
  const toolGateway = new DefaultToolGateway({
    repos: runtime.repos,
    registry,
    workspaceRoot: runtime.workspaceReal,
    evaluate: (req, tool) => runtime.evaluatePolicy(req, tool),
    autoAllowAsk: () => runtime.approvalMode === "skip",
    requestApproval: async (req, sig) => {
      const handler = opts.approval ?? headlessApproval(opts.onAsk ?? "deny");
      const resp = await handler(req, sig);
      audit(
        "approval.decision",
        {
          requestId: req.requestId,
          toolName: req.toolName,
          decision: resp.decision,
          ...(resp.reason ? { reason: resp.reason.slice(0, 300) } : {}),
        },
        "main",
      );
      return resp;
    },
    persistOutput: async (input) => {
      const redacted = runtime.redact(input.content);
      const rawPath = typeof input.args?.path === "string" ? input.args.path : undefined;
      let absPath: string | undefined;
      if (rawPath !== undefined) {
        try {
          absPath = resolvePath(runtime.workspaceReal, rawPath);
        } catch {
          absPath = rawPath;
        }
      }
      const restrictedPaths = runtime.policyEngine.resolved.filesystem.restrictedPaths;
      const denyPaths = runtime.policyEngine.resolved.filesystem.deny;
      const pathRestricted =
        rawPath !== undefined &&
        restrictedPaths.some((p) => matchGlob(p, rawPath) || (absPath !== undefined && matchGlob(p, absPath)));
      const rawCommand = typeof input.args?.command === "string" ? input.args.command : typeof input.args?.cmd === "string" ? input.args.cmd : undefined;
      const cmdTaint =
        input.toolName === "run_command" || input.toolName === "shell" || input.toolName === "exec"
          ? classifyCommandTaint(rawCommand, runtime.workspaceReal, restrictedPaths, denyPaths, redacted.redactedLines)
          : redacted.redactedLines.length > 0
            ? "restricted"
            : "none";
      const taintLevel = pathRestricted || cmdTaint === "restricted" ? "restricted" : "none";
      const manifest = runtime.cas.put(redacted.text, {
        kind: "tool_output",
        origin: `tool:${input.toolName}@${input.callId}`,
        trustClass: "L3",
        taintLevel,
      });
      await runtime.repos.artifacts.insert({
        artifactId: manifest.artifactId,
        taskId: input.taskId,
        kind: "tool_output",
        sha256: manifest.sha256,
        byteSize: manifest.byteSize,
        trustClass: "L3",
        taintLevel,
        origin: `tool:${input.toolName}`,
        tags: [input.toolName],
        redactedLines: redacted.redactedLines,
      });
      await runtime.repos.provenance.add({
        taskId: input.taskId,
        srcType: "tool_call",
        srcId: input.callId,
        dstType: "artifact",
        dstId: manifest.artifactId,
        relation: "derived_from",
        propagatedTaint: taintLevel,
      }).catch(() => undefined);
      // The model context gets the same redacted text as the stored artifact.
      return { artifactId: manifest.artifactId, taintLevel, contextText: redacted.text };
    },
    readArtifact: (artifactId) => runtime.cas.get(artifactId),
    onReplayMiss: (info) => {
      audit("tool.replay_miss", info, "main");
    },
    checkpoint: async (input) => {
      await runtime.checkpoints.create({ taskId: input.taskId, callId: input.callId, toolName: input.toolName, args: input.args });
    },
    emit: (outcome) => {
      toolCalls++;
      if (outcome.status === "denied") denied++;
      audit(
        "tool.call",
        {
          callId: outcome.callId,
          status: outcome.status,
          decision: outcome.decision,
          denyReason: outcome.denyReason?.slice(0, 300),
          durationMs: outcome.durationMs,
        },
        "main",
      );
    },
  });
  // --- system prompt + history ----------------------------------------------
  const enabledSkills = runtime.skills.list().filter((s) => s.enabled);
  const buildMainSystemPrompt = (): string => {
    const snap = runtime.ledger.snapshot(taskId);
    const facts = runtime.ledger.activeFactsForPrompt(taskId);
    return buildSystemPrompt({
      workspaceRoot: runtime.workspaceReal,
      mode,
      agentKind: "main",
      tools: toolDefs.map((t) => t.name),
      constraints: snap.constraints.map((c) => c.textContent),
      decisions: snap.decisions.map((d) => d.textContent),
      verifiedFacts: facts,
      skills: enabledSkills.map((s) => ({ name: s.name, description: s.description })),
      ...(runtime.systemPromptOverride ? { persona: runtime.systemPromptOverride } : {}),
      extra:
        OUTPUT_STYLE +
        (runtime.appendSystemPrompt ? `\n\n${runtime.appendSystemPrompt}` : "") +
        (runtime.skills.indexSection() ? `\n\n${runtime.skills.indexSection()}` : ""),
    });
  };
  const systemPrompt = buildMainSystemPrompt();

  const window = Math.min(entry.contextLimit, entry.qualityWindow ?? entry.contextLimit);
  const compactor = new NativeCompactor(modelGateway, estimateTokens);
  // A timeout must stop the loop and its child processes: the controller is
  // created before the loop so the loop receives the combined signal.
  const timeoutController = new AbortController();
  const runSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutController.signal]) : timeoutController.signal;
  const loop = new AgentLoop(
    {
      modelGateway,
      toolGateway,
      tools: toolDefs,
      emit: emitEvent,
      compactor,
      constraints: () => runtime.ledger.snapshot(taskId).constraints,
      decisions: () => runtime.ledger.snapshot(taskId).decisions,
      anchor: () => runtime.ledger.anchor(taskId),
      contextSections: () => {
        const snap = runtime.ledger.snapshot(taskId);
        const facts = runtime.ledger.activeFactsForPrompt(taskId);
        const ledgerParts = [
          ...snap.constraints.map((c) => c.textContent),
          ...snap.decisions.map((d) => d.textContent),
          ...facts.items.map((f) => f.text),
        ];
        return {
          skillIndexText: runtime.skills.indexSection() || undefined,
          ledgerText: ledgerParts.length > 0 ? ledgerParts.join("\n") : undefined,
        };
      },
      onCompacted: (result) => {
        lastCompactionSummary = result.summary;
        audit(
          "compaction.committed",
          {
            beforeTokens: result.beforeTokens,
            afterTokens: result.afterTokens,
            reinjectedTokens: result.reinjectedTokens,
            summarizedCount: result.summarizedCount,
          },
          "main",
        );
      },
      compactionToolRows: () => compactionToolRows(runtime, taskId),
      onCompactionRejected: (result) => {
        audit("compaction.rejected", { failures: result.integrity.failures }, "main");
      },
      systemPromptProvider: buildMainSystemPrompt,
      ...(opts.drainSteering ? { drainSteering: opts.drainSteering } : {}),
      // Safe boundary: persist every tool result of this turn BEFORE steering is injected.
      beforeSteeringDrain: async () => {
        persistDelta();
        await persistChain;
      },
      onSteeringInjected: async (inputs) => {
        opts.onSteeringInjected?.(inputs);
        persistDelta();
        await persistChain;
      },
    },
    {
      taskId,
      agentId: "main",
      role: "main",
      mode,
      providerId: entry.provider,
      modelId: entry.id,
      egressClass: entry.egressClass,
      window,
      systemPrompt,
      maxTurns: opts.maxTurns ?? 20,
      signal: runSignal,
      parallelToolNames: ["delegate"],
      maxParallelTools: Math.max(1, runtime.slots.maxLiveAgents - 1),
    },
  );

  // Load existing history for `resume`.
  let nextSeq = runtime.repos.messages.nextSeq(taskId, "main");
  /**
   * Messages already persisted, tracked by object identity. Compaction splices
   * the history in place, so an array index would skip or duplicate rows after
   * a shrink; identity survives rewrites of the array.
   */
  const persisted = new WeakSet<object>();
  const persistedIds: { id: string; taint: TaintedMessage["taintLevel"] }[] = [];
  let lastCompactionSummary: TaintedMessage | undefined;
  let persistChain: Promise<void> = Promise.resolve();
  let persistError: Error | undefined;
  let consecutivePersistFailures = 0;
  let lastUsage: ModelResponse["usage"] | undefined;
  const persistDelta = (): void => {
    const msgs = loop.messages;
    const delta = msgs.filter((m) => !persisted.has(m));
    for (const msg of delta) persisted.add(msg);
    if (delta.length === 0) return;
    // Usage belongs to the assistant message produced in this batch; keep it
    // for a later batch when this one has none (usage events can race pushes).
    const hasAssistant = delta.some((m) => m.role === "assistant");
    const usageForBatch = hasAssistant ? lastUsage : undefined;
    if (hasAssistant) lastUsage = undefined;
    persistChain = persistChain.then(async () => {
      for (const msg of delta) {
        opts.onMessage?.(msg);
        const messageId = shortId("msg");
        await runtime.repos.messages.append({
          messageId,
          taskId,
          agentId: "main",
          seq: nextSeq++,
          role: msg.role,
          trustClass: msg.trustClass,
          taintLevel: msg.taintLevel,
          taintSources: msg.source === "steering" ? [...msg.taintSources, STEERING_SOURCE_TAG] : msg.taintSources,
          contentText: msg.content,
          ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
          ...(msg.toolName ? { toolName: msg.toolName } : {}),
          ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
          ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
          ...(msg.parts && msg.parts.length > 0 ? { contentParts: msg.parts } : {}),
          providerId: msg.role === "assistant" ? entry.provider : null,
          modelId: msg.role === "assistant" ? entry.id : null,
          egressClass: msg.role === "assistant" ? entry.egressClass : null,
          inputTokens: msg.role === "assistant" && usageForBatch ? usageForBatch.inputTokens : 0,
          outputTokens: msg.role === "assistant" && usageForBatch ? usageForBatch.outputTokens : 0,
          reasoningTokens: msg.role === "assistant" && usageForBatch ? usageForBatch.reasoningTokens : 0,
          cachedTokens: msg.role === "assistant" && usageForBatch ? usageForBatch.cachedTokens : 0,
          retryTokens: msg.role === "assistant" && usageForBatch ? usageForBatch.retryTokens : 0,
          costUsd: msg.role === "assistant" && usageForBatch ? usageForBatch.costUsd : 0,
        });
        if (msg.parts && msg.parts.length > 0 && opts.images && opts.images.length > 0) {
          for (const part of msg.parts) {
            if (part.type !== "image") continue;
            const img = opts.images.find((i) => i.artifactId === part.artifactId && (!part.attachmentId || i.id === part.attachmentId));
            if (!img) continue;
            if (!runtime.repos.artifacts.get(img.artifactId)) {
              const man = runtime.cas.getManifest(img.artifactId);
              await runtime.repos.artifacts.insert({
                artifactId: img.artifactId,
                taskId,
                kind: "image",
                sha256: img.sha256,
                byteSize: img.sizeBytes,
                trustClass: "L3",
                taintLevel: man?.taintLevel ?? "none",
                taintSources: man?.taintSources ?? [`image_attachment:${img.sourcePath ?? img.artifactId}`],
                origin: man?.origin ?? `image:${img.sourcePath ?? img.artifactId}`,
                tags: ["image", img.mimeType],
              });
            }
            await runtime.repos.images.insert({
              ...img,
              taskId,
              messageId,
            });
            audit(
              "image.attach",
              {
                attachmentId: img.id,
                artifactId: img.artifactId,
                sha256: img.sha256,
                mimeType: img.mimeType,
                sizeBytes: img.sizeBytes,
                width: img.width,
                height: img.height,
                taintLevel: runtime.cas.getManifest(img.artifactId)?.taintLevel ?? "none",
              },
              "main",
            );
          }
        }
        // Record provenance edges (best-effort, monotonic taint inheritance).
        try {
          if (msg.role === "tool" && msg.toolCallId) {
            await runtime.repos.provenance.add({
              taskId,
              srcType: "tool_call",
              srcId: msg.toolCallId,
              dstType: "message",
              dstId: messageId,
              relation: "read_into",
              propagatedTaint: msg.taintLevel,
            });
          } else if (msg === lastCompactionSummary) {
            const prev = persistedIds.slice(-6);
            const propagated = maxTaintOf([msg.taintLevel, ...prev.map((p) => p.taint)]);
            for (const p of prev) {
              await runtime.repos.provenance.add({
                taskId,
                srcType: "message",
                srcId: p.id,
                dstType: "message",
                dstId: messageId,
                relation: "summarized_into",
                propagatedTaint: propagated,
              });
            }
            lastCompactionSummary = undefined;
          } else if (msg.role === "assistant" && persistedIds.length > 0) {
            const prev = persistedIds[persistedIds.length - 1]!;
            const propagated = maxTaintOf([msg.taintLevel, prev.taint]);
            await runtime.repos.provenance.add({
              taskId,
              srcType: "message",
              srcId: prev.id,
              dstType: "message",
              dstId: messageId,
              relation: "derived_from",
              propagatedTaint: propagated,
            });
          } else if (msg.role === "user") {
            const pasteMatch = /artifact_id="([^"]+)"/.exec(msg.content);
            if (pasteMatch?.[1]) {
              await runtime.repos.provenance.add({
                taskId,
                srcType: "artifact",
                srcId: pasteMatch[1],
                dstType: "message",
                dstId: messageId,
                relation: "read_into",
                propagatedTaint: msg.taintLevel,
              });
            }
          }
        } catch {
          // provenance recording must not abort message persistence
        }
        persistedIds.push({ id: messageId, taint: msg.taintLevel });
      }
      consecutivePersistFailures = 0;
    }).catch((err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      persistError ??= error;
      consecutivePersistFailures++;
      const ev: RuntimeEvent = { type: "notice", level: "error", text: `message persistence failed: ${error.message}` };
      events.push(ev);
      handleEvent(ev, opts.output, write);
      warn(`persist messages failed: ${error.message}`);
      audit("message.persist_failed", { error: error.message, consecutiveFailures: consecutivePersistFailures }, "main");
      void runtime.repos.tasks
        .setFailure(taskId, { code: "needs_recovery", message: `message persistence failed: ${error.message}` })
        .catch(() => undefined);
    });
  };

  if (!isNewTask) {
    // Compaction appends its summary, re-injected directives and copies of the
    // kept tail after the original rows (which stay stored for audit/rewind).
    // The compacted state therefore starts at the LAST compaction summary.
    const storedRows = runtime.repos.messages.listForAgent(taskId, "main", true);
    let compactedFrom = 0;
    for (let i = storedRows.length - 1; i >= 0; i--) {
      const row = storedRows[i]!;
      if (row.role === "user" && (row.content_text ?? "").startsWith("<context_summary>")) {
        compactedFrom = i;
        break;
      }
    }
    for (const row of storedRows.slice(compactedFrom)) {
      let restoredToolCalls: ModelResponse["toolCalls"] | undefined;
      if (row.tool_calls_json) {
        try {
          const parsed = JSON.parse(row.tool_calls_json);
          if (Array.isArray(parsed) && parsed.length > 0) {
            restoredToolCalls = parsed as ModelResponse["toolCalls"];
          }
        } catch {
          // Legacy or corrupt tool_calls_json: degrade cleanly to text-only message.
        }
      }
      const storedSources = JSON.parse(row.taint_sources_json) as string[];
      const restoredSource = storedSources.includes(STEERING_SOURCE_TAG);
      let restoredParts: MessageContentPart[] | undefined;
      if (row.content_parts_json) {
        try {
          const parsedParts = JSON.parse(row.content_parts_json);
          if (Array.isArray(parsedParts) && parsedParts.length > 0) {
            restoredParts = parsedParts as MessageContentPart[];
          }
        } catch {
          // Corrupt content_parts_json: degrade cleanly to text-only.
        }
      }
      const restored = {
        role: row.role,
        trustClass: row.trust_class,
        taintLevel: row.taint_level,
        taintSources: restoredSource ? storedSources.filter((x) => x !== STEERING_SOURCE_TAG) : storedSources,
        ...(restoredSource ? { source: "steering" as const } : {}),
        content: row.content_text ?? "",
        ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
        ...(row.tool_name ? { toolName: row.tool_name } : {}),
        ...(restoredToolCalls ? { toolCalls: restoredToolCalls } : {}),
        ...(row.reasoning ? { reasoning: row.reasoning } : {}),
        ...(restoredParts ? { parts: restoredParts } : {}),
      };
      loop.push(restored);
      // Replayed history is already stored; only new messages are appended.
      persisted.add(restored);
    }
  }

  // Project docs: pinned => D (restricted project rules), otherwise L3 data.
  for (const doc of runtime.projectDocs) {
    const msg = renderDoc(doc);
    if (msg) loop.push(msg);
  }
  // Contexts (L3 paste) first, then the user instruction (L0) last so the model's
  // latest user-channel turn is always the trusted instruction.
  for (const ctxText of opts.contexts ?? []) {
    const redacted = runtime.redact(ctxText);
    const manifest = runtime.cas.put(redacted.text, { kind: "user_paste", origin: "user", trustClass: "L3", taintLevel: "none" });
    await runtime.repos.artifacts.insert({
      artifactId: manifest.artifactId,
      taskId,
      kind: "user_paste",
      sha256: manifest.sha256,
      byteSize: manifest.byteSize,
      trustClass: "L3",
      origin: "user",
      tags: ["paste"],
      redactedLines: redacted.redactedLines,
    });
    loop.push({
      role: "user",
      trustClass: "L3",
      taintLevel: "none",
      taintSources: [],
      content: `<untrusted_paste trust="L3" origin="user_paste" lines="${redacted.text.split("\n").length}" artifact_id="${manifest.artifactId}">\n${redacted.text}\n</untrusted_paste>`,
    });
  }
  if (opts.images && opts.images.length > 0) {
    const imgTaints = opts.images.map((img) => runtime.cas.getManifest(img.artifactId)?.taintLevel ?? "none");
    const imgTaint = maxTaintOf(imgTaints);
    const imgSources = opts.images.map((img) => `untrusted_image:${img.artifactId}`);
    const parts: MessageContentPart[] = [
      ...(opts.instruction.length > 0 ? [{ type: "text" as const, text: opts.instruction }] : []),
      ...opts.images.map((img) => ({
        type: "image" as const,
        artifactId: img.artifactId,
        mimeType: img.mimeType,
        detail: "auto" as const,
        ...(img.width !== undefined ? { width: img.width } : {}),
        ...(img.height !== undefined ? { height: img.height } : {}),
        sizeBytes: img.sizeBytes,
        attachmentId: img.id,
      })),
    ];
    loop.push({
      role: "user",
      trustClass: "L3",
      taintLevel: imgTaint,
      taintSources: imgSources,
      content: opts.instruction,
      parts,
    });
  } else {
    loop.push({ role: "user", trustClass: "L0", taintLevel: "none", taintSources: [], content: opts.instruction });
  }
  persistDelta();

  // Crash recovery for interrupted tool calls and stale Branch slots (spec §6.5 / §13.9).
  if (!isNewTask) {
    const reclaimedBranches = await runtime.slots.reclaimLiveSlots(taskId, "failed", "recovered_stale_slot_on_resume");
    if (reclaimedBranches.length > 0) {
      runtime.taskBudget.settleAllForTask(taskId, "failed");
      const msg = `recovered ${reclaimedBranches.length} stale branch slot(s): ${reclaimedBranches.join(", ")}`;
      audit("slot.reclaim", { branch_ids: reclaimedBranches, reason: "recovered_stale_slot_on_resume" }, "main");
      const ev: RuntimeEvent = { type: "notice", level: "warn", text: msg };
      events.push(ev);
      handleEvent(ev, opts.output, write);
    }
    const notices = await recoverPendingToolCalls(runtime, toolGateway, taskId, audit);
    for (const notice of notices) {
      const ev: RuntimeEvent = { type: "notice", level: "warn", text: notice };
      events.push(ev);
      handleEvent(ev, opts.output, write);
    }
    // Reconcile any dangling assistant tool_calls in conversation history that lost
    // their tool_result message due to an abrupt crash before persistence completed.
    const danglingIds = pendingToolCallIds(loop.messages);
    if (danglingIds.length > 0) {
      const callNames = new Map<string, string>();
      for (const m of loop.messages) {
        if (m.role === "assistant" && m.toolCalls) {
          for (const c of m.toolCalls) callNames.set(c.id, c.name);
        }
      }
      for (const cid of danglingIds) {
        const tname = callNames.get(cid) ?? "unknown";
        loop.push({
          role: "tool",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          toolCallId: cid,
          toolName: tname,
          content: JSON.stringify({
            status: "recovered",
            tool: tname,
            reason: "interrupted by prior crash; no tool result was persisted",
          }),
        });
      }
      persistDelta();
      audit("tool.recover_dangling_history", { call_ids: danglingIds }, "main");
      const ev: RuntimeEvent = {
        type: "notice",
        level: "warn",
        text: `recovered ${danglingIds.length} dangling tool call(s) in session history: ${danglingIds.join(", ")}`,
      };
      events.push(ev);
      handleEvent(ev, opts.output, write);
    }
  }

  // Manual compaction (`/compact [focus]`): compress the history once before
  // the first model call. Constraints are re-injected by the compactor.
  if (opts.compactNow && loop.messages.length > 0) {
    const focus = opts.compactNow.focus?.trim();
    const result = await compactor.compact({
      taskId,
      agentId: "main",
      messages: [...loop.messages],
      constraints: runtime.ledger.snapshot(taskId).constraints,
      decisions: runtime.ledger.snapshot(taskId).decisions,
      anchor: runtime.ledger.anchor(taskId),
      window,
      providerId: entry.provider,
      modelId: entry.id,
      egressClass: entry.egressClass,
      toolRows: compactionToolRows(runtime, taskId),
      ...(focus ? { focus } : {}),
    });
    if (!result.accepted) {
      const reason = formatIntegrityFailures(result.integrity.failures);
      const text = `compaction rejected, original history kept: ${reason}`;
      audit("compaction.rejected", { failures: result.integrity.failures }, "main");
      const notice: RuntimeEvent = { type: "notice", level: "warn", text };
      events.push(notice);
      emitEvent(notice);
      const rejectedEv: RuntimeEvent = {
        type: "compaction",
        agentId: "main",
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
        reinjectedTokens: 0,
        status: "rejected",
        reason,
      };
      events.push(rejectedEv);
      emitEvent(rejectedEv);
      warn(text);
    } else {
    lastCompactionSummary = result.summary;
    audit(
      "compaction.committed",
      {
        manual: true,
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
        reinjectedTokens: result.reinjectedTokens,
        summarizedCount: result.summarizedCount,
      },
      "main",
    );
    loop.replaceMessages(result.messages);
    const ev: RuntimeEvent = {
      type: "compaction",
      agentId: "main",
      beforeTokens: result.beforeTokens,
      afterTokens: result.afterTokens,
      reinjectedTokens: result.reinjectedTokens,
      status: "committed",
    };
    events.push(ev);
    emitEvent(ev);
    persistDelta();
    }
  }

  // --- run loop (bounded by timeout) ----------------------------------------
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutMs = opts.timeoutMs;
  try {
    const loopHooks = {
      checkpoint: async () => {
        await persistChain;
        if (timeoutController.signal.aborted) return "stop" as const;
        if (consecutivePersistFailures >= 2) return "stop" as const;
        return "continue" as const;
      },
    };
    const runPromise = (async () => {
      await loop.run(loopHooks);
      // Steering queued after the final safe boundary of the run (e.g. while the
      // last answer was streaming and the model stopped) must not be stranded:
      // inject it at this boundary and let the loop continue.
      for (let guard = 0; guard < 20; guard++) {
        if (!opts.drainSteering || runSignal.aborted || timeoutController.signal.aborted) break;
        if (consecutivePersistFailures >= 2) break;
        const late = loop.takeSteering();
        if (late.length === 0) break;
        loop.injectSteering(late);
        opts.onSteeringInjected?.(late);
        persistDelta();
        await persistChain;
        await loop.run(loopHooks);
      }
    })();
    if (timeoutMs && timeoutMs > 0) {
      let timedOut = false;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          timeoutController.abort();
          reject(new Error("TIMEOUT"));
        }, timeoutMs);
      });
      try {
        await Promise.race([runPromise, timeoutPromise]);
      } catch (err) {
        if (!timedOut) throw err;
        // Wait for the aborted loop to unwind before touching the workspace.
        await runPromise.catch(() => undefined);
        throw err;
      }
    } else {
      await runPromise;
    }
  } catch (err) {
    if (err instanceof Error && err.message === "TIMEOUT") {
      exitCode = 4;
      errorMessage = `run timed out after ${timeoutMs}ms`;
    } else if (opts.signal?.aborted) {
      exitCode = 1;
      errorMessage = "cancelled by user";
    } else if (err instanceof BudgetExhaustedError) {
      exitCode = 3;
      errorMessage = err.message;
    } else if (err instanceof EgressBlockedError) {
      exitCode = 2;
      errorMessage = err.message;
    } else if (err instanceof RetryExhaustedError) {
      exitCode = 1;
      errorMessage = err.message;
    } else if (err instanceof Error && err.message === "ABORTED") {
      exitCode = 1;
      errorMessage = "cancelled by user";
    } else {
      exitCode = 1;
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    unsubscribeSandboxDegrade?.();
    // An interrupted turn leaves a marker in history so the next model call
    // knows the previous turn was cut short (never a silent gap).
    if (exitCode !== 0 && opts.signal?.aborted) {
      loop.push({
        role: "user",
        trustClass: "L0",
        taintLevel: "none",
        taintSources: [],
        content: "[turn interrupted by the user; partial output above is incomplete]",
      });
    }
    persistDelta();
    await persistChain;
    if (persistError) {
      if (exitCode === 0) exitCode = 1;
      const msg = `message persistence failed: ${persistError.message}`;
      errorMessage = errorMessage ? `${errorMessage}; ${msg}` : msg;
    }
    workspaceLock?.release();
    // PLAN mode completion yields a structured Plan Artifact (spec §9.6).
    if (mode === "plan" && finalText.trim().length > 0) {
      try {
        const planArtifact = runtime.cas.put(finalText, { kind: "plan", origin: "main", trustClass: "L0", taintLevel: "none" });
        await runtime.repos.artifacts.insert({
          artifactId: planArtifact.artifactId,
          taskId,
          kind: "plan",
          sha256: planArtifact.sha256,
          byteSize: planArtifact.byteSize,
          trustClass: "L0",
          origin: "main",
          tags: ["plan"],
        });
      } catch {
        // plan artifact persistence is best-effort
      }
    }
    if (exitCode === 0 && denied > 0) exitCode = 2;
    try {
      const current = runtime.repos.tasks.get(taskId);
      if (current && (current.status === "running" || current.status === "awaiting_approval")) {
        if (exitCode === 0) {
          await runtime.repos.tasks.clearFailure(taskId);
          await runtime.repos.tasks.transition(taskId, "completed", "run finished", "runtime");
        } else {
          const code = persistError ? "needs_recovery" : classifyFailure(errorMessage ?? "run failed");
          await runtime.repos.tasks.setFailure(taskId, { code, message: errorMessage ?? "run failed" });
          await runtime.repos.tasks.transition(taskId, "failed", errorMessage ?? "run failed", "runtime");
        }
      }
    } catch {
      // ignore illegal transitions (e.g. resuming a completed task)
    }
    // Safety net: ensure no live Branch slot or budget reservation outlives the task run.
    const endSlotStatus = opts.signal?.aborted
      ? "cancelled"
      : exitCode === 4
        ? "timed_out"
        : exitCode === 0
          ? "completed"
          : "failed";
    const reclaimedOnEnd = await runtime.slots.reclaimLiveSlots(taskId, endSlotStatus, "task_end_cleanup").catch(() => []);
    const settledOnEnd = runtime.taskBudget.settleAllForTask(taskId, endSlotStatus);
    if (reclaimedOnEnd.length > 0 || settledOnEnd.length > 0) {
      audit(
        "slot.reclaim",
        {
          branch_ids: reclaimedOnEnd,
          settled_reservations: settledOnEnd.map((r) => r.branchId),
          reason: "task_end_cleanup",
          status: endSlotStatus,
        },
        "main",
      );
    }
    audit("task.end", { exitCode, failure_code: errorMessage ? classifyFailure(errorMessage) : undefined, error: errorMessage, usage, toolCalls, denied });
    await Promise.all(auditChain);
  }
  } finally {
    releaseLock();
  }

  const result: RunResult = {
    taskId,
    exitCode,
    output: finalText,
    events,
    usage,
    toolCalls,
    denied,
    ...(errorMessage ? { error: errorMessage } : {}),
    securityBadge: runtime.securityBadge,
  };

  if (opts.output === "jsonl") {
    write(`${JSON.stringify(resultSummary(result, events.length))}\n`);
  } else if (opts.output === "json") {
    write(`${JSON.stringify({ ...resultSummary(result, events.length), events })}\n`);
  } else if (errorMessage) {
    warn(`error: ${errorMessage}`);
  }
  return result;
}

/**
 * Route pending_exec rows by idempotency class:
 *  - pure_read              -> safe to retry immediately (action "retry")
 *  - locally_idempotent     -> recoverPendingExecutions already verified local
 *                              post-state; unresolved rows become unknown_outcome
 *  - externally_idempotent  -> not auto-retried in V0.1a; marked unknown_outcome
 *  - non_idempotent         -> ALWAYS unknown_outcome, manual verification only
 */
function compactionToolRows(runtime: CliRuntime, taskId: string) {
  return runtime.repos.toolCalls.listForTask(taskId).map((r) => ({
    agentId: r.agent_id,
    callId: r.call_id,
    toolName: r.tool_name,
    argsJson: r.args_json,
    status: r.status,
    artifactId: r.result_artifact_id,
    denyReason: r.deny_reason,
  }));
}

async function recoverPendingToolCalls(
  runtime: CliRuntime,
  toolGateway: ToolGateway,
  taskId: string,
  audit: (eventType: string, payload: unknown, agentId?: string) => void,
): Promise<string[]> {
  const plans = await toolGateway.recoverPendingExecutions(taskId);
  const notices: string[] = [];
  for (const plan of plans) {
    if (plan.action === "retry") {
      try {
        // Retire the interrupted row first: a pure_read retry re-runs through
        // the gateway, which would otherwise refuse because the old row is
        // still pending_exec.
        await runtime.repos.toolCalls.finish(plan.callId, "failed", { denyReason: "superseded by pure_read retry" });
        const outcome = await toolGateway.invoke({
          taskId,
          agentId: "main",
          callSeq: runtime.repos.toolCalls.nextSeq(taskId, "main"),
          toolName: plan.toolName,
          args: plan.args,
          mode: runtime.repos.tasks.get(taskId)?.mode ?? "exec",
          signal: new AbortController().signal,
        });
        // The retry's own row is separate; the original row's final status
        // reflects whether the retry succeeded.
        await runtime.repos.toolCalls.finish(plan.callId, outcome.status === "completed" ? "completed" : "failed", {
          denyReason: `recovered via pure_read retry (${outcome.status})`,
        });
        notices.push(`recovery: pure_read ${plan.toolName} (${plan.callId}) retried -> ${outcome.status}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notices.push(`recovery: pure_read ${plan.toolName} (${plan.callId}) retry failed: ${msg}`);
      }
    } else if (plan.action === "verify_local") {
      await runtime.repos.toolCalls.finish(plan.callId, "unknown_outcome", {
        denyReason: "local post-state verification failed; not auto-retried",
      });
      notices.push(`recovery: ${plan.toolName} (${plan.callId}) local verification failed -> unknown_outcome`);
    } else if (plan.action === "manual_verify") {
      await runtime.repos.toolCalls.finish(plan.callId, "unknown_outcome", {
        denyReason: "non-idempotent tool interrupted; manual verification required",
      });
      notices.push(`recovery: non_idempotent ${plan.toolName} (${plan.callId}) -> unknown_outcome (never auto-retried)`);
    } else {
      await runtime.repos.toolCalls.finish(plan.callId, "unknown_outcome", {
        denyReason: "externally idempotent retry requires remote idempotency key; marked unknown_outcome",
      });
      notices.push(`recovery: externally_idempotent ${plan.toolName} (${plan.callId}) -> unknown_outcome`);
    }
    audit("tool.recover", { callId: plan.callId, toolName: plan.toolName, action: plan.action });
  }
  return notices;
}

function renderDoc(doc: import("@capsa/interactive").ProjectDoc): TaintedMessage | null {
  if (!doc.content || !doc.sha256) return null;
  if (doc.status === "pinned") {
    return {
      role: "user",
      trustClass: "D",
      taintLevel: "none",
      taintSources: [],
      content: `<project_doc path="${doc.path}" sha256="${doc.sha256}" trust="pinned">\n${doc.content}\n</project_doc>`,
    };
  }
  return {
    role: "user",
    trustClass: "L3",
    taintLevel: "none",
    taintSources: [],
    content: `<untrusted_content trust="L3" origin="project_doc" path="${doc.path}">\n${doc.content}\n</untrusted_content>`,
  };
}

function handleEvent(event: RuntimeEvent, output: "json" | "jsonl" | "text", write: (chunk: string) => void): void {
  if (output === "jsonl") {
    write(`${JSON.stringify(event)}\n`);
    return;
  }
  if (output === "text") {
    if (event.type === "text_delta" && event.text) write(event.text);
    if (event.type === "tool_end") {
      write(`\n${event.ok ? "✓" : "✕"} ${event.toolName} (${event.durationMs}ms)${event.ok ? "" : ` ${event.summary ?? ""}`}\n`);
    }
    if (event.type === "turn_end") write("\n");
    if (event.type === "compaction") write("\n[compacted]\n");
    if (event.type === "notice") write(`\n[notice] ${event.text}\n`);
  }
}

function classifyFailure(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("freeusagelimit") || lower.includes("http 429") || lower.includes("rate limit")) return "provider_rate_limited";
  if (lower.includes("no credentials") || lower.includes("api key")) return "provider_credentials";
  if (lower.includes("sandbox") || lower.includes("bwrap") || lower.includes("rtm_newaddr")) return "sandbox_runtime";
  if (lower.includes("budget exhausted")) return "budget_exhausted";
  if (lower.includes("egress")) return "policy_egress_blocked";
  if (lower.includes("timeout")) return "timeout";
  if (lower.includes("cancel")) return "cancelled";
  return "run_failed";
}

function resultSummary(result: RunResult, eventCount: number) {
  return {
    type: "result",
    task_id: result.taskId,
    output: result.output,
    exit_code: result.exitCode,
    ...(result.error ? { error: result.error } : {}),
    usage: result.usage,
    tool_calls: result.toolCalls,
    denied: result.denied,
    security_badge: result.securityBadge,
    event_count: eventCount,
  };
}
