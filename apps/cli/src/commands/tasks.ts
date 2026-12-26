import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recoveryAction } from "@capsa/gateway";
import { verifyAuditRows } from "@capsa/fork-join";
import { SessionService, resolveCustomCommandInput } from "@capsa/interactive";
import { normalizeScopeEntry } from "@capsa/security-kernel";
import { createRuntime, type CliRuntime } from "../runtime.ts";
import { runHeadless } from "../headless.ts";
import { TaskService } from "../services/task-service.ts";
import { flagBool, flagList, flagStr, parseArgs } from "../args.ts";
import {
  RESUME_SPEC,
  RUN_SPEC,
  normalizeOutput,
  numericFlag,
  parseThinking,
  resolveTask,
  withRuntime,
  workspaceFlag,
  type CliIO,
} from "./common.ts";

export async function cmdRun(argv: string[], io: CliIO, _out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, RUN_SPEC);
  let instruction = flagStr(parsed, "prompt") ?? parsed.positionals.join(" ").trim();
  if (!instruction) {
    err("run requires -p \"<instruction>\"");
    return 1;
  }
  const output = normalizeOutput(flagStr(parsed, "output"), flagBool(parsed, "json"));
  const thinking = parseThinking(parsed, err);
  if (thinking === null) return 1;
  const maxUsd = numericFlag(parsed, "max_usd", { min: 0 });
  const maxTurns = numericFlag(parsed, "max_turns", { min: 0, integer: true });
  const timeoutMs = numericFlag(parsed, "timeout", { min: 1 });
  const numericError = maxUsd.error ?? maxTurns.error ?? timeoutMs.error;
  if (numericError) {
    err(numericError);
    return 1;
  }
  const workspace = workspaceFlag(parsed) ?? io.cwd;
  const rt = createRuntime({ workspaceRoot: workspace, env: io.env });
  try {
    const custom = resolveCustomCommandInput(instruction, rt.customCommands);
    if (custom) instruction = custom.prompt;
    const onAsk = flagStr(parsed, "on_ask") === "fail" ? "fail" : "deny";
    const result = await runHeadless(rt, {
      instruction,
      contexts: flagList(parsed, "context"),
      output,
      plan: flagBool(parsed, "plan"),
      ...(flagStr(parsed, "task") ? { taskId: flagStr(parsed, "task")! } : {}),
      ...(flagStr(parsed, "model") ? { modelId: flagStr(parsed, "model")! } : {}),
      ...(thinking ? { thinking } : {}),
      ...(maxUsd.value !== undefined ? { maxUsd: maxUsd.value } : {}),
      ...(maxTurns.value !== undefined ? { maxTurns: maxTurns.value } : {}),
      ...(timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
      ...(flagStr(parsed, "title") ? { title: flagStr(parsed, "title")! } : {}),
      onAsk,
      write: (chunk) => io.stdout(chunk),
      warn: (line) => io.stderr(`${line}\n`),
    });
    return result.exitCode;
  } finally {
    rt.close();
  }
}

