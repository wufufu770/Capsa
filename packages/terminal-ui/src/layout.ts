import { type ContextPanelModel, factBadge, renderContextText } from "@capsa/shared-types";
import type { ApprovalModel } from "./approval.js";
import { paint } from "./paint.js";
import { DESIGN_TOKENS, MARK, type ResolvedTheme } from "./theme.js";
import { fit, visibleWidth } from "./width.js";

export type SecurityBadge = "Native Secure" | "External Isolated" | "Limited";
export type ThinkingLabel = "off" | "low" | "med" | "high";

export interface TranscriptEntry {
  readonly role: "you" | "assistant";
  readonly text: string;
  readonly paste?: { readonly lines: number; readonly artifactId: string };
  readonly thought?: string;
  readonly tools?: readonly string[];
}

export interface TodoLine {
  readonly mark: "✓" | "▸" | "○";
  readonly text: string;
}

export interface OverlayModel {
  readonly kind: "context" | "sessions";
  readonly title: string;
  readonly lines: readonly string[];
  readonly hint: string;
}

export interface LedgerBadge {
  readonly itemId: string;
  readonly kind: "observation" | "assertion";
  readonly detail: string;
}

export function ledgerBadgeLine(item: LedgerBadge): string {
  return `F ${item.itemId} ${factBadge(item.kind)} ${item.detail}`;
}

export function renderContextPanel(model: ContextPanelModel, columns: number): string[] {
  return renderContextText(model).map((line) => fit(line, columns));
}

export const SIDEBAR_MIN_COLUMNS = 120;
export const SIDEBAR_WIDTH = 32;

export interface SidebarBranch {
  readonly id: string;
  readonly mode: string;
  readonly tokensLabel: string;
  readonly readSet: string;
  readonly age: string;
  readonly status: string;
}

export interface SidebarLedgerLine {
  readonly trust: "D" | "F";
  readonly itemId: string;
  readonly text: string;
  readonly badge?: "observation" | "assertion";
}

export interface SidebarModel {
  readonly open: boolean;
  readonly slotsUsed: number;
  readonly slotsMax: number;
  readonly spawnsLeft: string;
  readonly branches: readonly SidebarBranch[];
  readonly ledger: readonly SidebarLedgerLine[];
  readonly todos: readonly TodoLine[];
}

export function sidebarVisible(columns: number, open: boolean): boolean {
  return open && columns >= SIDEBAR_MIN_COLUMNS;
}

/** Ctrl+B. Below 120 columns the sidebar stays closed. */
export function toggleSidebar(open: boolean, columns: number): boolean {
  if (columns < SIDEBAR_MIN_COLUMNS) return false;
  return !open;
}

export interface WorkspaceModel {
  readonly columns: number;
  readonly theme: ResolvedTheme;
  readonly project: string;
  readonly branch: string;
  readonly badge: SecurityBadge;
  readonly provider: string;
  readonly model: string;
  readonly thinking: ThinkingLabel;
  readonly mode: "plan" | "exec";
  readonly spentUsd: number;
  readonly budgetUsd: number;
  readonly headroomUsed: number;
  readonly transcript: readonly TranscriptEntry[];
  readonly todos: readonly TodoLine[];
  readonly ledger?: readonly LedgerBadge[];
  readonly input: string;
  readonly approval?: ApprovalModel;
  readonly overlay?: OverlayModel;
  readonly contextPanel?: ContextPanelModel;
  readonly sidebar?: SidebarModel;
}

export function headroomBand(used: number): "green" | "yellow" | "orange" | "red" {
  if (used < 0.6) return "green";
  if (used < 0.7) return "yellow";
  if (used < 0.8) return "orange";
  return "red";
}

export function headroomBar(used: number, cells = 10): string {
  const filled = Math.max(0, Math.min(cells, Math.round(used * cells)));
  return `${"█".repeat(filled)}${"░".repeat(cells - filled)}`;
}

export function renderWorkspace(model: WorkspaceModel): string[] {
  if (model.sidebar && sidebarVisible(model.columns, model.sidebar.open)) {
    return renderWide(model, model.sidebar);
  }
  return renderNarrow(model);
}

