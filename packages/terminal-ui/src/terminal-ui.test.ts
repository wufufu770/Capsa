import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "@capsa/shared-types";
import {
  BUILTIN_THEMES,
  CONTRAST_MIN,
  DARK_PALETTE,
  HeadlessTerminal,
  LIGHT_PALETTE,
  Transcript,
  approvalCardWidth,
  buildKeyHelpSections,
  builtinThemeNames,
  contrastRatio,
  findBuiltinTheme,
  renderHelpOverlay,
  renderMarkdown,
  resolveBuiltinTheme,
  createTuiEngine,
  fitToWidth,
  formatDuration,
  formatKeybindingsHint,
  formatTokens,
  groupConsecutiveReadTools,
  headroomBand,
  hexToAnsi256,
  layoutMode,
  loadThemeFile,
  mapKeyToIntent,
  padToWidth,
  parseApprovalKey,
  parseThemeOverrides,
  parseUnifiedDiff,
  renderActivity,
  renderApprovalCard,
  renderHeadroomBar,
  renderHeader,
  renderL3Label,
  renderPalette,
  renderReadGroup,
  renderSidebar,
  renderStatusBar,
  renderSuggestions,
  renderThinkingCapsule,
  renderTodoProgress,
  renderToolCapsule,
  resolveKeybindings,
  resolveTheme,
  sidebarFitsWidth,
  stripAnsi,
  truncateToWidth,
  visibleWidth,
  wrapText,
  type EngineIntent,
  type TuiViewModel,
} from "./index.ts";
import { paint } from "./style.ts";

const theme = resolveTheme({ env: {}, terminalBackground: "dark" }).tokens;

const noColorOpts = { theme, noColor: true };

function approvalRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    requestId: "req_1",
    taskId: "tsk_1",
    agentId: "agent_main",
    toolName: "edit_file",
    args: { path: "src/db/pool.ts" },
    policyReason: "write.allow matched · checkpoint #04 will be created before write",
    diff: [
      "@@ -52,4 +52,6 @@",
      "   try {",
      "     const conn = await this.rawConnect();",
      "-    return conn;",
      "+    this.inFlight.add(conn);",
      "+    return conn;",
      "   } catch (err) {",
      "+    this.pendingCount = Math.max(0, this.pendingCount - 1);",
      "     throw err;",
    ].join("\n"),
    scopePattern: "src/db/**",
    allowTtl: true,
    taintLevel: "internal",
    createdAt: "2026-12-21T00:00:00Z",
    ...overrides,
  };
}

const sidebarState = {
  branches: [
    {
      branchId: "br_01",
      kind: "readonly",
      tokens: 18400,
      readSet: ["src/db/**"],
      elapsedSec: 42,
      status: "running",
    },
  ],
  slots: { used: 1, total: 2 },
  spawnsLeft: 3,
  ledger: [
    { id: "fact_17", trustClass: "F" as const, kind: "observation", text: "默认引擎为 postgres" },
    { id: "fact_18", trustClass: "F" as const, kind: "assertion", text: "连接池可能泄漏" },
  ],
  todos: [
    { content: "排查连接池初始化", status: "completed" as const },
    { content: "复核异常归还路径", status: "in_progress" as const },
    { content: "编写回归测试", status: "pending" as const },
  ],
  planMode: false,
};

function baseView(overrides: Partial<TuiViewModel> = {}): TuiViewModel {
  return {
    width: 100,
    height: 24,
    theme,
    noColor: true,
    header: {
      project: "my-backend",
      branch: "main",
      badge: "Native Secure",
      provider: "anthropic",
      costUsd: 0.14,
    },
    stream: [
      " you",
      "  分析 src/db 连接池高并发超时原因，只看不改。",
      "  [L3 paste · 62 lines · art_01J]",
      "",
      " assistant",
      ...renderThinkingCapsule(
        { durationMs: 2800, tokens: 386, expanded: false, text: "ok" },
        { theme, noColor: true, width: 96 },
      ),
      ...renderToolCapsule(
        {
          toolName: "read",
          summary: "src/db/pool.ts:1-120",
          ok: true,
          durationMs: 11,
          expanded: false,
        },
        { theme, noColor: true, width: 96 },
      ),
      "",
      "  初步定位到两个高并发瓶颈：",
    ],
    status: {
      mode: "plan",
      modelId: "claude-sonnet-4-6",
      thinking: "medium",
      usedTokens: 60800,
      windowTokens: 160000,
      costUsd: 0.14,
      budgetUsd: 20,
      securityBadge: "Native Secure",
    },
    sidebar: sidebarState,
    input: "切到 EXEC，先只修 pool.ts 的归还逻辑，不要改 config/db.yaml",
    ...overrides,
  };
}

function collectIntents(): { intents: EngineIntent[]; keys: string[]; onIntent: (i: EngineIntent) => void; onKey: (k: string) => void } {
  const intents: EngineIntent[] = [];
  const keys: string[] = [];
  return { intents, keys, onIntent: (i) => intents.push(i), onKey: (k) => keys.push(k) };
}

// ---------------------------------------------------------------------------
// Theme / tokens
// ---------------------------------------------------------------------------

test("theme: dark palette tokens and ANSI encodings", () => {
  const resolved = resolveTheme({ env: {}, terminalBackground: "dark" });
  assert.equal(resolved.mode, "dark");
  assert.deepEqual(resolved.palette, DARK_PALETTE);
  assert.equal(resolved.tokens.fg.primary, "#E6EDF3");
  assert.equal(resolved.tokens.accent.brand, "#4FB3A9");
  assert.equal(resolved.ansi("#E6EDF3", "hi"), "\x1b[38;5;254mhi\x1b[0m");

  const truecolor = resolveTheme({
    env: { COLORTERM: "truecolor" },
    terminalBackground: "dark",
  });
  assert.equal(truecolor.ansi("#E6EDF3", "hi"), "\x1b[38;2;230;237;243mhi\x1b[0m");
});

test("theme: light palette and explicit config override", () => {
  const light = resolveTheme({ env: {}, terminalBackground: "light" });
  assert.equal(light.mode, "light");
  assert.deepEqual(light.palette, LIGHT_PALETTE);
  assert.equal(light.tokens.fg.primary, "#1F2328");
  assert.equal(light.tokens.accent.plan, "#8250DF");

  const forced = resolveTheme({
    env: {},
    terminalBackground: "light",
    configTheme: "dark",
  });
  assert.equal(forced.mode, "dark");
  assert.equal(forced.tokens.fg.primary, DARK_PALETTE.fg.primary.hex);

  const auto = resolveTheme({ env: {}, terminalBackground: "light", configTheme: "auto" });
  assert.equal(auto.mode, "light");
});

