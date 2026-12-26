import type { ModelRegistryFile } from "@capsa/shared-types";
import { isThinkingLevel, nextThinking, resolveModel, THINKING_LEVELS, type ThinkingLevel } from "./models.ts";
import { expandCustomCommand, type CustomCommand } from "./custom-commands.ts";
import type { ExecutionMode } from "./plan-mode.ts";

/**
 * High-frequency slash commands (spec §9.7) and input channel splitting (§4.2).
 *
 * Slash commands only parse intent and validate against local state; the
 * runtime executes the intent. Input channel splitting is deterministic:
 * bracketed paste, `!cmd` and `@file` never enter L0.
 */
export interface SlashCommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "connect", usage: "/connect [provider|mcp]", description: "Manage provider keys, OAuth and MCP servers" },
  { name: "status", usage: "/status", description: "Show task, sandbox, failure and recovery status" },
  { name: "agents", usage: "/agents", description: "Show Agent Monitor (Main, Branches, slots, tools, budget)" },
  { name: "doctor", usage: "/doctor", description: "Show runtime policy, sandbox and configuration diagnostics" },
  { name: "audit", usage: "/audit [list|verify]", description: "List or verify the task audit chain" },
  { name: "export", usage: "/export [json|jsonl|md]", description: "Export the current task transcript and audit" },
  { name: "model", usage: "/model [id]", description: "List or switch the active model" },
  { name: "thinking", usage: "/thinking [off|low|medium|high]", description: "Set reasoning depth" },
  { name: "plan", usage: "/plan", description: "Toggle PLAN (read-only) / EXEC mode" },
  { name: "skip", usage: "/skip [on|off]", description: "Toggle skip mode (auto-allow ASK operations; dangerous ones still ask)" },
  { name: "goal", usage: "/goal [new goal]", description: "Show or set the task goal" },
  { name: "sessions", usage: "/sessions", description: "List sessions" },
  { name: "rewind", usage: "/rewind [seq]", description: "Rewind the conversation (files untouched unless confirmed)" },
  { name: "fork", usage: "/fork", description: "Fork the conversation into a new task" },
  { name: "tree", usage: "/tree [new [name] [seq]|archive <id> [confirm]|restore <id>|origin [id]]", description: "Open the session branch tree (Session Tree)" },
  { name: "clone", usage: "/clone", description: "Clone the current task (same conversation, new task)" },
  { name: "name", usage: "/name <title>", description: "Rename the current session" },
  { name: "resume", usage: "/resume [query]", description: "Open a session picker" },
  { name: "settings", usage: "/settings", description: "Open UI settings (theme, sidebar, diff, timestamps)" },
  { name: "btw", usage: "/btw <question>", description: "Ask a side question in a parallel read-only subagent" },
  { name: "compact", usage: "/compact [focus]", description: "Trigger native compaction" },
  { name: "clear", usage: "/clear", description: "Start a new conversation context" },
  { name: "attach", usage: "/attach <image-path> [...]", description: "Attach PNG/JPEG/WebP image(s) to the next message" },
  { name: "attachments", usage: "/attachments", description: "List pending image attachments" },
  { name: "detach", usage: "/detach <index|name|all>", description: "Remove one or all pending image attachments" },
  { name: "context", usage: "/context", description: "Show context composition and headroom" },
  { name: "cost", usage: "/cost", description: "Show token and cost breakdown" },
  { name: "diff", usage: "/diff", description: "Show workspace diff for this task" },
  { name: "review", usage: "/review [revoke <item-id>]", description: "Review and revoke ledger facts/decisions" },
  { name: "grants", usage: "/grants [revoke <grant-id|all>]", description: "Show and revoke session grants" },
  { name: "undo", usage: "/undo", description: "Restore files from the last write checkpoint" },
  { name: "scope", usage: "/scope [add|rm|list] <target>", description: "Authorized network scope (domains/IPs/CIDR)" },
  { name: "skill", usage: "/skill <name> [ref]", description: "Load a skill body or reference file on demand" },
  { name: "constraint", usage: "/constraint [list|add|confirm|revoke] [arg]", description: "Manage task constraints and decisions" },
  { name: "breaker", usage: "/breaker [status|reset]", description: "Show or reset the delegation circuit breaker" },
  { name: "docs", usage: "/docs [list|confirm <CAPSA.md|AGENTS.md>]", description: "Review or pin project docs" },
  { name: "tools", usage: "/tools", description: "List built-in, custom, extension and MCP tools" },
  { name: "theme", usage: "/theme [name|auto|dark|light]", description: "Show or switch the UI theme" },
  { name: "help", usage: "/help", description: "Show commands and key bindings" },
  { name: "hotkeys", usage: "/hotkeys", description: "Show the active key bindings" },
];