export async function cmdResume(argv: string[], io: CliIO, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, RESUME_SPEC);
  const workspace = workspaceFlag(parsed) ?? io.cwd;
  let taskId = flagStr(parsed, "task") ?? parsed.positionals[0];
  const prompt = flagStr(parsed, "prompt");
  if (!taskId && !prompt && parsed.positionals.length === 0) {
    err("resume requires a task_id");
    return 1;
  }
  const rt = createRuntime({ workspaceRoot: workspace, env: io.env });
  try {
    if (!taskId) {
      const latest = rt.repos.tasks.list(1)[0];
      if (!latest) {
        err("no tasks found");
        return 1;
      }
      taskId = latest.task_id;
    }
    const task = rt.repos.tasks.get(taskId);
    if (!task) {
      err(`task not found: ${taskId}`);
      return 1;
    }
    if (prompt) {
      const output = normalizeOutput(flagStr(parsed, "output"), flagBool(parsed, "json"));
      const onAsk = flagStr(parsed, "on_ask") === "fail" ? "fail" : "deny";
      const thinking = parseThinking(parsed, err);
      if (thinking === null) return 1;
      const maxUsd = numericFlag(parsed, "max_usd", { min: 0 });
      const maxTurns = numericFlag(parsed, "max_turns", { min: 0, integer: true });
      const timeoutMs = numericFlag(parsed, "timeout", { min: 1 });
      const numericError = maxUsd.error ?? maxTurns.error ?? timeoutMs.error;
      if (numericError) {
        err(numericError);
        return 1;
      }
      const custom = resolveCustomCommandInput(prompt, rt.customCommands);
      const result = await runHeadless(rt, {
        instruction: custom ? custom.prompt : prompt,
        contexts: flagList(parsed, "context"),
        taskId,
        output,
        plan: flagBool(parsed, "plan") ? true : undefined,
        ...(flagStr(parsed, "model") ? { modelId: flagStr(parsed, "model")! } : {}),
        ...(thinking ? { thinking } : {}),
        ...(maxUsd.value !== undefined ? { maxUsd: maxUsd.value } : {}),
        ...(maxTurns.value !== undefined ? { maxTurns: maxTurns.value } : {}),
        ...(timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
        onAsk,
        write: (chunk) => io.stdout(chunk),
        warn: (line) => io.stderr(`${line}\n`),
      });
      return result.exitCode;
    }
    // Print-only resume summary (no new turn).
    const sessions = new SessionService(rt.repos);
    const summary = sessions.resumeSummary(taskId);
    const pending = rt.repos.toolCalls.pendingForTask(taskId);
    out(
      JSON.stringify(
        {
          task,
          message_count: summary?.messageCount ?? 0,
          active_taint: summary?.activeTaint ?? "none",
          ledger: rt.ledger.snapshot(taskId),
          todos: rt.repos.todos.list(taskId),
          pending_tool_calls: pending.map((p: { call_id: string; tool_name: string; status: string; idempotency_class: import("@capsa/shared-types").IdempotencyClass }) => ({
            call_id: p.call_id,
            tool_name: p.tool_name,
            status: p.status,
            idempotency_class: p.idempotency_class,
            recovery_action: recoveryAction(p.idempotency_class),
          })),
          hint: pending.length > 0 ? "pending tool calls must be recovered before continuing" : undefined,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    rt.close();
  }
}

export async function cmdUndo(argv: string[], io: CliIO, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task", "workspace"], bool: ["yes", "force"], alias: { w: "workspace" } });
  const workspace = workspaceFlag(parsed) ?? io.cwd;
  const rt = createRuntime({ workspaceRoot: workspace, env: io.env });
  try {
    const taskId = flagStr(parsed, "task") ?? rt.repos.tasks.listByWorkspace(rt.workspaceReal, 1)[0]?.task_id;
    if (!taskId) {
      err("no task found for this workspace");
      return 1;
    }
    const plan = rt.checkpoints.planUndo(taskId);
    if (!plan) {
      out("no checkpoints to undo");
      return 0;
    }
    if (plan.conflict && !(flagBool(parsed, "yes") || flagBool(parsed, "force"))) {
      out(JSON.stringify({ conflict: true, checkpoint_id: plan.checkpointId, tool: plan.toolName, files: plan.files, hint: "conflicts detected; re-run with --yes to force restore" }, null, 2));
      return 2;
    }
    const res = await rt.checkpoints.applyUndo(plan, { force: flagBool(parsed, "yes") || flagBool(parsed, "force") });
    if (res.conflict) {
      out("undo refused: command side effects cannot be restored from file checkpoints");
      return 2;
    }
    out(`restored ${res.restored.length} file(s): ${res.restored.join(", ") || "(none)"}${res.skipped ? ` (${res.skipped} unchanged)` : ""}`);
    return 0;
  } finally {
    rt.close();
  }
}

export async function cmdStatus(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task", "workspace"], bool: ["json"], alias: { w: "workspace" } });
  const task = resolveTask(rt, parsed);
  const requested = flagStr(parsed, "task");
  if (requested && !task) {
    err(`task not found: ${requested}`);
    return 1;
  }
  const payload = {
    workspace: rt.workspaceReal,
    sandbox: rt.sandboxCaps,
    security_badge: rt.securityBadge,
    policy_sha256: rt.policyEngine.sha256,
    policy_warnings: rt.policyEngine.warnings,
    config_home: rt.paths.home,
    model_default: rt.modelRegistry.routing.main,
    task: task
      ? {
          task_id: task.task_id,
          title: task.title,
          status: task.status,
          mode: task.mode,
          goal: task.user_goal,
          cost_usd: task.total_cost_usd,
          constraints_version: task.constraints_version,
          ledger_version: task.ledger_version,
          spawns_used: task.spawns_used,
          max_spawns: task.max_spawns,
          breaker_tripped: task.breaker_tripped === 1,
          badge: task.security_badge,
        }
      : null,
    ledger: task ? rt.ledger.snapshot(task.task_id) : null,
    todos: task ? rt.repos.todos.list(task.task_id) : [],
  };
  void err;
  out(JSON.stringify(payload, null, 2));
  return 0;
}

export async function cmdSessions(argv: string[], io: CliIO, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["workspace", "limit"], bool: ["json"], alias: { w: "workspace" } });
  const limit = numericFlag(parsed, "limit");
  if (limit.error) {
    err(limit.error);
    return 1;
  }
  const ws = workspaceFlag(parsed);
  const rt = createRuntime({ workspaceRoot: ws ?? io.cwd, env: io.env });
  try {
    const svc = new SessionService(rt.repos);
    const query = parsed.positionals.join(" ").trim();
    const count = limit.value ?? 20;
    const tasks = query ? svc.search(query, rt.workspaceReal, count) : svc.list(count, rt.workspaceReal);
    if (flagBool(parsed, "json")) {
      out(JSON.stringify(tasks, null, 2));
    } else {
      if (tasks.length === 0) out("(no sessions)");
      for (const t of tasks) {
        out(`${t.task_id}  ${t.status.padEnd(10)} ${t.mode.padEnd(4)} $${t.total_cost_usd.toFixed(3)}  ${t.updated_at}  ${t.title || t.user_goal.slice(0, 60)}`);
      }
    }
    return 0;
  } finally {
    rt.close();
  }
}

export async function cmdGoal(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task", "workspace"], bool: [], alias: { w: "workspace" } });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id> or start a run first");
    return 1;
  }
  const sub = parsed.positionals[0] ?? "show";
  if (sub === "show") {
    out(task.user_goal || "(no goal)");
    return 0;
  }
  if (sub === "set") {
    const goal = parsed.positionals.slice(1).join(" ").trim();
    if (!goal) {
      err('usage: capsa goal set "<text>"');
      return 1;
    }
    const version = await new TaskService(rt).setGoal(task.task_id, goal);
    out(`goal updated (constraints_version=${version}); running branches will be hard_stale`);
    return 0;
  }
  err(`unknown goal subcommand '${sub}'`);
  return 1;
}