function renderNarrow(model: WorkspaceModel): string[] {
  const columns = model.columns;
  const compact = columns < 80;
  const lines: string[] = [];
  lines.push(statusBar(model, compact));
  lines.push(rule(columns));
  lines.push(fit("", columns));
  if (model.todos.length > 0) {
    const active = model.todos.find((todo) => todo.mark === "▸") ?? model.todos[0];
    const done = model.todos.filter((todo) => todo.mark === "✓").length;
    if (active) {
      lines.push(fit(` ${active.mark} ${done}/${model.todos.length} ${active.text}`, columns));
    }
  }
  for (const entry of model.transcript) {
    lines.push(fit(` ${entry.role}`, columns));
    if (entry.thought) lines.push(fit(` ${entry.thought}`, columns));
    for (const tool of entry.tools ?? []) lines.push(fit(` ${tool}`, columns));
    for (const row of wrap(entry.text, Math.max(1, columns - 2))) {
      lines.push(fit(`  ${row}`, columns));
    }
    if (entry.paste) {
      lines.push(
        fit(`  [L3 paste · ${entry.paste.lines} lines · ${entry.paste.artifactId}]`, columns),
      );
    }
    lines.push(fit("", columns));
  }
  if (model.ledger && model.ledger.length > 0) {
    lines.push(fit(" Ledger", columns));
    for (const item of model.ledger) lines.push(fit(`  ${ledgerBadgeLine(item)}`, columns));
    lines.push(fit("", columns));
  }
  if (model.approval) lines.push(...renderApproval(model.approval, model.theme, columns));
  if (model.contextPanel) lines.push(...renderContextPanel(model.contextPanel, columns));
  if (model.overlay) lines.push(...renderOverlay(model.overlay, columns));
  lines.push(rule(columns));
  lines.push(inputBar(model, compact));
  lines.push(fit(` › ${model.input}`, columns));
  if (!compact)
    lines.push(fit("   Shift+Tab mode · Ctrl+O fold · Ctrl+K commands · Esc steer", columns));
  return lines.map((line) => {
    if (visibleWidth(line) > columns) return fit(line, columns);
    return line;
  });
}

export function renderApproval(
  model: ApprovalModel,
  theme: ResolvedTheme,
  columns: number,
): string[] {
  const rows = model.expanded ? model.rows : model.rows.slice(0, 40);
  const folded = !model.expanded && model.rows.length > 40;
  const session = model.dangerous ? "" : "  [s] Allow session";
  const lines = [
    paint(
      ` ◆ Approval required · ${model.tool} · ${model.path} (${model.agent})`,
      theme,
      DESIGN_TOKENS.semWarn,
    ),
    ` │ ${model.policy}`,
    " │",
    ...rows.map((row) => diffLine(row, theme)),
  ];
  if (folded) lines.push(" │ … [v] View full diff");
  lines.push(
    ` │ [a] Allow once${session}  [d] Deny  [r] Deny with reason${model.expanded ? "" : "  [v] Full diff"}`,
  );
  if (model.awaitingReason) lines.push(` reason › ${model.reason}`);
  return lines.map((line) => fit(line, columns));
}

export function renderOverlay(model: OverlayModel, columns: number): string[] {
  const title = ` ── ${model.title} `;
  const bar = `${title}${"─".repeat(Math.max(0, columns - visibleWidth(title)))}`;
  const lines = [
    fit(clipRule(bar, columns), columns),
    ...model.lines.map((line) => fit(`  ${line}`, columns)),
    fit(`  ${model.hint}`, columns),
  ];
  return lines;
}

function renderWide(model: WorkspaceModel, sidebar: SidebarModel): string[] {
  const mainWidth = model.columns - SIDEBAR_WIDTH;
  const lines: string[] = [];
  lines.push(statusBar(model, false));
  lines.push(joinColumns(rule(mainWidth), sideRule("┬"), mainWidth));
  const main = columnBody(model, mainWidth, false);
  const side = sidebarLines(sidebar);
  const height = Math.max(main.length, side.length);
  for (let index = 0; index < height; index += 1) {
    lines.push(joinColumns(main[index] ?? "", side[index] ?? sidePad(), mainWidth));
  }
  lines.push(joinColumns(rule(mainWidth), sideRule("┴"), mainWidth));
  lines.push(inputBar(model, false));
  lines.push(fit(` › ${model.input}`, model.columns));
  lines.push(
    fit(
      "   Shift+Tab mode · Ctrl+O fold · Ctrl+K commands · Esc steer · Ctrl+B hide sidebar",
      model.columns,
    ),
  );
  return lines;
}

function columnBody(model: WorkspaceModel, columns: number, showTodos: boolean): string[] {
  const lines: string[] = [];
  lines.push(fit("", columns));
  if (showTodos && model.todos.length > 0) {
    const active = model.todos.find((todo) => todo.mark === "▸") ?? model.todos[0];
    const done = model.todos.filter((todo) => todo.mark === "✓").length;
    if (active)
      lines.push(fit(` ${active.mark} ${done}/${model.todos.length} ${active.text}`, columns));
  }
  for (const entry of model.transcript) {
    lines.push(fit(` ${entry.role}`, columns));
    if (entry.thought) lines.push(fit(` ${entry.thought}`, columns));
    for (const tool of entry.tools ?? []) lines.push(fit(` ${tool}`, columns));
    for (const row of wrap(entry.text, Math.max(1, columns - 2))) {
      lines.push(fit(`  ${row}`, columns));
    }
    if (entry.paste) {
      lines.push(
        fit(`  [L3 paste · ${entry.paste.lines} lines · ${entry.paste.artifactId}]`, columns),
      );
    }
    lines.push(fit("", columns));
  }
  if (model.ledger && model.ledger.length > 0) {
    lines.push(fit(" Ledger", columns));
    for (const item of model.ledger) lines.push(fit(`  ${ledgerBadgeLine(item)}`, columns));
    lines.push(fit("", columns));
  }
  if (model.approval) lines.push(...renderApproval(model.approval, model.theme, columns));
  if (model.contextPanel) lines.push(...renderContextPanel(model.contextPanel, columns));
  if (model.overlay) lines.push(...renderOverlay(model.overlay, columns));
  return lines;
}