test("theme: NO_COLOR degrades to plain text without escapes", () => {
  const none = resolveTheme({ env: { NO_COLOR: "1" }, terminalBackground: "dark" });
  assert.equal(none.mode, "none");
  assert.equal(none.ansi("#E6EDF3", "plain"), "plain");
  const line = renderHeader(
    {
      project: "my-backend",
      branch: "main",
      badge: "Native Secure",
      provider: "anthropic",
      costUsd: 0.14,
      width: 80,
    },
    { theme: none.tokens, noColor: true },
  );
  assert.equal(line.join("\n").includes("\x1b["), false);
});

test("theme: primary text contrasts with surface in both palettes", () => {
  assert.ok(
    contrastRatio(DARK_PALETTE.fg.primary.hex, DARK_PALETTE.surface.subtle.hex) >= CONTRAST_MIN,
  );
  assert.ok(
    contrastRatio(LIGHT_PALETTE.fg.primary.hex, LIGHT_PALETTE.surface.subtle.hex) >= CONTRAST_MIN,
  );
});

// ---------------------------------------------------------------------------
// Responsive breakpoints & layout
// ---------------------------------------------------------------------------

test("layout: breakpoints compact < 80, default 80-119, wide >= 120", () => {
  assert.equal(layoutMode(1), "compact");
  assert.equal(layoutMode(79), "compact");
  assert.equal(layoutMode(80), "default");
  assert.equal(layoutMode(100), "default");
  assert.equal(layoutMode(119), "default");
  assert.equal(layoutMode(120), "wide");
  assert.equal(layoutMode(200), "wide");
});

test("layout: sidebar is only rendered in wide mode", () => {
  const engine = createTuiEngine({ headless: true });
  try {
    const compact = engine.render(baseView({ width: 79, height: 30, sidebarOpen: true }));
    assert.equal(compact.includes("BRANCHES"), false);
    assert.equal(compact.includes("br_01"), false);
    assert.equal(compact.includes("┬"), false);

    const standard = engine.render(baseView({ width: 100, height: 30, sidebarOpen: true }));
    assert.equal(standard.includes("BRANCHES"), false);
    assert.equal(standard.includes("br_01"), false);

    const wide = engine.render(baseView({ width: 140, height: 30, sidebarOpen: true }));
    assert.equal(wide.includes("BRANCHES"), true);
    assert.equal(wide.includes("br_01"), true);
    assert.equal(wide.includes("LEDGER (/review)"), true);
    assert.equal(wide.includes("┬"), true);

    const wideClosed = engine.render(baseView({ width: 140, height: 30, sidebarOpen: false }));
    assert.equal(wideClosed.includes("BRANCHES"), false);
  } finally {
    engine.destroy();
  }
});

test("layout: no rendered line exceeds terminal width across breakpoints", () => {
  const engine = createTuiEngine({ headless: true });
  try {
    const longStream = [
      ` ${"超长行".repeat(80)}`,
      ` ✓ read ${"src/db/very-long-path/".repeat(12)}pool.ts (11ms)`,
      " x".repeat(200),
    ];
    for (const width of [40, 60, 79, 80, 100, 119, 120, 140]) {
      const view = baseView({
        width,
        height: 30,
        sidebarOpen: true,
        stream: longStream,
        approval: approvalRequest(),
      });
      const out = engine.render(view);
      const lines = out.split("\n");
      assert.ok(lines.length > 0, `width ${width} renders lines`);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `line wider than ${width}: ${visibleWidth(line)} cols: ${stripAnsi(line).slice(0, 60)}`,
        );
      }
    }
  } finally {
    engine.destroy();
  }
});

