import { detectGitBranch } from "./workbench.ts";
import { readdirSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import {
  formatKeybindingsHint,
  sidebarWidthFor,
  type PaletteItem,
  type TuiViewModel,
} from "@capsa/terminal-ui";
import type { TuiSession } from "./tui.ts";

export interface PaletteEntry {
  item: PaletteItem;
  action: () => unknown | Promise<unknown>;
}

export type OverlayState =
  | { kind: "palette"; title: string; entries: PaletteEntry[]; filtered: PaletteEntry[]; index: number; query: string }
  | { kind: "confirm"; title: string; entries: PaletteEntry[]; index: number; resolve: (value: boolean) => void }
  | { kind: "plain"; title: string; lines: string[]; scroll: number }
  | {
      kind: "tree";
      index: number;
      /** Pending destructive/restore confirmation; only "y" executes it. */
      pending?: { action: "archive" | "restore"; sessionId: string };
      notice?: string;
    };

export interface SuggestionMode {
  kind: "command" | "arg" | "file";
  tokenStart?: number;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function matchScore(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct;
  let pos = 0;
  for (const ch of q) {
    const next = t.indexOf(ch, pos);
    if (next < 0) return -1;
    pos = next + 1;
  }
  return 100 - pos;
}

export function filterEntries(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const q = query.trim();
  if (!q) return entries;
  return entries
    .map((entry, index) => ({
      entry,
      index,
      score: matchScore(q, `${entry.item.label} ${entry.item.description ?? ""}`),
    }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.entry);
}

export function listWorkspaceFiles(root: string, prefix: string, limit: number): string[] {
  const out: string[] = [];
  const needle = prefix.toLowerCase();
  const stack: string[] = [root];
  let visited = 0;
  while (stack.length > 0 && out.length < limit && visited < 4000) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      visited += 1;
      if (visited > 4000) break;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, full).split(sep).join("/");
      if (!needle || rel.toLowerCase().includes(needle)) {
        out.push(rel);
        if (out.length >= limit) break;
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}


export function buildSidebarView(s: TuiSession, task: ReturnType<TuiSession["currentTask"]>): TuiViewModel["sidebar"] {
    const branches = task
      ? s.runtime.slots.list(task.task_id).map((slot) => {
          const live = s.branchStates.get(slot.branch_id);
          return {
            branchId: slot.branch_id,
            kind: slot.branch_kind,
            ...(live?.objective ? { objective: live.objective } : {}),
            tokens: live?.tokens ?? 0,
            readSet: [] as string[],
            elapsedSec: Math.max(0, Math.floor((Date.now() - Date.parse(slot.created_at)) / 1000)),
            status: live?.status ?? slot.status,
          };
        })
      : [];
    const used = task ? s.runtime.slots.usedLiveAgents(task.task_id) : 1;
    const snap = task ? s.runtime.ledger.snapshot(task.task_id) : undefined;
    const ledger: NonNullable<TuiViewModel["sidebar"]>["ledger"] = [];
    if (snap) {
      for (const c of snap.constraints) ledger.push({ id: c.itemId, trustClass: "D", kind: "constraint", text: c.textContent.slice(0, 80) });
      for (const d of snap.decisions) ledger.push({ id: d.itemId, trustClass: "D", kind: "decision", text: d.textContent.split("\n")[0]!.slice(0, 80) });
      for (const f of snap.facts) ledger.push({ id: f.itemId, trustClass: "F", kind: f.kind, text: f.textContent.split("\n")[0]!.slice(0, 80) });
    }
    const todos = task
      ? s.runtime.repos.todos
          .list(task.task_id)
          .map((t) => ({
            content: t.content,
            status: (t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending") as "completed" | "in_progress" | "pending",
          }))
      : [];
    return {
      branches,
      slots: { used, total: s.runtime.slots.maxLiveAgents },
      spawnsLeft: task ? Math.max(0, task.max_spawns - task.spawns_used) : 0,
      ledger,
      todos,
      planMode: s.mode === "plan",
    };
}

export function renderStreamLines(s: TuiSession, contentWidth: number): string[] {
    const lines = s.transcript.render({
      theme: s.theme.tokens,
      noColor: s.noColor,
      width: contentWidth,
      foldExpanded: s.foldExpanded,
      showTimestamps: s.runtime.uiConfig.showTimestamps,
    });
    if (s.scrollOffset <= 0 || lines.length === 0) return lines;
    const offset = Math.min(s.scrollOffset, Math.max(0, lines.length - 1));
    return lines.slice(0, lines.length - offset);
}

export function buildTuiViewModel(s: TuiSession): TuiViewModel {
    const task = s.currentTask();
    const entry = s.selectedModel();
    const width = s.columns;
    const height = s.rows;
    const sidebar = s.buildSidebar(task);
    const showSidebar = width >= 120 && s.sidebarOpen;
    const contentWidth = Math.max(20, showSidebar ? width - Math.min(width - 20, sidebarWidthFor(width)) - 2 : width - 2);

    const view: TuiViewModel = {
      width,
      height,
      theme: s.theme.tokens,
      noColor: s.noColor,
      header: {
        project: basename(s.runtime.workspaceReal),
        branch: detectGitBranch(s.runtime.workspaceReal),
        badge: s.runtime.securityBadge,
        provider: entry.provider,
        costUsd: task?.total_cost_usd ?? s.costUsd,
      },
      stream: s.renderStream(contentWidth),
      status: {
        mode: s.mode,
        approvalMode: s.runtime.approvalMode,
        modelId: s.modelId,
        thinking: s.thinking,
        usedTokens: s.usedTokens,
        windowTokens: s.windowTokens || Math.min(entry.contextLimit, entry.qualityWindow ?? entry.contextLimit),
        costUsd: task?.total_cost_usd ?? s.costUsd,
        budgetUsd: s.runtime.policyEngine.resolved.budget.maxUsdPerTask,
        ...((): { budgetTokens?: { used: number; limit: number; remaining: number } } => {
          const b = s.currentTokenBudget();
          return b ? { budgetTokens: b } : {};
        })(),
        mainState: s.currentMainState(),
        ...(sidebar ? { slots: sidebar.slots } : {}),
        securityBadge: s.runtime.securityBadge,
      },
      sidebar,
      sidebarOpen: s.sidebarOpen,
      ...(s.approvalQueue.length > 0
        ? {
            approval: s.approvalQueue[0]!.request,
            approvalMaxDiffLines: s.approvalExpanded ? 10_000 : s.runtime.uiConfig.maxDiffLines,
            ...(s.approvalQueue.length > 1 ? { hint: `${s.approvalQueue.length - 1} more approval(s) queued` } : {}),
          }
        : {}),
      ...(s.busy
        ? { activity: { label: s.activityLabel, elapsedMs: Date.now() - s.activityStart } }
        : {}),
      ...(s.queue.length > 0 ? { queued: [...s.queue] } : {}),
      ...(() => {
        const lines = steeringStatusLines(s);
        return lines.length > 0 ? { steering: lines } : {};
      })(),
    };

    if (s.overlay) {
      if (s.overlay.kind === "palette") {
        view.overlayTitle = s.overlay.title;
        view.overlayQuery = s.overlay.query;
        view.overlayItems = s.overlay.filtered.map((e) => e.item);
        view.overlayIndex = s.overlay.index;
      } else if (s.overlay.kind === "confirm") {
        view.overlayTitle = s.overlay.title;
        view.overlayItems = s.overlay.entries.map((e) => e.item);
        view.overlayIndex = s.overlay.index;
      } else if (s.overlay.kind === "tree") {
        view.overlay = renderSessionTreePanel(s, s.overlay);
        view.overlayKeys = true;
      } else {
        view.overlay = s.overlay.lines;
        view.overlayScroll = s.overlay.scroll;
      }
    } else if (s.suggestions.length > 0) {
      view.suggestions = s.suggestions;
      view.suggestionIndex = s.suggestionIndex;
    }
    return view;
}

/** Human-readable steering + pending image attachment status lines (ASCII labels, NO_COLOR safe). */
export function steeringStatusLines(s: TuiSession): string[] {
  const lines: string[] = [];
  // Agent Monitor compact line: always readable in plain text and NO_COLOR=1.
  const task = s.currentTask();
  const usedSlots = task ? s.runtime.slots.usedLiveAgents(task.task_id) : 1;
  const totalSlots = s.runtime.slots.maxLiveAgents;
  const mainState = s.currentMainState();
  const activeToolNames = [...s.activeTools.values()];
  const tokBudget = s.currentTokenBudget();
  const fmtTok = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const budgetSummary = tokBudget
    ? `tok ${fmtTok(tokBudget.remaining)}/${fmtTok(tokBudget.limit)} left`
    : `$${(task?.total_cost_usd ?? s.costUsd).toFixed(2)}/$${s.runtime.policyEngine.resolved.budget.maxUsdPerTask.toFixed(2)}`;
  const monitorParts = [
    `main=${mainState}`,
    `slots ${usedSlots}/${totalSlots}`,
    ...(activeToolNames.length > 0 ? [`tool:${activeToolNames.join(",")}`] : []),
    ...(s.approvalQueue.length > 0
      ? [`waiting approval (${s.approvalQueue.length}: ${s.approvalQueue[0]!.request.toolName})`]
      : []),
    budgetSummary,
  ];
  lines.push(`[agent: ${monitorParts.join(" · ")}]`);
  // Active running branches with task name / objective.
  const liveBranches = [...s.branchStates.entries()].filter(([, b]) => b.status === "allocated" || b.status === "running");
  for (const [branchId, b] of liveBranches) {
    const taskLabel = b.objective ? ` · ${b.objective}` : "";
    lines.push(`[branch ${branchId}: ${b.status}${taskLabel}]`);
  }
  if (s.pendingImages.length > 0) {
    const items = s.pendingImages.map((img, i) => {
      const name = basename(img.sourcePath ?? img.artifactId);
      const dims = img.width && img.height ? `${img.width}x${img.height}, ` : "";
      const kb = (img.sizeBytes / 1024).toFixed(1);
      return `#${i + 1} ${name} (${dims}${img.mimeType}, ${kb}KB)`;
    });
    lines.push(`[images: ${s.pendingImages.length} attached · L3 untrusted · ${items.join(" · ")} · /detach <n|all>]`);
  }
  if (s.pendingPastes.length > 0) {
    const totalLines = s.pendingPastes.reduce((sum, p) => sum + p.split("\n").length, 0);
    lines.push(`[pastes: ${s.pendingPastes.length} queued (${totalLines} lines, L3 untrusted context) · /attachments · /detach pastes]`);
  }
  const preview = (t: string) => t.trim().replace(/\s+/g, " ").slice(0, 60);
  if (s.busy && s.engine.inputText.trim()) {
    lines.push(`[steering: typed] draft not queued yet - press Esc to queue: ${preview(s.engine.inputText)}`);
  }
  const active = s.steeringLog.filter((r) => r.state === "queued" || r.state === "waiting_boundary");
  active.forEach((r, i) => {
    const label = r.state === "waiting_boundary" || (s.toolRunning && s.busy) ? "waiting for safe boundary" : "queued";
    lines.push(`[steering: ${label}] #${i + 1} ${preview(r.text)}`);
  });
  const injected = s.steeringLog.filter((r) => r.state === "injected");
  if (injected.length > 0 && (s.busy || injected.length > 0)) {
    const last = injected[injected.length - 1]!;
    lines.push(`[steering: injected] ${injected.length} applied: ${preview(last.text)}`);
  }
  const cancelled = s.steeringLog.filter((r) => r.state === "cancelled");
  if (cancelled.length > 0) {
    lines.push(`[steering: cancelled] ${cancelled.length} not injected: ${preview(cancelled[cancelled.length - 1]!.text)}`);
  }
  if (s.cancelling && s.busy) {
    lines.push(`[task: cancelling] waiting for runtime to finish cleanup...`);
  } else if (s.lastTurnCancelled && !s.busy) {
    lines.push(`[task: cancelled] current task cancelled - type a new instruction and press Enter to continue`);
  }
  return lines;
}

/** Session Tree panel lines: pure text, readable with NO_COLOR=1. */
export function renderSessionTreePanel(s: TuiSession, o: Extract<OverlayState, { kind: "tree" }>): string[] {
  const lines: string[] = ["── /tree · session branches " + "─".repeat(20)];
  const current = s.taskId;
  if (!current || !s.runtime.repos.tasks.get(current)) {
    lines.push("  no active session yet; run an instruction or open one with /sessions first");
    lines.push("", "Esc close");
    return lines;
  }
  const view = s.sessionTree.tree(current, current);
  view.flat.forEach((e, i) => {
    const selected = i === o.index;
    const branch = e.depth === 0 ? "" : "└─ ";
    const indent = "  ".repeat(e.depth);
    const name = e.branchName || e.title || "(unnamed)";
    const origin = e.parentSessionId ? "from " + e.parentSessionId + "@" + (e.forkFromSeq ?? "?") : "root";
    const flags = [e.status, e.messageCount + " msg"];
    if (e.isCurrent) flags.unshift("* current");
    lines.push((selected ? "▸ " : "  ") + indent + branch + name + "  [" + e.id + "]  " + origin + "  · " + flags.join(" · "));
  });
  lines.push("");
  if (o.pending) {
    const verb = o.pending.action === "archive" ? "Archive" : "Restore archived";
    const extra = o.pending.action === "archive" && o.pending.sessionId === current ? " (this is the CURRENT branch)" : "";
    lines.push("! " + verb + " branch " + o.pending.sessionId + extra + "? History is kept. [confirm y/N]");
  } else if (o.notice) {
    lines.push(o.notice);
  }
  lines.push("↑↓ select · Enter switch · n new branch · a archive · r restore · o origin · Esc close");
  return lines;
}