function sidebarLines(sidebar: SidebarModel): string[] {
  const lines = [sideText(`BRANCHES         slots ${sidebar.slotsUsed}/${sidebar.slotsMax}`)];
  if (sidebar.branches.length === 0) lines.push(sideText("  no active branch"));
  for (const branch of sidebar.branches) {
    lines.push(sideText(`● ${branch.id} ${branch.mode} · ${branch.tokensLabel}`));
    lines.push(sideText(`  ${branch.readSet} · ${branch.age} · ${branch.status}`));
  }
  lines.push(sideText(`  spawns left: ${sidebar.spawnsLeft}`));
  lines.push(sideText(""));
  lines.push(sideText("LEDGER (/review)"));
  if (sidebar.ledger.length === 0) lines.push(sideText("  (empty)"));
  for (const item of sidebar.ledger) {
    const badge = item.badge ? ` ${factBadge(item.badge)}` : "";
    lines.push(sideText(`${item.trust} ${item.itemId}${badge} ${item.text}`));
  }
  lines.push(sideText(""));
  lines.push(sideText("PLAN / TODO"));
  if (sidebar.todos.length === 0) lines.push(sideText("  (empty)"));
  sidebar.todos.forEach((todo, index) => {
    lines.push(sideText(`${todo.mark} ${index + 1}. ${todo.text}`));
  });
  return lines;
}

function sideText(text: string): string {
  return fit(`│ ${text}`, SIDEBAR_WIDTH);
}

function sidePad(): string {
  return fit("│", SIDEBAR_WIDTH);
}

function sideRule(joint: "┬" | "┴"): string {
  return fit(`${joint}${"─".repeat(SIDEBAR_WIDTH - 1)}`, SIDEBAR_WIDTH);
}

function joinColumns(left: string, right: string, mainWidth: number): string {
  return fit(left, mainWidth) + right;
}

function statusBar(model: WorkspaceModel, compact: boolean): string {
  const columns = model.columns;
  const mark = paint(` ${MARK}`, model.theme, DESIGN_TOKENS.accentBrand);
  if (compact) return fit(`${mark} capsa · ${model.badge}`, columns);
  const left = `${mark} capsa · ${model.project} (${model.branch})`;
  const right = `${model.badge} · ${model.provider} · $${model.spentUsd.toFixed(2)}`;
  return pair(left, right, columns);
}

function inputBar(model: WorkspaceModel, compact: boolean): string {
  const columns = model.columns;
  const mode = model.mode === "plan" ? "[PLAN]" : "[EXEC]";
  const painted =
    model.mode === "plan"
      ? paint(mode, model.theme, DESIGN_TOKENS.accentPlan)
      : paint(mode, model.theme, DESIGN_TOKENS.accentBrand);
  const percent = Math.round(model.headroomUsed * 100);
  if (compact) {
    const short = model.model.split("-")[1] ?? model.model;
    return fit(` ${painted} ${short} ${percent}%`, columns);
  }
  const left = ` ${painted}  ${model.model} · think:${model.thinking}`;
  const right = `ctx ${headroomBar(model.headroomUsed)} ${percent}%  $${model.spentUsd.toFixed(2)}/${model.budgetUsd}`;
  return pair(left, right, columns);
}

function diffLine(
  row: { kind: "ctx" | "add" | "del"; text: string; lineNo?: number },
  theme: ResolvedTheme,
): string {
  const no = String(row.lineNo ?? "").padStart(4, " ");
  if (row.kind === "add") return paint(` │ +${no} ${row.text}`, theme, DESIGN_TOKENS.semOk);
  if (row.kind === "del") return paint(` │ -${no} ${row.text}`, theme, DESIGN_TOKENS.semDanger);
  return ` │  ${no} ${row.text}`;
}

function rule(columns: number): string {
  return fit("─".repeat(Math.max(0, columns)), columns);
}

function clipRule(text: string, columns: number): string {
  return visibleWidth(text) <= columns ? text : text.slice(0, columns);
}

function pair(left: string, right: string, columns: number): string {
  const gap = columns - visibleWidth(left) - visibleWidth(right);
  if (gap >= 1) return `${left}${" ".repeat(gap)}${right}`;
  return fit(`${left} ${right}`, columns);
}

function wrap(text: string, width: number): string[] {
  if (text.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const char of text) {
    if (char === "\n") {
      lines.push(current);
      current = "";
      continue;
    }
    if (visibleWidth(current) + visibleWidth(char) > width && current.length > 0) {
      lines.push(current.trimEnd());
      current = char === " " ? "" : char;
    } else {
      current += char;
    }
  }
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines;
}
