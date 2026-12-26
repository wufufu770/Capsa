import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildContextSnapshot, formatContextBreakdown } from "@capsa/agent-core";
import { buildKeyHelpSections, builtinThemeNames, formatKeybindingsHint, renderHelpOverlay, resolveKeybindings } from "@capsa/terminal-ui";
import {
  confirmProjectDocPin,
  discoverProjectDocs,
  dispatchSlash,
  formatSkillSource,
  helpText,
  listThemeNames,
  loadPins,
  pinWorkspaceSkill,
  resolveCustomCommandInput,
  saveUiConfig,
} from "@capsa/interactive";
import { appendAudit, verifyAuditRows } from "@capsa/fork-join";
import { normalizeScopeEntry } from "@capsa/security-kernel";
import { resolveWorkbenchTheme } from "./workbench.ts";
import { ExportService } from "@capsa/cli";
import type { TuiSession } from "./tui.ts";

export async function handleTuiSlash(s: TuiSession, line: string): Promise<void> {
    const result = dispatchSlash(line, s.slashContext());
    if (!result.ok) {
      s.transcript.addNotice("error", result.message);
      s.render();
      return;
    }
    const intent = result.intent;
    const task = s.currentTask();
    switch (intent?.type) {
      case "agents.show": {
        s.openPlainOverlay("/agents · Agent Monitor", s.agentMonitorPanelLines());
        return;
      }
      case "status.show": {
        const lines: string[] = [
          `workspace: ${s.runtime.workspaceReal}`,
          `sandbox: ${s.runtime.securityBadge} (${s.runtime.sandboxCaps.level})`,
          `policy: ${s.runtime.policyEngine.sha256}`,
        ];
        if (!task) {
          lines.push("task: (none)");
        } else {
          const diagnostic = s.sessions.diagnostic(task.task_id);
          lines.push(`task: ${task.task_id}`, `status: ${task.status} · mode=${task.mode}`, `goal: ${task.user_goal || "(none)"}`);
          lines.push(`cost: $${task.total_cost_usd.toFixed(4)} · messages=${diagnostic?.messageCount ?? 0} · tools=${diagnostic?.toolCallCount ?? 0}`);
          if (task.failure_code || task.failure_message) lines.push(`failure: ${task.failure_code ?? "run_failed"} · ${task.failure_message ?? "unknown error"}`);
          if (diagnostic?.recoveryHint) lines.push(`recovery: ${diagnostic.recoveryHint}`);
        }
        s.openPlainOverlay("/status", lines);
        return;
      }
      case "doctor.show": {
        await s.runtime.loadDynamicTools();
        const report = {
          workspace: s.runtime.workspaceReal,
          config_home: s.runtime.paths.home,
          state_dir: s.runtime.paths.stateDir,
          sandbox: s.runtime.sandboxCaps,
          security_badge: s.runtime.securityBadge,
          policy_sha256: s.runtime.policyEngine.sha256,
          policy_warnings: s.runtime.policyEngine.warnings,
          sandbox_warnings: s.runtime.sandboxWarnings,
          model_routing: s.runtime.modelRegistry.routing,
          providers: [...new Set(s.runtime.modelRegistry.models.map((m) => m.provider))],
          skills: s.runtime.skills.list().map((s) => ({ name: s.name, enabled: s.enabled, source: formatSkillSource(s), ...(s.version ? { version: s.version } : {}), ...(s.shadowed ? { shadowed: true } : {}), ...(s.disabled ? { disabled: true } : {}) })),
          project_docs: s.runtime.projectDocs.map((d) => ({ name: d.name, status: d.status })),
          hooks: s.runtime.hooks.list().map((h) => ({ id: h.id, event: h.event })),
          ui: s.runtime.uiConfig,
          tools: s.runtime.buildTools().map((t) => ({ name: t.name, source: t.source ?? "builtin" })),
          mcp_servers: s.runtime.mcpServers.map((s) => ({ id: s.id, enabled: s.enabled })),
          customization_warnings: s.runtime.customizationWarnings,
        };
        s.openPlainOverlay("/doctor", JSON.stringify(report, null, 2).split("\n"));
        return;
      }
      case "audit.show": {
        if (!task) {
          s.openPlainOverlay("/audit", ["no active task"]);
          return;
        }
        const rows = s.runtime.repos.audit.list(task.task_id);
        if (intent.verify) {
          const result = verifyAuditRows(rows);
          s.openPlainOverlay("/audit verify", [JSON.stringify({ task_id: task.task_id, rows: rows.length, ...result }, null, 2)]);
        } else {
          const lines = rows.length === 0 ? ["(no audit rows)"] : rows.map((row) => `#${row.audit_seq ?? "-"} ${row.created_at} ${row.agent_id} ${row.event_type} ${row.payload_json.slice(0, 180)}`);
          s.openPlainOverlay("/audit", lines);
        }
        return;
      }
      case "export.show": {
        if (!task) {
          s.openPlainOverlay("/export", ["no active task"]);
          return;
        }
        const rendered = new ExportService(s.runtime).render(task.task_id, intent.format);
        s.openPlainOverlay(`/export ${intent.format} · ${task.task_id}`, rendered.content.split("\n").slice(0, 400));
        s.pendingPrompt = { kind: "export_path", format: intent.format, taskId: task.task_id };
        s.engine.beginSecretInput(`save path (${intent.format}, Esc skips)`);
        return;
      }
      case "model.set":
        await s.performModelSwitch(intent.modelId);
        return;
      case "model.list": {
        s.openModelPicker();
        return;
      }
      case "thinking.set":
        s.thinking = intent.level;
        s.transcript.addSystem(result.message);
        s.render();
        return;
      case "plan.toggle": {
        // The intent always carries the resolved target (`/plan on|off` used to
        // invert when it was already in that mode).
        const target = intent.target ?? (s.mode === "plan" ? "exec" : "plan");
        if (target === s.mode) {
          s.transcript.addSystem(result.message);
          s.render();
          return;
        }
        const task = s.currentTask();
        s.mode = target;
        if (task) await s.tasks.setMode(task.task_id, target);
        s.transcript.addSystem(result.message);
        s.render();
        return;
      }
      case "skip.set":
        s.runtime.setApprovalMode(intent.enabled ? "skip" : "ask");
        s.transcript.addSystem(result.message);
        s.render();
        return;
      case "goal.set":
        if (!task) {
          s.transcript.addNotice("warn", "no active task yet; run an instruction first");
        } else {
          await s.tasks.setGoal(task.task_id, intent.goal);
          s.transcript.addSystem(result.message);
        }
        s.render();
        return;
      case "goal.show":
        s.transcript.addSystem(result.message);
        s.render();
        return;
      case "sessions.open":
        s.openSessionsPicker(intent.query);
        return;
      case "image.attach": {
        for (const p of intent.paths) s.attachImage(p);
        s.render();
        return;
      }
      case "image.list": {
        s.listPendingImages();
        s.render();
        return;
      }
      case "image.detach": {
        s.detachImage(intent.target);
        s.render();
        return;
      }
      case "context.show": {
        const lines: string[] = [];
        if (!task) {
          lines.push("no active task");
        } else {
          const anchor = s.runtime.ledger.anchor(task.task_id);
          lines.push(`goal: ${anchor.goal} (constraints_v=${anchor.constraintsVersion}, ledger_v=${anchor.ledgerVersion})`);
          lines.push(`context: ${s.usedTokens} / ${s.windowTokens} tokens · cost ${(task.total_cost_usd ?? 0).toFixed(4)}`);
          const breakdown =
            s.contextBreakdown ??
            buildContextSnapshot({
              systemPrompt: s.runtime.skills.indexSection() || "",
              tools: s.runtime.buildTools(),
              messages: s.runtime.repos.messages.listForAgent(task.task_id, "main", true).map((m) => ({
                role: m.role,
                trustClass: m.trust_class,
                taintLevel: m.taint_level,
                taintSources: [],
                content: m.content_text ?? "",
              })),
              skillIndexText: s.runtime.skills.indexSection() || undefined,
              ledgerText: [...anchor.constraints, ...anchor.decisions, ...anchor.verifiedFacts].map((i) => i.textContent).join("\n") || undefined,
            }).breakdown;
          lines.push(...formatContextBreakdown(breakdown, s.windowTokens || 128000));
          const snap = s.runtime.ledger.snapshot(task.task_id);
          for (const c of snap.constraints) lines.push(`  [constraint] ${c.itemId} ${c.textContent}`);
          for (const d of snap.decisions) lines.push(`  [decision] ${d.itemId} ${d.textContent.split("\n")[0]}`);
          for (const f of snap.facts) lines.push(`  [${f.kind}] ${f.itemId} ${f.textContent.split("\n")[0]}`);
        }
        s.openPlainOverlay("/context", lines);
        return;
      }
      case "review.open": {
        if (!task) {
          s.openPlainOverlay("/review", ["no active task"]);
          return;
        }
        s.openReviewPanel(task.task_id);
        return;
      }
      case "cost.show":
        s.transcript.addSystem(
          `cost: $${(task?.total_cost_usd ?? s.costUsd).toFixed(4)} of $${s.runtime.policyEngine.resolved.budget.maxUsdPerTask.toFixed(2)} budget · tokens ${s.usedTokens}/${s.windowTokens}`,
        );
        s.render();
        return;
      case "grants.show": {
        const grants = task ? s.runtime.repos.grants.list(task.task_id) : [];
        if (grants.length === 0) s.transcript.addSystem("(no active grants)");
        else {
          for (const g of grants) s.transcript.addSystem(`${g.grant_id} ${g.decision} ${g.action_kind} ${g.scope_pattern}`);
          s.transcript.addSystem("Revoke with /grants revoke <grant-id|all>.");
        }
        s.render();
        return;
      }
      case "grants.revoke": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task; grants are per task");
        } else if (intent.target === "all") {
          const n = await s.runtime.repos.grants.revokeAll(task.task_id);
          s.transcript.addSystem(`revoked ${n} grant(s)`);
        } else {
          await s.runtime.repos.grants.revoke(intent.target);
          s.transcript.addSystem(`revoked ${intent.target}`);
        }
        s.render();
        return;
      }
      case "review.revoke": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task");
        } else {
          try {
            const res = await s.runtime.ledger.revoke(task.task_id, intent.itemId, "user", "revoked from /review");
            s.transcript.addSystem(`revoked ${res.revoked}${res.reverified.length > 0 ? ` (re-verify: ${res.reverified.join(", ")})` : ""}`);
          } catch (err) {
            s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
          }
        }
        s.render();
        return;
      }
      case "scope.list": {
        const scope = task ? s.runtime.repos.tasks.getScope(task.task_id) : [];
        if (scope.length === 0) s.transcript.addSystem("Authorized scope: (none)");
        else s.transcript.addSystem(`Authorized scope:\n${scope.map((s) => `  - ${s}`).join("\n")}`);
        s.render();
        return;
      }
      case "scope.add":
      case "scope.rm": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task yet; run an instruction first");
          s.render();
          return;
        }
        const entry = normalizeScopeEntry(intent.target);
        if (!entry) {
          s.transcript.addNotice("error", `invalid scope target '${intent.target}'; expected a domain, IP or CIDR`);
          s.render();
          return;
        }
        const current = s.runtime.repos.tasks.getScope(task.task_id);
        const next = intent.type === "scope.add" ? [...current, entry] : current.filter((s) => s !== entry);
        if (intent.type === "scope.rm" && next.length === current.length) {
          s.transcript.addNotice("warn", `${entry} is not in the authorized scope`);
          s.render();
          return;
        }
        try {
          const updated = await s.tasks.updateScope(task.task_id, intent.type === "scope.add" ? "add" : "rm", entry);
          s.transcript.addSystem(
            intent.type === "scope.add"
              ? `Scope added: ${updated.entry} (network tools may now target it if policy also allows)`
              : `Scope removed: ${updated.entry}`,
          );
        } catch (err) {
          s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
        }
        s.render();
        return;
      }
      case "undo": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task to undo; run an instruction or open one with /sessions first");
          s.render();
          return;
        }
        const plan = s.runtime.checkpoints.planUndo(task.task_id);
        if (!plan) {
          s.transcript.addSystem("no checkpoints to undo");
        } else {
          const ok = plan.conflict ? await s.confirm(`! ${plan.files.length} file(s) changed since the checkpoint (${plan.toolName}); force restore?`) : true;
          if (!ok) {
            s.transcript.addSystem("Undo cancelled.");
          } else {
            const res = await s.runtime.checkpoints.applyUndo(plan, { force: plan.conflict });
            s.transcript.addSystem(
              res.conflict
                ? "undo refused: command side effects cannot be restored from file checkpoints"
                : `restored ${res.restored.length} file(s): ${res.restored.join(", ") || "(none)"}${res.skipped ? ` (${res.skipped} unchanged)` : ""}`,
            );
          }
        }
        s.render();
        return;
      }
      case "diff.show": {
        const res = await s.runtime.runSandboxed({ argv: ["git", "diff", "--stat"], readOnly: true });
        s.transcript.addSystem(res.exitCode === 0 ? res.stdout.trim() || "(clean)" : "not a git repository, or diff unavailable");
        s.render();
        return;
      }
      case "session.rewind":
        if (!task) {
          s.transcript.addNotice("warn", "no active task to rewind; run an instruction or open one with /sessions first");
          s.render();
          return;
        }
        // Rewinding mid-turn would truncate history the running turn keeps
        // appending to, tearing the conversation apart.
        if (s.busy || s.approvalQueue.length > 0) {
          s.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before rewinding.");
          s.render();
          return;
        }
        // `/rewind <seq>` is a direct target; a bare `/rewind` (or Esc Esc) opens
        // the history picker so nothing is dropped without an explicit choice.
        if (intent.toSeq !== undefined) {
          await s.applyRewind(task.task_id, intent.toSeq);
          return;
        }
        s.openRewindPicker(task.task_id);
        return;
      case "session.fork":
        // Forking mid-turn rewinds state the running loop still appends to,
        // and the turn's finally would point taskId back at the source task.
        if (s.busy || s.approvalQueue.length > 0) {
          s.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before forking.");
          s.render();
          return;
        }
        if (!task) {
          s.transcript.addNotice("warn", "no active task to fork; run an instruction or open one with /sessions first");
        } else {
          const res = await s.sessions.fork(task.task_id);
          await s.sessionTree.recordFork(task.task_id, res.newTaskId, "fork");
          s.taskId = res.newTaskId;
          s.transcript.addSystem(`forked into ${res.newTaskId} (${res.copiedMessages} messages, ${res.copiedLedgerItems} ledger items)`);
        }
        s.render();
        return;
      case "session.clone": {
        if (s.busy || s.approvalQueue.length > 0) {
          s.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before cloning.");
          s.render();
          return;
        }
        if (!task) {
          s.transcript.addNotice("warn", "no active task to clone; run an instruction or open one with /sessions first");
          s.render();
          return;
        }
        const sourceId = task.task_id;
        const res = await s.sessions.fork(sourceId, { title: `${task.title || sourceId} (clone)` });
        await s.sessionTree.recordFork(sourceId, res.newTaskId, "clone");
        s.taskId = res.newTaskId;
        s.transcript.addSystem(`cloned ${sourceId} into ${res.newTaskId} (${res.copiedMessages} messages, ${res.copiedLedgerItems} ledger items)`);
        s.render();
        return;
      }
      case "session.tree":
        await s.handleTreeCommand(intent.sub, intent.args);
        return;
      case "session.resume":
        s.openSessionsPicker(intent.query);
        return;
      case "settings.open": {
        s.openSettingsPanel();
        return;
      }
      case "side.question": {
        // Parallel side question: a separate read-only subagent that never
        // mutates the main conversation or workspace.
        void s.runSideQuestion(intent.question);
        s.transcript.addSystem(`Side question started: ${intent.question.slice(0, 100)}`);
        s.render();
        return;
      }
      case "session.rename":
        if (!task) {
          s.transcript.addNotice("warn", "no active task to rename; run an instruction or open one with /sessions first");
        } else {
          await s.sessions.rename(task.task_id, intent.title);
          s.transcript.addSystem(result.message);
        }
        s.render();
        return;
      case "constraint.list": {
        if (!task) {
          s.openPlainOverlay("/constraint", ["no active task"]);
          return;
        }
        const snap = s.runtime.ledger.snapshot(task.task_id);
        const lines = [`goal: ${snap.userGoal}`];
        for (const c of snap.constraints) lines.push(`[constraint] ${c.itemId} (rev ${c.rev}) ${c.textContent}`);
        for (const d of snap.decisions) lines.push(`[decision]   ${d.itemId} (rev ${d.rev}) ${d.textContent}`);
        for (const f of snap.facts) lines.push(`[${f.kind}] ${f.itemId} ${f.textContent.split("\n")[0]}`);
        lines.push("", "Revoke with /constraint revoke <item-id>.");
        s.openPlainOverlay("/constraint", lines);
        return;
      }
      case "constraint.add": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task yet; run an instruction first");
          s.render();
          return;
        }
        const item = await s.runtime.ledger.addConstraint(task.task_id, intent.text, "user");
        await appendAudit(s.runtime.repos, {
          taskId: task.task_id,
          agentId: "user",
          eventType: "constraint.add",
          payload: { itemId: item.itemId, text: intent.text },
          policySha256: s.runtime.policyEngine.sha256,
        });
        s.transcript.addSystem(`constraint ${item.itemId} added.`);
        s.render();
        return;
      }
      case "constraint.confirm": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task yet");
          s.render();
          return;
        }
        const raw = s.runtime.cas.get(intent.proposalId);
        if (!raw) {
          s.transcript.addNotice("error", `proposal not found: ${intent.proposalId}`);
          s.render();
          return;
        }
        const proposal = JSON.parse(raw) as { text?: string; status?: string };
        if (!proposal.text || proposal.status !== "pending") {
          s.transcript.addNotice("error", !proposal.text ? "malformed proposal" : "proposal is no longer pending");
          s.render();
          return;
        }
        const item = await s.runtime.ledger.addConstraint(task.task_id, proposal.text, "user");
        await appendAudit(s.runtime.repos, {
          taskId: task.task_id,
          agentId: "user",
          eventType: "constraint.confirm",
          payload: { itemId: item.itemId, proposalId: intent.proposalId },
          policySha256: s.runtime.policyEngine.sha256,
        });
        s.transcript.addSystem(`constraint ${item.itemId} confirmed and activated.`);
        s.render();
        return;
      }
      case "constraint.revoke": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task yet");
          s.render();
          return;
        }
        try {
          const res = await s.runtime.ledger.revoke(task.task_id, intent.itemId, "user", "revoked from /constraint");
          await appendAudit(s.runtime.repos, {
            taskId: task.task_id,
            agentId: "user",
            eventType: "ledger.revoke",
            payload: res,
            policySha256: s.runtime.policyEngine.sha256,
          });
          s.transcript.addSystem(`revoked ${res.revoked}; needs re-verify: ${res.reverified.join(", ") || "(none)"}`);
        } catch (err) {
          s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
        }
        s.render();
        return;
      }
      case "breaker.show": {
        if (!task) {
          s.openPlainOverlay("/breaker", ["no active task"]);
          return;
        }
        s.openPlainOverlay("/breaker", [
          JSON.stringify(
            {
              task_id: task.task_id,
              tripped: s.runtime.slots.isBreakerTripped(task.task_id),
              consecutive: s.runtime.slots.consecutive(task.task_id),
              spawns_used: task.spawns_used,
              max_spawns: task.max_spawns,
            },
            null,
            2,
          ),
          "Reset with /breaker reset.",
        ]);
        return;
      }
      case "breaker.reset": {
        if (!task) {
          s.transcript.addNotice("warn", "no active task");
          s.render();
          return;
        }
        await s.runtime.slots.resetBreaker(task.task_id);
        s.transcript.addSystem("circuit breaker reset");
        s.render();
        return;
      }
      case "docs.show": {
        const pins = loadPins(s.runtime.paths.pins);
        const docs = discoverProjectDocs(s.runtime.workspaceReal, pins);
        const lines = docs.length === 0
          ? ["(no CAPSA.md / AGENTS.md in workspace)"]
          : docs.map((d) => `${d.name.padEnd(10)} ${d.status.padEnd(15)} ${d.sha256 ? d.sha256.slice(0, 12) : "-"} ${d.lines ?? 0} lines`);
        lines.push("", "Pin a reviewed doc with /docs confirm <CAPSA.md|AGENTS.md>.");
        s.openPlainOverlay("/docs", lines);
        return;
      }
      case "docs.confirm": {
        try {
          const entry = confirmProjectDocPin(s.runtime.paths.pins, s.runtime.workspaceReal, intent.name);
          s.transcript.addSystem(`pinned ${intent.name} sha256=${entry.sha256.slice(0, 12)}`);
        } catch (err) {
          s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
        }
        s.render();
        return;
      }
      case "skill.load":
        try {
          s.transcript.addSystem(s.runtime.skills.renderLoaded(intent.name, intent.ref).content);
        } catch (err) {
          s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
        }
        s.render();
        return;
      case "compact":
        // Manual compaction applies on the next model call: remember it and run
        // it at the start of the next turn (there is no live turn to compress).
        s.pendingCompact = { ...(intent.focus ? { focus: intent.focus } : {}) };
        s.transcript.addSystem(`${result.message} It will run at the start of your next message.`);
        s.render();
        return;
      case "clear":
        // Clearing mid-turn drops the running turn's transcript mid-flight.
        if (s.busy || s.approvalQueue.length > 0) {
          s.transcript.addNotice("warn", "A turn is still running; cancel it (Ctrl+C) before clearing.");
          s.render();
          return;
        }
        s.taskId = undefined;
        s.transcript.clear();
        s.transcript.addSystem("Started a new conversation context.");
        s.render();
        return;
      case "tools.show":
        s.transcript.addSystem(result.message);
        s.render();
        return;
      case "theme.set": {
        if (!intent.theme) {
          s.transcript.addSystem(result.message);
        } else {
          const res = resolveWorkbenchTheme(s.runtime, { themeName: intent.theme, noColor: s.noColor });
          s.theme = res.resolved;
          for (const w of res.warnings) s.noteWarning(w);
          s.transcript.addSystem(result.message);
        }
        s.render();
        return;
      }
      case "prompt":
        s.transcript.addSystem(`/${intent.name}`);
        await s.runInstruction(intent.text);
        return;
      case "extension": {
        const command = s.runtime.extensionCommands.find((c) => c.name === intent.name);
        if (!command) {
          s.transcript.addNotice("error", `extension command /${intent.name} is not loaded`);
        } else {
          try {
            const res = await command.handler(intent.argsText, {
              workspaceRoot: s.runtime.workspaceReal,
              homeDir: s.runtime.homeDir,
              configDir: s.runtime.paths.home,
              ...(s.taskId ? { taskId: s.taskId } : {}),
            });
            if (typeof res === "string") {
              s.transcript.addSystem(res);
            } else if (res) {
              if (res.message) s.transcript.addSystem(res.message);
              if (res.prompt) await s.runInstruction(res.prompt);
            }
          } catch (err) {
            s.transcript.addNotice("error", err instanceof Error ? err.message : String(err));
          }
        }
        s.render();
        return;
      }
      case "exit":
        s.finish();
        return;
      case "help": {
        // Interactive key help overlay: key table first (it is the primary
        // reason to open /help), then the command list. Supports scrolling.
        const keyLines = renderHelpOverlay({
          sections: buildKeyHelpSections(s.keybindings),
          width: Math.max(30, s.columns - 2),
          theme: s.theme.tokens,
          noColor: s.noColor,
          height: Math.max(6, Math.min(14, s.rows - 16)),
        });
        const commandLines = helpText(
          s.runtime.customCommands,
          `Keys: ${formatKeybindingsHint(resolveKeybindings(s.keybindings))} · Esc steer · Ctrl+C cancel`,
          s.runtime.extensionCommands.map((c) => ({
            name: c.name,
            description: c.description,
            ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
          })),
        ).split("\n");
        s.openPlainOverlay("/help", [...keyLines, "", ...commandLines]);
        return;
      }
      case "hotkeys.show": {
        const resolved = resolveKeybindings(s.keybindings);
        const lines = Object.entries(resolved)
          .filter(([, keys]) => keys.length > 0)
          .map(([action, keys]) => `${action.padEnd(20)} ${keys.join(", ")}`);
        lines.push("", "Pi-style extras: Alt+Enter queue follow-up · Alt+Up recall queue · !! silent shell · Ctrl+G external editor");
        s.openPlainOverlay("/hotkeys", lines);
        return;
      }
      case "connect": {
        s.openConnectMenu();
        return;
      }
      case "unknown":
      default:
        s.transcript.addNotice("error", result.message);
        s.render();
        return;
    }
}
