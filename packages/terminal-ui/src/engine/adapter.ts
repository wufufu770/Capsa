/**
 * Thin pi-tui adapter (spec §10.5, §10.6).
 *
 * Every `@earendil-works/pi-tui` import in this package is confined to this
 * file. The rest of the terminal workbench renders plain lines and talks to
 * this module through `TuiEngine` / `TuiViewModel`.
 *
 * The engine is deliberately presentational: it owns only local chrome state
 * (sidebar open, fold toggle, pending approval reason text, editor buffer) and
 * emits intents. It contains no policy or security decisions.
 *
 * Headless mode renders to a string without touching a TTY, so tests and
 * snapshots can drive the same pi-tui component tree (`TuiMainScreen` /
 * `TuiAltScreen`, `Editor`, `Text`, `Box`, `Container`, `VStack`, `ScrollView`)
 * with an injectable `Terminal`.
 */

import {
  Box,
  Container,
  CombinedAutocompleteProvider,
  Editor,
  Key,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
  decodePrintableKey,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { Component, EditorTheme, Terminal, TUI } from "@earendil-works/pi-tui";
import type { ApprovalDecision, ApprovalRequest } from "@capsa/shared-types";
import { renderApprovalCard } from "../approval-card.ts";
import { renderHeader, type HeaderState } from "../header.ts";
import { formatKeybindingsHint, resolveKeybindings, type Keybindings } from "../keybindings.ts";
import { layoutMode } from "../layout.ts";
import { renderTodoProgress } from "../message-stream.ts";
import { renderActivity, renderPalette, renderSuggestions, type PaletteItem, type SuggestionItem } from "../overlay.ts";
import { renderSidebar, sidebarWidthFor, type SidebarState } from "../sidebar.ts";
import { renderStatusBar, type StatusBarState } from "../status-bar.ts";
import { paint } from "../style.ts";
import type { ThemeTokens } from "../theme.ts";
import { fitToWidth, padToWidth, truncateToWidth } from "../width.ts";

// ---------------------------------------------------------------------------
// Keymap (spec §10.5) and intents
// ---------------------------------------------------------------------------

export type EngineIntent =
  | { type: "toggle_mode" }
  | { type: "toggle_fold" }
  | { type: "steer" }
  | { type: "rewind" }
  | { type: "cancel" }
  | { type: "hard_cancel" }
  | { type: "exit" }
  | { type: "toggle_sidebar" }
  | { type: "open_command_palette" }
  | { type: "cycle_thinking" }
  | { type: "newline" }
  | { type: "clear_screen" }
  | { type: "send"; text: string }
  /** Queue text to run after the current task (pi Alt+Enter). */
  | { type: "send_followup"; text: string }
  /** Move the most recent queued message back into the editor (pi Alt+Up). */
  | { type: "queue_recall" }
  | {
      type: "approval";
      decision: ApprovalDecision["decision"];
      requestId?: string;
      reason?: string;
    }
  | { type: "approval_reason_prompt"; requestId?: string }
  | { type: "approval_view"; requestId?: string }
  | { type: "overlay_close" }
  | { type: "overlay_move"; delta: number }
  | { type: "overlay_select" }
  /** A printable key pressed while a key-driven panel (e.g. /tree) is open. */
  | { type: "overlay_key"; key: string }
  /** Scroll the conversation viewport: positive delta = older lines. */
  | { type: "scroll"; delta: number }
  | { type: "suggestion_move"; delta: number }
  | { type: "suggestion_accept" }
  | { type: "suggestion_close" }
  | { type: "shell_escape" }
  | { type: "file_reference" }
  | { type: "secret_input"; value: string | null; label: string }
  | { type: "paste"; text: string };

export interface KeyContext {
  /** An inline approval card is active; a/s/d/r/v map to approval intents. */
  approvalActive?: boolean;
  /** Dangerous operations hide `[s] Allow 30m`. */
  approvalAllowsTtl?: boolean;
  /** A command-palette / context overlay is open; Esc closes it. */
  overlayOpen?: boolean;
  /** Inline slash/@ completions are visible (Up/Down/Tab navigate them). */
  suggestionsOpen?: boolean;
  /** True when the editor buffer is empty (`!` shell escape only at line start). */
  inputEmpty?: boolean;
  inputText?: string;
}

type KeyId = Parameters<typeof matchesKey>[1];

/** Map one raw terminal key chunk to a workbench intent (pure, testable). */
export function mapKeyToIntent(data: string, ctx: KeyContext = {}, bindings?: Keybindings): EngineIntent | null {
  if (data.length === 0) return null;
  const kb = resolveKeybindings(bindings);
  const hit = (action: keyof typeof kb): boolean =>
    (kb[action] ?? []).some((spec) => {
      try {
        return matchesKey(data, spec as KeyId);
      } catch {
        return false;
      }
    });
  /** An explicitly disabled action (empty binding list) must never fire. */
  const enabled = (action: keyof typeof kb): boolean => (kb[action] ?? []).length > 0;
  /** Convenience alias key for an action (`y` allow, `n` deny), off when disabled. */
  const aliasHit = (action: keyof typeof kb, alias: string): boolean =>
    enabled(action) && matchesKey(data, alias as KeyId);

  // Approval shortcuts only own the keyboard when nothing else does: an open
  // overlay keeps its keys, and once the user starts typing, letters belong to
  // the editor (Esc still denies).
  if (ctx.approvalActive && !ctx.overlayOpen && (ctx.inputText ?? "").length === 0) {
    if (hit("approval_allow") || aliasHit("approval_allow", "y")) {
      return { type: "approval", decision: "allow_once" };
    }
    if (hit("approval_ttl") && ctx.approvalAllowsTtl !== false) {
      return { type: "approval", decision: "allow_ttl" };
    }
    if (hit("approval_deny") || aliasHit("approval_deny", "n")) {
      return { type: "approval", decision: "deny" };
    }
    if (hit("approval_reason")) return { type: "approval_reason_prompt" };
    if (hit("approval_view")) return { type: "approval_view" };
    // Esc denies a pending approval instead of steering.
    if (matchesKey(data, Key.escape) || matchesKey(data, "esc")) {
      return { type: "approval", decision: "deny" };
    }
  }

  if (ctx.overlayOpen) {
    if (matchesKey(data, "up")) return { type: "overlay_move", delta: -1 };
    if (matchesKey(data, "down")) return { type: "overlay_move", delta: 1 };
    if (matchesKey(data, "pageUp")) return { type: "overlay_move", delta: -10 };
    if (matchesKey(data, "pageDown")) return { type: "overlay_move", delta: 10 };
    if (matchesKey(data, "home")) return { type: "overlay_move", delta: -100000 };
    if (matchesKey(data, "end")) return { type: "overlay_move", delta: 100000 };
    if (matchesKey(data, "enter") || matchesKey(data, "return")) return { type: "overlay_select" };
    if (hit("overlay_close") || matchesKey(data, Key.escape) || matchesKey(data, "esc")) return { type: "overlay_close" };
  } else if (ctx.suggestionsOpen) {
    if (matchesKey(data, "up")) return { type: "suggestion_move", delta: -1 };
    if (matchesKey(data, "down")) return { type: "suggestion_move", delta: 1 };
    if (matchesKey(data, "tab")) return { type: "suggestion_accept" };
    if (hit("overlay_close") || matchesKey(data, Key.escape) || matchesKey(data, "esc")) return { type: "suggestion_close" };
  } else {
    // Conversation scrolling: the host moves its viewport through the transcript.
    if (matchesKey(data, "shift+up")) return { type: "scroll", delta: 1 };
    if (matchesKey(data, "shift+down")) return { type: "scroll", delta: -1 };
    if (matchesKey(data, "shift+home")) return { type: "scroll", delta: 100000 };
    if (matchesKey(data, "shift+end")) return { type: "scroll", delta: -100000 };
    // pi parity: Alt+Up recalls the newest queued message, Alt+Enter queues a
    // follow-up, while plain PageUp/PageDown keep scrolling.
    if (matchesKey(data, "alt+up")) return { type: "queue_recall" };
    if (matchesKey(data, "pageUp")) return { type: "scroll", delta: 10 };
    if (matchesKey(data, "pageDown")) return { type: "scroll", delta: -10 };
  }  if (hit("toggle_mode")) return { type: "toggle_mode" };
  if (hit("toggle_fold")) return { type: "toggle_fold" };
  if (hit("toggle_sidebar")) return { type: "toggle_sidebar" };
  // Ctrl+K must not hide a pending approval card behind the palette.
  if (!ctx.approvalActive && hit("open_command_palette")) return { type: "open_command_palette" };
  if (hit("cycle_thinking")) return { type: "cycle_thinking" };
  // Ctrl+L clears the screen. It never fires while an approval is pending or
  // while the "deny with reason" prompt owns the keyboard (that prompt is
  // handled before key mapping, so it never reaches here).
  if (!ctx.approvalActive && hit("clear_screen")) return { type: "clear_screen" };
  if (hit("cancel")) return { type: "cancel" };
  // Ctrl+D exits only on an empty prompt (readline convention); with text it is
  // left to the editor (delete-forward).
  // Ctrl+D must not quit while an approval card is waiting: exiting would
  // silently deny the pending request.
  if (hit("exit") && !ctx.approvalActive && (ctx.inputText ?? "").length === 0) return { type: "exit" };
  if (hit("steer") || matchesKey(data, Key.escape) || matchesKey(data, "esc")) {
    if (ctx.overlayOpen) return { type: "overlay_close" };
    // Esc keeps denying a pending approval even after the user typed text
    // (once typing starts the shortcut letters belong to the editor, Esc
    // never does).
    if (ctx.approvalActive) return { type: "approval", decision: "deny" };
    return { type: "steer" };
  }
  if (matchesKey(data, "alt+enter") || matchesKey(data, "alt+return")) {
    // Alt+Enter queues a follow-up (pi parity); plain Enter sends.
    return { type: "send_followup", text: ctx.inputText ?? "" };
  }
  if (hit("newline")) {
    return { type: "newline" };
  }
  if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
    return { type: "send", text: ctx.inputText ?? "" };
  }
  if (hit("shell_escape") && ctx.inputEmpty) return { type: "shell_escape" };
  if (hit("file_reference")) return { type: "file_reference" };
  return null;
}

