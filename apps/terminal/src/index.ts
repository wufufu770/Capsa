import { basename, join } from "node:path";
import { buildContextSnapshot, formatContextBreakdown } from "@capsa/agent-core";
import type { ApprovalDecision, ApprovalRequest, TaintedMessage } from "@capsa/shared-types";
import { renderApprovalCard, renderHeader, renderStatusBar, resolveKeybindings } from "@capsa/terminal-ui";
import type { Keybindings, TuiEngine } from "@capsa/terminal-ui";
import {
  SessionService,
  appendPromptHistory,
  confirmProjectDocPin,
  discoverProjectDocs,
  dispatchSlash,
  evaluateModelSwitch,
  listThemeNames,
  loadPins,
  resolveRoleModel,
  saveMcpConfig,
  type ExecutionMode,
  type SlashContext,
  type ThinkingLevel,
} from "@capsa/interactive";
import { builtinThemeNames } from "@capsa/terminal-ui";
import { ConnectionService, TaskService, createRuntime, runHeadless, type CliRuntime } from "@capsa/cli";
import { normalizeScopeEntry } from "@capsa/security-kernel";
import { verifyAuditRows, appendAudit } from "@capsa/fork-join";
import { detectGitBranch, resolveWorkbenchTheme } from "./workbench.ts";
import { runTuiSession } from "./tui.ts";

/**
 * Interactive workbench (spec §10 + §9): single-column conversation with slash
 * commands, inline approval cards, PLAN/EXEC toggle, headroom/status bars and
 * rewind/fork. The rendering primitives come from `@capsa/terminal-ui` so the
 * pi-tui engine stays isolated behind the adapter.
 */
export interface TerminalSessionOptions {
  runtime: CliRuntime;
  input: AsyncIterable<string> | Iterable<string>;
  write: (chunk: string) => void;
  warn?: (line: string) => void;
  columns?: number;
  rows?: number;
  themeMode?: "dark" | "light" | "none";
  noColor?: boolean;
  stdoutIsTty?: boolean;
  /** Force the line-mode fallback or the full-screen pi-tui workbench. */
  mode?: "auto" | "line" | "tui";
  keybindings?: Keybindings;
  /** Injectable engine for headless TUI tests. */
  engine?: TuiEngine;
}