test("layout: compact mode hides keys hints and collapses status bar", () => {
  const engine = createTuiEngine({ headless: true });
  try {
    const compact = engine.render(baseView({ width: 79, height: 20 }));
    assert.equal(compact.includes("Shift+Tab mode"), false);
    assert.equal(compact.includes("$0.14/$20.00"), false);
    assert.equal(compact.includes("[PLAN]"), true);
    assert.equal(compact.includes("claude-sonnet-4-6"), true);
    assert.equal(compact.includes("38%"), true);

    const standard = engine.render(baseView({ width: 100, height: 24 }));
    assert.equal(standard.includes("Shift+Tab mode"), true);
    assert.equal(standard.includes("$0.14/$20.00"), true);
    assert.equal(standard.includes("ctx"), true);
  } finally {
    engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// Header, status bar, headroom, sidebar
// ---------------------------------------------------------------------------

test('header: tagline "◤ capsa · ..." with badge, provider and cost', () => {
  const [line, separator] = renderHeader(
    {
      project: "my-backend",
      branch: "main",
      badge: "Native Secure",
      provider: "anthropic",
      costUsd: 0.14,
      width: 100,
    },
    noColorOpts,
  );
  assert.equal(line.startsWith("◤ capsa · my-backend (main)"), true);
  assert.equal(line.includes("Native Secure · anthropic · $0.14"), true);
  assert.equal(visibleWidth(line), 100);
  assert.equal(stripAnsi(separator).trim(), "─".repeat(100));

  const colored = renderHeader(
    {
      project: "demo",
      branch: "dev",
      badge: "External Isolated",
      provider: "local",
      costUsd: 1.2,
      width: 80,
    },
    { theme, noColor: false },
  );
  assert.equal(colored[0]!.includes("\x1b["), true);
  assert.equal(stripAnsi(colored[0]!).startsWith("◤ capsa · demo (dev)"), true);
});

test("status bar: Limited badge surfaces with warning color; compact and standard layouts", () => {
  const header = renderHeader(
    {
      project: "my-backend",
      branch: "main",
      badge: "Limited",
      provider: "anthropic",
      costUsd: 0.14,
      width: 100,
    },
    { theme, noColor: false },
  );
  assert.equal(stripAnsi(header[0]!).includes("Limited"), true);
  assert.equal(header[0]!.includes(paint(theme.sem.warn, "Limited", false)), true);

  const compact = renderStatusBar(
    {
      mode: "plan",
      modelId: "sonnet",
      thinking: "low",
      usedTokens: 38,
      windowTokens: 100,
      costUsd: 0.14,
      budgetUsd: 20,
      securityBadge: "Limited",
      width: 79,
    },
    noColorOpts,
  );
  assert.equal(stripAnsi(compact).trim(), "[PLAN] sonnet 38%");
  assert.equal(visibleWidth(compact), 79);

  const standard = renderStatusBar(
    {
      mode: "exec",
      modelId: "claude-sonnet-4-6",
      thinking: "medium",
      usedTokens: 60800,
      windowTokens: 160000,
      costUsd: 0.14,
      budgetUsd: 20,
      securityBadge: "Limited",
      width: 120,
      sidebarOpen: true,
    },
    noColorOpts,
  );
  const text = stripAnsi(standard);
  assert.equal(text.includes("[EXEC]"), true);
  assert.equal(text.includes("think:med"), true);
  assert.equal(text.includes("ctx"), true);
  assert.equal(text.includes("$0.14/$20.00"), true);
  assert.equal(text.includes("Ctrl+B hide sidebar"), true);
  assert.equal(visibleWidth(standard), 120);
});

test("headroom: band thresholds and bar cells", () => {
  assert.equal(headroomBand(0, 100), "green");
  assert.equal(headroomBand(49, 100), "green");
  assert.equal(headroomBand(50, 100), "yellow");
  assert.equal(headroomBand(69, 100), "yellow");
  assert.equal(headroomBand(70, 100), "orange");
  assert.equal(headroomBand(84, 100), "orange");
  assert.equal(headroomBand(85, 100), "red");
  assert.equal(headroomBand(100, 100), "red");
  assert.equal(headroomBand(1, 0), "red");

  assert.equal(renderHeadroomBar(38, 100, { noColor: true }), "ctx ████░░░░░░ 38%");
  assert.equal(renderHeadroomBar(70, 100, { noColor: true }), "ctx ███████░░░ 70%");
  assert.equal(renderHeadroomBar(85, 100, { noColor: true }), "ctx █████████░ 85%");

  const orange = renderHeadroomBar(72, 100, { theme, noColor: false });
  assert.equal(orange.includes(paint(theme.sem.orange, "███████", false)), true);
  const red = renderHeadroomBar(90, 100, { theme, noColor: false });
  assert.equal(red.includes(paint(theme.sem.danger, "█████████", false)), true);
});

test("sidebar: wide sidebar fits width, shows badge split and todos", () => {
  const lines = renderSidebar(sidebarState, { theme, noColor: true, width: 40, height: 20 });
  assert.equal(lines.length, 20);
  assert.equal(sidebarFitsWidth(lines, 40), true);
  const text = lines.join("\n");
  assert.equal(text.includes("BRANCHES 1/2"), true);
  assert.equal(text.includes("[OBS · VERIFIED]"), true);
  assert.equal(text.includes("[ASSERT · ACCEPTED]"), true);
  assert.equal(text.includes("▸ 复核异常归还路径"), true);
});

// ---------------------------------------------------------------------------
// Message stream
// ---------------------------------------------------------------------------

test("message stream: thinking folds to one line and expands", () => {
  const collapsed = renderThinkingCapsule(
    { durationMs: 3200, tokens: 412, expanded: false, text: "hidden reasoning" },
    noColorOpts,
  );
  assert.equal(collapsed.length, 1);
  assert.equal(stripAnsi(collapsed[0]!), "▸ Thought for 3.2s · 412 tok");
  assert.equal(collapsed[0]!.includes("hidden reasoning"), false);

  const expanded = renderThinkingCapsule(
    { durationMs: 3200, tokens: 412, expanded: true, text: "line one\nline two" },
    noColorOpts,
  );
  assert.equal(expanded.length, 3);
  assert.equal(stripAnsi(expanded[0]!).startsWith("▾ Thought for 3.2s · 412 tok"), true);
  assert.equal(stripAnsi(expanded[1]!), "│ line one");
});

test("message stream: tool capsules fold to one line; failures auto-expand", () => {
  const ok = renderToolCapsule(
    {
      toolName: "read",
      summary: "src/db/pool.ts:40-92",
      ok: true,
      durationMs: 14,
      expanded: false,
      outputPreview: "should stay hidden",
    },
    noColorOpts,
  );
  assert.equal(ok.length, 1);
  assert.equal(stripAnsi(ok[0]!), "✓ read src/db/pool.ts:40-92 (14ms)");

  const okExpanded = renderToolCapsule(
    {
      toolName: "read",
      summary: "src/db/pool.ts:40-92",
      ok: true,
      durationMs: 14,
      expanded: true,
      outputPreview: "line a\nline b",
    },
    noColorOpts,
  );
  assert.equal(okExpanded.length, 3);
  assert.equal(stripAnsi(okExpanded[1]!), "  line a");

  const failed = renderToolCapsule(
    {
      toolName: "bash",
      summary: "npm test",
      ok: false,
      durationMs: 1200,
      expanded: false,
      outputPreview: "l1\nl2\nl3\nl4\nl5\nl6",
    },
    noColorOpts,
  );
  assert.equal(failed.length, 6); // 1 capsule + 4 auto-expanded lines + overflow note
  assert.equal(stripAnsi(failed[0]!).startsWith("✗ bash npm test (1.2s)"), true);
  assert.equal(stripAnsi(failed[5]!), "  … 2 more lines");
});

test("message stream: read grouping, L3 labels, todo progress and formatters", () => {
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(12400), "12.4k");
  assert.equal(formatTokens(1_200_000), "1.2M");
  assert.equal(formatDuration(14), "14ms");
  assert.equal(formatDuration(3200), "3.2s");
  assert.equal(formatDuration(90_000), "1m30s");

  const capsules = [
    { toolName: "read", summary: "a.ts:1", ok: true, durationMs: 10, expanded: false },
    { toolName: "grep", summary: "b.ts:2", ok: true, durationMs: 10, expanded: false },
    { toolName: "read", summary: "c.ts:3", ok: true, durationMs: 10, expanded: false },
  ];
  const groups = groupConsecutiveReadTools(capsules);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.kind, "read_group");
  const groupLine = renderReadGroup(groups[0]!, noColorOpts);
  assert.equal(groupLine.length, 1);
  assert.equal(stripAnsi(groupLine[0]!).includes("read ×3 a.ts:1 (30ms)"), true);

  assert.equal(renderL3Label({ kind: "paste", lines: 84, artifactId: "art_01J" }), "[L3 paste · 84 lines · art_01J]");
  const todo = renderTodoProgress(sidebarState.todos, noColorOpts);
  assert.equal(todo, "▸ 1/3 复核异常归还路径");
});

// ---------------------------------------------------------------------------
// Approval card
// ---------------------------------------------------------------------------

test('approval card: ALLOW/ASK/DENY actions, inline diff and "Deny + reason"', () => {
  const lines = renderApprovalCard(approvalRequest(), { ...noColorOpts, width: 100 });
  const text = stripAnsi(lines.join("\n"));
  assert.equal(text.includes("◆ Approval required · edit_file · src/db/pool.ts (agent_main)"), true);
  assert.equal(text.includes("policy: write.allow matched"), true);
  assert.match(text, /-\s+return conn;/);
  assert.match(text, /\+\s+this\.inFlight\.add\(conn\);/);
  assert.equal(text.includes("[a] Allow once"), true);
  assert.equal(text.includes("[s] Allow 30m"), true);
  assert.equal(text.includes("scope: src/db/**"), true, "the grant scope is shown on its own line");
  assert.equal(text.includes("[d] Deny"), true);
  assert.equal(text.includes("[r] Deny + reason"), true);
  assert.equal(text.includes("[v] Full diff"), true);
  assert.ok(approvalCardWidth(lines) <= 100);
  assert.equal(parseApprovalKey("a"), "allow_once");
  assert.equal(parseApprovalKey("s"), "allow_ttl");
  assert.equal(parseApprovalKey("d"), "deny");
  assert.equal(parseApprovalKey("r"), "deny_with_reason");
  assert.equal(parseApprovalKey("v"), "view");
});

test("approval card: dangerous operation hides Allow 30m and long diffs collapse", () => {
  const dangerous = renderApprovalCard(approvalRequest({ allowTtl: false }), {
    ...noColorOpts,
    width: 90,
  });
  const dangerousText = stripAnsi(dangerous.join("\n"));
  assert.equal(dangerousText.includes("[s] Allow 30m"), false);
  assert.equal(dangerousText.includes("[a] Allow once"), true);
  assert.equal(dangerousText.includes("[d] Deny"), true);

  const parsed = parseUnifiedDiff(approvalRequest().diff!);
  assert.equal(parsed.some((l) => l.kind === "add"), true);
  assert.equal(parsed.some((l) => l.kind === "del"), true);
  assert.equal(parsed.some((l) => l.kind === "hunk"), true);

  const collapsed = renderApprovalCard(approvalRequest(), {
    ...noColorOpts,
    width: 90,
    maxDiffLines: 2,
  });
  const collapsedText = stripAnsi(collapsed.join("\n"));
  assert.equal(collapsedText.includes("[v] View full diff (+"), true);
  assert.ok(approvalCardWidth(collapsed) <= 90);
});

test('engine: inline "Deny with reason" prompt captures reason and emits deny_with_reason', () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent });
  try {
    const view = baseView({ width: 100, height: 24, approval: approvalRequest(), input: "" });
    engine.render(view);
    engine.handleInput("r");
    assert.equal(engine.reasonMode, true);
    assert.equal(intents.at(-1)?.type, "approval_reason_prompt");
    assert.equal(engine.render(view).includes("Deny with reason ›"), true);

    engine.handleInput("不要引入新的 inFlight Set");
    const withReason = engine.render(view);
    assert.equal(withReason.includes("Deny with reason › 不要引入新的 inFlight Set"), true);

    engine.handleInput("\r");
    assert.equal(engine.reasonMode, false);
    const last = intents.at(-1);
    assert.deepEqual(last, {
      type: "approval",
      decision: "deny_with_reason",
      requestId: "req_1",
      reason: "不要引入新的 inFlight Set",
    });
  } finally {
    engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// Width helpers
// ---------------------------------------------------------------------------

test("width helpers: ANSI-aware width, truncation, padding and wrapping", () => {
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m"), "red");
  assert.equal(visibleWidth("a\x1b[31mb\x1b[0m"), 2);
  assert.equal(visibleWidth("中文"), 4);
  assert.equal(visibleWidth("e\u0301"), 1);

  const truncated = truncateToWidth("\x1b[31mhello world\x1b[0m", 8);
  assert.ok(visibleWidth(truncated) <= 8);
  assert.equal(truncated.includes("\x1b[31m"), true);
  assert.equal(stripAnsi(truncated), "hello w…");
  assert.equal(truncateToWidth("中文测试", 5), "中文…");

  assert.equal(padToWidth("ab", 5), "ab   ");
  assert.equal(visibleWidth(fitToWidth("abcdefgh", 5)), 5);
  assert.equal(padToWidth("abcdef", 4), "abcdef");
  assert.deepEqual(wrapText("alpha beta gamma", 10), ["alpha beta", "gamma"]);
});

// ---------------------------------------------------------------------------
// Keymap (spec §10.5)
// ---------------------------------------------------------------------------

test("keymap: global shortcuts map to workbench intents", () => {
  assert.deepEqual(mapKeyToIntent("\x02"), { type: "toggle_sidebar" });
  assert.deepEqual(mapKeyToIntent("\x1b[Z"), { type: "toggle_mode" });
  assert.deepEqual(mapKeyToIntent("\x0f"), { type: "toggle_fold" });
  assert.deepEqual(mapKeyToIntent("\x0b"), { type: "open_command_palette" });
  assert.deepEqual(mapKeyToIntent("\x14"), { type: "cycle_thinking" });
  assert.deepEqual(mapKeyToIntent("\x03"), { type: "cancel" });
  assert.deepEqual(mapKeyToIntent("\x1b"), { type: "steer" });
  assert.deepEqual(mapKeyToIntent("\x1b", { overlayOpen: true }), { type: "overlay_close" });
  assert.deepEqual(mapKeyToIntent("\r", { inputText: "hello" }), { type: "send", text: "hello" });
  assert.deepEqual(mapKeyToIntent("\x1b[13;2u"), { type: "newline" });
  assert.deepEqual(mapKeyToIntent("\n"), { type: "newline" });
  assert.deepEqual(mapKeyToIntent("!", { inputEmpty: true }), { type: "shell_escape" });
  assert.deepEqual(mapKeyToIntent("@"), { type: "file_reference" });
  assert.equal(mapKeyToIntent("x"), null);
});

test("keymap: approval keys map to approval intents and honor allowTtl", () => {
  const ctx = { approvalActive: true };
  assert.deepEqual(mapKeyToIntent("a", ctx), { type: "approval", decision: "allow_once" });
  assert.deepEqual(mapKeyToIntent("s", ctx), { type: "approval", decision: "allow_ttl" });
  assert.equal(mapKeyToIntent("s", { ...ctx, approvalAllowsTtl: false }), null);
  assert.deepEqual(mapKeyToIntent("d", ctx), { type: "approval", decision: "deny" });
  assert.deepEqual(mapKeyToIntent("r", ctx), { type: "approval_reason_prompt" });
  assert.deepEqual(mapKeyToIntent("v", ctx), { type: "approval_view" });
  // Global shortcuts still work while a card is pending.
  assert.deepEqual(mapKeyToIntent("\x02", ctx), { type: "toggle_sidebar" });
});

// ---------------------------------------------------------------------------
// Engine (headless pi-tui adapter)
// ---------------------------------------------------------------------------

test("engine: double Esc opens rewind; double Ctrl+C hard cancels; Ctrl+B toggles sidebar", () => {
  const { intents, keys, onIntent, onKey } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent, onKey });
  try {
    engine.handleInput("\x1b");
    engine.handleInput("\x1b");
    assert.deepEqual(
      intents.filter((i) => i.type === "steer" || i.type === "rewind").map((i) => i.type),
      ["steer", "rewind"],
    );

    engine.handleInput("\x03");
    engine.handleInput("\x03");
    assert.deepEqual(
      intents.filter((i) => i.type === "cancel" || i.type === "hard_cancel").map((i) => i.type),
      ["cancel", "hard_cancel"],
    );

    engine.handleInput("\x02");
    assert.equal(engine.sidebarOpen, true);
    assert.equal(intents.at(-1)?.type, "toggle_sidebar");
    assert.equal(keys.includes("\x02"), true);
  } finally {
    engine.destroy();
  }
});