/** Short aliases accepted by `dispatchSlash` (pi-style muscle memory). */
export const SLASH_ALIASES: Readonly<Record<string, string>> = {
  q: "exit",
  quit: "exit",
  exit: "exit",
  h: "help",
  "?": "help",
  m: "model",
  t: "thinking",
  p: "plan",
  g: "goal",
  s: "sessions",
  r: "rewind",
  f: "fork",
  c: "compact",
  "new": "clear",
  ctx: "context",
  spend: "cost",
  approvals: "grants",
  perms: "grants",
};

/** Resolve an alias to its canonical command name. */
export function resolveSlashAlias(name: string): string {
  const lower = name.toLowerCase();
  return SLASH_ALIASES[lower] ?? lower;
}

/** Closest command names for a typo (Levenshtein distance <= 2 or shared prefix). */
export function suggestSlashCommands(name: string, extraNames: readonly string[] = [], limit = 3): string[] {
  const names = [...SLASH_COMMANDS.map((c) => c.name), ...extraNames, "exit"];
  const lower = name.toLowerCase();
  const distance = (a: string, b: string): number => {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return dp[a.length]![b.length]!;
  };
  return [...new Set(names)]
    .map((candidate) => ({ candidate, score: distance(lower, candidate) }))
    .filter((x) => x.score <= 2 || (lower.length >= 1 && x.candidate.startsWith(lower[0]!)))
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, limit)
    .map((x) => x.candidate);
}

export interface ParsedSlash {
  name: string;
  argsText: string;
  args: string[];
  raw: string;
}


function parsePathArgs(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) out.push(val);
  }
  return out;
}

export function parseSlashCommand(input: string): ParsedSlash | null {
  const trimmed = input.trim();
  const m = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  const argsText = (m[2] ?? "").trim();
  return {
    name: m[1]!.toLowerCase(),
    argsText,
    args: argsText ? argsText.split(/\s+/) : [],
    raw: input,
  };
}

export type SlashIntent =
  | { type: "connect"; sub?: string; target?: string; extra?: string }
  | { type: "status.show" }
  | { type: "agents.show" }
  | { type: "doctor.show" }
  | { type: "audit.show"; verify: boolean }
  | { type: "export.show"; format: "json" | "jsonl" | "md" }
  | { type: "model.list" }
  | { type: "model.set"; modelId: string }
  | { type: "thinking.set"; level: ThinkingLevel }
  | { type: "plan.toggle"; target?: ExecutionMode }
  | { type: "skip.set"; enabled: boolean }
  | { type: "goal.show" }
  | { type: "goal.set"; goal: string }
  | { type: "sessions.open"; query?: string }
  | { type: "session.rewind"; toSeq?: number }
  | { type: "session.fork" }
  | { type: "session.clone" }
  | { type: "session.tree"; sub?: "new" | "archive" | "restore" | "origin"; args: string[] }
  | { type: "session.resume"; query?: string }
  | { type: "settings.open" }
  | { type: "side.question"; question: string }
  | { type: "session.rename"; title: string }
  | { type: "compact"; focus?: string }
  | { type: "clear" }
  | { type: "image.attach"; paths: string[] }
  | { type: "image.list" }
  | { type: "image.detach"; target: string }
  | { type: "context.show" }
  | { type: "cost.show" }
  | { type: "diff.show" }
  | { type: "review.open" }
  | { type: "grants.show" }
  | { type: "grants.revoke"; target: string }
  | { type: "review.revoke"; itemId: string }
  | { type: "undo" }
  | { type: "scope.add"; target: string }
  | { type: "scope.rm"; target: string }
  | { type: "scope.list" }
  | { type: "skill.load"; name: string; ref?: string }
  | { type: "constraint.list" }
  | { type: "constraint.add"; text: string }
  | { type: "constraint.confirm"; proposalId: string }
  | { type: "constraint.revoke"; itemId: string }
  | { type: "breaker.show" }
  | { type: "breaker.reset" }
  | { type: "docs.show" }
  | { type: "docs.confirm"; name: string }
  | { type: "tools.show" }
  | { type: "theme.set"; theme: string }
  | { type: "prompt"; name: string; text: string }
  | { type: "extension"; name: string; argsText: string }
  | { type: "exit" }
  | { type: "help" }
  | { type: "hotkeys.show" }
  | { type: "unknown"; name: string };

