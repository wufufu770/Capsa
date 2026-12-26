import { hasImageExtension, type ImageAttachment } from "@capsa/shared-types";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { buildContextSnapshot, formatContextBreakdown } from "@capsa/agent-core";
import type { ApprovalDecision, ApprovalRequest, ContextBreakdown, RuntimeEvent, TaintedMessage } from "@capsa/shared-types";
import {
  Transcript,
  buildKeyHelpSections,
  builtinThemeNames,
  createTuiEngine,
  formatKeybindingsHint,
  renderHelpOverlay,
  resolveKeybindings,
  sidebarWidthFor,
  type EngineIntent,
  type Keybindings,
  type PaletteItem,
  type ResolvedTheme,
  type SuggestionItem,
  type TuiEngine,
  type TuiViewModel,
} from "@capsa/terminal-ui";
import {
  SLASH_COMMANDS,
  SessionService,
  SessionTreeService,
  type SessionTreeEntry,
  appendPromptHistory,
  confirmProjectDocPin,
  discoverProjectDocs,
  dispatchSlash,
  formatSkillSource,
  evaluateModelSwitch,
  getCompletions,
  helpText,
  listThemeNames,
  loadPins,
  loadPromptHistory,
  nextThinking,
  resolveRoleModel,
  saveUiConfig,
  type ExecutionMode,
  type SlashContext,
  type ThinkingLevel,
} from "@capsa/interactive";
import { saveMcpConfig } from "@capsa/interactive";
import { ConnectionService, ExportService, TaskService, runHeadless, type CliRuntime } from "@capsa/cli";
import { normalizeScopeEntry } from "@capsa/security-kernel";
import { appendAudit, verifyAuditRows } from "@capsa/fork-join";
import { detectGitBranch, resolveWorkbenchTheme, summarizeToolArgs } from "./workbench.ts";

/**
 * Full-screen interactive workbench (spec §10): pi-tui differential rendering,
 * inline approval cards, Ctrl+K command palette, `/` + `@` completions, live
 * streaming capsules, wide-screen sidebar and theme/keybinding customization.
 *
 * All security decisions remain in the runtime/gateways; this layer only
 * renders state and translates intents.
 */
export interface TuiSessionOptions {
  runtime: CliRuntime;
  write?: (chunk: string) => void;
  warn?: (line: string) => void;
  columns?: number;
  rows?: number;
  theme?: ResolvedTheme;
  noColor?: boolean;
  env?: NodeJS.ProcessEnv;
  keybindings?: Keybindings;
  /** Injectable engine (headless tests); otherwise created from `stdoutIsTty`. */
  engine?: TuiEngine;
  stdoutIsTty?: boolean;
}

import { buildSidebarView, buildTuiViewModel, filterEntries, renderStreamLines, sleep, type OverlayState, type PaletteEntry, type SuggestionMode } from "./tui-render.ts";
import { acceptTuiSuggestion, handleTuiInputChange, handleTuiIntent, updateTuiSuggestions } from "./tui-input.ts";
import { handleTuiSlash } from "./tui-slash.ts";

export class TuiSession {
  readonly runtime: CliRuntime;
  readonly engine: TuiEngine;
  readonly noColor: boolean;
  readonly keybindings?: Keybindings;
  readonly sessions: SessionService;
  readonly sessionTree: SessionTreeService;
  readonly tasks: TaskService;
  readonly connections: ConnectionService;
  /** Pending multi-step host prompt (provider key, MCP command, ...). */
  pendingPrompt:
    | { kind: "provider_key"; provider: string }
    | { kind: "model_add_id" }
    | { kind: "model_add_provider"; modelId: string }
    | { kind: "export_path"; format: "json" | "jsonl" | "md"; taskId: string }
    | undefined;

  columns: number;
  rows: number;
  theme: ResolvedTheme;

  readonly transcript = new Transcript();
  taskId: string | undefined;
  mode: ExecutionMode = "exec";
  thinking: ThinkingLevel = "medium";
  modelId: string;

  busy = false;
  activityLabel = "Thinking";
  activityStart = Date.now();
  spinner: NodeJS.Timeout | undefined;
  abortController: AbortController | undefined;
  queue: string[] = [];
  steeringQueue: string[] = [];
  /** Lifecycle records for steering inputs (queued/waiting/injected/cancelled), oldest first. */
  steeringLog: { text: string; state: "queued" | "waiting_boundary" | "injected" | "cancelled" }[] = [];
  /** Current Main agent lifecycle state for Agent Monitor. */
  mainState: "idle" | "running" | "streaming" | "waiting_approval" | "cancelling" | "cancelled" = "idle";
  /** True between Ctrl+C and runtime finally cleanup (never claims cancelled before runtime finishes). */
  cancelling = false;
  /** Active tool calls by callId -> toolName. */
  readonly activeTools = new Map<string, string>();
  /** Live & recent branch states observed from RuntimeEvent branch_status. */
  readonly branchStates = new Map<string, { status: string; objective?: string; tokens: number; startedAt: number }>();
  /** True while a tool call is executing (steering then waits for the safe boundary). */
  toolRunning = false;
  /** Set when the user cancelled the running turn; shown until the next turn starts. */
  lastTurnCancelled = false;
  pendingIntents = 0;
  exited = false;
  exitResolve: (() => void) | undefined;

  /**
   * Pending approval requests, FIFO. Main and branch agents can ask at the
   * same time; a single slot would drop one and leave its tool call waiting.
   */
  approvalQueue: { request: ApprovalRequest; resolve: (decision: ApprovalDecision) => void }[] = [];
  approvalExpanded = false;
  foldExpanded = false;
  sidebarOpen: boolean;

  overlay: OverlayState | undefined;
  suggestions: SuggestionItem[] = [];
  suggestionIndex = 0;
  suggestionMode: SuggestionMode | undefined;
  /** Pasted blocks waiting to be attached as L3 context to the next instruction. */
  pendingPastes: string[] = [];
  pendingImages: ImageAttachment[] = [];
  /** Scroll offset into the rendered transcript (0 = pinned to the newest line). */
  scrollOffset = 0;
  /** `/compact [focus]` requested but not yet applied (runs at the next turn). */
  pendingCompact: { focus?: string } | undefined;

  usedTokens = 0;
  windowTokens = 0;
  contextBreakdown: ContextBreakdown | undefined;
  costUsd = 0;
  readonly seenWarnings = new Set<string>();
  readonly toolArgs = new Map<string, Record<string, unknown>>();
  thinkingBuf = "";
  thinkingStartedAt = 0;