export async function cmdScope(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task", "workspace"], bool: [], alias: { w: "workspace" } });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id> or start a run first");
    return 1;
  }
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const scope = rt.repos.tasks.getScope(task.task_id);
    if (scope.length === 0) out("(no authorized scope)");
    for (const entry of scope) out(entry);
    return 0;
  }
  if (sub === "add" || sub === "rm") {
    const raw = parsed.positionals.slice(1).join(" ").trim();
    if (!raw) {
      err(`usage: capsa scope ${sub} <domain|ip|cidr>`);
      return 1;
    }
    const entry = normalizeScopeEntry(raw);
    if (!entry) {
      err(`invalid scope target '${raw}'; expected a domain, IP or CIDR`);
      return 1;
    }
    const current = rt.repos.tasks.getScope(task.task_id);
    const next = sub === "add" ? [...current, entry] : current.filter((s) => s !== entry);
    if (sub === "rm" && next.length === current.length) {
      err(`${entry} is not in the authorized scope`);
      return 1;
    }
    const updated = await new TaskService(rt).updateScope(task.task_id, sub === "add" ? "add" : "rm", entry);
    out(`scope ${sub === "add" ? "added" : "removed"}: ${updated.entry} (${updated.scope.length} entr${updated.scope.length === 1 ? "y" : "ies"}); constraints_version=${updated.constraintsVersion}`);
    return 0;
  }
  err(`unknown scope subcommand '${sub}' (list|add|rm)`);
  return 1;
}