test("engine: headless render smoke test (header, stream, approval, status, sidebar)", () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent });
  try {
    const standard = engine.render(baseView({ width: 100, height: 24 }));
    const standardText = stripAnsi(standard);
    assert.ok(standard.length > 0);
    assert.equal(standardText.includes("◤ capsa · my-backend (main)"), true);
    assert.equal(standardText.includes("Native Secure · anthropic · $0.14"), true);
    assert.equal(standardText.includes("▸ Thought for 2.8s · 386 tok"), true);
    assert.equal(standardText.includes("✓ read src/db/pool.ts:1-120 (11ms)"), true);
    assert.equal(standardText.includes("[PLAN]"), true);
    assert.equal(standardText.includes("› 切到 EXEC"), true);
    assert.equal(standardText.includes("Shift+Tab mode"), true);
    for (const line of standard.split("\n")) {
      assert.ok(visibleWidth(line) <= 100);
    }

    const wide = engine.render(
      baseView({ width: 140, height: 30, sidebarOpen: true, approval: approvalRequest() }),
    );
    const wideText = stripAnsi(wide);
    assert.equal(wideText.includes("BRANCHES"), true);
    assert.equal(wideText.includes("Approval required · edit_file · src/db/pool.ts"), true);
    assert.match(wideText, /\+\s+this\.inFlight\.add\(conn\);/);
    assert.equal(wideText.includes("Ctrl+B hide sidebar"), true);
    for (const line of wide.split("\n")) {
      assert.ok(visibleWidth(line) <= 140);
    }

    // Ctrl+O toggles the local fold state; overlay closes with Esc.
    engine.handleInput("\x0f");
    assert.equal(engine.foldExpanded, true);
    engine.render(baseView({ width: 100, height: 24, overlay: ["── /context ──"] }));
    engine.handleInput("\x1b");
    assert.equal(intents.at(-1)?.type, "overlay_close");
  } finally {
    engine.destroy();
  }
});