// ---------------------------------------------------------------------------
// Headless terminal
// ---------------------------------------------------------------------------

/**
 * Minimal in-memory `Terminal` so pi-tui can run without a TTY. Tests can
 * inject it or let headless mode create one.
 */
export class HeadlessTerminal implements Terminal {
  private width: number;
  private height: number;
  private onInput?: (data: string) => void;
  private onResize?: () => void;
  readonly writes: string[] = [];
  readonly kittyProtocolActive = false;

  constructor(width = 80, height = 24) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  drainInput(): Promise<void> {
    return Promise.resolve();
  }

  write(data: string): void {
    this.writes.push(data);
  }

  get columns(): number {
    return this.width;
  }

  get rows(): number {
    return this.height;
  }

  resize(width: number, height: number): void {
    const nextWidth = Math.max(1, Math.floor(width));
    const nextHeight = Math.max(1, Math.floor(height));
    if (nextWidth === this.width && nextHeight === this.height) return;
    this.width = nextWidth;
    this.height = nextHeight;
    this.onResize?.();
  }

  /** Simulate terminal input bytes (only while started). */
  sendInput(data: string): void {
    this.onInput?.(data);
  }

  restoreOnExit(): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(_status: unknown): void {}
}

// ---------------------------------------------------------------------------
// Engine public shape
// ---------------------------------------------------------------------------