export interface SlashContext {
  mode?: ExecutionMode;
  registry?: ModelRegistryFile;
  currentModel?: string;
  thinking?: ThinkingLevel;
  goal?: string;
  skills?: { list(): { name: string; description: string; enabled: boolean }[]; has(name: string): boolean };
  /** User prompt templates from `commands/` + `prompts/`. */
  customCommands?: readonly CustomCommand[];
  /** Commands registered by user extensions (`extensions/*.mjs`). */
  extensionCommands?: readonly { name: string; description: string; argumentHint?: string }[];
  /** Available theme names (auto/dark/light + custom). */
  themes?: readonly string[];
  /** Tool inventory for `/tools`. */
  tools?: readonly { name: string; description?: string; source?: string }[];
  /** Authorized network scope of the current task (domains / IPs / CIDR). */
  scope?: readonly string[];
}

export interface SlashResult {
  ok: boolean;
  command: string;
  message: string;
  intent?: SlashIntent;
}

export function helpText(
  customCommands: readonly CustomCommand[] = [],
  keysLine?: string,
  extensionCommands: readonly { name: string; description: string; argumentHint?: string }[] = [],
): string {
  const lines = ["Commands:"];
  for (const c of SLASH_COMMANDS) lines.push(`  ${c.usage.padEnd(34)} ${c.description}`);
  if (customCommands.length > 0) {
    lines.push("", "Custom commands (~/.config/capsa/commands|prompts):");
    for (const c of customCommands) {
      const usage = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`;
      lines.push(`  ${usage.padEnd(34)} ${c.description}`);
    }
  }
  if (extensionCommands.length > 0) {
    lines.push("", "Extension commands (~/.config/capsa/extensions):");
    for (const c of extensionCommands) {
      const usage = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`;
      lines.push(`  ${usage.padEnd(34)} ${c.description}`);
    }
  }
  lines.push(
    "",
    keysLine ??
      "Keys: Shift+Tab plan/exec · Ctrl+T thinking · Ctrl+B sidebar · Ctrl+O fold · Ctrl+K palette · Esc steer · Ctrl+C cancel",
  );
  return lines.join("\n");
}