test("engine: injectable HeadlessTerminal, typing, send, and destroy restore", () => {
  const terminal = new HeadlessTerminal(80, 24);
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ terminal, headless: true, onIntent });
  try {
    const out = engine.render(baseView({ width: 120, height: 30, input: undefined }));
    assert.equal(terminal.columns, 120);
    assert.equal(terminal.rows, 30);
    assert.equal(stripAnsi(out).includes("◤ capsa · my-backend (main)"), true);

    engine.setInput("");
    engine.handleInput("h");
    engine.handleInput("i");
    assert.equal(engine.inputText, "hi");
    assert.equal(stripAnsi(engine.render(baseView({ width: 120, height: 30, input: undefined }))).includes("› hi"), true);

    engine.handleInput("\r");
    assert.deepEqual(intents.at(-1), { type: "send", text: "hi" });
    assert.equal(engine.inputText, "");
  } finally {
    engine.destroy();
    engine.destroy(); // idempotent
  }
  assert.equal(terminal.columns, 120);
});

test("engine: alternate screen mode also renders headlessly", () => {
  const engine = createTuiEngine({ headless: true, screen: "alt" });
  try {
    const out = engine.render(baseView({ width: 100, height: 20 }));
    assert.equal(stripAnsi(out).includes("◤ capsa · my-backend (main)"), true);
    assert.equal(stripAnsi(out).includes("[PLAN]"), true);
    for (const line of out.split("\n")) {
      assert.ok(visibleWidth(line) <= 100);
    }
  } finally {
    engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// Customization: keybindings, themes, transcript, overlays
// ---------------------------------------------------------------------------

test("keybindings: overrides replace defaults and drive the keymap", () => {
  const kb = resolveKeybindings({ toggle_sidebar: ["ctrl+p"], toggle_fold: [] });
  assert.deepEqual(kb.toggle_sidebar, ["ctrl+p"]);
  assert.deepEqual(kb.toggle_fold, []);
  assert.deepEqual(kb.toggle_mode, ["shift+tab"]);

  assert.deepEqual(mapKeyToIntent("\x10", {}, { toggle_sidebar: ["ctrl+p"] }), { type: "toggle_sidebar" });
  assert.equal(mapKeyToIntent("\x02", {}, { toggle_sidebar: ["ctrl+p"] }), null, "default ctrl+b was overridden");
  assert.deepEqual(mapKeyToIntent("\x04"), { type: "exit" });

  assert.match(formatKeybindingsHint(kb), /Ctrl\+P sidebar/);
  assert.equal(formatKeybindingsHint(kb).includes("Ctrl+O fold"), false, "disabled action is omitted from the hint");

  assert.deepEqual(mapKeyToIntent("\x1b", { overlayOpen: true }), { type: "overlay_close" });
  assert.deepEqual(mapKeyToIntent("\x1b[A", { overlayOpen: true }), { type: "overlay_move", delta: -1 });
  assert.deepEqual(mapKeyToIntent("\x1b[B", { overlayOpen: true }), { type: "overlay_move", delta: 1 });
  assert.deepEqual(mapKeyToIntent("\r", { overlayOpen: true, inputText: "x" }), { type: "overlay_select" });
  assert.deepEqual(mapKeyToIntent("\t", { suggestionsOpen: true }), { type: "suggestion_accept" });
  assert.deepEqual(mapKeyToIntent("\x1b[A", { suggestionsOpen: true }), { type: "suggestion_move", delta: -1 });
});

test("overlays: palette, suggestions and activity lines are width-bounded", () => {
  const palette = renderPalette(
    {
      title: "Commands",
      query: "mo",
      items: [
        { label: "/model", description: "List or switch the active model" },
        { label: "/theme", description: "Show or switch the UI theme" },
      ],
      selectedIndex: 0,
    },
    { ...noColorOpts, width: 60 },
  );
  const text = palette.join("\n");
  assert.match(text, /── Commands · mo/);
  assert.match(text, /▸ \/model/);
  assert.match(text, /↑↓ move · Enter select · Esc close/);
  for (const line of palette) assert.ok(visibleWidth(line) <= 60);

  const empty = renderPalette({ title: "Sessions", items: [], selectedIndex: 0 }, { ...noColorOpts, width: 40 });
  assert.ok(empty.some((l) => l.includes("no matches")));

  const suggestions = renderSuggestions(
    [
      { label: "/model", description: "List or switch the active model" },
      { label: "/theme", description: "Show or switch the UI theme" },
    ],
    1,
    { ...noColorOpts, width: 50 },
  );
  assert.match(stripAnsi(suggestions[1]!), /▸ \/theme/);
  assert.match(stripAnsi(renderActivity("Running read_file", 850, noColorOpts)), /● Running read_file\.+ · 850ms/);
});

test("transcript: renders user/assistant blocks, capsules, notices and fold state", () => {
  const t = new Transcript();
  t.pushUser("分析 src/db 连接池", ["src/db/pool.ts"]);
  t.beginAssistant();
  t.setAssistantThinking("check pool", 2800, 386);
  t.addToolCapsule({ toolName: "read_file", summary: "src/db/pool.ts:1-120", ok: true, durationMs: 11, expanded: false, outputPreview: "L1: const a = 1;" });
  t.addToolCapsule({ toolName: "search_text", summary: "pool", ok: true, durationMs: 9, expanded: false });
  t.appendAssistantText("初步定位到两个瓶颈。");
  t.addNotice("warn", "sandbox: limited");
  t.addL3({ kind: "paste", lines: 12, artifactId: "art_1" });

  const collapsed = stripAnsi(t.render({ ...noColorOpts, width: 80 }).join("\n"));
  assert.match(collapsed, / you\n 分析 src\/db 连接池/);
  assert.match(collapsed, /\[L3 file_ref · src\/db\/pool\.ts\]/);
  assert.match(collapsed, / assistant\n ▸ Thought for 2\.8s · 386 tok/);
  assert.match(collapsed, /read ×2 src\/db\/pool\.ts:1-120/);
  assert.match(collapsed, /初步定位到两个瓶颈。/);
  assert.match(collapsed, /◆ sandbox: limited/);
  assert.match(collapsed, /\[L3 paste · 12 lines · art_1\]/);
  assert.equal(collapsed.includes("L1: const a = 1;"), false, "tool preview stays folded");

  const expanded = stripAnsi(t.render({ ...noColorOpts, width: 80, foldExpanded: true }).join("\n"));
  assert.match(expanded, /▾ Thought for 2\.8s · 386 tok/);
  assert.match(expanded, /│ check pool/);
  assert.match(expanded, /L1: const a = 1;/);

  const narrow = t.render({ ...noColorOpts, width: 32 });
  for (const line of narrow) assert.ok(visibleWidth(line) <= 32);

  // ui.yaml show_timestamps: each block is prefixed with its arrival time.
  let clock = Date.parse("2026-01-02T03:04:05Z");
  const timed = new Transcript({ now: () => (clock += 1000) });
  timed.pushUser("hello");
  timed.addSystem("note");
  const plain = timed.render({ ...noColorOpts, width: 80 }).join("\n");
  assert.equal(/\d\d:\d\d:\d\d/.test(plain), false, "timestamps are off by default");
  const stamped = stripAnsi(timed.render({ ...noColorOpts, width: 80, showTimestamps: true }).join("\n"));
  const first = new Date(Date.parse("2026-01-02T03:04:06Z")).toTimeString().slice(0, 8);
  assert.ok(stamped.includes(first), `expected ${first} in:\n${stamped}`);
  assert.match(stamped, / you|hello/);
});

test("theme: custom palettes, overrides and theme files", () => {
  const parsed = parseThemeOverrides({
    base: "light",
    colors: {
      accent: { brand: "#00AAFF", bogus: "#123456" },
      sem: { ok: "not-a-color" },
    },
  });
  assert.equal(parsed.base, "light");
  assert.deepEqual(parsed.overrides.accent, { brand: "#00aaff" });
  assert.ok(parsed.warnings.some((w) => w.includes("sem.ok")));
  assert.equal(hexToAnsi256("#00aaff"), 39);

  const dir = mkdtempSync(join(tmpdir(), "capsa-theme-"));
  try {
    const file = join(dir, "ocean.yaml");
    writeFileSync(file, "base: dark\naccent:\n  brand: '#00AAFF'\nfg:\n  primary: '#FFFFFF'\n", "utf8");
    const loaded = loadThemeFile(file);
    assert.ok(loaded);
    assert.equal(loaded!.palette.accent.brand.hex, "#00aaff");
    assert.equal(loaded!.palette.fg.primary.hex, "#ffffff");
    const resolved = resolveTheme({ env: {}, palette: loaded!.palette, configTheme: "dark" });
    assert.equal(resolved.tokens.accent.brand, "#00aaff");
    assert.equal(resolved.ansi("#00aaff", "x"), "\x1b[38;5;39mx\x1b[0m");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine: palette overlay, inline suggestions, activity line and expandable diff", () => {
  const engine = createTuiEngine({ headless: true });
  try {
    const palette = stripAnsi(
      engine.render(
        baseView({
          width: 100,
          height: 30,
          overlayTitle: "Commands",
          overlayQuery: "/mo",
          overlayItems: [
            { label: "/model", description: "List or switch the active model" },
            { label: "/theme", description: "Show or switch the UI theme" },
          ],
          overlayIndex: 0,
        }),
      ),
    );
    assert.match(palette, /── Commands · \/mo/);
    assert.match(palette, /▸ \/model/);

    const withHints = stripAnsi(
      engine.render(
        baseView({
          width: 100,
          height: 30,
          suggestions: [{ label: "/model", description: "List or switch" }],
          suggestionIndex: 0,
          activity: { label: "Running read_file", elapsedMs: 400 },
        }),
      ),
    );
    assert.match(withHints, /▸ \/model  List or switch/);
    assert.match(withHints, /● Running read_file\.+ · 400ms/);

    const expandedDiff = stripAnsi(
      engine.render(baseView({ width: 100, height: 24, approval: approvalRequest(), approvalMaxDiffLines: 9999 })),
    );
    assert.equal(expandedDiff.includes("[v] View full diff (+"), false, "expanded diff hides the collapse hint");

    const longOverlay = Array.from({ length: 40 }, (_, i) => `overlay-line-${i}`);
    const scrolled = stripAnsi(engine.render(baseView({ width: 80, height: 20, overlay: longOverlay, overlayScroll: 5 })));
    assert.match(scrolled, /overlay-line-5/);
    assert.equal(scrolled.includes("overlay-line-0"), false, "plain overlays scroll from overlayScroll");
  } finally {
    engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// Keyboard polish: approval aliases, clear_screen, history recall
// ---------------------------------------------------------------------------

test("keymap: approval accepts y/n aliases and Esc denies while a card is active", () => {
  const ctx = { approvalActive: true };
  assert.deepEqual(mapKeyToIntent("y", ctx), { type: "approval", decision: "allow_once" });
  assert.deepEqual(mapKeyToIntent("n", ctx), { type: "approval", decision: "deny" });
  // Esc denies instead of steering while an approval owns the keyboard.
  assert.deepEqual(mapKeyToIntent("\x1b", ctx), { type: "approval", decision: "deny" });
  // An open overlay still closes on Esc.
  assert.deepEqual(mapKeyToIntent("\x1b", { ...ctx, overlayOpen: true }), { type: "overlay_close" });

  // The original a/s/d/r/v keys keep working alongside the aliases.
  assert.deepEqual(mapKeyToIntent("a", ctx), { type: "approval", decision: "allow_once" });
  assert.deepEqual(mapKeyToIntent("s", ctx), { type: "approval", decision: "allow_ttl" });
  assert.deepEqual(mapKeyToIntent("d", ctx), { type: "approval", decision: "deny" });
  assert.deepEqual(mapKeyToIntent("r", ctx), { type: "approval_reason_prompt" });
  assert.deepEqual(mapKeyToIntent("v", ctx), { type: "approval_view" });

  // Without an active approval y/n stay inert and Esc steers.
  assert.equal(mapKeyToIntent("y"), null);
  assert.equal(mapKeyToIntent("n"), null);
  assert.deepEqual(mapKeyToIntent("\x1b"), { type: "steer" });
});

test("keymap: approval keys honor custom bindings", () => {
  const ctx = { approvalActive: true };
  const custom = { approval_allow: ["z"] };
  assert.deepEqual(mapKeyToIntent("z", ctx, custom), { type: "approval", decision: "allow_once" });
  assert.equal(mapKeyToIntent("a", ctx, custom), null, "default approval_allow was overridden");
  // Aliases follow the action: still active while it is bound, gone when disabled.
  assert.deepEqual(mapKeyToIntent("y", ctx, custom), { type: "approval", decision: "allow_once" });
  assert.deepEqual(mapKeyToIntent("y", ctx, { approval_allow: [] }), null);
  assert.equal(mapKeyToIntent("n", ctx, { approval_deny: [] }), null);
});

test("keymap: clear_screen default binding, custom override and disabled action", () => {
  assert.deepEqual(mapKeyToIntent("\x0c"), { type: "clear_screen" }, "ctrl+l is the default");
  assert.deepEqual(mapKeyToIntent("\x07", {}, { clear_screen: ["ctrl+g"] }), { type: "clear_screen" });
  assert.equal(mapKeyToIntent("\x0c", {}, { clear_screen: ["ctrl+g"] }), null, "default ctrl+l was overridden");
  assert.equal(mapKeyToIntent("\x0c", {}, { clear_screen: [] }), null, "disabled action never fires");
  // An approval owns the keyboard, so clear_screen stays quiet there.
  assert.notDeepEqual(mapKeyToIntent("\x0c", { approvalActive: true }), { type: "clear_screen" });
});

test("engine: clear_screen intent fires outside approvals but not while denying with reason", () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent });
  try {
    engine.handleInput("\x0c");
    assert.equal(intents.at(-1)?.type, "clear_screen");

    const view = baseView({ width: 100, height: 24, approval: approvalRequest(), input: "" });
    engine.render(view);
    engine.handleInput("\x0c");
    assert.equal(intents.filter((i) => i.type === "clear_screen").length, 1, "no clear_screen during approval");

    engine.handleInput("r");
    assert.equal(engine.reasonMode, true);
    engine.handleInput("\x0c");
    engine.handleInput("y");
    assert.equal(intents.filter((i) => i.type === "clear_screen").length, 1, "reason prompt owns the keyboard");
    assert.equal(intents.at(-1)?.type, "approval_reason_prompt");
    assert.equal(engine.render(view).includes("Deny with reason › y"), true);
  } finally {
    engine.destroy();
  }
});

test("engine: approval aliases and Esc-deny emit approval intents with the request id", () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent });
  try {
    const view = baseView({ width: 100, height: 24, approval: approvalRequest(), input: "" });
    engine.render(view);

    engine.handleInput("y");
    assert.deepEqual(intents.at(-1), { type: "approval", decision: "allow_once", requestId: "req_1" });
    engine.handleInput("n");
    assert.deepEqual(intents.at(-1), { type: "approval", decision: "deny", requestId: "req_1" });

    // Esc denies (and does not start the double-Esc rewind sequence).
    engine.handleInput("\x1b");
    engine.handleInput("\x1b");
    assert.deepEqual(intents.at(-1), { type: "approval", decision: "deny", requestId: "req_1" });
    assert.equal(intents.some((i) => i.type === "rewind" || i.type === "steer"), false);
  } finally {
    engine.destroy();
  }
});

test("engine: custom approval binding via keybindings option", () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent, keybindings: { approval_allow: ["z"] } });
  try {
    engine.render(baseView({ width: 100, height: 24, approval: approvalRequest(), input: "" }));
    engine.handleInput("z");
    assert.deepEqual(intents.at(-1), { type: "approval", decision: "allow_once", requestId: "req_1" });
    const before = intents.length;
    engine.handleInput("a");
    assert.equal(intents.length, before, "the overridden default no longer fires");
  } finally {
    engine.destroy();
  }
});

