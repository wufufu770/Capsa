import { hasImageExtension, type ApprovalDecision } from "@capsa/shared-types";
import { builtinThemeNames, type EngineIntent } from "@capsa/terminal-ui";
import { SLASH_COMMANDS, getCompletions, listThemeNames, nextThinking } from "@capsa/interactive";
import { filterEntries, listWorkspaceFiles } from "./tui-render.ts";
import type { TuiSession } from "./tui.ts";

export async function handleTuiIntent(s: TuiSession, intent: EngineIntent): Promise<void> {
    switch (intent.type) {
      case "exit":
        s.finish();
        return;
      case "approval": {
        const pending = s.approvalQueue.shift();
        if (!pending) return;
        const decision: ApprovalDecision = {
          requestId: intent.requestId ?? pending.request.requestId,
          decision: intent.decision,
        };
        if (intent.decision === "allow_ttl") decision.ttlMs = 30 * 60 * 1000;
        if (intent.decision === "deny_with_reason") decision.reason = intent.reason ?? "denied by user";
        pending.resolve(decision);
        s.approvalExpanded = false;
        if (s.approvalQueue.length === 0) {
          s.mainState = s.cancelling ? "cancelling" : s.busy ? "running" : "idle";
          const nextTool = s.activeTools.values().next().value;
          s.activityLabel = nextTool ? `Running ${nextTool}` : "Thinking";
          s.activityStart = Date.now();
        }
        s.render();
        return;
      }
      case "approval_view":
        s.approvalExpanded = !s.approvalExpanded;
        s.render();
        return;
      case "toggle_sidebar":
        s.sidebarOpen = s.engine.sidebarOpen;
        s.render();
        return;
      case "toggle_fold":
        s.foldExpanded = s.engine.foldExpanded;
        s.render();
        return;
      case "toggle_mode":
        await s.toggleMode();
        return;
      case "clear_screen":
        // Ctrl+L clears the visible transcript only; task state, model context and
        // the persisted session remain intact (use /sessions to revisit them).
        s.transcript.clear();
        s.transcript.addSystem("Screen cleared (Ctrl+L). Task state and context are unchanged.");
        s.render();
        return;
      case "cycle_thinking":
        s.thinking = nextThinking(s.thinking);
        s.transcript.addSystem(`Thinking: ${s.thinking}`);
        s.render();
        return;
      case "open_command_palette":
        s.openCommandPalette();
        return;
      case "overlay_move": {
        const o = s.overlay;
        if (!o) return;
        if (o.kind === "plain") {
          o.scroll = Math.max(0, Math.min(Math.max(0, o.lines.length - 1), o.scroll + intent.delta));
          s.render();
          return;
        }
        if (o.kind === "tree") {
          const count = s.treeEntries().length;
          if (count === 0) return;
          if (!o.pending) o.index = Math.max(0, Math.min(count - 1, o.index + intent.delta));
          s.render();
          return;
        }
        const count = o.kind === "palette" ? o.filtered.length : o.entries.length;
        if (count === 0) return;
        // JS `%` keeps the dividend's sign; normalize so Home/End's huge
        // deltas wrap to the ends instead of landing mid-list.
        o.index = (((o.index + intent.delta) % count) + count) % count;
        s.render();
        return;
      }
      case "overlay_select": {
        const o = s.overlay;
        if (!o) return;
        if (o.kind === "plain") {
          // Enter closes a scrollable info overlay (same as Esc) instead of
          // silently swallowing the key while the input stays unusable.
          s.overlay = undefined;
          s.engine.setInput("");
          s.render();
          return;
        }
        if (o.kind === "tree") {
          await s.treeSelect();
          return;
        }
        if (o.kind === "confirm") {
          const ok = o.index === 0;
          s.overlay = undefined;
          o.resolve(ok);
          s.render();
          return;
        }
        const entry = o.filtered[o.index];
        s.overlay = undefined;
        s.suggestions = [];
        s.suggestionMode = undefined;
        s.engine.setInput("");
        if (entry) await entry.action();
        s.render();
        return;
      }
      case "overlay_key":
        if (s.overlay?.kind === "tree") await s.treeKey(intent.key);
        return;
      case "overlay_close":
        if (s.overlay?.kind === "tree" && s.overlay.pending) {
          // Esc while a confirmation is pending only cancels the confirmation.
          s.overlay.pending = undefined;
          s.overlay.notice = "cancelled; nothing was changed";
          s.render();
          return;
        }
        if (s.overlay?.kind === "confirm") s.overlay.resolve(false);
        s.overlay = undefined;
        s.engine.setInput("");
        s.render();
        return;
      case "suggestion_move": {
        if (s.suggestions.length === 0) return;
        s.suggestionIndex = (s.suggestionIndex + intent.delta + s.suggestions.length) % s.suggestions.length;
        s.render();
        return;
      }
      case "suggestion_accept":
        s.acceptSuggestion();
        return;
      case "suggestion_close":
        s.suggestions = [];
        s.suggestionMode = undefined;
        s.render();
        return;
      case "steer": {
        if (s.busy) {
          // Keep the text exactly as typed (indentation / trailing newline of code blocks).
          const pendingText = s.engine.inputText;
          if (pendingText.trim()) {
            s.steeringQueue.push(pendingText);
            const waiting = s.toolRunning || s.approvalQueue.length > 0;
            s.steeringLog.push({ text: pendingText, state: waiting ? "waiting_boundary" : "queued" });
            s.engine.setInput("");
            const preview = pendingText.trim().replace(/\s+/g, " ").slice(0, 80);
            s.transcript.addSystem(
              waiting
                ? `Steering queued · waiting for safe boundary (current tool/approval must finish first): ${preview}`
                : `Steering queued (will inject at the next safe boundary): ${preview}`,
            );
          } else {
            s.transcript.addSystem("Type steering input and press Esc to inject at the next safe step (Ctrl+C to abort).");
          }
        } else if (s.suggestions.length > 0) {
          // Esc dismisses the inline completion list when idle.
          s.suggestions = [];
          s.suggestionMode = undefined;
        }
        s.render();
        return;
      }
      case "cancel": {
        if (s.busy) {
          const dropped = s.steeringQueue.splice(0);
          for (const rec of s.steeringLog) {
            if (rec.state === "queued" || rec.state === "waiting_boundary") rec.state = "cancelled";
          }
          s.cancelling = true;
          s.mainState = "cancelling";
          s.activityLabel = "Cancelling";
          s.abortController?.abort();
          s.transcript.addSystem("Cancelling current turn… waiting for runtime to stop (Ctrl+C again to exit)");
          if (dropped.length > 0) {
            s.transcript.addSystem(
              `Steering cancelled (${dropped.length} not injected): ${dropped.map((t) => t.trim().replace(/\s+/g, " ").slice(0, 40)).join(" | ")}`,
            );
          }
          if (s.engine.inputText.trim()) {
            s.transcript.addSystem("Steering draft kept in the editor (typed, not queued). Press Enter after the turn stops to send it.");
          }
        } else if (s.engine.inputText.length > 0) {
          // Idle Ctrl+C clears the input buffer first (shell-like), never the task.
          s.engine.setInput("");
          s.suggestions = [];
          s.suggestionMode = undefined;
          const kept: string[] = [];
          if (s.pendingImages.length > 0) kept.push(`${s.pendingImages.length} pending L3 image(s)`);
          if (s.pendingPastes.length > 0) kept.push(`${s.pendingPastes.length} pending L3 paste(s)`);
          s.transcript.addSystem(
            kept.length > 0
              ? `Input cleared (${kept.join(" and ")} kept; use /attachments to inspect or /detach all to clear).`
              : "Input cleared. (Ctrl+C again to exit)",
          );
        } else {
          // Idle with an empty prompt: hint instead of silently doing nothing.
          s.transcript.addSystem("Press Ctrl+C again to exit, or /exit.");
        }
        s.render();
        return;
      }
      case "rewind":
        await s.handleSlash("/rewind");
        return;
      case "hard_cancel": {
        // Double Ctrl+C always terminates: cancel the running turn, drop queued
        // messages, then exit. A single Ctrl+C only cancels/clears.
        s.queue = [];
        s.steeringQueue = [];
        s.abortController?.abort();
        s.transcript.addSystem(s.busy ? "Cancelled; exiting." : "Exiting.");
        s.render();
        s.finish();
        return;
      }
      case "scroll": {
        s.scrollOffset = Math.max(0, s.scrollOffset + intent.delta);
        s.render();
        return;
      }
      case "send":
        // Sending any input snaps the view back to the newest line.
        s.scrollOffset = 0;
        await s.handleSend(intent.text);
        return;
      case "send_followup":
        if (intent.text.trim()) {
          if (!s.busy) {
            // Nothing is running: execute now instead of queueing forever.
            await s.handleSend(intent.text.trim());
            return;
          }
          s.queue.push(intent.text.trim());
          s.transcript.addSystem(`Follow-up queued: ${intent.text.trim().slice(0, 80)}`);
        }
        s.render();
        return;
      case "queue_recall": {
        const recalled = s.queue.pop();
        if (!recalled) {
          s.transcript.addSystem("No queued message to recall.");
        } else {
          s.engine.setInput(recalled);
          s.transcript.addSystem("Queued message moved back into the editor.");
        }
        s.render();
        return;
      }
      case "secret_input":
        await s.finishProviderKey(intent.value);
        return;
      case "paste": {
        // Recognize pasted image file path(s) (e.g. dragged/copied file path or file:// URI).
        const rawLines = intent.text
          .split(/\r?\n/)
          .map((l) => normalizePastedPath(l))
          .filter((l) => l.length > 0);
        if (rawLines.length > 0 && rawLines.every((l) => hasImageExtension(l))) {
          for (const p of rawLines) s.attachImage(p);
          s.render();
          return;
        }
        // Otherwise pasted content never becomes L0: it is queued as L3 context for the next instruction.
        s.pendingPastes.push(intent.text);
        const lines = intent.text.split("\n").length;
        s.transcript.addL3({ kind: "paste", lines, artifactId: "queued" });
        s.render();
        return;
      }
      default:
        s.render();
        return;
    }
}