export interface TuiViewModel {
  width: number;
  height: number;
  theme: ThemeTokens;
  noColor?: boolean;
  header: Omit<HeaderState, "width">;
  /** Already-rendered message stream / capsule lines. */
  stream?: string[];
  status: Omit<StatusBarState, "width" | "sidebarOpen">;
  sidebar?: SidebarState;
  sidebarOpen?: boolean;
  approval?: ApprovalRequest;
  /** Input buffer supplied by the host; when omitted the local editor is used. */
  input?: string;
  /** Overlay lines (e.g. `/context`, `/sessions`, `Ctrl+K` palette). */
  overlay?: string[];
  /** First visible line of a scrollable plain overlay. */
  overlayScroll?: number;
  /** Structured command-palette overlay (takes precedence over `overlay`). */
  overlayItems?: PaletteItem[];
  overlayIndex?: number;
  overlayTitle?: string;
  overlayQuery?: string;
  /** The plain overlay is a key-driven panel: printable keys are delivered as overlay_key. */
  overlayKeys?: boolean;
  /** Max diff lines shown in the inline approval card (host expands with [v]). */
  approvalMaxDiffLines?: number;
  /** Inline completion list shown above the input line. */
  suggestions?: SuggestionItem[];
  suggestionIndex?: number;
  /** Activity spinner line shown while a turn is running. */
  activity?: { label: string; elapsedMs: number };
  /** Messages queued behind the running turn (shown above the input). */
  queued?: string[];
  /** Steering lifecycle lines rendered above the input (already formatted). */
  steering?: string[];
  /** Show the block cursor in the input line (default true). */
  showCursor?: boolean;
  hint?: string;
}

export interface TuiEngineOptions {
  onIntent?: (intent: EngineIntent) => void;
  /** Raw key observer, called before mapping; useful for diagnostics/tests. */
  onKey?: (data: string) => void;
  /** Called whenever the editor buffer changes (for inline completions). */
  onChange?: (text: string) => void;
  /** User keybinding overrides (`keybindings.yaml`). */
  keybindings?: Keybindings;
  /** Slash commands offered by the editor's native completion menu. */
  slashCommands?: { name: string; description?: string; argumentHint?: string }[];
  /** Base directory for native @file / path completion. */
  completionBasePath?: string;
  /** Injectable terminal (e.g. HeadlessTerminal or a test double). */
  terminal?: Terminal;
  /** Render to string only; defaults to true when no TTY/terminal is available. */
  headless?: boolean;
  screen?: "main" | "alt";
  width?: number;
  height?: number;
  sidebarOpen?: boolean;
  input?: string;
}

export interface TuiEngine {
  readonly headless: boolean;
  readonly sidebarOpen: boolean;
  readonly foldExpanded: boolean;
  readonly reasonMode: boolean;
  readonly inputText: string;
  /** True while a host-owned secret prompt is active (input is masked). */
  readonly secretMode: boolean;
  /** Start a masked prompt (e.g. an API key); the text never renders or reaches history. */
  beginSecretInput(label: string): void;
  /** Cancel the masked prompt, if one is active. */
  cancelSecretInput(): void;
  /** Render the workbench for the given view model; returns the screen text. */
  render(view: TuiViewModel): string;
  /** Feed raw terminal key bytes (headless driver / tests). */
  handleInput(data: string): void;
  setSidebarOpen(open: boolean): void;
  setInput(text: string): void;
  /** Preload a prompt into the editor's Up/Down history (cross-session recall). */
  addHistory(text: string): void;
  /** Stop the engine and restore terminal state unconditionally. */
  destroy(): void;
}