test("engine: approval letters do not hijack typing or an open overlay", () => {
  const { intents, onIntent } = collectIntents();
  const engine = createTuiEngine({ headless: true, onIntent });
  try {
    // With text in the editor, `a` is typed, not an approval.
    engine.render(baseView({ width: 100, height: 24, approval: approvalRequest(), input: "add tests" }));
    engine.handleInput("a");
    assert.equal(intents.some((i) => i.type === "approval"), false, "typing never approves");

    // With an overlay open, letters belong to the overlay filter.
    engine.render(baseView({ width: 100, height: 24, approval: approvalRequest(), input: "", overlayItems: [{ label: "/doctor" }] }));
    engine.handleInput("d");
    assert.equal(intents.some((i) => i.type === "approval"), false, "overlay keys win over approval shortcuts");
  } finally {
    engine.destroy();
  }
});

test("engine: addHistory preloads prompt history for Up-arrow recall", () => {
  const engine = createTuiEngine({ headless: true });
  try {
    assert.equal(engine.inputText, "");
    engine.addHistory("earlier prompt");
    engine.handleInput("\x1b[A");
    assert.equal(engine.inputText, "earlier prompt");
  } finally {
    engine.destroy();
  }
});

// ---------------------------------------------------------------------------
// Built-in theme presets
// ---------------------------------------------------------------------------