export function handleTuiInputChange(s: TuiSession, text: string): void {
    if (s.overlay) {
      if (s.overlay.kind === "palette") {
        s.overlay.query = text;
        s.overlay.filtered = filterEntries(s.overlay.entries, text);
        s.overlay.index = 0;
      }
      s.render();
      return;
    }
    s.updateSuggestions(text);
    s.render();
}

export function updateTuiSuggestions(s: TuiSession, text: string): void {
    const result = getCompletions(text, {
      commands: [
        ...SLASH_COMMANDS.map((c) => ({ name: c.name, description: c.description })),
        ...s.runtime.customCommands.map((c) => ({ name: c.name, description: c.description })),
        ...s.runtime.extensionCommands.map((c) => ({ name: c.name, description: c.description })),
        { name: "exit", description: "Quit Capsa" },
      ],
      models: s.runtime.modelRegistry.models.map((m) => m.id),
      themes: [...builtinThemeNames(), ...listThemeNames(s.runtime.paths.themes)],
      skills: s.runtime.skills.list().filter((s) => s.enabled).map((s) => s.name),
      providers: [...new Set(s.runtime.modelRegistry.models.map((m) => m.provider))],
      files: (prefix) => listWorkspaceFiles(s.runtime.workspaceReal, prefix, 10),
    });
    if (!result) {
      s.suggestions = [];
      s.suggestionMode = undefined;
      return;
    }
    s.suggestions = result.candidates.map((c) => ({ label: c.label, ...(c.description ? { description: c.description } : {}) }));
    s.suggestionIndex = 0;
    s.suggestionMode = {
      kind: text.startsWith("/") && !/\s/.test(text) ? "command" : text.startsWith("/") ? "arg" : "file",
      tokenStart: Math.max(0, text.length - result.prefix.length),
    };
}

export function acceptTuiSuggestion(s: TuiSession): void {
    const suggestion = s.suggestions[s.suggestionIndex];
    const mode = s.suggestionMode;
    if (!suggestion || !mode) return;
    const text = s.engine.inputText;
    let next: string;
    if (mode.kind === "command") {
      next = `${suggestion.label} `;
    } else {
      const start = mode.tokenStart ?? text.length;
      next = `${text.slice(0, start)}${suggestion.label} `;
    }
    s.engine.setInput(next);
    s.suggestions = [];
    s.suggestionMode = undefined;
    // Chain into argument completions right after completing a command.
    s.updateSuggestions(next);
    s.render();
}

function normalizePastedPath(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(s.slice("file://".length));
    } catch {
      s = s.slice("file://".length);
    }
  }
  return s;
}