export async function cmdConstraint(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: [] });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id>");
    return 1;
  }
  const taskId = task.task_id;
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const snap = rt.ledger.snapshot(taskId);
    out(`goal: ${snap.userGoal}`);
    for (const c of snap.constraints) out(`[constraint] ${c.itemId} (rev ${c.rev}) ${c.textContent}`);
    for (const d of snap.decisions) out(`[decision]   ${d.itemId} (rev ${d.rev}) ${d.textContent}`);
    for (const f of snap.facts) out(`[${f.kind}] ${f.itemId} ${f.textContent.split("\n")[0]}`);
    return 0;
  }
  if (sub === "add") {
    const text = parsed.positionals.slice(1).join(" ").trim();
    if (!text) {
      err('usage: capsa constraint add "<text>"');
      return 1;
    }
    const item = await rt.ledger.addConstraint(taskId, text, "user");
    await import("@capsa/fork-join").then((m) => m.appendAudit(rt.repos, { taskId, agentId: "user", eventType: "constraint.add", payload: { itemId: item.itemId, text } }));
    out(`constraint ${item.itemId} added; constraints_version is now ${rt.repos.tasks.get(taskId)!.constraints_version}`);
    return 0;
  }
  if (sub === "confirm") {
    const proposalId = parsed.positionals[1];
    if (!proposalId) {
      err("usage: capsa constraint confirm <proposalId>");
      return 1;
    }
    const raw = rt.cas.get(proposalId);
    if (!raw) {
      err(`proposal not found: ${proposalId}`);
      return 1;
    }
    const parsedProposal = JSON.parse(raw) as { text?: string; status?: string };
    if (!parsedProposal.text) {
      err("malformed proposal");
      return 1;
    }
    if (parsedProposal.status !== "pending") {
      err("proposal is no longer pending");
      return 1;
    }
    const item = await rt.ledger.addConstraint(taskId, parsedProposal.text, "user");
    await import("@capsa/fork-join").then((m) => m.appendAudit(rt.repos, { taskId, agentId: "user", eventType: "constraint.confirm", payload: { itemId: item.itemId, proposalId } }));
    out(`constraint ${item.itemId} confirmed and activated`);
    return 0;
  }
  if (sub === "revoke") {
    const itemId = parsed.positionals[1];
    if (!itemId) {
      err("usage: capsa constraint revoke <itemId>");
      return 1;
    }
    const res = await rt.ledger.revoke(taskId, itemId, "user", "revoked via CLI");
    await import("@capsa/fork-join").then((m) => m.appendAudit(rt.repos, { taskId, agentId: "user", eventType: "ledger.revoke", payload: res }));
    out(`revoked ${res.revoked}; marked needs_reverify: ${res.reverified.join(", ") || "(none)"}`);
    return 0;
  }
  err(`unknown constraint subcommand '${sub}'`);
  return 1;
}

export async function cmdGrants(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: [] });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id>");
    return 1;
  }
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const grants = rt.repos.grants.list(task.task_id);
    if (grants.length === 0) out("(no active grants)");
    for (const g of grants) out(`${g.grant_id} ${g.decision} ${g.action_kind} ${g.scope_pattern} expires=${g.expires_at ?? "-"}`);
    return 0;
  }
  if (sub === "revoke") {
    const target = parsed.positionals[1];
    if (!target) {
      err("usage: capsa grants revoke <grantId|all>");
      return 1;
    }
    if (target === "all") {
      const n = await rt.repos.grants.revokeAll(task.task_id);
      out(`revoked ${n} grant(s)`);
    } else {
      await rt.repos.grants.revoke(target);
      out(`revoked ${target}`);
    }
    return 0;
  }
  err(`unknown grants subcommand '${sub}'`);
  return 1;
}

export async function cmdBreaker(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: [] });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id>");
    return 1;
  }
  const sub = parsed.positionals[0] ?? "status";
  if (sub === "status") {
    out(JSON.stringify({ task_id: task.task_id, tripped: rt.slots.isBreakerTripped(task.task_id), consecutive: rt.slots.consecutive(task.task_id), spawns_used: task.spawns_used, max_spawns: task.max_spawns }, null, 2));
    return 0;
  }
  if (sub === "reset") {
    await rt.slots.resetBreaker(task.task_id);
    out("circuit breaker reset");
    return 0;
  }
  err(`unknown breaker subcommand '${sub}'`);
  return 1;
}

export async function cmdAudit(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: ["json"] });
  const sub = parsed.positionals[0] ?? "verify";
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id>");
    return 1;
  }
  const rows = rt.repos.audit.list(task.task_id);
  if (sub === "list") {
    if (flagBool(parsed, "json")) {
      out(JSON.stringify(rows, null, 2));
      return 0;
    }
    for (const r of rows) out(`#${r.audit_seq} ${r.created_at} ${r.agent_id} ${r.event_type} ${r.payload_json.slice(0, 100)}`);
    return 0;
  }
  if (sub === "verify") {
    const res = verifyAuditRows(rows);
    out(JSON.stringify({ task_id: task.task_id, rows: rows.length, ...res }, null, 2));
    return res.ok ? 0 : 1;
  }
  err(`unknown audit subcommand '${sub}'`);
  return 1;
}