test("themes: builtin presets are unique, valid hex and contrast-safe", () => {
  const names = BUILTIN_THEMES.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "theme names are unique");
  assert.deepEqual(builtinThemeNames(), names);
  for (const name of names) {
    assert.equal(["auto", "dark", "light"].includes(name), false, `${name} does not collide with a selector`);
  }

  const hex = /^#[0-9a-f]{6}$/;
  for (const theme of BUILTIN_THEMES) {
    assert.ok(theme.label.length > 0, `${theme.name} has a label`);
    for (const group of Object.values(theme.overrides)) {
      for (const value of Object.values(group as Record<string, string | undefined>)) {
        if (value === undefined) continue;
        assert.match(value, hex, `${theme.name} override ${value} is 6-digit hex`);
      }
    }
    const resolved = resolveBuiltinTheme(theme.name);
    assert.ok(resolved, `${theme.name} resolves`);
    assert.equal(resolved!.base, theme.base);
    const ratio = contrastRatio(resolved!.palette.fg.primary.hex, resolved!.palette.surface.subtle.hex);
    assert.ok(ratio >= CONTRAST_MIN, `${theme.name} fg/surface contrast ${ratio.toFixed(2)} >= ${CONTRAST_MIN}`);
    // Semantic colors stay low-saturation rather than neon.
    for (const token of Object.values(resolved!.palette.sem)) {
      assert.match(token.hex, hex);
    }
  }
});