export function dispatchSlash(input: string, ctx: SlashContext = {}): SlashResult {
  const parsed = parseSlashCommand(input);
  if (!parsed) return { ok: false, command: "", message: "not a slash command" };
  const canonical = resolveSlashAlias(parsed.name);
  const { argsText, args } = parsed;
  const name = canonical;
  const fail = (message: string): SlashResult => ({ ok: false, command: name, message });

  if (name === "exit") {
    return { ok: true, command: name, message: "Exiting Capsa.", intent: { type: "exit" } };
  }

  switch (name) {
    case "connect":
      return {
        ok: true,
        command: name,
        message: "Opening connection manager (providers, OAuth, MCP).",
        intent: {
          type: "connect",
          ...(args[0] ? { sub: args[0].toLowerCase() } : {}),
          ...(args[1] ? { target: args[1] } : {}),
          ...(args[2] ? { extra: args[2] } : {}),
        },
      };
    case "status":
      return { ok: true, command: name, message: "Opening task status.", intent: { type: "status.show" } };
    case "agents":
    case "monitor":
      return { ok: true, command: "agents", message: "Opening Agent Monitor.", intent: { type: "agents.show" } };
    case "doctor":
      return { ok: true, command: name, message: "Opening runtime diagnostics.", intent: { type: "doctor.show" } };
    case "audit": {
      const verify = args[0]?.toLowerCase() === "verify";
      if (args.length > 0 && args[0]?.toLowerCase() !== "list" && !verify) return fail("usage: /audit [list|verify]");
      return { ok: true, command: name, message: verify ? "Verifying the task audit chain." : "Opening task audit events.", intent: { type: "audit.show", verify } };
    }
    case "export": {
      const format = (args[0]?.toLowerCase() ?? "json") as "json" | "jsonl" | "md";
      if (!["json", "jsonl", "md"].includes(format)) return fail("usage: /export [json|jsonl|md]");
      return { ok: true, command: name, message: `Exporting task as ${format}.`, intent: { type: "export.show", format } };
    }
    case "model": {
      if (args.length === 0) {
        const list = ctx.registry?.models.map((m) => `- ${m.id} (${m.egressClass}, ${m.contextLimit} ctx)${m.id === ctx.currentModel ? " *" : ""}`).join("\n") ?? "(no registry loaded)";
        return { ok: true, command: name, message: list, intent: { type: "model.list" } };
      }
      // Accept a unique id prefix (`/model sonnet`) as a convenience.
      const wanted = args[0]!;
      const matches = ctx.registry ? ctx.registry.models.filter((m) => m.id === wanted || m.id.startsWith(wanted)) : [];
      const id = matches.length === 1 ? matches[0]!.id : wanted;
      if (ctx.registry && !resolveModel(ctx.registry, id)) {
        if (matches.length > 1) return fail(`ambiguous model '${wanted}'; matches ${matches.map((m) => m.id).join(", ")}`);
        return fail(`unknown model '${wanted}'; run /model to list available models`);
      }
      return {
        ok: true,
        command: name,
        message: `Switching model to ${id}. Note: switching resets the prompt-cache prefix and recomputes headroom.`,
        intent: { type: "model.set", modelId: id },
      };
    }
    case "thinking": {
      if (args.length === 0) {
        const current = ctx.thinking ?? "medium";
        const next = nextThinking(current);
        return { ok: true, command: name, message: `Thinking: ${current} → ${next}`, intent: { type: "thinking.set", level: next } };
      }
      const rawLevel = args[0]!.toLowerCase();
      // Accept common short forms: med, mid, max, none.
      const aliases: Record<string, ThinkingLevel> = { med: "medium", mid: "medium", max: "high", none: "off", min: "low" };
      const level = aliases[rawLevel] ?? rawLevel;
      if (!isThinkingLevel(level)) return fail(`invalid thinking level '${rawLevel}'; expected ${THINKING_LEVELS.join("|")}`);
      return { ok: true, command: name, message: `Thinking set to ${level}`, intent: { type: "thinking.set", level } };
    }
    case "plan": {
      const arg = args[0]?.toLowerCase();
      const forced = arg === "on" || arg === "plan" ? "plan" : arg === "off" || arg === "exec" ? "exec" : undefined;
      const next: ExecutionMode = forced ?? (ctx.mode === "plan" ? "exec" : "plan");
      return {
        ok: true,
        command: name,
        message:
          forced && forced === ctx.mode
            ? `Already in ${forced === "plan" ? "PLAN" : "EXEC"} mode.`
            : next === "plan"
              ? "PLAN mode: read-only, enforced by policy and sandbox."
              : "EXEC mode: writes follow normal policy and checkpoints.",
        // Always carry the resolved target: hosts set it directly instead of
        // guessing whether to toggle.
        intent: { type: "plan.toggle", target: next },
      };
    }
    case "skip": {
      const arg = args[0]?.toLowerCase();
      const enabled = arg === "on" ? true : arg === "off" ? false : true;
      if (arg && arg !== "on" && arg !== "off") return fail("usage: /skip [on|off]");
      return {
        ok: true,
        command: name,
        message: enabled
          ? "SKIP mode: ASK operations run without a card; dangerous operations and hard policy denies still stop."
          : "ASK mode: operations policy marks ASK require an approval card.",
        intent: { type: "skip.set", enabled },
      };
    }
    case "goal": {
      const sub = args[0]?.toLowerCase();
      if (args.length === 0 || sub === "show") {
        return { ok: true, command: name, message: ctx.goal ? `Goal: ${ctx.goal}` : "No goal set. Use /goal <text>.", intent: { type: "goal.show" } };
      }
      const goal = sub === "set" ? args.slice(1).join(" ").trim() : argsText;
      if (!goal) return fail("usage: /goal <text>");
      return { ok: true, command: name, message: `Goal set: ${goal}`, intent: { type: "goal.set", goal } };
    }
    case "sessions":
      return {
        ok: true,
        command: name,
        message: argsText ? `Opening sessions filtered by '${argsText}'.` : "Opening sessions.",
        intent: { type: "sessions.open", ...(argsText ? { query: argsText } : {}) },
      };
    case "rewind": {
      if (args.length > 0) {
        const n = Number(args[0]);
        if (!Number.isInteger(n) || n < 0) return fail("usage: /rewind [message-seq]");
        return { ok: true, command: name, message: `Rewinding to message ${n} (files untouched unless you confirm checkpoints).`, intent: { type: "session.rewind", toSeq: n } };
      }
      return { ok: true, command: name, message: "Rewinding conversation (files untouched unless you confirm checkpoints).", intent: { type: "session.rewind" } };
    }
    case "fork":
      return { ok: true, command: name, message: "Forking conversation into a new task.", intent: { type: "session.fork" } };
    case "tree": {
      const sub = args[0];
      if (sub === undefined) return { ok: true, command: name, message: "Opening session tree.", intent: { type: "session.tree", args: [] } };
      if (sub !== "new" && sub !== "archive" && sub !== "restore" && sub !== "origin") {
        return fail("usage: /tree [new [name] [seq] | archive <id> [confirm] | restore <id> | origin [id]]");
      }
      if ((sub === "archive" || sub === "restore") && !args[1]) return fail("usage: /tree " + sub + " <session-id>" + (sub === "archive" ? " confirm" : ""));
      return { ok: true, command: name, message: "Session tree: " + sub, intent: { type: "session.tree", sub, args: args.slice(1) } };
    }
    case "clone":
      return { ok: true, command: name, message: "Cloning conversation into a new task.", intent: { type: "session.clone" } };
    case "name": {
      if (!argsText) return fail("usage: /name <title>");
      return { ok: true, command: name, message: `Renamed to: ${argsText}`, intent: { type: "session.rename", title: argsText } };
    }
    case "resume":
      return { ok: true, command: name, message: argsText ? `Opening sessions filtered by '${argsText}'.` : "Opening sessions.", intent: { type: "session.resume", ...(argsText ? { query: argsText } : {}) } };
    case "settings":
      return { ok: true, command: name, message: "Opening settings.", intent: { type: "settings.open" } };
    case "btw": {
      if (!argsText) return fail("usage: /btw <question>");
      return { ok: true, command: name, message: `Asking in parallel: ${argsText}`, intent: { type: "side.question", question: argsText } };
    }
    case "rename": {
      if (!argsText) return fail("usage: /rename <title> (alias of /name)");
      return { ok: true, command: name, message: `Renamed to: ${argsText}`, intent: { type: "session.rename", title: argsText } };
    }
    case "compact":
      return { ok: true, command: name, message: argsText ? `Compacting context (focus: ${argsText}).` : "Compacting context.", intent: { type: "compact", ...(argsText ? { focus: argsText } : {}) } };
    case "clear":
      return { ok: true, command: name, message: "Started a new conversation context.", intent: { type: "clear" } };
    case "attach": {
      const paths = parsePathArgs(argsText);
      if (paths.length === 0) return fail("usage: /attach <image-path> [...]");
      return {
        ok: true,
        command: name,
        message: `Attaching ${paths.length} image(s)...`,
        intent: { type: "image.attach", paths },
      };
    }
    case "attachments":
      return { ok: true, command: name, message: "Listing pending image attachments.", intent: { type: "image.list" } };
    case "detach": {
      const target = argsText.trim();
      if (!target) return fail("usage: /detach <index|filename|all>");
      return { ok: true, command: name, message: `Detaching '${target}'.`, intent: { type: "image.detach", target } };
    }
    case "context":
      return { ok: true, command: name, message: "Opening context composition.", intent: { type: "context.show" } };
    case "cost":
      return { ok: true, command: name, message: "Showing cost breakdown.", intent: { type: "cost.show" } };
    case "diff":
      return { ok: true, command: name, message: "Showing workspace diff.", intent: { type: "diff.show" } };
    case "review": {
      if (args[0]?.toLowerCase() === "revoke") {
        const itemId = args[1];
        if (!itemId) return fail("usage: /review revoke <item-id>");
        return { ok: true, command: name, message: `Revoking ledger item ${itemId}.`, intent: { type: "review.revoke", itemId } };
      }
      return { ok: true, command: name, message: "Opening ledger review.", intent: { type: "review.open" } };
    }
    case "grants": {
      if (args[0]?.toLowerCase() === "revoke") {
        const target = args[1];
        if (!target) return fail("usage: /grants revoke <grant-id|all>");
        return { ok: true, command: name, message: `Revoking ${target === "all" ? "all session grants" : `grant ${target}`}.`, intent: { type: "grants.revoke", target } };
      }
      return { ok: true, command: name, message: "Showing session grants.", intent: { type: "grants.show" } };
    }
    case "undo":
      return { ok: true, command: name, message: "Undoing the last checkpointed write…", intent: { type: "undo" } };
    case "scope": {
      const sub = (args[0] ?? "list").toLowerCase();
      if (sub === "list" || args.length === 0) {
        const entries = ctx.scope ?? [];
        return {
          ok: true,
          command: name,
          message:
            entries.length === 0
              ? "Authorized scope: (none). Network tools stay blocked until you add a target: /scope add example.com"
              : `Authorized scope:\n${entries.map((e) => `  - ${e}`).join("\n")}`,
          intent: { type: "scope.list" },
        };
      }
      if (sub !== "add" && sub !== "rm") return fail("usage: /scope [list] | /scope add|rm <domain|ip|cidr>");
      const target = args.slice(1).join(" ").trim();
      if (!target) return fail(`usage: /scope ${sub} <domain|ip|cidr>`);
      return {
        ok: true,
        command: name,
        message: sub === "add" ? `Adding to authorized scope: ${target}` : `Removing from authorized scope: ${target}`,
        intent: sub === "add" ? { type: "scope.add", target } : { type: "scope.rm", target },
      };
    }
    case "constraint": {
      const sub = (args[0] ?? "list").toLowerCase();
      if (sub === "list") return { ok: true, command: name, message: "Opening constraint ledger.", intent: { type: "constraint.list" } };
      if (sub === "add") {
        const text = args.slice(1).join(" ").trim();
        if (!text) return fail('usage: /constraint add "<text>"');
        return { ok: true, command: name, message: `Adding constraint: ${text}`, intent: { type: "constraint.add", text } };
      }
      if (sub === "confirm") {
        const proposalId = args[1];
        if (!proposalId) return fail("usage: /constraint confirm <proposalId>");
        return { ok: true, command: name, message: `Confirming proposal ${proposalId}.`, intent: { type: "constraint.confirm", proposalId } };
      }
      if (sub === "revoke") {
        const itemId = args[1];
        if (!itemId) return fail("usage: /constraint revoke <itemId>");
        return { ok: true, command: name, message: `Revoking ledger item ${itemId}.`, intent: { type: "constraint.revoke", itemId } };
      }
      return fail("usage: /constraint [list|add|confirm|revoke] [arg]");
    }
    case "breaker": {
      const sub = (args[0] ?? "status").toLowerCase();
      if (sub === "status") return { ok: true, command: name, message: "Opening circuit breaker status.", intent: { type: "breaker.show" } };
      if (sub === "reset") return { ok: true, command: name, message: "Resetting the circuit breaker.", intent: { type: "breaker.reset" } };
      return fail("usage: /breaker [status|reset]");
    }
    case "docs": {
      const sub = (args[0] ?? "list").toLowerCase();
      if (sub === "list") return { ok: true, command: name, message: "Opening project docs.", intent: { type: "docs.show" } };
      if (sub === "confirm") {
        const doc = args[1];
        if (!doc) return fail("usage: /docs confirm <CAPSA.md|AGENTS.md>");
        return { ok: true, command: name, message: `Pinning ${doc}.`, intent: { type: "docs.confirm", name: doc } };
      }
      return fail("usage: /docs [list|confirm <CAPSA.md|AGENTS.md>]");
    }
    case "skill": {
      if (args.length < 1 || args.length > 2) return fail("usage: /skill <name> [ref]");
      const skill = args[0]!;
      const ref = args[1];
      if (ctx.skills && !ctx.skills.has(skill)) {
        const known = ctx.skills.list().filter((s) => s.enabled).map((s) => s.name).join(", ") || "none";
        return fail(`skill '${skill}' is not available (available: ${known})`);
      }
      return {
        ok: true,
        command: name,
        message: ref ? `Loading skill reference: ${skill}/${ref}` : `Loading skill: ${skill}`,
        intent: { type: "skill.load", name: skill, ...(ref ? { ref } : {}) },
      };
    }
    case "tools": {
      const list = ctx.tools ?? [];
      const lines = list.length === 0 ? ["(no tools registered)"] : list.map((t) => `- ${t.name.padEnd(22)} ${(t.source ?? "builtin").padEnd(9)} ${t.description ?? ""}`.trimEnd());
      return { ok: true, command: name, message: lines.join("\n"), intent: { type: "tools.show" } };
    }
    case "theme": {
      const available = ["auto", "dark", "light", ...(ctx.themes ?? [])];
      if (args.length === 0) {
        return { ok: true, command: name, message: `Available themes: ${[...new Set(available)].join(", ")}`, intent: { type: "theme.set", theme: "" } };
      }
      const target = args[0]!.toLowerCase();
      if (!available.includes(target)) return fail(`unknown theme '${args[0]}'; available: ${[...new Set(available)].join(", ")}`);
      return { ok: true, command: name, message: `Theme set to ${target}`, intent: { type: "theme.set", theme: target } };
    }
    case "hotkeys":
      return { ok: true, command: name, message: helpText([], undefined, []).split("\n").slice(-1)[0] ?? "", intent: { type: "hotkeys.show" } };
    case "help": {
      const lines = helpText(ctx.customCommands ?? [], undefined, ctx.extensionCommands ?? []).split("\n");
      lines.splice(1, 0, "  (aliases: /q exit · /h help · /m model · /t thinking · /p plan · /g goal · /s sessions · /r rewind · /f fork · /c compact · /ctx context)");
      return { ok: true, command: name, message: lines.join("\n"), intent: { type: "help" } };
    }
    default: {
      const custom = ctx.customCommands?.find((c) => c.name === name);
      if (custom) {
        return {
          ok: true,
          command: name,
          message: `Running custom command /${custom.name}`,
          intent: { type: "prompt", name: custom.name, text: expandCustomCommand(custom, argsText) },
        };
      }
      const extension = ctx.extensionCommands?.find((c) => c.name === name);
      if (extension) {
        return {
          ok: true,
          command: name,
          message: `Running extension command /${extension.name}`,
          intent: { type: "extension", name: extension.name, argsText },
        };
      }
      const hints = suggestSlashCommands(name, [
        ...(ctx.customCommands ?? []).map((c) => c.name),
        ...(ctx.extensionCommands ?? []).map((c) => c.name),
      ]);
      return {
        ...fail(`unknown command '/${name}'${hints.length > 0 ? `; did you mean ${hints.map((h) => `/${h}`).join(", ")}?` : "; try /help"}`),
        intent: { type: "unknown", name },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Input channel splitting (spec §4.2 rule 3)
// ---------------------------------------------------------------------------

export interface InputSegment {
  channel: "L0" | "L3";
  text: string;
  origin?: "user_paste" | "user_shell" | "file_ref" | "user_typed";
  refs?: string[];
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Strip bracketed-paste markers, returning paste blocks and plain text in order. */
function splitPaste(raw: string): { kind: "text" | "paste"; text: string }[] {
  const out: { kind: "text" | "paste"; text: string }[] = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf(PASTE_START, i);
    if (start === -1) {
      if (i < raw.length) out.push({ kind: "text", text: raw.slice(i) });
      break;
    }
    if (start > i) out.push({ kind: "text", text: raw.slice(i, start) });
    const end = raw.indexOf(PASTE_END, start + PASTE_START.length);
    if (end === -1) {
      out.push({ kind: "paste", text: raw.slice(start + PASTE_START.length) });
      break;
    }
    out.push({ kind: "paste", text: raw.slice(start + PASTE_START.length, end) });
    i = end + PASTE_END.length;
  }
  return out;
}

/**
 * Deterministically split terminal input into L0 instructions and L3 data:
 *  - Bracketed paste (or a multiline blob from drag/attachment) => L3 user_paste
 *  - `!cmd` lines => L3 user_shell
 *  - `@path` tokens => L3 file_ref (removed from L0 text)
 *  - ordinary typed text => L0
 */
export function segmentTerminalInput(raw: string): InputSegment[] {
  const segments: InputSegment[] = [];
  const push = (seg: InputSegment): void => {
    const last = segments[segments.length - 1];
    if (last && last.channel === seg.channel && last.origin === seg.origin && !seg.refs && !last.refs) {
      last.text = `${last.text}${last.text && seg.text ? "\n" : ""}${seg.text}`;
    } else {
      segments.push(seg);
    }
  };

  for (const part of splitPaste(raw)) {
    if (part.kind === "paste") {
      const cleaned = part.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
      if (cleaned.trim().length > 0) push({ channel: "L3", text: cleaned, origin: "user_paste" });
      continue;
    }
    const lines = part.text.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("!")) {
        const cmd = trimmed.slice(1).trim();
        if (cmd) push({ channel: "L3", text: cmd, origin: "user_shell" });
        continue;
      }
      const refs: string[] = [];
      const withoutRefs = line.replace(/(^|\s)@([A-Za-z0-9._~\/-]+)/g, (_m, lead: string, ref: string) => {
        refs.push(ref);
        return lead;
      });
      if (refs.length > 0) push({ channel: "L3", text: refs.join("\n"), origin: "file_ref", refs });
      const rest = withoutRefs.trim();
      if (rest.length > 0) push({ channel: "L0", text: rest, origin: "user_typed" });
    }
  }
  return segments;
}

/** True when L0 text looks like a pasted blob (CLI warns before sending, §4.2). */
export function looksLikePastedBlock(text: string): boolean {
  if (text.split("\n").length > 40) return true;
  if (/^```/m.test(text)) return true;
  if (/^\s*(?:[{[][\s\S]*[}\]])\s*$/.test(text) && text.length > 400) return true;
  if (/<(!doctype|html|script)/i.test(text)) return true;
  return false;
}

export interface CliSplitInput {
  instruction?: string;
  contexts?: string[];
  stdin?: string;
}

export interface CliSplitOutput {
  l0: string;
  l3: { text: string; origin: "user_paste" }[];
  warning?: string;
}

/** CLI/SDK channel split: positional/`--instruction` => L0, `--context`/stdin => L3. */
export function splitCliInput(input: CliSplitInput): CliSplitOutput {
  const l0 = (input.instruction ?? "").trim();
  const l3: CliSplitOutput["l3"] = [];
  for (const ctx of input.contexts ?? []) {
    if (ctx.trim().length > 0) l3.push({ text: ctx, origin: "user_paste" });
  }
  if (input.stdin && input.stdin.trim().length > 0) l3.push({ text: input.stdin, origin: "user_paste" });
  let warning: string | undefined;
  if (l0 && looksLikePastedBlock(l0)) {
    warning = "instruction looks like pasted code/log content; by default --context/stdin is treated as L3 data. Pass it via --context to split explicitly.";
  }
  return { l0, l3, ...(warning ? { warning } : {}) };
}