const DOUBLE_PRESS_WINDOW_MS = 600;

const EDITOR_THEME: EditorTheme = {
  borderColor: (s) => s,
  selectList: {
    selectedPrefix: (s) => s,
    selectedText: (s) => s,
    description: (s) => s,
    scrollInfo: (s) => s,
    noMatch: (s) => s,
  },
};

/** Exact-width line block passed to pi-tui containers (never exceeds width). */
class LineBlock implements Component {
  private lines: readonly string[];

  constructor(lines: readonly string[] = []) {
    this.lines = lines;
  }

  /** Replace the content in place so pi-tui keeps differential-rendering state. */
  setLines(lines: readonly string[]): void {
    this.lines = lines;
  }

  render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width));
    return this.lines.map((line) => fitToWidth(line, w));
  }

  invalidate(): void {}
}

class PiTuiEngine implements TuiEngine {
  readonly headless: boolean;
  private readonly options: TuiEngineOptions;
  private readonly terminal: Terminal;
  private readonly tui: TUI;
  private readonly editor: Editor;
  private readonly unsubscribeInput: () => void;

  private started = false;
  private destroyed = false;
  private exitHandler?: () => void;
  private screenBlock: LineBlock | undefined;

  private sidebarOverride: boolean | null;
  private foldExpandedState = false;
  private reasonModeState = false;
  private reasonText = "";
  private secretModeState = false;
  private secretLabel = "";
  private secretText = "";
  private inputTextState = "";
  private lastView: TuiViewModel | null = null;
  private lastEscAt: number | null = null;
  private lastCtrlCAt: number | null = null;

  constructor(options: TuiEngineOptions) {
    this.options = options;
    this.headless =
      options.headless ?? (options.terminal === undefined && process.stdout.isTTY !== true);
    this.sidebarOverride = options.sidebarOpen === undefined ? null : options.sidebarOpen;
    this.terminal =
      options.terminal ??
      (this.headless
        ? new HeadlessTerminal(options.width ?? 80, options.height ?? 24)
        : new ProcessTerminal());
    this.tui =
      options.screen === "alt"
        ? new TuiAltScreen(this.terminal)
        : new TuiMainScreen(this.terminal);
    this.editor = new Editor(this.tui, EDITOR_THEME, { paddingX: 0 });
    // The editor ships full completion (slash-command args, @file, fuzzy
    // paths, paste markers); wire it to the host-provided command list.
    if (options.slashCommands) {
      this.editor.setAutocompleteProvider(
        new CombinedAutocompleteProvider(
          options.slashCommands,
          options.completionBasePath ?? process.cwd(),
        ),
      );
    }
    if (options.input !== undefined) this.setInput(options.input);

    this.editor.onChange = () => {
      this.inputTextState = this.editor.getText();
      this.options.onChange?.(this.inputTextState);
      this.requestRender();
    };
    this.editor.onSubmit = (text: string) => {
      if (text.trim().length === 0) return;
      this.editor.addToHistory(text);
      this.clearInput();
      this.emit({ type: "send", text });
      this.requestRender();
    };

    this.unsubscribeInput = this.tui.addInputListener((data: string) => {
      const { consumed } = this.processInput(data, true);
      return consumed ? { consume: true } : undefined;
    });
  }

  get sidebarOpen(): boolean {
    return this.isSidebarOpen();
  }

  get foldExpanded(): boolean {
    return this.foldExpandedState;
  }

  get reasonMode(): boolean {
    return this.reasonModeState;
  }

  get secretMode(): boolean {
    return this.secretModeState;
  }

  beginSecretInput(label: string): void {
    this.secretModeState = true;
    this.secretLabel = label;
    this.secretText = "";
    this.requestRender();
  }

  cancelSecretInput(): void {
    if (!this.secretModeState) return;
    this.secretModeState = false;
    this.secretText = "";
    this.requestRender();
  }

  get inputText(): string {
    return this.getInputText();
  }

  setSidebarOpen(open: boolean): void {
    this.sidebarOverride = open;
    this.requestRender();
  }

  setInput(text: string): void {
    this.inputTextState = text;
    if (this.editor.getText() !== text) this.editor.setText(text);
  }

  addHistory(text: string): void {
    this.editor.addToHistory(text);
  }

  handleInput(data: string): void {
    this.processInput(data, false);
  }

  private isSidebarOpen(): boolean {
    return this.sidebarOverride ?? this.lastView?.sidebarOpen ?? this.options.sidebarOpen ?? false;
  }

  private getInputText(): string {
    return this.inputTextState;
  }

  private clearInput(): void {
    this.inputTextState = "";
    if (this.editor.getText().length > 0) this.editor.setText("");
    this.options.onChange?.("");
  }