test("themes: tokyo-night resolves to a palette; unknown names return undefined/null", () => {
  const resolved = resolveBuiltinTheme("tokyo-night");
  assert.ok(resolved);
  assert.equal(resolved!.base, "dark");
  assert.equal(resolved!.palette.fg.primary.hex, "#c0caf5");
  assert.equal(resolved!.palette.surface.subtle.hex, "#1a1b26");
  // Case-insensitive lookup.
  assert.equal(findBuiltinTheme("Tokyo-Night")?.name, "tokyo-night");

  const light = resolveBuiltinTheme("solarized-light");
  assert.equal(light!.base, "light");
  assert.equal(light!.palette.fg.primary.hex, "#073642");

  assert.equal(findBuiltinTheme("no-such-theme"), undefined);
  assert.equal(resolveBuiltinTheme("no-such-theme"), null);
});

// ---------------------------------------------------------------------------
// Markdown renderer
// ---------------------------------------------------------------------------

test("markdown: headings, lists, quotes, rules and code fences", () => {
  const lines = renderMarkdown(
    ["# Title", "## Sub", "- one", "* two", "1. first", "2. second", "> quoted", "---", "```ts", "const x = **1**;", "```"].join("\n"),
    { width: 40, theme, noColor: true },
  );
  const text = lines.join("\n");
  assert.ok(text.includes("Title"), "heading text kept");
  assert.ok(text.includes("  Sub"), "h2 is indented");
  assert.ok(lines.some((l) => l.startsWith("• one")), "bullet marker");
  assert.ok(lines.some((l) => l.startsWith("• two")), "* is a bullet too");
  assert.ok(lines.some((l) => l.startsWith("1. first")), "numbered list preserved");
  assert.ok(lines.some((l) => l.startsWith("2. second")), "numbered list preserved");
  assert.ok(lines.some((l) => l.includes("│ quoted")), "blockquote gutter");
  assert.ok(lines.some((l) => /^─+$/.test(l)), "horizontal rule");
  assert.ok(lines.some((l) => l.includes("const x = **1**;")), "no inline parsing inside fences");
});

test("markdown: inline code, bold, italic and links", () => {
  const plain = renderMarkdown("Use `npm` and **bold** and *italic* see [docs](https://x.dev).", {
    width: 80,
    theme,
    noColor: true,
  });
  const text = plain.join(" ");
  assert.ok(text.includes("npm"));
  assert.ok(text.includes("bold"));
  assert.ok(text.includes("italic"));
  assert.ok(text.includes("docs (https://x.dev)"), "links render as text (url)");

  const colored = renderMarkdown("**bold** *it* `code`", { width: 80, theme, noColor: false }).join("");
  assert.ok(colored.includes("\x1b[1m"), "bold uses ANSI bold");
  assert.ok(colored.includes("\x1b[3m"), "italic uses ANSI italic");
  assert.ok(colored.includes("\x1b["), "inline code painted");
});

test("markdown: no rendered line exceeds width (long lines and CJK)", () => {
  const source = [
    "A really long English sentence that keeps going and going well past the terminal width so it must wrap: " + "lorem ipsum ".repeat(12),
    "中文长句：这是一个用于验证宽度换行的超长中文段落，包含很多字符，应该被正确换行而不能超出终端宽度。".repeat(3),
    "- " + "长列表项 ".repeat(20),
  ].join("\n\n");
  for (const width of [20, 33, 60, 100]) {
    const lines = renderMarkdown(source, { width, theme, noColor: true });
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `line "${line}" fits ${width}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Help overlay
// ---------------------------------------------------------------------------

test("help: default sections list keys, custom overrides replace, disabled actions dropped", () => {
  const sections = buildKeyHelpSections();
  assert.deepEqual(
    sections.map((s) => s.title),
    ["Keys", "Approval"],
  );
  const keys = sections[0]!.rows;
  const byLabel = new Map(keys.map((row) => [row.label, row.detail]));
  assert.equal(byLabel.get("Toggle PLAN/EXEC"), "Shift+Tab");
  assert.equal(byLabel.get("Command palette"), "Ctrl+K");
  assert.equal(byLabel.get("Sidebar"), "Ctrl+B");
  assert.equal(byLabel.get("Fold thinking/tools"), "Ctrl+O");
  const approval = sections[1]!.rows;
  assert.ok(approval.some((r) => r.label === "Approval: allow"));
  assert.ok(approval.some((r) => r.label === "Approval: deny + reason"));

  const custom = buildKeyHelpSections({ toggle_mode: ["ctrl+m"], cancel: [] });
  const customKeys = custom[0]!.rows;
  assert.equal(customKeys.find((r) => r.label === "Toggle PLAN/EXEC")?.detail, "Ctrl+M");
  assert.equal(customKeys.some((r) => r.label === "Cancel"), false, "disabled action omitted");
});

test("help: overlay respects height, scroll and width", () => {
  const sections = buildKeyHelpSections();
  const full = renderHelpOverlay({ sections, width: 60, theme, noColor: true });
  assert.ok(full.length > 6);
  assert.ok(full.some((l) => l.includes("Keys")), "section heading present");
  assert.ok(full.some((l) => l.includes("Toggle PLAN/EXEC")), "row label present");

  const windowed = renderHelpOverlay({ sections, width: 60, theme, noColor: true, height: 4, scroll: 2 });
  assert.equal(windowed.length, 4, "clamped to height");
  assert.deepEqual(windowed, full.slice(2, 6), "scrolls into the section");

  for (const width of [20, 40, 80]) {
    const lines = renderHelpOverlay({ sections, width, theme, noColor: true });
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `"${line}" fits ${width}`);
  }
});


test("keymap: Ctrl+D exits only on an empty prompt; Ctrl+L clears the screen", () => {
  assert.deepEqual(mapKeyToIntent("\x04"), { type: "exit" });
  assert.equal(mapKeyToIntent("\x04", { inputText: "abc" }), null, "with text, Ctrl+D is left to the editor");
  assert.deepEqual(mapKeyToIntent("\x0c"), { type: "clear_screen" });
  assert.deepEqual(mapKeyToIntent("\x07", {}, { clear_screen: ["ctrl+g"] }), { type: "clear_screen" });
  assert.equal(mapKeyToIntent("\x0c", {}, { clear_screen: ["ctrl+g"] }), null, "overridden binding disables the default");
  assert.equal(mapKeyToIntent("\x0c", { approvalActive: true }), null, "no clear-screen while an approval is pending");
});