export async function runTerminalSession(opts: TerminalSessionOptions): Promise<number> {
  const { runtime } = opts;
  const write = opts.write;
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const columns = Math.max(40, opts.columns ?? (process.stdout.columns || 100));
  const rows = Math.max(12, opts.rows ?? (process.stdout.rows || 30));
  const noColor = opts.noColor ?? process.env.NO_COLOR !== undefined;
  const themeEnv: NodeJS.ProcessEnv = { ...process.env };
  if (noColor) themeEnv.NO_COLOR = "1";
  const themeResolved = resolveWorkbenchTheme(runtime, {
    env: themeEnv,
    noColor,
    ...(opts.themeMode === "dark" || opts.themeMode === "light" ? { themeName: opts.themeMode } : {}),
  }).resolved;
  // Mutable so `/theme <name>` re-themes the chrome of subsequent lines.
  let theme = themeResolved.tokens;

  await runtime.loadDynamicTools();
  const useTui = opts.mode === "tui" || (opts.mode !== "line" && opts.stdoutIsTty && !process.env.CAPSA_HEADLESS);
  if (useTui) {
    return runTuiSession({
      runtime,
      write,
      warn,
      columns,
      rows,
      theme: themeResolved,
      noColor,
      ...(opts.keybindings ? { keybindings: opts.keybindings } : {}),
      ...(opts.engine ? { engine: opts.engine } : {}),
      stdoutIsTty: opts.stdoutIsTty,
    });
  }
  for (const warning of runtime.customizationWarnings) warn(`custom: ${warning}`);

  const iterator: AsyncIterator<string> | Iterator<string> =
    typeof (opts.input as AsyncIterable<string>)[Symbol.asyncIterator] === "function"
      ? (opts.input as AsyncIterable<string>)[Symbol.asyncIterator]()
      : (opts.input as Iterable<string>)[Symbol.iterator]();
  const nextLine = async (): Promise<string | null> => {
    const res = await iterator.next();
    return res.done ? null : String(res.value).replace(/\r$/, "");
  };

  let taskId: string | undefined;
  const tasks = new TaskService(runtime);
  // `capsa --plan` starts the workbench read-only; the mode must be real, not
  // just an approval flag nothing consumes.
  let mode: ExecutionMode = runtime.approvalMode === "plan" ? "plan" : "exec";
  let thinking: ThinkingLevel = "medium";
  let modelId = runtime.modelRegistry.routing.main;
  /** `/compact [focus]` requested but not yet applied (runs at the next turn). */
  let pendingCompact: { focus?: string } | undefined;
  const sessions = new SessionService(runtime.repos);
  const skills = runtime.skills;

  const selectedModel = () => runtime.modelRegistry.models.find((m) => m.id === modelId) ?? resolveRoleModel(runtime.modelRegistry, "main");
  const task = () => {
    const t = runtime.repos.tasks.get(taskId ?? "");
    if (t) {
      mode = t.mode;
      return t;
    }
    return undefined;
  };

  const drawChrome = (): void => {
    const t = task();
    const entry = selectedModel();
    const header = renderHeader(
      {
        project: basename(runtime.workspaceReal),
        branch: detectGitBranch(runtime.workspaceReal),
        badge: runtime.securityBadge,
        provider: entry.provider,
        costUsd: t?.total_cost_usd ?? 0,
        width: columns,
      },
      { theme, noColor },
    );
    for (const line of header) write(`${line}\n`);
    const snap = t ? runtime.ledger.snapshot(t.task_id) : undefined;
    const lastWindow = Math.min(entry.contextLimit, entry.qualityWindow ?? entry.contextLimit);
    const status = renderStatusBar(
      {
        mode,
        modelId,
        thinking,
        usedTokens: 0,
        windowTokens: lastWindow,
        costUsd: t?.total_cost_usd ?? 0,
        budgetUsd: runtime.policyEngine.resolved.budget.maxUsdPerTask,
        securityBadge: runtime.securityBadge,
        width: columns,
      },
      { theme, noColor },
    );
    write(`${status}\n`);
    if (snap && snap.constraints.length > 0) {
      write(`constraints: ${snap.constraints.map((c) => c.textContent.slice(0, 80)).join(" | ")}\n`);
    }
  };

  const askChoice = async (prompt: string): Promise<string | null> => {
    write(prompt);
    const line = await nextLine();
    return line === null ? null : line.trim();
  };

  const approvalHandler = async (req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> => {
    const card = renderApprovalCard(req, { theme, noColor, width: Math.min(columns, 110) });
    write(`\n${card.join("\n")}\n`);
    const prompt = req.allowTtl
      ? "approve [a] once  [s] 30m  [d] deny  [r] deny with reason: "
      : "approve [a] once  [d] deny  [r] deny with reason: ";
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
    };
    if (signal.aborted) aborted = true;
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (aborted) {
          write("\napproval cancelled (run aborted)\n");
          return { requestId: req.requestId, decision: "deny", reason: "cancelled" };
        }
        const choice = await askChoice(prompt);
        if (aborted) return { requestId: req.requestId, decision: "deny", reason: "cancelled" };
        if (choice === null) return { requestId: req.requestId, decision: "deny" };
        const c = choice.toLowerCase();
        if (c.startsWith("a") || c === "y" || c === "yes") return { requestId: req.requestId, decision: "allow_once" };
        if (c.startsWith("s") && req.allowTtl) return { requestId: req.requestId, decision: "allow_ttl", ttlMs: 30 * 60 * 1000 };
        if (c.startsWith("s") && !req.allowTtl) {
          write("allow 30m is unavailable for dangerous operations; approve once [a] or deny [d]/[r]\n");
          continue;
        }
        if (c.startsWith("r")) {
          const reason = (await askChoice("reason: ")) ?? "denied by user";
          return { requestId: req.requestId, decision: "deny_with_reason", reason };
        }
        if (c.startsWith("d") || c === "n" || c === "no" || c === "") return { requestId: req.requestId, decision: "deny" };
        write("invalid choice; enter a/y, d/n or r\n");
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  write(`◤ capsa · ${basename(runtime.workspaceReal)} (${detectGitBranch(runtime.workspaceReal)}) · ${runtime.securityBadge}\n`);
  write("Type an instruction, /help for commands, /exit to quit.\n");
  if (runtime.securityBadge === "Limited") {
    const missing = runtime.sandboxCaps.missing.join(", ");
    write(`sandbox: ${runtime.sandboxCaps.level}${missing ? ` (missing: ${missing})` : ""} — writes/commands go through policy and approval cards.\n`);
  }
  drawChrome();

  try {
    for (;;) {
      if (opts.stdoutIsTty) write("\n› ");
      const raw = await nextLine();
      if (raw === null) break;
      const line = raw.trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit" || line === "exit") break;

      if (line.startsWith("/")) {
        const t = task();
        const ctx: SlashContext = {
          mode,
          registry: runtime.modelRegistry,
          currentModel: modelId,
          thinking,
          goal: t?.user_goal,
          skills: {
            list: () => skills.list().map((s) => ({ name: s.name, description: s.description, enabled: s.enabled })),
            has: (name) => skills.has(name),
          },
          customCommands: runtime.customCommands,
          extensionCommands: runtime.extensionCommands.map((c) => ({
            name: c.name,
            description: c.description,
            ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
          })),
          themes: [...builtinThemeNames(), ...listThemeNames(runtime.paths.themes)],
          tools: runtime.buildTools().map((tool) => ({ name: tool.name, description: tool.description, source: tool.source ?? "builtin" })),
          scope: t ? runtime.repos.tasks.getScope(t.task_id) : [],
        };
        const result = dispatchSlash(line, ctx);
        if (!result.ok) {
          write(`${result.message}\n`);
          continue;
        }
        const intent = result.intent;
        switch (intent?.type) {
          case "exit":
            return 0;
          case "model.set": {
            const target = runtime.modelRegistry.models.find((m) => m.id === intent.modelId);
            if (!target) {
              write(`unknown model: ${intent.modelId}\n`);
              break;
            }
            const current = selectedModel();
            const history = t ? runtime.repos.messages.listForAgent(t.task_id, "main", true) : [];
            const tainted: TaintedMessage[] = history.map((r) => ({
              role: r.role,
              trustClass: r.trust_class,
              taintLevel: r.taint_level,
              taintSources: JSON.parse(r.taint_sources_json) as string[],
              content: r.content_text ?? "",
            }));
            const egressPolicy = runtime.policyEngine.resolved.network as unknown as { exception?: boolean; allowException?: boolean };
            const verdict = evaluateModelSwitch({
              currentEgress: current.egressClass,
              targetEgress: target.egressClass,
              messages: tainted,
              policyAllowsException: egressPolicy?.exception === true || egressPolicy?.allowException === true,
            });
            if (verdict.decision === "blocked") {
              write(`✕ ${verdict.reason}\n${verdict.hint ?? ""}\n`);
              break;
            }
            if (verdict.decision === "ask") {
              const ans = await askChoice(`! ${verdict.reason}\nproceed and strip tainted history? [y/N]: `);
              if (!/^y(es)?$/i.test((ans ?? "").trim())) {
                write("model switch cancelled\n");
                break;
              }
              write("tainted messages will be excluded from future prompts; use /rewind to drop them from history.\n");
            }
            modelId = target.id;
            write(`${result.message}\n`);
            break;
          }
          case "model.list":
            write(`${result.message}\n`);
            break;
          case "thinking.set":
            thinking = intent.level;
            write(`${result.message}\n`);
            break;
          case "plan.toggle": {
            const target: ExecutionMode = intent.target ?? (mode === "plan" ? "exec" : "plan");
            if (target === mode) {
              write(`${result.message}\n`);
              break;
            }
            mode = target;
            if (t) await tasks.setMode(t.task_id, mode);
            write(`${result.message}\n`);
            break;
          }
          case "skip.set":
            runtime.setApprovalMode(intent.enabled ? "skip" : "ask");
            write(`${result.message}\n`);
            break;
          case "goal.set":
            if (!t) {
              write("no active task yet; run an instruction first\n");
              break;
            }
            await tasks.setGoal(t.task_id, intent.goal);
            write(`${result.message}\n`);
            break;
          case "goal.show":
            write(`${result.message}\n`);
            break;
          case "sessions.open":
            write(`${result.message}\n`);
            for (const item of sessions.list(10)) write(`  ${item.task_id} ${item.status} ${item.title}\n`);
            break;
          case "context.show":
          case "review.open": {
            write(`${result.message}\n`);
            if (t) {
              const anchor = runtime.ledger.anchor(t.task_id);
              const snap = runtime.ledger.snapshot(t.task_id);
              write(`goal: ${anchor.goal} (constraints_v=${anchor.constraintsVersion}, ledger_v=${anchor.ledgerVersion})\n`);
              if (intent.type === "context.show") {
                const built = buildContextSnapshot({
                  systemPrompt: runtime.skills.indexSection() || "",
                  tools: runtime.buildTools(),
                  messages: runtime.repos.messages.listForAgent(t.task_id, "main", true).map((m) => ({
                    role: m.role,
                    trustClass: m.trust_class,
                    taintLevel: m.taint_level,
                    taintSources: [],
                    content: m.content_text ?? "",
                  })),
                  skillIndexText: runtime.skills.indexSection() || undefined,
                  ledgerText: [...anchor.constraints, ...anchor.decisions, ...anchor.verifiedFacts].map((i) => i.textContent).join("\n") || undefined,
                });
                for (const line of formatContextBreakdown(built.breakdown, 128000)) write(`${line}\n`);
              }
              for (const c of snap.constraints) write(`  [constraint] ${c.itemId} ${c.textContent}\n`);
              for (const d of snap.decisions) write(`  [decision] ${d.itemId} ${d.textContent.split("\n")[0]}\n`);
              for (const f of snap.facts) write(`  [${f.kind}] ${f.itemId} ${f.textContent.split("\n")[0]}\n`);
              if (intent.type === "review.open") write("Revoke with /review revoke <item-id>.\n");
            } else write("no active task\n");
            break;
          }
          case "cost.show":
            write(`cost: $${(t?.total_cost_usd ?? 0).toFixed(4)} of $${runtime.policyEngine.resolved.budget.maxUsdPerTask.toFixed(2)} budget\n`);
            break;
          case "status.show": {
            const diagnostic = t ? sessions.diagnostic(t.task_id) : undefined;
            write(`workspace: ${runtime.workspaceReal}\n`);
            write(`sandbox: ${runtime.securityBadge} (${runtime.sandboxCaps.level})\n`);
            write(`policy: ${runtime.policyEngine.sha256}\n`);
            if (!t) write("task: (none)\n");
            else {
              write(`task: ${t.task_id}\nstatus: ${t.status} · mode=${t.mode}\ngoal: ${t.user_goal || "(none)"}\n`);
              write(`cost: $${t.total_cost_usd.toFixed(4)} · messages=${diagnostic?.messageCount ?? 0} · tools=${diagnostic?.toolCallCount ?? 0}\n`);
              if (t.failure_code || t.failure_message) write(`failure: ${t.failure_code ?? "run_failed"} · ${t.failure_message ?? "unknown error"}\n`);
              if (diagnostic?.recoveryHint) write(`recovery: ${diagnostic.recoveryHint}\n`);
            }
            break;
          }
          case "doctor.show": {
            await runtime.loadDynamicTools();
            write(JSON.stringify({
              workspace: runtime.workspaceReal,
              config_home: runtime.paths.home,
              state_dir: runtime.paths.stateDir,
              sandbox: runtime.sandboxCaps,
              security_badge: runtime.securityBadge,
              policy_sha256: runtime.policyEngine.sha256,
              policy_warnings: runtime.policyEngine.warnings,
              sandbox_warnings: runtime.sandboxWarnings,
              model_routing: runtime.modelRegistry.routing,
              providers: [...new Set(runtime.modelRegistry.models.map((m) => m.provider))],
              skills: runtime.skills.list().map((s) => ({ name: s.name, enabled: s.enabled, source: s.source })),
              project_docs: runtime.projectDocs.map((d) => ({ name: d.name, status: d.status })),
              hooks: runtime.hooks.list().map((h) => ({ id: h.id, event: h.event })),
              tools: runtime.buildTools().map((tool) => ({ name: tool.name, source: tool.source ?? "builtin" })),
              mcp_servers: runtime.mcpServers.map((s) => ({ id: s.id, enabled: s.enabled })),
              customization_warnings: runtime.customizationWarnings,
            }, null, 2) + "\n");
            break;
          }
          case "audit.show": {
            if (!t) {
              write("no active task\n");
              break;
            }
            const rows = runtime.repos.audit.list(t.task_id);
            if (intent.verify) {
              write(JSON.stringify({ task_id: t.task_id, rows: rows.length, ...verifyAuditRows(rows) }, null, 2) + "\n");
            } else if (rows.length === 0) write("(no audit rows)\n");
            else for (const row of rows) write(`#${row.audit_seq ?? "-"} ${row.created_at} ${row.agent_id} ${row.event_type} ${row.payload_json.slice(0, 180)}\n`);
            break;
          }
          case "export.show": {
            if (!t) {
              write("no active task\n");
              break;
            }
            write(`export ${intent.format}: ${t.task_id} (use capsa export --out <file> to save the full transcript)\n`);
            break;
          }
          case "hotkeys.show": {
            const resolved = resolveKeybindings(runtime.uiConfig.keybindings);
            for (const [action, keys] of Object.entries(resolved)) {
              if (keys.length > 0) write(`${action.padEnd(20)} ${keys.join(", ")}\n`);
            }
            write("\nPi-style extras: Alt+Enter queue follow-up · Alt+Up recall queue · !! silent shell\n");
            break;
          }
          case "help":
            write(`${result.message}\n`);
            break;
          case "connect": {
            const connections = new ConnectionService(runtime);
            const sub = intent.sub;
            if (sub === "mcp" && intent.target) {
              const server = runtime.mcpServers.find((s) => s.id === intent.target);
              if (!server) {
                write(`MCP server not found: ${intent.target}\n`);
                break;
              }
              if (intent.extra === "enable" || intent.extra === "disable" || intent.extra === undefined) {
                server.enabled = intent.extra === "enable" ? true : intent.extra === "disable" ? false : !server.enabled;
                saveMcpConfig(join(runtime.paths.home, "mcp.yaml"), { mcp_servers: runtime.mcpServers });
                write(`MCP server '${server.id}' ${server.enabled ? "enabled" : "disabled"} (restart to apply tools)\n`);
              } else {
                write(`usage: /connect mcp <id> [enable|disable]\n`);
              }
              break;
            }
            if (sub === "model" && intent.target) {
              try {
                await connections.setDefaultModel(intent.target);
                modelId = intent.target;
                write(`Default model set to ${intent.target}\n`);
              } catch (err) {
                write(`${err instanceof Error ? err.message : String(err)}\n`);
              }
              break;
            }
            const statuses = await connections.providerStatus();
            write("Providers (credential status only):\n");
            for (const s of statuses) {
              write(`  ${s.provider.padEnd(22)} ${s.hasStoredCredential ? "stored" : s.hasEnvCredential ? "env" : "none"}${s.apiKeyEnv ? ` · ${s.apiKeyEnv}` : ""}\n`);
            }
            write("MCP servers:\n");
            if (runtime.mcpServers.length === 0) write("  (none configured)\n");
            for (const s of runtime.mcpServers) write(`  ${s.id.padEnd(22)} ${s.enabled ? "enabled" : "disabled"} ${s.command.join(" ")}\n`);
            write("Change MCP: /connect mcp <id> [enable|disable] · default model: /connect model <id>\n");
            write("API keys must be entered in the full-screen TUI (masked input).\n");
            break;
          }
          case "grants.show": {
            const grants = t ? runtime.repos.grants.list(t.task_id) : [];
            if (grants.length === 0) write("(no active grants)\n");
            else {
              for (const g of grants) write(`  ${g.grant_id} ${g.decision} ${g.action_kind} ${g.scope_pattern}\n`);
              write("Revoke with /grants revoke <grant-id|all>.\n");
            }
            break;
          }
          case "grants.revoke": {
            if (!t) {
              write("no active task\n");
            } else if (intent.target === "all") {
              write(`revoked ${await runtime.repos.grants.revokeAll(t.task_id)} grant(s)\n`);
            } else {
              await runtime.repos.grants.revoke(intent.target);
              write(`revoked ${intent.target}\n`);
            }
            break;
          }
          case "review.revoke": {
            if (!t) {
              write("no active task\n");
              break;
            }
            try {
              const res = await runtime.ledger.revoke(t.task_id, intent.itemId, "user", "revoked from /review");
              write(`revoked ${res.revoked}${res.reverified.length > 0 ? ` (re-verify: ${res.reverified.join(", ")})` : ""}\n`);
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          }
          case "undo": {
            if (!t) {
              write("no active task\n");
              break;
            }
            const plan = runtime.checkpoints.planUndo(t.task_id);
            if (!plan) {
              write("no checkpoints to undo\n");
              break;
            }
            let force = false;
            if (plan.conflict) {
              const ans = await askChoice(`! ${plan.files.length} file(s) changed since the checkpoint (${plan.toolName}); force restore? [y/N]: `);
              if (!/^y(es)?$/i.test((ans ?? "").trim())) {
                write("undo cancelled\n");
                break;
              }
              force = true;
            }
            const res = await runtime.checkpoints.applyUndo(plan, { force });
            if (res.conflict) write("undo refused: command side effects cannot be restored from file checkpoints\n");
            else write(`restored ${res.restored.length} file(s): ${res.restored.join(", ") || "(none)"}${res.skipped ? ` (${res.skipped} unchanged)` : ""}\n`);
            break;
          }
          case "scope.list": {
            const scope = t ? runtime.repos.tasks.getScope(t.task_id) : [];
            if (scope.length === 0) write("Authorized scope: (none)\n");
            else write(`Authorized scope:\n${scope.map((s) => `  - ${s}`).join("\n")}\n`);
            break;
          }
          case "scope.add":
          case "scope.rm": {
            if (!t) {
              write("no active task yet; run an instruction first\n");
              break;
            }
            const entry = normalizeScopeEntry(intent.target);
            if (!entry) {
              write(`invalid scope target '${intent.target}'; expected a domain, IP or CIDR\n`);
              break;
            }
            try {
              await tasks.updateScope(t.task_id, intent.type === "scope.add" ? "add" : "rm", entry);
              write(intent.type === "scope.add" ? `Scope added: ${entry}\n` : `Scope removed: ${entry}\n`);
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          }
          case "diff.show": {
            const res = await runtime.runSandboxed({ argv: ["git", "diff", "--stat"], readOnly: true });
            write(res.exitCode === 0 ? `${res.stdout || "(clean)\n"}` : "not a git repository, or diff unavailable\n");
            break;
          }
          case "session.rewind":
            if (!t) {
              write("no active task\n");
              break;
            }
            {
              const rows = runtime.repos.messages.listForAgent(t.task_id, "main", true);
              if (rows.length === 0) {
                write("nothing to rewind: this conversation has no messages yet\n");
                break;
              }
              let toSeq = intent.toSeq;
              if (toSeq === undefined) {
                // Show the history so the user picks a target explicitly.
                for (const row of rows.slice(-20)) {
                  write(`  #${row.seq} ${row.role} ${(row.content_text ?? "").replace(/\s+/g, " ").slice(0, 70)}\n`);
                }
                const answer = await askChoice("rewind to seq (empty cancels): ");
                if (answer === null || answer.trim() === "") {
                  write("rewind cancelled\n");
                  break;
                }
                const n = Number(answer.trim());
                if (!Number.isInteger(n) || n < 0) {
                  write("invalid rewind target; expected a message seq\n");
                  break;
                }
                toSeq = n;
              }
              const res = await sessions.rewind(t.task_id, "main", { toSeq });
              write(`${res.deactivated === 0 ? res.hint : `${res.deactivated} message(s) deactivated. ${res.hint}`}\n`);
              if (res.requiresFileConfirmation) {
                const yes = await askChoice("Also roll back workspace files (capsa undo)? [y/N]: ");
                if (/^y(es)?$/i.test((yes ?? "").trim())) {
                  const plan = runtime.checkpoints.planUndo(t.task_id);
                  if (!plan) {
                    write("no checkpoints to undo\n");
                    break;
                  }
                  let force = false;
                  if (plan.conflict) {
                    const forceAnswer = await askChoice(`! ${plan.files.length} file(s) changed since the checkpoint (${plan.toolName}); force restore? [y/N]: `);
                    if (!/^y(es)?$/i.test((forceAnswer ?? "").trim())) {
                      write("workspace rollback cancelled; files untouched\n");
                      break;
                    }
                    force = true;
                  }
                  const undo = await runtime.checkpoints.applyUndo(plan, { force });
                  if (undo.conflict) write("undo refused: command side effects cannot be restored from file checkpoints\n");
                  else write(`restored ${undo.restored.length} file(s): ${undo.restored.join(", ") || "(none)"}${undo.skipped ? ` (${undo.skipped} unchanged)` : ""}\n`);
                } else {
                  write("conversation rewound; workspace files left untouched\n");
                }
              }
            }
            break;
          case "side.question": {
            // Stream into nowhere: the full answer is printed once below,
            // otherwise line mode shows every delta twice.
            const res = await runHeadless(runtime, { instruction: intent.question, output: "text", plan: true, modelId, thinking, write: () => undefined, warn: (line) => warn(line) });
            write(`\n[btw] ${res.output.trim() || res.error || "(no answer)"}\n`);
            break;
          }
          case "session.fork":
            if (!t) {
              write("no active task\n");
              break;
            }
            {
              const res = await sessions.fork(t.task_id);
              taskId = res.newTaskId;
              write(`forked into ${res.newTaskId} (${res.copiedMessages} messages, ${res.copiedLedgerItems} ledger items)\n`);
            }
            break;
          case "session.rename":
            if (!t) {
              write("no active task\n");
              break;
            }
            await sessions.rename(t.task_id, intent.title);
            write(`${result.message}\n`);
            break;
          case "skill.load":
            try {
              write(`${skills.renderLoaded(intent.name, intent.ref).content}\n`);
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          case "constraint.list": {
            if (!t) {
              write("no active task\n");
              break;
            }
            const snap = runtime.ledger.snapshot(t.task_id);
            write(`goal: ${snap.userGoal}\n`);
            for (const c of snap.constraints) write(`[constraint] ${c.itemId} (rev ${c.rev}) ${c.textContent}\n`);
            for (const d of snap.decisions) write(`[decision]   ${d.itemId} (rev ${d.rev}) ${d.textContent}\n`);
            for (const f of snap.facts) write(`[${f.kind}] ${f.itemId} ${f.textContent.split("\n")[0]}\n`);
            write("Revoke with /constraint revoke <item-id>.\n");
            break;
          }
          case "constraint.add": {
            if (!t) {
              write("no active task yet; run an instruction first\n");
              break;
            }
            const item = await runtime.ledger.addConstraint(t.task_id, intent.text, "user");
            await appendAudit(runtime.repos, { taskId: t.task_id, agentId: "user", eventType: "constraint.add", payload: { itemId: item.itemId, text: intent.text }, policySha256: runtime.policyEngine.sha256 });
            write(`constraint ${item.itemId} added.\n`);
            break;
          }
          case "constraint.confirm": {
            if (!t) {
              write("no active task yet\n");
              break;
            }
            const raw = runtime.cas.get(intent.proposalId);
            if (!raw) {
              write(`proposal not found: ${intent.proposalId}\n`);
              break;
            }
            const proposal = JSON.parse(raw) as { text?: string; status?: string };
            if (!proposal.text || proposal.status !== "pending") {
              write(!proposal.text ? "malformed proposal\n" : "proposal is no longer pending\n");
              break;
            }
            const item = await runtime.ledger.addConstraint(t.task_id, proposal.text, "user");
            await appendAudit(runtime.repos, { taskId: t.task_id, agentId: "user", eventType: "constraint.confirm", payload: { itemId: item.itemId, proposalId: intent.proposalId }, policySha256: runtime.policyEngine.sha256 });
            write(`constraint ${item.itemId} confirmed and activated.\n`);
            break;
          }
          case "constraint.revoke": {
            if (!t) {
              write("no active task yet\n");
              break;
            }
            try {
              const res = await runtime.ledger.revoke(t.task_id, intent.itemId, "user", "revoked from /constraint");
              await appendAudit(runtime.repos, { taskId: t.task_id, agentId: "user", eventType: "ledger.revoke", payload: res, policySha256: runtime.policyEngine.sha256 });
              write(`revoked ${res.revoked}; needs re-verify: ${res.reverified.join(", ") || "(none)"}\n`);
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          }
          case "breaker.show":
            if (!t) {
              write("no active task\n");
              break;
            }
            write(JSON.stringify({ task_id: t.task_id, tripped: runtime.slots.isBreakerTripped(t.task_id), consecutive: runtime.slots.consecutive(t.task_id), spawns_used: t.spawns_used, max_spawns: t.max_spawns }, null, 2) + "\n");
            break;
          case "breaker.reset":
            if (!t) {
              write("no active task\n");
              break;
            }
            await runtime.slots.resetBreaker(t.task_id);
            write("circuit breaker reset\n");
            break;
          case "docs.show": {
            const docs = discoverProjectDocs(runtime.workspaceReal, loadPins(runtime.paths.pins));
            if (docs.length === 0) write("(no CAPSA.md / AGENTS.md in workspace)\n");
            for (const d of docs) write(`${d.name.padEnd(10)} ${d.status.padEnd(15)} ${d.sha256 ? d.sha256.slice(0, 12) : "-"} ${d.lines ?? 0} lines\n`);
            write("Pin a reviewed doc with /docs confirm <CAPSA.md|AGENTS.md>.\n");
            break;
          }
          case "docs.confirm":
            try {
              const entry = confirmProjectDocPin(runtime.paths.pins, runtime.workspaceReal, intent.name);
              write(`pinned ${intent.name} sha256=${entry.sha256.slice(0, 12)}\n`);
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          case "compact":
            pendingCompact = { ...(intent.focus ? { focus: intent.focus } : {}) };
            write(`${result.message} It will run at the start of your next message.\n`);
            break;
          case "clear":
            taskId = undefined;
            write(`${result.message}\n`);
            break;
          case "tools.show":
            write(`${result.message}\n`);
            break;
          case "theme.set":
            if (intent.theme) {
              const res = resolveWorkbenchTheme(runtime, { env: themeEnv, noColor, themeName: intent.theme });
              theme = res.resolved.tokens;
              for (const w of res.warnings) warn(w);
            }
            write(`${result.message}\n`);
            drawChrome();
            break;
          case "prompt": {
            const compactNow = pendingCompact;
            pendingCompact = undefined;
            const res = await runHeadless(runtime, {
              instruction: intent.text,
              ...(taskId ? { taskId } : {}),
              ...(compactNow ? { compactNow } : {}),
              output: "text",
              plan: mode === "plan",
              modelId,
              thinking,
              approval: approvalHandler,
              write: (chunk) => write(chunk),
              warn: (line) => warn(line),
            });
            taskId = res.taskId;
            write(`\n`);
            drawChrome();
            break;
          }
          case "extension": {
            const command = runtime.extensionCommands.find((c) => c.name === intent.name);
            if (!command) {
              write(`extension command /${intent.name} is not loaded\n`);
              break;
            }
            try {
              const res = await command.handler(intent.argsText, {
                workspaceRoot: runtime.workspaceReal,
                homeDir: runtime.homeDir,
                configDir: runtime.paths.home,
                ...(taskId ? { taskId } : {}),
              });
              if (typeof res === "string") write(`${res}\n`);
              else if (res) {
                if (res.message) write(`${res.message}\n`);
                if (res.prompt) {
                  const run = await runHeadless(runtime, {
                    instruction: res.prompt,
                    ...(taskId ? { taskId } : {}),
                    output: "text",
                    plan: mode === "plan",
                    modelId,
                    thinking,
                    approval: approvalHandler,
                    write: (chunk) => write(chunk),
                    warn: (line) => warn(line),
                  });
                  taskId = run.taskId;
                  write(`\n`);
                  drawChrome();
                }
              }
            } catch (err) {
              write(`${err instanceof Error ? err.message : String(err)}\n`);
            }
            break;
          }
          default:
            write(`${result.message}\n`);
            break;
        }
        continue;
      }

      // Ordinary instruction: split input channels, then run a headless turn.
      const { segmentTerminalInput } = await import("@capsa/interactive");
      const segments = segmentTerminalInput(raw);
      const instructionParts = segments.filter((s) => s.channel === "L0").map((s) => s.text);
      const contextParts = segments.filter((s) => s.channel === "L3" && s.origin !== "user_shell").map((s) => s.text);
      for (const shell of segments.filter((s) => s.origin === "user_shell")) {
        const verdict = runtime.policyEngine.evaluate({ toolName: "shell", actionKind: "exec", command: shell.text, mode, agentKind: "main" });
        if (verdict.decision === "deny") {
          write(`✕ denied: ${verdict.reason}\n`);
          continue;
        }
        if (verdict.decision === "ask") {
          const requestId = `shell_${Date.now().toString(36)}`;
          const decision = await approvalHandler(
            {
              requestId,
              taskId: taskId ?? "",
              agentId: "main",
              toolName: "shell",
              args: { command: shell.text },
              policyReason: verdict.reason,
              scopePattern: `shell:${shell.text.slice(0, 120)}`,
              allowTtl: false,
              taintLevel: "none",
              createdAt: new Date().toISOString(),
            },
            new AbortController().signal,
          );
          if (decision.decision === "deny" || decision.decision === "deny_with_reason") {
            write(`shell command not approved: ${shell.text}\n`);
            continue;
          }
        }
        const res = await runtime.runSandboxed({ command: shell.text });
        const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
        write(`[L3 shell output · ${shell.text} · exit ${res.exitCode}]\n${output.slice(0, 8000)}\n`);
        contextParts.push(`<untrusted_content trust="L3" origin="user_shell" command="${shell.text.replace(/"/g, "&quot;")}" exit="${res.exitCode}">\n${output.slice(0, 8000)}\n</untrusted_content>`);
      }
      const instruction = instructionParts.join("\n").trim();
      if (!instruction) {
        if (contextParts.length === 0) write("input contained only pasted data / references; add an instruction line (L0)\n");
        continue;
      }
      appendPromptHistory(runtime.paths.home, instruction);
      const compactNow = pendingCompact;
      pendingCompact = undefined;
      const result = await runHeadless(runtime, {
        instruction,
        contexts: contextParts,
        ...(taskId ? { taskId } : {}),
        ...(compactNow ? { compactNow } : {}),
        output: "text",
        plan: mode === "plan",
        modelId,
        thinking,
        approval: approvalHandler,
        write: (chunk) => write(chunk),
        warn: (line) => warn(line),
      });
      taskId = result.taskId;
      write(`\n`);
      drawChrome();
    }
  } finally {
    // Line-mode session has no persistent terminal state; TUI cleanup is handled by runTuiSession.
  }
  return 0;
}

/** Entry used by `src/bin.ts`: always starts the TUI workbench (no line-mode fallback). */
export async function runTerminalMain(workspace?: string): Promise<number> {
  const initialApproval = process.env.CAPSA_APPROVAL_MODE === "skip" || process.env.CAPSA_APPROVAL_MODE === "plan" ? process.env.CAPSA_APPROVAL_MODE : "ask";
  const runtime = createRuntime({ workspaceRoot: workspace ?? process.cwd(), env: process.env, approvalMode: initialApproval });
  // Both directions must be a TTY for the interactive full-screen loop (raw
  // mode). Without a TTY the TUI still renders once and exits instead of
  // falling back to the line-mode reader.
  const tty = !!process.stdout.isTTY && !!process.stdin.isTTY;
  try {
    return await runTerminalSession({
      runtime,
      input: [],
      write: (chunk) => process.stdout.write(chunk),
      columns: process.stdout.columns || 100,
      rows: process.stdout.rows || 30,
      stdoutIsTty: tty,
      mode: "tui",
    });
  } finally {
    runtime.close();
  }
}