  private isOverlayOpen(): boolean {
    return this.lastView?.overlayItems !== undefined || (this.lastView?.overlay?.length ?? 0) > 0;
  }

  private emit(intent: EngineIntent): void {
    this.options.onIntent?.(intent);
  }

  private requestRender(): void {
    if (!this.headless && this.started && !this.destroyed) {
      this.tui.requestRender();
    }
  }

  private processInput(data: string, fromTuiListener: boolean): { consumed: boolean } {
    if (this.destroyed) return { consumed: false };
    if (data.length === 0) return { consumed: false };
    this.options.onKey?.(data);

    // Bracketed paste: the terminal wraps pasted content in 200~/201~ markers.
    // Hand the raw content to the host (L3 channel) instead of the editor.
    if (data.includes("\x1b[200~") && !this.secretModeState) {
      const PASTE_START = "\x1b[200~";
      const PASTE_END = "\x1b[201~";
      let rest = data;
      let sawPaste = false;
      while (rest.includes(PASTE_START)) {
        const start = rest.indexOf(PASTE_START);
        const end = rest.indexOf(PASTE_END, start + PASTE_START.length);
        const content = end === -1 ? rest.slice(start + PASTE_START.length) : rest.slice(start + PASTE_START.length, end);
        rest = end === -1 ? rest.slice(0, start) : rest.slice(0, start) + rest.slice(end + PASTE_END.length);
        if (content.length > 0) this.emit({ type: "paste", text: content });
        sawPaste = true;
      }
      if (rest.length > 0) this.processInput(rest, fromTuiListener);
      return { consumed: sawPaste };
    }

    const approval = this.lastView?.approval;

    // Host-owned masked prompt (API keys): input is captured here, never in the
    // editor, so it cannot leak into history, transcript or suggestions.
    if (this.secretModeState) {
      // Pasted keys are the common case: strip the paste markers and append to
      // the masked buffer instead of emitting a paste event.
      if (data.includes("\x1b[200~") || data.includes("\x1b[201~")) {
        const stripped = data.replace(/\x1b\[20[01]~/g, "");
        if (stripped.length > 0) this.secretText += stripped;
        this.requestRender();
        return { consumed: true };
      }
      // Ctrl+C cancels the prompt (matching Esc) instead of being swallowed.
      if (matchesKey(data, "ctrl+c") || matchesKey(data, Key.escape)) {
        this.secretModeState = false;
        this.secretText = "";
        this.emit({ type: "secret_input", value: null, label: this.secretLabel });
        this.requestRender();
        return { consumed: true };
      }
      if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
        const value = this.secretText;
        this.secretModeState = false;
        this.secretText = "";
        this.emit({ type: "secret_input", value, label: this.secretLabel });
        this.requestRender();
        return { consumed: true };
      }
      if (matchesKey(data, Key.backspace)) {
        this.secretText = this.secretText.slice(0, -1);
        this.requestRender();
        return { consumed: true };
      }
      if (data.length > 1 && !/[\x00-\x1f\x7f]/.test(data)) {
        this.secretText += data;
        this.requestRender();
        return { consumed: true };
      }
      const printable = data.length === 1 && data >= " " && data !== "\x7f" ? data : decodePrintableKey(data);
      if (printable !== undefined && printable.length === 1) {
        this.secretText += printable;
        this.requestRender();
      }
      return { consumed: true };
    }

    // "Deny with reason" inline prompt owns the keyboard while active.
    if (this.reasonModeState) {
      if (matchesKey(data, Key.escape)) {
        this.reasonModeState = false;
        this.reasonText = "";
        this.requestRender();
        return { consumed: true };
      }
      if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
        const reason = this.reasonText;
        this.reasonModeState = false;
        this.reasonText = "";
        this.emit({
          type: "approval",
          decision: "deny_with_reason",
          requestId: approval?.requestId,
          reason,
        });
        this.requestRender();
        return { consumed: true };
      }
      if (matchesKey(data, Key.backspace)) {
        this.reasonText = this.reasonText.slice(0, -1);
        this.requestRender();
        return { consumed: true };
      }
      if (data.length > 1 && !/[\x00-\x1f\x7f]/.test(data)) {
        this.reasonText += data;
        this.requestRender();
        return { consumed: true };
      }
      const printable = data.length === 1 && data >= " " && data !== "\x7f" ? data : decodePrintableKey(data);
      if (printable !== undefined && printable.length === 1) {
        this.reasonText += printable;
        this.requestRender();
        return { consumed: true };
      }
      return { consumed: true };
    }

    if (approval === undefined && this.lastView?.overlayKeys && this.isOverlayOpen()) {
      const panelKey = data.length === 1 && data > " " && data !== "\x7f" ? data : decodePrintableKey(data);
      if (panelKey !== undefined && panelKey.length === 1 && panelKey > " ") {
        this.emit({ type: "overlay_key", key: panelKey });
        this.requestRender();
        return { consumed: true };
      }
    }