export async function cmdExport(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["out", "workspace", "task", "format"], bool: [], alias: { w: "workspace", f: "format" } });
  const taskId = flagStr(parsed, "task") ?? parsed.positionals[0] ?? rt.repos.tasks.listByWorkspace(rt.workspaceReal, 1)[0]?.task_id;
  if (!taskId) {
    err("no task to export");
    return 1;
  }
  const task = rt.repos.tasks.get(taskId);
  if (!task) {
    err(`task not found: ${taskId}`);
    return 1;
  }
  const payload = {
    exported_at: new Date().toISOString(),
    task,
    messages: rt.repos.messages.listForTask(taskId, false),
    ledger: rt.repos.ledger.listAll(taskId),
    handoffs: rt.repos.handoffs.list(taskId),
    artifacts: rt.repos.artifacts.listByTask(taskId),
    todos: rt.repos.todos.list(taskId),
    audit: rt.repos.audit.list(taskId),
    checkpoints: rt.repos.checkpoints.list(taskId),
    pending_tool_calls: rt.repos.toolCalls.pendingForTask(taskId),
  };
  const format = flagStr(parsed, "format") ?? "json";
  let rendered: string;
  if (format === "json") {
    rendered = JSON.stringify(payload, null, 2);
  } else if (format === "jsonl") {
    const lines: string[] = [];
    const push = (kind: string, data: Record<string, unknown>): void => {
      lines.push(JSON.stringify({ kind, ...data }));
    };
    push("task", { task });
    payload.messages.forEach((m) => push("message", { ...m }));
    payload.ledger.forEach((l) => push("ledger", { ...l }));
    payload.handoffs.forEach((h) => push("handoff", { ...h }));
    payload.artifacts.forEach((a) => push("artifact", { ...a }));
    payload.todos.forEach((t) => push("todo", { ...t }));
    payload.audit.forEach((a) => push("audit", { ...a }));
    payload.checkpoints.forEach((c) => push("checkpoint", { ...c }));
    rendered = `${lines.join("\n")}\n`;
  } else if (format === "md" || format === "markdown") {
    const esc = (s: unknown): string => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
    const md: string[] = [];
    md.push(`# Capsa task ${task.task_id}`, "");
    md.push(`- title: ${task.title || "(untitled)"}`);
    md.push(`- status: ${task.status} (${task.mode})`);
    md.push(`- goal: ${task.user_goal}`);
    md.push(`- security badge: ${task.security_badge}`);
    md.push(`- cost: $${task.total_cost_usd.toFixed(4)}`);
    md.push(`- exported: ${payload.exported_at}`, "");
    md.push("## Messages", "", "| seq | agent | role | trust | content |", "|---|---|---|---|---|");
    for (const m of payload.messages) md.push(`| ${m.seq} | ${esc(m.agent_id)} | ${m.role} | ${m.trust_class} | ${esc(m.content_text).slice(0, 300)} |`);
    md.push("", "## Ledger", "");
    for (const l of payload.ledger) md.push(`- [${l.trustClass}/${l.kind}] ${l.itemId} (${l.status}, rev ${l.rev}): ${esc(l.textContent).slice(0, 400)}`);
    md.push("", "## Handoffs", "");
    for (const h of payload.handoffs) md.push(`- ${h.handoff_id} branch=${h.branch_id} verdict=${h.verdict ?? "pending"}`);
    md.push("", "## Artifacts", "");
    for (const a of payload.artifacts) md.push(`- ${a.artifact_id} ${a.kind} ${a.byte_size}B taint=${a.taint_level} ${a.sha256.slice(0, 12)}`);
    md.push("", "## Audit", "", "| seq | agent | event | payload |", "|---|---|---|---|");
    for (const a of payload.audit) md.push(`| ${a.audit_seq} | ${esc(a.agent_id)} | ${a.event_type} | ${esc(a.payload_json).slice(0, 200)} |`);
    rendered = `${md.join("\n")}\n`;
  } else {
    err(`unknown export format '${format}'; use json|jsonl|md`);
    return 1;
  }
  const outFile = flagStr(parsed, "out");
  if (outFile) {
    writeFileSync(outFile, rendered, "utf8");
    out(`exported task ${taskId} (${format}) to ${outFile}`);
  } else {
    out(rendered);
  }
  return 0;
}