  constructor(opts: TuiSessionOptions) {
    this.runtime = opts.runtime;
    this.noColor = opts.noColor ?? process.env.NO_COLOR !== undefined;
    this.columns = Math.max(40, opts.columns ?? (process.stdout.columns || 100));
    this.rows = Math.max(12, opts.rows ?? (process.stdout.rows || 30));
    this.keybindings = opts.keybindings ?? opts.runtime.uiConfig.keybindings;
    this.sidebarOpen = this.runtime.uiConfig.sidebarOpen;
    const resolved =
      opts.theme ??
      resolveWorkbenchTheme(this.runtime, { noColor: this.noColor, ...(opts.env ? { env: opts.env } : {}) }).resolved;
    this.theme = resolved;
    this.sessions = new SessionService(this.runtime.repos);
    this.sessionTree = new SessionTreeService(this.runtime.repos, this.sessions);
    this.tasks = new TaskService(this.runtime);
    this.connections = new ConnectionService(this.runtime);
    // `capsa --plan` starts read-only until the user toggles the mode.
    if (this.runtime.approvalMode === "plan") this.mode = "plan";
    this.modelId = this.runtime.modelRegistry.routing.main;
    this.engine =
      opts.engine ??
      createTuiEngine({
        headless: !opts.stdoutIsTty,
        onIntent: (intent) => this.dispatchIntent(intent),
        onChange: (text) => this.onInputChange(text),
        slashCommands: [
          ...SLASH_COMMANDS.map((c) => ({ name: c.name, description: c.description, argumentHint: c.usage.split(" ").slice(1).join(" ") })),
          ...this.runtime.customCommands.map((c) => ({ name: c.name, description: c.description, ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}) })),
          ...this.runtime.extensionCommands.map((c) => ({ name: c.name, description: c.description, ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}) })),
        ],
        completionBasePath: this.runtime.workspaceReal,
        ...(this.keybindings ? { keybindings: this.keybindings } : {}),
        ...(opts.stdoutIsTty
          ? { screen: process.env.CAPSA_TUI_ALT === "1" ? "alt" : "main" }
          : { width: this.columns, height: this.rows }),
      });

    this.transcript.addSystem(`capsa · ${basename(this.runtime.workspaceReal)} · type an instruction, /help for commands, /exit to quit.`);
    if (this.runtime.securityBadge === "Limited") {
      const missing = this.runtime.sandboxCaps.missing.join(", ");
      this.transcript.addNotice("warn", `sandbox: ${this.runtime.sandboxCaps.level}${missing ? ` (missing: ${missing})` : ""} — writes/commands go through policy and approval cards.`);
    }
    for (const warning of this.runtime.customizationWarnings) this.noteWarning(`custom: ${warning}`);
    // Preload cross-session prompt history so Up recalls earlier prompts.
    for (const line of loadPromptHistory(this.runtime.paths.home)) this.engine.addHistory(line);
  }

  /** Render the initial screen. */
  render(): string {
    const out = this.engine.render(this.buildView());
    return out;
  }

  /** Public intent entry used by tests (the engine calls `dispatchIntent`). */
  async handleIntent(intent: EngineIntent): Promise<void> {
    await this.onIntent(intent);
  }

  /** Feed raw terminal key bytes through the real keymap/editor (tests + drivers). */
  typeKey(data: string): void {
    this.engine.handleInput(data);
  }

  /** Test/driver hook for the approval queue. */
  approvalHandlerForTest(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> {
    return this.approvalHandler(req, signal);
  }

  get inputText(): string {
    return this.engine.inputText;
  }

  setInput(text: string): void {
    this.engine.setInput(text);
  }

  /** Resize the viewport (called from the stdout resize handler). */
  resize(columns: number, rows: number): void {
    this.columns = Math.max(40, columns);
    this.rows = Math.max(12, rows);
    this.render();
  }

  /** Wait until all queued intents/turns settle (used by headless tests). */
  async waitForIdle(): Promise<void> {
    for (let i = 0; i < 2000; i += 1) {
      if (this.pendingIntents === 0 && !this.busy && this.queue.length === 0 && this.approvalQueue.length === 0) return;
      await sleep(5);
    }
  }

  waitForExit(): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      this.exitResolve = resolve;
    });
  }

  destroy(): void {
    this.queue = [];
    this.steeringQueue = [];
    this.stopSpinner();
    for (const pending of this.approvalQueue.splice(0)) {
      pending.resolve({ requestId: pending.request.requestId, decision: "deny", reason: "session destroyed" });
    }
    this.abortController?.abort();
    if (this.taskId) {
      this.runtime.taskBudget.settleAllForTask(this.taskId, "cancelled");
      void this.runtime.slots.reclaimLiveSlots(this.taskId, "cancelled", "tui_exit_cleanup").catch(() => undefined);
    }
    this.engine.destroy();
  }

  finish(): void {
    if (this.exited) return;
    this.exited = true;
    this.destroy();
    this.exitResolve?.();
  }

  // -------------------------------------------------------------------------
  // View model
  // -------------------------------------------------------------------------

  currentTask() {
    if (!this.taskId) return undefined;
    const task = this.runtime.repos.tasks.get(this.taskId);
    if (task) this.mode = task.mode;
    return task;
  }

  selectedModel() {
    return this.runtime.modelRegistry.models.find((m) => m.id === this.modelId) ?? resolveRoleModel(this.runtime.modelRegistry, "main");
  }

  buildSidebar(task: ReturnType<TuiSession["currentTask"]>): TuiViewModel["sidebar"] {
    return buildSidebarView(this, task);
  }

  renderStream(contentWidth: number): string[] {
    return renderStreamLines(this, contentWidth);
  }

  buildView(): TuiViewModel {
    return buildTuiViewModel(this);
  }

  dispatchIntent(intent: EngineIntent): void {
    this.pendingIntents += 1;
    void this.onIntent(intent)
      .catch((err) => {
        this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
        this.render();
      })
      .finally(() => {
        this.pendingIntents -= 1;
      });
  }

  async onIntent(intent: EngineIntent): Promise<void> {
    return handleTuiIntent(this, intent);
  }

  async toggleMode(): Promise<void> {
    // Read the task FIRST: currentTask() re-syncs this.mode from the database, so
    // toggling before that read would be overwritten back to the stored mode.
    const task = this.currentTask();
    this.mode = this.mode === "plan" ? "exec" : "plan";
    if (task) await this.runtime.repos.tasks.setMode(task.task_id, this.mode);
    this.transcript.addSystem(
      this.mode === "plan" ? "PLAN mode: read-only, enforced by policy and sandbox." : "EXEC mode: writes follow normal policy and checkpoints.",
    );
    this.render();
  }


  attachImage(filePath: string): ImageAttachment | null {
    const cleanPath = filePath.trim();
    if (!cleanPath) return null;
    try {
      const att = this.runtime.attachImageFile(cleanPath, { mode: this.mode });
      const attachment: ImageAttachment = {
        id: att.id,
        artifactId: att.artifactId,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        ...(att.width !== undefined ? { width: att.width } : {}),
        ...(att.height !== undefined ? { height: att.height } : {}),
        sha256: att.sha256,
        ...(att.sourcePath !== undefined ? { sourcePath: att.sourcePath } : {}),
        createdAt: att.createdAt,
      };
      this.pendingImages.push(attachment);
      const dims = att.width && att.height ? ` ${att.width}x${att.height}` : "";
      const kb = (att.sizeBytes / 1024).toFixed(1);
      const metaNote = att.strippedMetadata ? " · metadata stripped" : "";
      this.transcript.addSystem(
        `Attached image #${this.pendingImages.length}: ${att.relativePath} (${att.mimeType}${dims}, ${kb}KB, ${att.artifactId}${metaNote})`,
      );
      return attachment;
    } catch (err) {
      this.transcript.addNotice(
        "warn",
        `cannot attach image '${cleanPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  currentMainState(): "idle" | "running" | "streaming" | "waiting_approval" | "cancelling" | "cancelled" {
    if (this.approvalQueue.length > 0) return "waiting_approval";
    if (this.busy) {
      if (this.cancelling) return "cancelling";
      if (this.mainState === "streaming") return "streaming";
      return "running";
    }
    return this.lastTurnCancelled ? "cancelled" : "idle";
  }

  currentTokenBudget(): { used: number; limit: number; remaining: number } | undefined {
    const limit = this.runtime.policyEngine.resolved.budget.maxTokensPerTask;
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return undefined;
    if (this.taskId) {
      const snap = this.runtime.taskBudget.snapshot(this.taskId);
      if (snap && snap.taskBudgetTokens !== null && snap.taskBudgetTokens > 0) {
        return {
          used: snap.consumedTokens + snap.reservedTokens,
          limit: snap.taskBudgetTokens,
          remaining: snap.taskRemainingTokens ?? 0,
        };
      }
    }
    return { used: 0, limit, remaining: limit };
  }

  agentMonitorPanelLines(): string[] {
    const task = this.currentTask();
    const usedSlots = task ? this.runtime.slots.usedLiveAgents(task.task_id) : 1;
    const totalSlots = this.runtime.slots.maxLiveAgents;
    const activeTools = [...this.activeTools.values()];
    const tokBudget = this.currentTokenBudget();
    const lines: string[] = [
      `Main state: ${this.currentMainState()}`,
      `Slots: ${usedSlots}/${totalSlots} live agents (max 1 Main + ${Math.max(0, totalSlots - 1)} Branch)`,
      `Active tool: ${activeTools.length > 0 ? activeTools.join(", ") : "(none)"}`,
      `Pending approvals: ${this.approvalQueue.length}${this.approvalQueue.length > 0 ? ` (${this.approvalQueue.map((a) => a.request.toolName).join(", ")})` : ""}`,
      `Budget (USD): $${(task?.total_cost_usd ?? this.costUsd).toFixed(4)} / $${this.runtime.policyEngine.resolved.budget.maxUsdPerTask.toFixed(2)}`,
      ...(tokBudget
        ? [`Budget (Tokens): ${tokBudget.used} used / ${tokBudget.limit} limit (${tokBudget.remaining} remaining)`]
        : ["Budget (Tokens): unlimited (maxTokensPerTask not set)"]),
      "",
      "Branches:",
    ];
    const seen = new Set<string>();
    if (task) {
      for (const slot of this.runtime.slots.list(task.task_id)) {
        seen.add(slot.branch_id);
        const live = this.branchStates.get(slot.branch_id);
        const obj = live?.objective ? ` · task: ${live.objective}` : "";
        const tok = live?.tokens ? ` · ${live.tokens} tok` : "";
        lines.push(`  - ${slot.branch_id} [${live?.status ?? slot.status}] (${slot.branch_kind})${obj}${tok}`);
      }
    }
    for (const [id, live] of this.branchStates.entries()) {
      if (seen.has(id)) continue;
      const obj = live.objective ? ` · task: ${live.objective}` : "";
      lines.push(`  - ${id} [${live.status}]${obj}`);
    }
    if (lines[lines.length - 1] === "Branches:") lines.push("  (no branches yet)");
    return lines;
  }

  listPendingImages(): void {
    if (this.pendingImages.length === 0 && this.pendingPastes.length === 0) {
      this.transcript.addSystem("No pending L3 attachments or pastes. Use /attach <path>, @<path>, or paste text/image paths.");
      return;
    }
    const sections: string[] = [];
    if (this.pendingImages.length > 0) {
      const lines = this.pendingImages.map((img, i) => {
        const dims = img.width && img.height ? ` ${img.width}x${img.height}` : "";
        const kb = (img.sizeBytes / 1024).toFixed(1);
        return `  #${i + 1} [L3 image] ${img.sourcePath ?? img.artifactId} (${img.mimeType}${dims}, ${kb}KB, ${img.artifactId})`;
      });
      sections.push(`Pending image attachments (${this.pendingImages.length}):\n${lines.join("\n")}`);
    }
    if (this.pendingPastes.length > 0) {
      const pLines = this.pendingPastes.map((p, i) => {
        const lineCount = p.split("\n").length;
        const preview = p.trim().replace(/\s+/g, " ").slice(0, 60);
        return `  #${i + 1} [L3 paste] ${lineCount} line(s): ${preview}`;
      });
      sections.push(`Pending L3 pasted context (${this.pendingPastes.length}):\n${pLines.join("\n")}`);
    }
    this.transcript.addSystem(sections.join("\n"));
  }

  detachImage(target: string): void {
    const t = target.trim();
    if (t === "pastes" || t === "paste") {
      if (this.pendingPastes.length === 0) {
        this.transcript.addSystem("No pending L3 pastes to clear.");
        return;
      }
      const count = this.pendingPastes.length;
      this.pendingPastes = [];
      this.transcript.addSystem(`Cleared ${count} pending L3 paste(s).`);
      return;
    }
    if (t === "all" || t === "clear" || t === "*") {
      const imgCount = this.pendingImages.length;
      const pasteCount = this.pendingPastes.length;
      if (imgCount === 0 && pasteCount === 0) {
        this.transcript.addSystem("No pending image attachments or pastes to detach.");
        return;
      }
      this.pendingImages = [];
      this.pendingPastes = [];
      this.transcript.addSystem(
        pasteCount > 0
          ? `Cleared all ${imgCount} pending image attachment(s) and ${pasteCount} pending L3 paste(s).`
          : `Cleared all ${imgCount} pending image attachment(s).`,
      );
      return;
    }
    if (this.pendingImages.length === 0) {
      this.transcript.addSystem("No pending image attachments to detach.");
      return;
    }
    if (/^\d+$/.test(t)) {
      const idx = Number.parseInt(t, 10) - 1;
      if (idx < 0 || idx >= this.pendingImages.length) {
        this.transcript.addNotice("warn", `No pending image #${t} (currently ${this.pendingImages.length} attached).`);
        return;
      }
      const [removed] = this.pendingImages.splice(idx, 1);
      this.transcript.addSystem(`Detached image #${t}: ${removed!.sourcePath ?? removed!.artifactId}`);
      return;
    }
    const idx = this.pendingImages.findIndex(
      (img) =>
        img.id === t ||
        img.artifactId === t ||
        img.sourcePath === t ||
        (img.sourcePath !== undefined && basename(img.sourcePath) === t),
    );
    if (idx === -1) {
      this.transcript.addNotice("warn", `No pending image matching '${t}'. Use /attachments to inspect.`);
      return;
    }
    const [removed] = this.pendingImages.splice(idx, 1);
    this.transcript.addSystem(`Detached image: ${removed!.sourcePath ?? removed!.artifactId}`);
  }

  async handleSend(text: string): Promise<void> {
    const line = text.trim();
    if (!line) return;
    if (line === "/exit" || line === "/quit" || line === "exit") {
      this.finish();
      return;
    }
    if (this.busy) {
      this.queue.push(line);
      this.transcript.addSystem(`Queued: ${line.slice(0, 80)}`);
      this.render();
      return;
    }
    if (line.startsWith("/") && !line.includes("\n")) {
      await this.handleSlash(line);
      return;
    }
    // Single bare image file path typed/pasted without /attach: attach it and keep waiting for instruction.
    const unquoted = (line.startsWith('"') && line.endsWith('"')) || (line.startsWith("'") && line.endsWith("'"))
      ? line.slice(1, -1).trim()
      : line.startsWith("file://")
        ? decodeURIComponent(line.slice("file://".length))
        : line;
    if (!/\s/.test(unquoted) && !unquoted.startsWith("@") && !unquoted.startsWith("!") && hasImageExtension(unquoted)) {
      this.attachImage(unquoted);
      this.render();
      return;
    }
    await this.runInstruction(line);
  }

  // -------------------------------------------------------------------------
  // Slash commands + overlays
  // -------------------------------------------------------------------------

  slashContext(): SlashContext {
    const task = this.currentTask();
    return {
      mode: this.mode,
      registry: this.runtime.modelRegistry,
      currentModel: this.modelId,
      thinking: this.thinking,
      goal: task?.user_goal,
      skills: {
        list: () => this.runtime.skills.list().map((s) => ({ name: s.name, description: s.description, enabled: s.enabled })),
        has: (name) => this.runtime.skills.has(name),
      },
      customCommands: this.runtime.customCommands,
      extensionCommands: this.runtime.extensionCommands.map((c) => ({
        name: c.name,
        description: c.description,
        ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
      })),
      themes: [...builtinThemeNames(), ...listThemeNames(this.runtime.paths.themes)],
      tools: this.runtime.buildTools().map((t) => ({ name: t.name, description: t.description, source: t.source ?? "builtin" })),
      scope: task ? this.runtime.repos.tasks.getScope(task.task_id) : [],
    };
  }

  openPalette(title: string, entries: PaletteEntry[]): void {
    this.overlay = { kind: "palette", title, entries, filtered: entries, index: 0, query: "" };
    this.suggestions = [];
    this.suggestionMode = undefined;
    this.engine.setInput("");
    this.render();
  }

  openPlainOverlay(title: string, lines: string[]): void {
    this.overlay = { kind: "plain", title, lines: [...lines, "", "↑↓ scroll · Esc close"], scroll: 0 };
    this.suggestions = [];
    this.engine.setInput("");
    this.render();
  }

  confirm(title: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.overlay = {
        kind: "confirm",
        title,
        entries: [
          { item: { label: "Yes", description: "confirm" }, action: () => undefined },
          { item: { label: "No", description: "cancel" }, action: () => undefined },
        ],
        index: 0,
        resolve,
      };
      this.suggestions = [];
      this.engine.setInput("");
      this.render();
    });
  }

  openCommandPalette(): void {
    const entries: PaletteEntry[] = [];
    for (const cmd of SLASH_COMMANDS) {
      entries.push({
        item: { label: `/${cmd.name}`, description: cmd.description },
        action: () => this.handleSlash(`/${cmd.name}`),
      });
    }
    for (const cmd of this.runtime.customCommands) {
      entries.push({
        item: { label: `/${cmd.name}`, description: cmd.description, hint: "custom" },
        action: () => this.handleSlash(`/${cmd.name}`),
      });
    }
    for (const cmd of this.runtime.extensionCommands) {
      entries.push({
        item: { label: `/${cmd.name}`, description: cmd.description, hint: "extension" },
        action: () => this.handleSlash(`/${cmd.name}`),
      });
    }
    for (const model of this.runtime.modelRegistry.models) {
      entries.push({
        item: { label: `model: ${model.id}`, description: `${model.egressClass} · ${model.contextLimit} ctx`, hint: model.id === this.modelId ? "*" : "" },
        action: () => this.performModelSwitch(model.id),
      });
    }
    for (const session of this.sessions.list(10, this.runtime.workspaceReal)) {
      entries.push({
        item: { label: `session: ${session.task_id}`, description: session.title || session.user_goal.slice(0, 60), hint: session.status },
        action: () => this.switchTask(session.task_id),
      });
    }
    entries.push({ item: { label: "exit", description: "Quit Capsa" }, action: () => this.finish() });
    this.openPalette("Commands", entries);
  }

  openModelPicker(): void {
    const entries: PaletteEntry[] = this.runtime.modelRegistry.models.map((model) => ({
      item: {
        label: model.id,
        description: `${model.egressClass} · ${model.contextLimit} ctx`,
        hint: model.id === this.modelId ? "*" : "",
      },
      action: () => this.performModelSwitch(model.id),
    }));
    this.openPalette("Models", entries);
  }

  openSessionsPicker(query?: string): void {
    const entries: PaletteEntry[] = this.sessions.search(query ?? "", this.runtime.workspaceReal, 20).map((session) => {
      const diagnostic = this.sessions.diagnostic(session.task_id);
      const failure = session.failure_code ? ` · ${session.failure_code}` : "";
      const pending = diagnostic && diagnostic.pendingToolCallCount > 0 ? ` · ${diagnostic.pendingToolCallCount} pending` : "";
      return {
        item: {
          label: session.task_id,
          description: `${session.title || session.user_goal.slice(0, 48)}${session.failure_message ? ` · ${session.failure_message.slice(0, 72)}` : ""}`,
          hint: `${session.status} · ${session.mode} · $${session.total_cost_usd.toFixed(3)}${failure}${pending}`,
        },
        action: () => this.switchTask(session.task_id),
      };
    });
    this.openPalette(query ? `Sessions · ${query}` : "Sessions", entries);
  }

  /**
   * History picker for `/rewind` (spec §9.4): list the active messages so the
   * user picks the point to return to instead of silently dropping the tail.
   */
  openRewindPicker(taskId: string): void {
    const rows = this.runtime.repos.messages.listForAgent(taskId, "main", true);
    if (rows.length === 0) {
      this.transcript.addSystem("nothing to rewind: this conversation has no messages yet");
      this.render();
      return;
    }
    const entries: PaletteEntry[] = rows.map((row) => ({
      item: {
        label: `#${row.seq} ${row.role}`,
        description: (row.content_text ?? "").replace(/\s+/g, " ").slice(0, 70) || "(empty)",
      },
      // Keep messages up to and including this one; everything after is dropped.
      action: () => this.applyRewind(taskId, row.seq),
    }));
    this.openPalette("Rewind to message", entries);
  }

  /** Rewind the conversation, then offer to roll back workspace checkpoints. */
  async applyRewind(taskId: string, toSeq: number): Promise<void> {
    if (this.busy || this.approvalQueue.length > 0) {
      this.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before rewinding.");
      this.render();
      return;
    }
    const res = await this.sessions.rewind(taskId, "main", { toSeq });
    this.transcript.addSystem(res.deactivated === 0 ? res.hint : `${res.deactivated} message(s) deactivated. ${res.hint}`);
    this.render();
    if (res.requiresFileConfirmation) {
      const ok = await this.confirm("Checkpoints exist after this point. Also roll back workspace files (capsa undo)?");
      if (ok) {
        const plan = this.runtime.checkpoints.planUndo(taskId);
        if (!plan) {
          this.transcript.addSystem("no checkpoints to undo");
        } else {
          const force = plan.conflict ? await this.confirm(`! ${plan.files.length} file(s) changed since the checkpoint (${plan.toolName}); force restore?`) : true;
          if (!force) {
            this.transcript.addSystem("Workspace rollback cancelled; files untouched.");
          } else {
            const undo = await this.runtime.checkpoints.applyUndo(plan, { force: plan.conflict });
            this.transcript.addSystem(
              undo.conflict
                ? "undo refused: command side effects cannot be restored from file checkpoints"
                : `restored ${undo.restored.length} file(s): ${undo.restored.join(", ") || "(none)"}${undo.skipped ? ` (${undo.skipped} unchanged)` : ""}`,
            );
          }
        }
      } else {
        this.transcript.addSystem("Conversation rewound; workspace files left untouched.");
      }
    }
    this.render();
  }

  openConnectMenu(): void {
    const entries: PaletteEntry[] = [
      {
        item: { label: "Providers · credentials", description: "Set, replace or delete provider API keys" },
        action: () => this.openProviderMenu(),
      },
      {
        item: { label: "MCP servers", description: `${this.runtime.mcpServers.length} configured · enable, disable or inspect` },
        action: () => this.openMcpMenu(),
      },
      {
        item: { label: "Models", description: "Manage model entries and the default model" },
        action: () => this.openModelMenu(),
      },
    ];
    this.openPalette("/connect", entries);
  }

  async openProviderMenu(note?: string): Promise<void> {
    const statuses = await this.connections.providerStatus();
    const entries: PaletteEntry[] = statuses.map((s) => ({
      item: {
        label: s.provider,
        description: `${s.api ?? "api"} ${s.baseUrl ?? ""} ${s.apiKeyEnv ? `env=${s.apiKeyEnv}` : ""}`.trim(),
        hint: s.hasStoredCredential ? "stored" : s.hasEnvCredential ? "env" : "none",
      },
      action: () => this.beginProviderKey(s.provider, s.hasStoredCredential),
    }));
    entries.push({
      item: { label: "Back", description: "Return to /connect" },
      action: () => this.openConnectMenu(),
    });
    this.openPalette(note ? `/connect · providers · ${note}` : "/connect · providers", entries);
  }

  beginProviderKey(provider: string, hasStored: boolean): void {
    this.pendingPrompt = { kind: "provider_key", provider };
    this.engine.beginSecretInput(`${provider} API key${hasStored ? " (empty deletes)" : ""}`);
    this.transcript.addSystem(`Enter the API key for ${provider}${hasStored ? " (empty input deletes the stored key)" : ""}. Esc cancels.`);
    this.render();
  }

  async finishProviderKey(value: string | null): Promise<void> {
    const pending = this.pendingPrompt;
    this.pendingPrompt = undefined;
    if (!pending) return;
    if (pending.kind === "model_add_id") {
      if (value === null || !value.trim()) {
        this.transcript.addSystem("Model creation cancelled.");
        this.render();
        this.openModelMenu();
        return;
      }
      this.pendingPrompt = { kind: "model_add_provider", modelId: value.trim() };
      this.engine.beginSecretInput(`provider for ${value.trim()}`);
      this.transcript.addSystem(`Enter the provider id for model ${value.trim()} (e.g. deepseek). Esc cancels.`);
      this.render();
      return;
    }
    if (pending.kind === "model_add_provider") {
      if (value === null || !value.trim()) {
        this.transcript.addSystem("Model creation cancelled.");
        this.render();
        this.openModelMenu();
        return;
      }
      try {
        await this.connections.addModel({ id: pending.modelId, provider: value.trim() });
        this.transcript.addSystem(`Added model ${pending.modelId} for provider ${value.trim()}.`);
      } catch (err) {
        this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
      }
      this.render();
      this.openModelMenu();
      return;
    }
    if (pending.kind === "export_path") {
      if (value === null || !value.trim()) {
        this.transcript.addSystem("Export not saved.");
        this.render();
        return;
      }
      try {
        const bytes = new ExportService(this.runtime).save(pending.taskId, pending.format, value.trim());
        this.transcript.addSystem(`Exported ${pending.taskId} (${pending.format}, ${bytes} bytes) to ${value.trim()}.`);
      } catch (err) {
        this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
      }
      this.render();
      return;
    }
    if (pending.kind !== "provider_key") return;
    if (value === null) {
      this.transcript.addSystem("API key entry cancelled.");
      this.render();
      return;
    }
    try {
      const result = await this.connections.setProviderKey(pending.provider, value);
      this.render();
      this.openProviderMenu(result === "deleted" ? `deleted ${pending.provider}` : `stored ${pending.provider}`);
    } catch (err) {
      this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
      this.render();
      this.openProviderMenu();
    }
  }

  openMcpMenu(): void {
    const entries: PaletteEntry[] = this.runtime.mcpServers.map((server) => ({
      item: {
        label: server.id,
        description: server.command.join(" "),
        hint: server.enabled ? "enabled" : "disabled",
      },
      action: async () => {
        const enabled = !server.enabled;
        server.enabled = enabled;
        saveMcpConfig(join(this.runtime.paths.home, "mcp.yaml"), { mcp_servers: this.runtime.mcpServers });
        this.transcript.addSystem(`MCP server '${server.id}' ${enabled ? "enabled" : "disabled"} (restart the TUI to apply tools).`);
        this.render();
        this.openMcpMenu();
      },
    }));
    if (entries.length === 0) {
      this.transcript.addSystem("No MCP servers configured; add them in mcp.yaml under the config home.");
    }
    entries.push({
      item: { label: "Back", description: "Return to /connect" },
      action: () => this.openConnectMenu(),
    });
    this.openPalette("/connect · MCP", entries);
  }

  openModelMenu(): void {
    const entries: PaletteEntry[] = [];
    for (const model of this.runtime.modelRegistry.models) {
      entries.push({
        item: { label: model.id, description: `${model.provider} · ${model.egressClass} · ${model.contextLimit} ctx`, hint: model.id === this.modelId ? "active" : "" },
        action: () => this.openModelActions(model.id),
      });
    }
    entries.push({
      item: { label: "Add model", description: "Register a model id for an existing provider" },
      action: () => this.beginAddModel(),
    });
    entries.push({
      item: { label: "Back", description: "Return to /connect" },
      action: () => this.openConnectMenu(),
    });
    this.openPalette("/connect · models", entries);
  }

  /**
   * `/btw`: answer a side question in a parallel, read-only subagent. Its
   * result is appended as a labelled aside; it never becomes part of the main
   * conversation history or touches the workspace.
   */
  async runSideQuestion(question: string): Promise<void> {
    const id = `btw_${Date.now().toString(36)}`;
    try {
      const res = await runHeadless(this.runtime, {
        instruction: question,
        output: "text",
        plan: true,
        modelId: this.modelId,
        thinking: this.thinking,
        write: () => undefined,
      });
      if (this.exited) return;
      const answer = res.output.trim() || res.error || "(no answer)";
      this.transcript.addSystem(`[btw ${id}] ${answer.slice(0, 2000)}`);
    } catch (err) {
      if (this.exited) return;
      this.transcript.addNotice("error", `[btw ${id}] ${err instanceof Error ? err.message : String(err)}`);
    }
    this.render();
  }

  openModelActions(modelId: string): void {
    const entries: PaletteEntry[] = [
      {
        item: { label: "Use in this session", description: "Switch the active conversation model" },
        action: async () => {
          await this.performModelSwitch(modelId);
        },
      },
      {
        item: { label: "Set as default", description: "Persist as the main model in models.yaml" },
        action: async () => {
          try {
            await this.connections.setDefaultModel(modelId);
            this.modelId = modelId;
            this.transcript.addSystem(`Default model set to ${modelId}.`);
          } catch (err) {
            this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
          }
          this.render();
          this.openModelActions(modelId);
        },
      },
      {
        item: { label: "Remove model", description: "Delete from models.yaml (routing falls back)" },
        action: async () => {
          const ok = await this.confirm(`Remove model ${modelId} from models.yaml?`);
          if (!ok) {
            this.openModelActions(modelId);
            return;
          }
          const removed = await this.connections.removeModel(modelId);
          this.transcript.addSystem(removed ? `Removed ${modelId}. Restart to fully reload the registry.` : `Model ${modelId} not found.`);
          this.render();
          this.openModelMenu();
        },
      },
      {
        item: { label: "Back", description: "Return to the model list" },
        action: () => this.openModelMenu(),
      },
    ];
    this.openPalette(`/connect · models · ${modelId}`, entries);
  }

  /**
   * `/review`: an actionable panel (mcode style) instead of a static list.
   * Ledger items can be inspected or revoked, and the audit chain, pending
   * tool calls and workspace diff are one action away.
   */
  openReviewPanel(taskId: string): void {
    const snap = this.runtime.ledger.snapshot(taskId);
    const entries: PaletteEntry[] = [];
    for (const c of snap.constraints) {
      entries.push({
        item: { label: `constraint ${c.itemId}`, description: c.textContent.slice(0, 90), hint: `rev ${c.rev}` },
        action: () => this.openReviewItem(taskId, c.itemId, c.textContent),
      });
    }
    for (const d of snap.decisions) {
      entries.push({
        item: { label: `decision ${d.itemId}`, description: d.textContent.split("\n")[0]!.slice(0, 90), hint: `rev ${d.rev}` },
        action: () => this.openReviewItem(taskId, d.itemId, d.textContent),
      });
    }
    for (const f of snap.facts) {
      entries.push({
        item: { label: `${f.kind} ${f.itemId}`, description: f.textContent.split("\n")[0]!.slice(0, 90), hint: `rev ${f.rev}` },
        action: () => this.openReviewItem(taskId, f.itemId, f.textContent),
      });
    }
    const pending = this.runtime.repos.toolCalls.pendingForTask(taskId);
    entries.push({
      item: { label: "Pending tool calls", description: pending.length === 0 ? "none" : pending.map((p) => `${p.tool_name}:${p.status}`).join(", ").slice(0, 90), hint: String(pending.length) },
      action: () => {
        const lines = pending.length === 0
          ? ["(none pending)"]
          : pending.map((p) => `${p.call_id} ${p.tool_name} ${p.status} (${p.idempotency_class}) ${p.args_json.slice(0, 80)}`);
        this.openPlainOverlay("/review · pending", [...lines, "", "The next instruction recovers them by idempotency class."]);
      },
    });
    entries.push({
      item: { label: "Verify audit chain", description: `${this.runtime.repos.audit.list(taskId).length} rows` },
      action: () => {
        const rows = this.runtime.repos.audit.list(taskId);
        const result = verifyAuditRows(rows);
        this.openPlainOverlay("/review · audit", [JSON.stringify({ task_id: taskId, rows: rows.length, ...result }, null, 2)]);
      },
    });
    entries.push({
      item: { label: "Workspace diff", description: "git diff --stat" },
      action: async () => {
        const res = await this.runtime.runSandboxed({ argv: ["git", "diff", "--stat"], readOnly: true });
        this.openPlainOverlay("/review · diff", (res.exitCode === 0 ? res.stdout.trim() || "(clean)" : "not a git repository, or diff unavailable").split("\n"));
      },
    });
    this.openPalette("/review", entries);
  }

  openReviewItem(taskId: string, itemId: string, text: string): void {
    this.openPalette(`/review · ${itemId}`, [
      {
        item: { label: "View full text", description: "Open the complete ledger entry" },
        action: () => this.openPlainOverlay(`/review · ${itemId}`, text.split("\n")),
      },
      {
        item: { label: "Revoke", description: "Mark the item revoked and re-verify dependents" },
        action: () => this.handleSlash(`/review revoke ${itemId}`),
      },
      {
        item: { label: "Back", description: "Return to the review list" },
        action: () => this.openReviewPanel(taskId),
      },
    ]);
  }

  /**
   * `/settings`: presentational preferences only (theme, sidebar, diff lines,
   * timestamps). Each change is persisted to ui.yaml and applied immediately.
   */
  openSettingsPanel(): void {
    const cfg = this.runtime.uiConfig;
    const save = async (patch: Parameters<typeof saveUiConfig>[1], apply: () => void, label: string): Promise<void> => {
      try {
        saveUiConfig(this.runtime.paths.home, patch);
        apply();
        this.transcript.addSystem(`${label} updated.`);
      } catch (err) {
        this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
      }
      this.render();
      this.openSettingsPanel();
    };
    const themes = [...builtinThemeNames(), ...listThemeNames(this.runtime.paths.themes)];
    const entries: PaletteEntry[] = [
      {
        item: { label: "Theme", description: cfg.theme, hint: "cycle" },
        action: () => {
          const index = themes.indexOf(cfg.theme);
          const next = themes[(index + 1 + themes.length) % themes.length] ?? "auto";
          return save({ theme: next }, () => {
            this.theme = resolveWorkbenchTheme(this.runtime, { themeName: next, noColor: this.noColor }).resolved;
          }, `Theme (${next})`);
        },
      },
      {
        item: { label: "Sidebar on start", description: cfg.sidebarOpen ? "open" : "closed", hint: "toggle" },
        action: () => save({ sidebarOpen: !cfg.sidebarOpen }, () => undefined, "Sidebar default"),
      },
      {
        item: { label: "Sidebar auto-open", description: cfg.sidebarAuto ? "on branch activity" : "off", hint: "toggle" },
        action: () => save({ sidebarAuto: !cfg.sidebarAuto }, () => undefined, "Sidebar auto-open"),
      },
      {
        item: { label: "Max diff lines", description: String(cfg.maxDiffLines), hint: "cycle 20/40/80/160" },
        action: () => {
          const options = [20, 40, 80, 160];
          const next = options[(options.indexOf(cfg.maxDiffLines) + 1) % options.length] ?? 40;
          return save({ maxDiffLines: next }, () => undefined, `Max diff lines (${next})`);
        },
      },
      {
        item: { label: "Timestamps", description: cfg.showTimestamps ? "shown" : "hidden", hint: "toggle" },
        action: () => save({ showTimestamps: !cfg.showTimestamps }, () => undefined, "Timestamps"),
      },
    ];
    this.openPalette("/settings", entries);
  }

  beginAddModel(): void {
    this.pendingPrompt = { kind: "model_add_id" };
    this.engine.beginSecretInput("new model id");
    this.transcript.addSystem("Enter the new model id (e.g. deepseek-chat). Esc cancels.");
    this.render();
  }

  // -------------------------------------------------------------------------
  // Session Tree panel
  // -------------------------------------------------------------------------

  treeEntries(): SessionTreeEntry[] {
    if (!this.taskId || !this.runtime.repos.tasks.get(this.taskId)) return [];
    return this.sessionTree.tree(this.taskId, this.taskId).flat;
  }

  openTreePanel(selectId?: string): void {
    const entries = this.treeEntries();
    const wanted = selectId ?? this.taskId;
    const idx = Math.max(0, entries.findIndex((e) => e.id === wanted));
    this.overlay = { kind: "tree", index: idx };
    this.suggestions = [];
    this.suggestionMode = undefined;
    this.engine.setInput("");
    this.render();
  }

  private treeSelected(): SessionTreeEntry | undefined {
    if (this.overlay?.kind !== "tree") return undefined;
    return this.treeEntries()[this.overlay.index];
  }

  private refreshTree(selectId?: string, notice?: string): void {
    if (this.overlay?.kind !== "tree") return;
    const entries = this.treeEntries();
    if (selectId) {
      const i = entries.findIndex((e) => e.id === selectId);
      if (i >= 0) this.overlay.index = i;
    }
    this.overlay.index = Math.max(0, Math.min(Math.max(0, entries.length - 1), this.overlay.index));
    this.overlay.pending = undefined;
    this.overlay.notice = notice;
    this.render();
  }

  /** Switch the active session to a branch through the service (archived needs confirmation). */
  async switchToBranch(targetId: string, confirmRestore = false): Promise<{ switched: boolean; message: string; needsRestoreConfirm?: boolean }> {
    const res = await this.sessionTree.switchBranch(targetId, { busy: this.busy || this.approvalQueue.length > 0, confirmRestore });
    if (!res.ok) {
      return { switched: false, message: res.message, ...(res.reason === "archived_needs_confirmation" ? { needsRestoreConfirm: true } : {}) };
    }
    if (this.taskId !== targetId) this.switchTask(targetId);
    return { switched: true, message: (res.restored ? "restored and switched to " : "switched to ") + targetId };
  }

  async treeSelect(): Promise<void> {
    const o = this.overlay;
    if (o?.kind !== "tree") return;
    if (o.pending) {
      o.notice = "answer y to confirm, or n / Esc to cancel";
      this.render();
      return;
    }
    const entry = this.treeSelected();
    if (!entry) return;
    if (entry.id === this.taskId) {
      this.refreshTree(entry.id, "already on " + entry.id);
      return;
    }
    const res = await this.switchToBranch(entry.id);
    if (res.needsRestoreConfirm) {
      o.pending = { action: "restore", sessionId: entry.id };
      o.notice = undefined;
      this.render();
      return;
    }
    if (!res.switched) {
      this.refreshTree(undefined, res.message);
      return;
    }
    this.overlay = undefined;
    this.transcript.addSystem("Session tree: " + res.message);
    this.render();
  }

  async treeKey(key: string): Promise<void> {
    const o = this.overlay;
    if (o?.kind !== "tree") return;
    if (o.pending) {
      const pending = o.pending;
      if (key === "y" || key === "Y") {
        if (pending.action === "archive") {
          const res = await this.sessionTree.archiveBranch(pending.sessionId, { confirm: true, ...(this.taskId ? { currentSessionId: this.taskId } : {}) });
          this.refreshTree(pending.sessionId, res.ok ? "archived " + pending.sessionId + " (history kept; r restores it)" : res.message);
        } else {
          const res = await this.switchToBranch(pending.sessionId, true);
          if (res.switched) {
            this.overlay = undefined;
            this.transcript.addSystem("Session tree: " + res.message);
            this.render();
          } else {
            this.refreshTree(undefined, res.message);
          }
        }
        return;
      }
      this.refreshTree(undefined, "cancelled; nothing was changed");
      return;
    }
    const entry = this.treeSelected();
    const current = this.taskId;
    if (!current || !entry) {
      this.refreshTree(undefined, "no active session");
      return;
    }
    switch (key) {
      case "a":
        o.pending = { action: "archive", sessionId: entry.id };
        o.notice = undefined;
        this.render();
        return;
      case "r":
        if (entry.status !== "archived") {
          this.refreshTree(undefined, entry.id + " is not archived");
          return;
        }
        o.pending = { action: "restore", sessionId: entry.id };
        o.notice = undefined;
        this.render();
        return;
      case "n": {
        if (this.busy || this.approvalQueue.length > 0) {
          this.refreshTree(undefined, "A turn is still running; cancel it (Ctrl+C) before branching.");
          return;
        }
        try {
          const created = await this.sessionTree.createBranch(current);
          this.refreshTree(created.newSessionId, "created branch " + created.branchName + " [" + created.newSessionId + "] from " + current + "@" + created.forkFromSeq + "; Enter switches to it");
        } catch (err) {
          this.refreshTree(undefined, (err as Error).message);
        }
        return;
      }
      case "o": {
        const origin = this.sessionTree.origin(entry.id);
        const chain = [origin.session, ...origin.ancestors]
          .map((n, i) => (i === 0 ? n.id : n.id + " ->"))
          .join(" ");
        const from = origin.session.parentSessionId
          ? "from " + origin.session.parentSessionId + "@" + (origin.session.forkFromSeq ?? "?")
          : "root session";
        this.refreshTree(undefined, "origin of " + entry.id + ": " + from + " · chain: " + chain + " · depth " + origin.depth);
        return;
      }
      default:
        return;
    }
  }

  async handleTreeCommand(sub: "new" | "archive" | "restore" | "origin" | undefined, args: string[]): Promise<void> {
    const current = this.currentTask()?.task_id;
    const say = (text: string, level?: "warn" | "error") => {
      if (level) this.transcript.addNotice(level, text);
      else this.transcript.addSystem(text);
    };
    if (!current) {
      say("no active session; run an instruction or open one with /sessions first", "warn");
      this.render();
      return;
    }
    if (sub === undefined) {
      this.openTreePanel();
      return;
    }
    try {
      if (sub === "new") {
        if (this.busy || this.approvalQueue.length > 0) {
          say("A turn is still running; cancel it (Ctrl+C) before branching.", "warn");
        } else {
          let rest = [...args];
          let forkFromSeq: number | undefined;
          if (rest.length > 0 && /^-?\d+$/.test(rest[rest.length - 1]!)) forkFromSeq = Number(rest.pop());
          const name = rest.join(" ").trim();
          const created = await this.sessionTree.createBranch(current, {
            ...(name ? { branchName: name } : {}),
            ...(forkFromSeq !== undefined ? { forkFromSeq } : {}),
          });
          say("created branch " + created.branchName + " [" + created.newSessionId + "] from " + current + "@" + created.forkFromSeq + " (" + created.copiedMessages + " messages copied; " + current + " unchanged). Use /tree to switch.");
        }
      } else if (sub === "archive") {
        const id = args[0]!;
        const confirmed = args[1] === "confirm" || args[1] === "--yes";
        const res = await this.sessionTree.archiveBranch(id, { confirm: confirmed, currentSessionId: current });
        if (res.ok) say("archived " + id + " (history kept; /tree restore " + id + " reactivates it)");
        else say(res.reason === "confirmation_required" ? res.message + "; run /tree archive " + id + " confirm" : res.message, "warn");
      } else if (sub === "restore") {
        const id = args[0]!;
        if (!this.sessionTree.node(id)) say("session not found: " + id, "warn");
        else {
          const res = await this.sessionTree.restoreBranch(id);
          say(res.changed ? "restored " + id + " to active" : id + " is already active");
        }
      } else if (sub === "origin") {
        const id = args[0] ?? current;
        if (!this.sessionTree.node(id)) say("session not found: " + id, "warn");
        else {
          const origin = this.sessionTree.origin(id);
          const chain = [origin.session, ...origin.ancestors].map((n) => n.id).join(" <- ");
          const from = origin.session.parentSessionId ? "from " + origin.session.parentSessionId + "@" + (origin.session.forkFromSeq ?? "?") : "root session";
          say("origin of " + id + ": " + from + " · chain: " + chain + " · status " + origin.session.status);
        }
      }
    } catch (err) {
      say((err as Error).message, "error");
    }
    this.render();
  }

  /** Switch the active task and reload a bounded transcript preview from SQLite. */
  switchTask(taskId: string): void {
    // Archived branches are only re-entered through an explicit restore (/tree).
    if (taskId !== this.taskId && this.sessionTree.node(taskId)?.status === "archived") {
      this.transcript.addNotice("warn", "branch " + taskId + " is archived; restore it with /tree restore " + taskId + " or from /tree before switching.");
      this.render();
      return;
    }
    // Mid-turn the running agent still emits events into this transcript and
    // its result would reassign taskId afterwards: refuse instead of mixing
    // two conversations.
    if (this.busy || this.approvalQueue.length > 0) {
      this.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before switching sessions.");
      this.render();
      return;
    }
    this.taskId = taskId;
    this.transcript.clear();
    const task = this.runtime.repos.tasks.get(taskId);
    const diagnostic = this.sessions.diagnostic(taskId);
    this.transcript.addSystem(`Resumed ${taskId} · ${task?.title || "(untitled)"} · ${task?.status ?? "unknown"}`);
    if (diagnostic?.task.failure_code || diagnostic?.task.failure_message) {
      this.transcript.addNotice(
        "error",
        `Last run failed${diagnostic.task.failure_code ? ` [${diagnostic.task.failure_code}]` : ""}: ${diagnostic.task.failure_message ?? "unknown error"}`,
      );
    }
    if (diagnostic?.recoveryHint) this.transcript.addNotice("warn", `Recovery: ${diagnostic.recoveryHint}`);
    if (diagnostic && diagnostic.toolCallCount > 0) {
      this.transcript.addSystem(
        `Session diagnostics: ${diagnostic.messageCount} messages · ${diagnostic.toolCallCount} tool calls · ${diagnostic.failedToolCallCount} failed · ${diagnostic.pendingToolCallCount} pending/unknown`,
      );
    }
    const rows = this.runtime.repos.messages.listForAgent(taskId, "main", true).slice(-40);
    for (const row of rows) {
      const text = row.content_text ?? "";
      if (row.role === "user") {
        this.transcript.pushUser(text);
      } else if (row.role === "assistant") {
        this.transcript.beginAssistant();
        if (text) this.transcript.appendAssistantText(text);
      } else if (row.role === "tool") {
        const first = text.split("\n")[0]!.slice(0, 120);
        this.transcript.addSystem(`[tool] ${first}`);
      }
    }
    this.render();
  }

  async performModelSwitch(targetId: string): Promise<boolean> {
    const target = this.runtime.modelRegistry.models.find((m) => m.id === targetId);
    if (!target) {
      this.transcript.addNotice("error", `unknown model '${targetId}'; run /model to list available models`);
      this.render();
      return false;
    }
    const current = this.selectedModel();
    const task = this.currentTask();
    const history = task ? this.runtime.repos.messages.listForAgent(task.task_id, "main", true) : [];
    const tainted: TaintedMessage[] = history.map((r) => ({
      role: r.role,
      trustClass: r.trust_class,
      taintLevel: r.taint_level,
      taintSources: JSON.parse(r.taint_sources_json) as string[],
      content: r.content_text ?? "",
    }));
    const egressPolicy = this.runtime.policyEngine.resolved.network as unknown as { exception?: boolean; allowException?: boolean };
    const verdict = evaluateModelSwitch({
      currentEgress: current.egressClass,
      targetEgress: target.egressClass,
      messages: tainted,
      policyAllowsException: egressPolicy?.exception === true || egressPolicy?.allowException === true,
    });
    if (verdict.decision === "blocked") {
      this.transcript.addNotice("error", `${verdict.reason}${verdict.hint ? ` — ${verdict.hint}` : ""}`);
      this.render();
      return false;
    }
    if (verdict.decision === "ask") {
      const ok = await this.confirm(`! ${verdict.reason} — proceed and strip tainted history?`);
      if (!ok) {
        this.transcript.addSystem("Model switch cancelled.");
        this.render();
        return false;
      }
      this.transcript.addSystem("Tainted messages will be excluded from future prompts; use /rewind to drop them from history.");
    }
    this.modelId = target.id;
    this.transcript.addSystem(`Model set to ${target.id} (${target.egressClass}).`);
    this.render();
    return true;
  }

  async handleSlash(line: string): Promise<void> {
    return handleTuiSlash(this, line);
  }

  onInputChange(text: string): void {
    handleTuiInputChange(this, text);
  }

  updateSuggestions(text: string): void {
    updateTuiSuggestions(this, text);
  }

  acceptSuggestion(): void {
    acceptTuiSuggestion(this);
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  startSpinner(): void {
    if (this.spinner) return;
    this.spinner = setInterval(() => {
      if (this.busy && !this.exited) this.render();
    }, 250);
    this.spinner.unref?.();
  }

  stopSpinner(): void {
    if (this.spinner) {
      clearInterval(this.spinner);
      this.spinner = undefined;
    }
  }

  noteWarning(line: string): void {
    if (this.seenWarnings.has(line)) return;
    this.seenWarnings.add(line);
    this.transcript.addNotice("warn", line);
  }

  approvalHandler = (req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> => {
    return new Promise((resolve) => {
      // The approval card owns the body area: close any overlay/completion so the
      // user can actually see what they are approving.
      this.overlay = undefined;
      this.suggestions = [];
      this.suggestionMode = undefined;
      this.approvalQueue.push({ request: req, resolve });
      this.approvalExpanded = false;
      this.mainState = "waiting_approval";
      this.activityLabel = `Waiting for approval · ${req.toolName}`;
      this.activityStart = Date.now();
      const denyOnAbort = (): void => {
        const index = this.approvalQueue.findIndex((entry) => entry.request.requestId === req.requestId);
        if (index === -1) return;
        const [entry] = this.approvalQueue.splice(index, 1);
        entry!.resolve({ requestId: req.requestId, decision: "deny", reason: "cancelled" });
        this.render();
      };
      if (signal.aborted) denyOnAbort();
      else signal.addEventListener("abort", denyOnAbort, { once: true });
      this.render();
    });
  };

  onRuntimeEvent(event: RuntimeEvent): void {
    switch (event.type) {
      case "message_start":
        this.transcript.beginAssistant();
        break;
      case "thinking_start":
        this.thinkingBuf = "";
        this.thinkingStartedAt = Date.now();
        this.mainState = "streaming";
        this.activityLabel = "Thinking";
        break;
      case "thinking_delta":
        this.thinkingBuf += event.text;
        this.mainState = "streaming";
        this.activityLabel = `Thinking (${this.thinkingBuf.length} chars)`;
        this.transcript.setAssistantThinking(
          this.thinkingBuf,
          Math.max(0, Date.now() - this.thinkingStartedAt),
          Math.max(1, Math.ceil(this.thinkingBuf.length / 4)),
        );
        break;
      case "thinking_end":
        this.transcript.setAssistantThinking(
          this.thinkingBuf,
          event.durationMs || Math.max(0, Date.now() - this.thinkingStartedAt),
          event.tokens,
        );
        break;
      case "text_delta":
        this.mainState = "streaming";
        this.activityLabel = "Streaming";
        this.transcript.appendAssistantText(event.text);
        break;
      case "tool_start":
        this.activeTools.set(event.callId, event.toolName);
        this.toolRunning = true;
        this.mainState = this.cancelling ? "cancelling" : "running";
        for (const rec of this.steeringLog) if (rec.state === "queued") rec.state = "waiting_boundary";
        this.toolArgs.set(event.callId, event.args);
        this.activityLabel = `Running ${event.toolName}`;
        this.activityStart = Date.now();
        break;
      case "tool_end": {
        const args = this.toolArgs.get(event.callId);
        const baseSummary = summarizeToolArgs(event.toolName, args) || event.summary.slice(0, 80);
        const statusTag =
          event.outcomeStatus && event.outcomeStatus !== "completed"
            ? ` [${event.outcomeStatus}]`
            : !event.ok
              ? " [failed]"
              : "";
        const summary = `${baseSummary}${statusTag}`;
        this.transcript.addToolCapsule({
          toolName: event.toolName,
          summary,
          ok: event.ok,
          durationMs: event.durationMs,
          expanded: this.foldExpanded,
          ...(event.summary ? { outputPreview: event.summary } : {}),
        });
        this.toolArgs.delete(event.callId);
        this.activeTools.delete(event.callId);
        this.toolRunning = this.activeTools.size > 0;
        const nextTool = this.activeTools.values().next().value;
        this.activityLabel = this.cancelling ? "Cancelling" : nextTool ? `Running ${nextTool}` : "Thinking";
        this.activityStart = Date.now();
        break;
      }
      case "usage":
        this.costUsd += event.usage.costUsd;
        break;
      case "headroom":
        this.usedTokens = event.used;
        this.windowTokens = event.window;
        if (event.breakdown) this.contextBreakdown = event.breakdown;
        break;
      case "compaction":
        if (event.status === "rejected") {
          this.transcript.addNotice(
            "warn",
            `[compaction: rejected] original history kept${event.reason ? `: ${event.reason}` : ""}`,
          );
        } else {
          this.transcript.addSystem(
            `[compaction: committed] Compacted context: ${event.beforeTokens} → ${event.afterTokens} tokens (+${event.reinjectedTokens} reinjected)`,
          );
        }
        break;
      case "notice":
        this.transcript.addNotice(event.level, event.text);
        break;
      case "handoff":
        this.transcript.addSystem(`Handoff ${event.handoffId} from ${event.branchId}: ${event.verdict} (accepted ${event.accepted}, pending ${event.pending})`);
        if (this.runtime.uiConfig.sidebarAuto) this.sidebarOpen = true;
        break;
      case "branch_status": {
        const prev = this.branchStates.get(event.branchId);
        this.branchStates.set(event.branchId, {
          status: event.status,
          objective: event.objective ?? prev?.objective,
          tokens: event.tokens ?? prev?.tokens ?? 0,
          startedAt: prev?.startedAt ?? Date.now(),
        });
        const obj = event.objective ?? prev?.objective;
        this.transcript.addSystem(
          `Branch ${event.branchId}: ${event.status}${obj ? ` · ${obj}` : ""}${event.tokens ? ` · ${event.tokens} tok` : ""}`,
        );
        if (this.runtime.uiConfig.sidebarAuto) this.sidebarOpen = true;
        break;
      }
      default:
        break;
    }
    this.render();
  }

  async runInstruction(raw: string): Promise<void> {
    const contexts: string[] = [];
    const instructionLines: string[] = [];
    const refs: string[] = [];

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("!")) {
        // `!!command` runs locally without feeding the output back to the model.
        const silent = trimmed.startsWith("!!");
        const cmd = trimmed.slice(silent ? 2 : 1).trim();
        if (!cmd) continue;
        const verdict = this.runtime.policyEngine.evaluate({ toolName: "shell", actionKind: "exec", command: cmd, mode: this.mode, agentKind: "main" });
        if (verdict.decision === "deny") {
          this.transcript.addNotice("error", `denied: ${verdict.reason}`);
          continue;
        }
        if (verdict.decision === "ask") {
          // `!cmd` runs outside the Tool Gateway, so it must ask here instead of
          // silently executing what policy wanted confirmed.
          const requestId = `shell_${Date.now().toString(36)}`;
          const decision = await this.approvalHandler(
            {
              requestId,
              taskId: this.taskId ?? "",
              agentId: "main",
              toolName: "shell",
              args: { command: cmd },
              policyReason: verdict.reason,
              scopePattern: `shell:${cmd.slice(0, 120)}`,
              allowTtl: false,
              taintLevel: "none",
              createdAt: new Date().toISOString(),
            },
            this.abortController?.signal ?? new AbortController().signal,
          );
          if (decision.decision === "deny" || decision.decision === "deny_with_reason") {
            this.transcript.addNotice("warn", `shell command not approved: ${cmd}`);
            continue;
          }
        }
        const res = await this.runtime.runSandboxed({ command: cmd });
        const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
        this.transcript.addSystem(`[L3 shell output · ${cmd} · exit ${res.exitCode}]`);
        if (output.trim()) this.transcript.addSystem(output.trimEnd().slice(0, 8000));
        if (!silent) {
          contexts.push(
            `<untrusted_content trust="L3" origin="user_shell" command="${cmd.replace(/"/g, "&quot;")}" exit="${res.exitCode}">\n${output.slice(0, 8000)}\n</untrusted_content>`,
          );
        }
        continue;
      }
      // Extract inline `/attach <path>` tokens (e.g. "分析这张图 /attach ./a.png")
      const withoutAttach = line.replace(/(^|\s)\/attach\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g, (_m, lead: string, q1?: string, q2?: string, bare?: string) => {
        const p = (q1 ?? q2 ?? bare ?? "").trim();
        if (p) this.attachImage(p);
        return lead;
      });
      const withoutRefs = withoutAttach.replace(/(^|\s)@([A-Za-z0-9._~/-]+)/g, (_m, lead: string, ref: string) => {
        refs.push(ref);
        return lead;
      });
      const rest = withoutRefs.trim();
      if (rest) instructionLines.push(rest);
    }

    for (const ref of refs) {
      if (hasImageExtension(ref)) {
        this.attachImage(ref);
        continue;
      }
      try {
        const abs = this.runtime.resolvePath(ref);
        const st = statSync(abs);
        if (!st.isFile()) throw new Error("not a regular file");
        if (st.size > 256 * 1024) throw new Error("file exceeds 256KB @file limit");
        const redacted = this.runtime.redact(readFileSync(abs, "utf8"));
        const lines = redacted.text.split("\n").length;
        this.transcript.addL3({ kind: "file_ref", lines, artifactId: ref });
        contexts.push(`<untrusted_content trust="L3" origin="file_ref" path="${ref}" lines="${lines}">\n${redacted.text}\n</untrusted_content>`);
      } catch (err) {
        this.transcript.addNotice("warn", `cannot attach @${ref}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const instruction = instructionLines.join("\n").trim();
    if (!instruction) {
      if (this.pendingImages.length > 0) {
        this.transcript.addSystem(`${this.pendingImages.length} image(s) ready. Type an instruction and press Enter to send (or /attachments, /detach).`);
      } else if (contexts.length === 0) {
        this.transcript.addNotice("warn", "input contained only pasted data / references; add an instruction line (L0)");
      }
      this.render();
      return;
    }
    appendPromptHistory(this.runtime.paths.home, instruction);

    // Queued pastes become L3 context for this instruction, then clear (restored if turn fails/cancels).
    const turnPastes = this.pendingPastes.splice(0);
    for (const paste of turnPastes) {
      const redacted = this.runtime.redact(paste);
      contexts.push(
        `<untrusted_paste trust="L3" origin="user_paste" lines="${redacted.text.split("\n").length}">\n${redacted.text}\n</untrusted_paste>`,
      );
    }

    const turnImages = this.pendingImages.splice(0);
    const badges: string[] = [];
    if (turnImages.length > 0) {
      badges.push(`L3 ${turnImages.length} image${turnImages.length > 1 ? "s" : ""}: ${turnImages.map((i) => basename(i.sourcePath ?? i.artifactId)).join(", ")}`);
    }
    if (turnPastes.length > 0) {
      badges.push(`L3 ${turnPastes.length} paste${turnPastes.length > 1 ? "s" : ""}`);
    }
    const userDisplay = badges.length > 0 ? `${instruction} [${badges.join(" · ")}]` : instruction;
    this.transcript.pushUser(userDisplay);
    this.busy = true;
    this.cancelling = false;
    this.mainState = "running";
    this.lastTurnCancelled = false;
    this.toolRunning = false;
    this.activeTools.clear();
    this.activityLabel = "Thinking";
    this.activityStart = Date.now();
    this.abortController = new AbortController();
    this.toolArgs.clear();
    this.thinkingBuf = "";
    this.startSpinner();
    this.render();

    let result: Awaited<ReturnType<typeof runHeadless>> | undefined;
    const compactNow = this.pendingCompact;
    this.pendingCompact = undefined;
    try {
      result = await runHeadless(this.runtime, {
        instruction,
        ...(contexts.length > 0 ? { contexts } : {}),
        ...(turnImages.length > 0 ? { images: turnImages } : {}),
        ...(this.taskId ? { taskId: this.taskId } : {}),
        ...(compactNow ? { compactNow } : {}),
        output: "text",
        plan: this.mode === "plan",
        modelId: this.modelId,
        thinking: this.thinking,
        approval: this.approvalHandler,
        signal: this.abortController.signal,
        drainSteering: () => this.steeringQueue.splice(0),
        onSteeringInjected: (inputs) => {
          for (const input of inputs) {
            const rec = this.steeringLog.find((r) => (r.state === "queued" || r.state === "waiting_boundary") && r.text === input.text);
            if (rec) rec.state = "injected";
            else this.steeringLog.push({ text: input.text, state: "injected" });
            const preview = input.text.trim().replace(/\s+/g, " ").slice(0, 80);
            this.transcript.addSystem(`Steering injected (applied at safe boundary): ${preview}`);
          }
        },
        write: () => undefined,
        warn: (line) => {
          this.noteWarning(line);
          this.render();
        },
        onEvent: (event) => this.onRuntimeEvent(event),
      });
    } catch (err) {
      this.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
    } finally {
      // Preserve attached L3 images and L3 pastes if the provider request failed or the turn was cancelled so the user can retry.
      const turnSucceeded = Boolean(result && result.exitCode === 0 && !result.error);
      if (!turnSucceeded && turnImages.length > 0) {
        const existingIds = new Set(this.pendingImages.map((i) => i.id));
        const restored = turnImages.filter((i) => !existingIds.has(i.id));
        this.pendingImages = [...restored, ...this.pendingImages];
        this.transcript.addNotice(
          "warn",
          `Kept ${restored.length} image attachment(s) for retry because the request did not complete.`,
        );
      }
      if (!turnSucceeded && turnPastes.length > 0) {
        this.pendingPastes = [...turnPastes, ...this.pendingPastes];
        this.transcript.addNotice(
          "warn",
          `Kept ${turnPastes.length} L3 paste(s) for retry because the request did not complete.`,
        );
      }
      const wasCancelling = this.cancelling;
      this.busy = false;
      this.cancelling = false;
      this.activeTools.clear();
      this.stopSpinner();
      this.abortController = undefined;
      // A turn that ended must not leave approval promises hanging (they would
      // keep a parallel branch waiting forever).
      for (const pending of this.approvalQueue.splice(0)) {
        pending.resolve({ requestId: pending.request.requestId, decision: "deny", reason: "turn ended" });
      }
      if (wasCancelling || result?.error === "cancelled by user") {
        this.lastTurnCancelled = true;
        this.mainState = "cancelled";
      } else {
        this.mainState = "idle";
      }
      // Steering still queued when the turn ended was never injected.
      if (this.steeringQueue.length > 0) {
        for (const rec of this.steeringLog) {
          if (rec.state === "queued" || rec.state === "waiting_boundary") rec.state = "cancelled";
        }
        this.transcript.addSystem(
          `Steering not injected (${this.steeringQueue.length} cancelled because the turn ended first): ${this.steeringQueue.map((t) => t.trim().slice(0, 40)).join(" | ")}`,
        );
        this.steeringQueue = [];
      }
      this.toolRunning = false;
      if (result) {
        this.taskId = result.taskId;
        // A mode toggle during the turn happened before the task existed, so it
        // was never persisted; the user's latest explicit choice wins over the
        // database re-sync that happens on the next render.
        const task = this.runtime.repos.tasks.get(this.taskId);
        if (task && task.mode !== this.mode) await this.runtime.repos.tasks.setMode(this.taskId, this.mode);
        if (result.error && result.error !== "cancelled by user") this.transcript.addNotice("error", result.error);
      }
      this.render();
    }

    if (this.exited) return;
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      await this.handleSend(next);
    }
  }
}

/** Run the full-screen workbench on a TTY (or render once when headless). */
export async function runTuiSession(opts: TuiSessionOptions): Promise<number> {
  const session = new TuiSession(opts);
  if (opts.engine || !opts.stdoutIsTty) {
    session.render();
    return 0;
  }
  const onResize = (): void => {
    session.resize(process.stdout.columns || 100, process.stdout.rows || 30);
  };
  const onSignal = (): void => {
    session.destroy();
    process.exit(130);
  };
  process.stdout.on("resize", onResize);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("SIGHUP", onSignal);
  try {
    session.render();
    await session.waitForExit();
    return 0;
  } finally {
    process.stdout.off("resize", onResize);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("SIGHUP", onSignal);
    session.destroy();
  }
}