    const intent = mapKeyToIntent(
      data,
      {
        approvalActive: approval !== undefined,
        approvalAllowsTtl: approval?.allowTtl,
        overlayOpen: this.isOverlayOpen(),
        suggestionsOpen: (this.lastView?.suggestions?.length ?? 0) > 0,
        inputEmpty: this.getInputText().length === 0,
        inputText: this.getInputText(),
      },
      this.options.keybindings,
    );

    if (intent === null) {
      // While an approval is pending, stray printable keys do not reach the editor.
      if (approval !== undefined && decodePrintableKey(data) !== undefined) {
        return { consumed: true };
      }
      if (!fromTuiListener) {
        this.editor.handleInput(data);
        this.inputTextState = this.editor.getText();
      }
      return { consumed: false };
    }

    switch (intent.type) {
      case "toggle_sidebar":
        this.sidebarOverride = !this.isSidebarOpen();
        this.emit(intent);
        this.requestRender();
        return { consumed: true };

      case "toggle_fold":
        this.foldExpandedState = !this.foldExpandedState;
        this.emit(intent);
        this.requestRender();
        return { consumed: true };

      case "steer": {
        const now = Date.now();
        if (this.lastEscAt !== null && now - this.lastEscAt <= DOUBLE_PRESS_WINDOW_MS) {
          this.lastEscAt = null;
          this.emit({ type: "rewind" });
        } else {
          this.lastEscAt = now;
          this.emit(intent);
        }
        this.requestRender();
        return { consumed: true };
      }

      case "cancel": {
        const now = Date.now();
        if (this.lastCtrlCAt !== null && now - this.lastCtrlCAt <= DOUBLE_PRESS_WINDOW_MS) {
          this.lastCtrlCAt = null;
          this.clearInput();
          this.emit({ type: "hard_cancel" });
        } else {
          this.lastCtrlCAt = now;
          // Do not clear here: while a turn runs the draft may be steering text the
          // user wants to keep; the session clears the input only when idle.
          this.emit(intent);
        }
        this.requestRender();
        return { consumed: true };
      }

      case "newline":
        this.emit(intent);
        if (!fromTuiListener) {
          this.editor.handleInput(data);
          this.inputTextState = this.editor.getText();
        }
        // Let the focused pi-tui Editor insert the newline.
        return { consumed: false };

      case "send": {
        if (approval !== undefined) return { consumed: true };
        if (intent.text.trim().length > 0) {
          this.editor.addToHistory(intent.text);
          this.clearInput();
          this.emit(intent);
        }
        this.requestRender();
        return { consumed: true };
      }

      case "send_followup": {
        // Alt+Enter: queue for after the current task instead of steering now.
        if (approval !== undefined) return { consumed: true };
        if (intent.text.trim().length > 0) {
          this.editor.addToHistory(intent.text);
          this.clearInput();
          this.emit(intent);
        }
        this.requestRender();
        return { consumed: true };
      }

      case "queue_recall":
        this.emit(intent);
        this.requestRender();
        return { consumed: true };

      case "approval":
        this.emit({ ...intent, requestId: intent.requestId ?? approval?.requestId });
        this.requestRender();
        return { consumed: true };

      case "approval_reason_prompt":
        this.reasonModeState = true;
        this.reasonText = "";
        this.emit({ type: "approval_reason_prompt", requestId: approval?.requestId });
        this.requestRender();
        return { consumed: true };

      case "approval_view":
        this.emit({ type: "approval_view", requestId: approval?.requestId });
        this.requestRender();
        return { consumed: true };

      case "overlay_move":
      case "overlay_select":
      case "suggestion_move":
      case "suggestion_accept":
      case "suggestion_close":
        this.emit(intent);
        this.requestRender();
        return { consumed: true };

      case "shell_escape":
      case "file_reference": {
        // `!` / `@` stay in the input buffer; the host reacts to the intent
        // (shell-escape hint / file completion) without swallowing the char.
        this.editor.handleInput(data);
        this.inputTextState = this.editor.getText();
        this.options.onChange?.(this.inputTextState);
        this.emit(intent);
        this.requestRender();
        return { consumed: true };
      }

      default:
        this.emit(intent);
        this.requestRender();
        return { consumed: true };
    }
  }

  render(view: TuiViewModel): string {
    this.lastView = view;
    const width = Math.max(1, Math.floor(view.width));
    const height = Math.max(1, Math.floor(view.height));

    if (this.terminal instanceof HeadlessTerminal) {
      this.terminal.resize(width, height);
    }
    if (view.input !== undefined) this.setInput(view.input);

    const theme = view.theme;
    const noColor = view.noColor ?? false;
    const opts = { theme, noColor };
    const mode = layoutMode(width);
    const wide = mode === "wide";
    const sidebarOpen = this.isSidebarOpen();
    const showSidebar = wide && sidebarOpen && view.sidebar !== undefined;
    const sidebarWidth = showSidebar
      ? Math.min(width - 20, sidebarWidthFor(width))
      : 0;
    const mainWidth = showSidebar ? width - sidebarWidth : width;

    // Header (spans full width; separator connects to the sidebar column when wide).
    const headerLines = renderHeader({ ...view.header, width }, opts);
    const headerLine = headerLines[0] ?? "";
    let separatorLine = headerLines[1] ?? "";
    if (showSidebar) {
      separatorLine = paint(
        theme.fg.muted,
        "─".repeat(mainWidth) + "┬" + "─".repeat(Math.max(0, sidebarWidth - 1)),
        noColor,
      );
    }

    // Body is assembled after the footer (below): the footer height decides how
    // many rows the body gets, and a pending approval card must never be cut.

    // Footer: separator, status bar, optional todo progress, input, hint.
    const bottomSeparator = showSidebar
      ? paint(
          theme.fg.muted,
          "─".repeat(mainWidth) + "┴" + "─".repeat(Math.max(0, sidebarWidth - 1)),
          noColor,
        )
      : paint(theme.fg.muted, "─".repeat(width), noColor);

    const statusLine = renderStatusBar(
      {
        ...view.status,
        width,
        sidebarOpen: wide ? sidebarOpen : undefined,
        sidebarKey: resolveKeybindings(this.options.keybindings).toggle_sidebar[0] ?? "",
      },
      opts,
    );

    const todoLine =
      !showSidebar && view.sidebar && view.sidebar.todos.length > 0
        ? truncateToWidth(renderTodoProgress(view.sidebar.todos, opts), width)
        : null;

    const activityLine =
      view.activity !== undefined
        ? truncateToWidth(renderActivity(view.activity.label, view.activity.elapsedMs, opts), width)
        : null;

    const queuedLines =
      view.queued && view.queued.length > 0
        ? view.queued.slice(0, 3).map((text, i) =>
            truncateToWidth(
              paint(theme.fg.muted, `  ⧗ queued${i === 0 ? "" : ` ${i + 1}`}: ${text}`, noColor),
              width,
            ),
          )
        : [];

    const suggestionLines =
      view.suggestions && view.suggestions.length > 0
        ? renderSuggestions(view.suggestions, view.suggestionIndex ?? 0, {
            theme,
            noColor,
            width,
            maxRows: Math.max(2, Math.min(6, height - 10)),
          })
        : [];

    const inputText = this.secretModeState ? "•".repeat([...this.secretText].length) : this.getInputText();
    const cursor = this.editor.getCursor();
    const showCursor = view.showCursor !== false;
    const rawInputLines = inputText.split("\n");
    const promptLines = rawInputLines.map((line, index) => {
      if (this.secretModeState) {
        if (index !== 0) return "";
        return ` ${this.secretLabel} › ${line}▌`;
      }
      const prefix = index === 0 ? " › " : "   ";
      if (showCursor && cursor.line === index) {
        // cursor.col is a UTF-16 index (as is String#slice), so slice the raw
        // string instead of spreading into code points.
        const col = Math.max(0, Math.min(cursor.col, line.length));
        const before = line.slice(0, col);
        const after = line.slice(col);
        return `${prefix}${before}${paint(theme.accent.brand, "▌", noColor)}${after}`;
      }
      return `${prefix}${line}`;
    });
    if (promptLines.length === 0) promptLines.push(" › ");
    const inputDisplay = new Text(promptLines.join("\n"), 0, 0).render(width);

    const hintText = view.hint ?? formatKeybindingsHint(resolveKeybindings(this.options.keybindings));
    const hintLine =
      mode === "compact"
        ? null
        : truncateToWidth(paint(theme.fg.muted, `  ${hintText}`, noColor), width);

    const footerLines = [
      bottomSeparator,
      statusLine,
      ...(todoLine !== null ? [todoLine] : []),
      ...(activityLine !== null ? [activityLine] : []),
      ...queuedLines,
      ...(view.steering ?? []).map((line) => truncateToWidth(paint(theme.fg.muted, `  ${line}`, noColor), width)),
      ...suggestionLines,
      ...inputDisplay,
      ...(hintLine !== null ? [hintLine] : []),
    ];

    const bodyHeight = Math.max(0, height - 2 - footerLines.length);

    // Body: stream + inline approval card (or an overlay occupying the body area).
    const bodyParts: Component[] = [];
    const streamLines = view.stream ?? [];
    // When an approval is pending, lay out the card first and give the stream
    // only the leftover rows: a bottom-sliced body would otherwise cut off the
    // card header ("Approval required · tool") and its key hints.
    let cardLines: string[] | undefined;
    if (view.approval) {
      const requested = view.approvalMaxDiffLines ?? 40;
      const extra = this.reasonModeState ? 1 : 0;
      const separator = streamLines.length > 0 ? 1 : 0;
      // Measure the fixed chrome exactly (diff collapsed), then hand the diff
      // the remaining rows. No guessing loop, so an expanded 80-line diff can
      // never push the header out of the viewport.
      const chrome = renderApprovalCard(view.approval, { theme, noColor, width: mainWidth, maxDiffLines: 0 }).length;
      const diffBudget = Math.max(0, Math.min(requested, bodyHeight - chrome - extra - separator));
      cardLines = renderApprovalCard(view.approval, { theme, noColor, width: mainWidth, maxDiffLines: diffBudget });
    }
    const streamBudget = cardLines === undefined ? streamLines.length : Math.max(0, bodyHeight - cardLines.length - (this.reasonModeState ? 1 : 0) - 1);
    const visibleStream = streamLines.length > streamBudget ? streamLines.slice(streamLines.length - streamBudget) : streamLines;
    if (visibleStream.length > 0) {
      bodyParts.push(new ScrollView(new LineBlock(visibleStream), { follow: "end", primary: true }));
    }
    if (view.approval && cardLines) {
      if (bodyParts.length > 0) bodyParts.push(new LineBlock([""]));
      if (this.reasonModeState) {
        cardLines.push(
          paint(theme.fg.muted, "│", noColor) +
            " " +
            paint(theme.fg.secondary, `Deny with reason › ${this.reasonText}`, noColor),
        );
      }
      const container = new Container();
      container.addChild(new LineBlock(cardLines));
      const box = new Box(0, 0);
      box.addChild(container);
      bodyParts.push(box);
    }
    if (view.overlayItems !== undefined) {
      bodyParts.length = 0;
      bodyParts.push(
        new LineBlock(
          renderPalette(
            {
              title: view.overlayTitle ?? "Commands",
              ...(view.overlayQuery !== undefined ? { query: view.overlayQuery } : {}),
              items: view.overlayItems,
              selectedIndex: view.overlayIndex ?? 0,
            },
            { theme, noColor, width: mainWidth, maxRows: Math.max(3, height - 12) },
          ),
        ),
      );
    } else if (view.overlay && view.overlay.length > 0) {
      bodyParts.length = 0;
      bodyParts.push(new LineBlock(view.overlay));
    }

    let bodyLines: string[] = [];
    if (bodyParts.length > 0) {
      const bodyStack = new VStack(bodyParts, { gap: 0 });
      bodyLines = [...bodyStack.render(mainWidth)];
    }

    let mainBody = bodyLines;
    const overlayActive = view.overlayItems !== undefined || (view.overlay?.length ?? 0) > 0;
    if (overlayActive && mainBody.length > bodyHeight) {
      const maxStart = Math.max(0, mainBody.length - bodyHeight);
      const start = Math.max(0, Math.min(view.overlayScroll ?? 0, maxStart));
      mainBody = mainBody.slice(start, start + bodyHeight);
    } else if (mainBody.length > bodyHeight) {
      mainBody = mainBody.slice(mainBody.length - bodyHeight);
    }

    const sidebarLines = showSidebar
      ? renderSidebar(view.sidebar!, { theme, noColor, width: sidebarWidth, height: bodyHeight })
      : [];
    const rowCount = Math.min(bodyHeight, Math.max(mainBody.length, sidebarLines.length));
    const bodyRows: string[] = [];
    for (let y = 0; y < rowCount; y += 1) {
      const mainPart = padToWidth(truncateToWidth(mainBody[y] ?? "", mainWidth), mainWidth);
      if (showSidebar) {
        bodyRows.push(mainPart + padToWidth(sidebarLines[y] ?? "", sidebarWidth));
      } else {
        bodyRows.push(mainPart);
      }
    }

    const rawScreen = [headerLine, separatorLine, ...bodyRows, ...footerLines].slice(0, height);
    const screenLines = rawScreen.map((line) => padToWidth(truncateToWidth(line, width), width));
    const output = screenLines.join("\n");

    if (!this.headless && !this.destroyed) {
      if (!this.started) this.startInteractive();
      // Reuse one component and update its lines in place: pi-tui's differential
      // renderer then only repaints changed rows instead of rebuilding the tree.
      if (!this.screenBlock) {
        this.screenBlock = new LineBlock(screenLines);
        this.tui.addChild(this.screenBlock);
      } else {
        this.screenBlock.setLines(screenLines);
      }
      this.tui.setFocus(this.editor);
      this.tui.requestRender();
    }

    return output;
  }

  private startInteractive(): void {
    if (this.started || this.destroyed) return;
    this.started = true;
    this.exitHandler = () => {
      try {
        if (!this.destroyed) this.tui.stop();
      } catch {
        // Best-effort terminal restoration on exit.
      }
    };
    process.once("exit", this.exitHandler);
    this.tui.start();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      this.unsubscribeInput();
    } catch {
      // ignore
    }
    if (this.exitHandler) {
      process.off("exit", this.exitHandler);
      this.exitHandler = undefined;
    }
    try {
      if (this.started) {
        this.started = false;
        this.tui.stop();
      } else {
        this.tui.clear();
      }
    } catch {
      // Terminal restore must never throw on shutdown.
    }
  }
}

export function createTuiEngine(options: TuiEngineOptions = {}): TuiEngine {
  return new PiTuiEngine(options);
}
