import { completionScript, TOP_LEVEL_COMMANDS } from "./completion.ts";
import { defaultIO, withRuntime, type CliIO } from "./commands/common.ts";
import {
  cmdAudit,
  cmdBreaker,
  cmdConstraint,
  cmdExport,
  cmdGoal,
  cmdGrants,
  cmdResume,
  cmdRun,
  cmdScope,
  cmdSessions,
  cmdStatus,
  cmdUndo,
} from "./commands/tasks.ts";
import {
  cmdCommands,
  cmdConnect,
  cmdDocs,
  cmdDoctor,
  cmdModel,
  cmdPlan,
  cmdSkill,
  cmdThinking,
  cmdTools,
} from "./commands/config.ts";

export type { CliIO };

const USAGE = `Capsa - Context-First Secure Agent Harness

Usage:
  capsa run -p "<instruction>" [options]        Run a task headlessly (JSON/JSONL on stdout)
      --output json|jsonl|text (default text)   Output format (default json when non-TTY? text here)
      --plan                                    Start in PLAN (read-only) mode
      --model <id>                              Override the main model
      --thinking off|low|medium|high            Reasoning depth
      --max-usd <n>                             Task budget in USD
      --on-ask deny|fail                        Behavior when policy says ASK (default deny)
      --context <text>                          Add L3 pasted context (repeatable)
      --max-turns <n>                           Max agent turns
      --timeout <ms>                            Wall-clock timeout
      --workspace <dir>                         Workspace root (default cwd)
  capsa resume <task_id> [-p "<instruction>" ...]  Resume a task (optionally with a new prompt)
  capsa undo [--task <id>] [--yes]              Restore files from the latest write checkpoint
  capsa status [--task <id>]                    Show task, sandbox badge and policy digest
  capsa sessions [query]                        List/search sessions
  capsa goal show | capsa goal set "<text>"     Show or update the task goal
  capsa scope list | scope add|rm <target>      Authorized network scope (domains/IPs/CIDR)
  capsa model list | capsa model set <id>       List or select the main model
  capsa thinking [off|low|medium|high]          Show or validate thinking depth
  capsa plan [on|off]                           Set task execution mode
  capsa constraint add "<text>" | list | confirm <proposalId> | revoke <itemId>
  capsa grants list | revoke <grantId|all>
  capsa breaker status | reset
  capsa skill list | show <name> | pin <name>
  capsa docs [confirm <CAPSA.md|AGENTS.md>]     Review/pin project docs (CAPSA.md/AGENTS.md)
  capsa audit verify | list
  capsa export [task_id] [--out file]           Export full task transcript/ledger/audit as JSON
  capsa connect [provider] [key] | connect mcp list|add|rm|enable|disable|test
  capsa tools [--json]                          List built-in, custom, extension and MCP tools
  capsa commands [--json]                       List built-in slash commands and custom prompt templates
  capsa doctor                                  Show policy digest, sandbox capabilities and config paths
  capsa completion zsh|bash|fish                Print a shell completion script

Customization (user config dir ~/.config/capsa, 0700):
  models.yaml       models + custom providers (api: openai|anthropic|mock|ollama, base_url, api_key_env)
  tools.yaml        declarative command tools (argv templates, JSON schema, idempotency_class)
  extensions/*.mjs  JS/TS extensions registering tools and /commands
  commands/*.md     prompt templates exposed as /name ($ARGUMENTS, $1..$9)
  themes/*.yaml     custom palettes; ui.yaml theme/keybindings/sidebar/diff settings
  APPEND_SYSTEM.md  extra system prompt; SYSTEM.md custom persona (security rules always kept)
  mcp.yaml          MCP stdio servers (pinned argv/exe hashes, enabled explicitly)
`;

const COMMAND_HELP: Record<string, string> = {
  run: `Usage: capsa run -p "<instruction>" [options]

Run a task headlessly; results stream to stdout as text, JSON or JSONL.

Options:
  -p, --prompt <text>        Instruction to execute (positional text also works)
  -o, --output <format>      Output format: json|jsonl|text (default text)
      --json                 Shorthand for --output json
      --plan                 Start in PLAN (read-only) mode
  -m, --model <id>           Override the main model
      --thinking <level>     Reasoning depth: off|low|medium|high
      --max-usd <n>          Task budget in USD
      --on-ask <mode>        Behavior when policy says ASK: deny|fail (default deny)
      --context <text>       Add L3 pasted context (repeatable)
      --max-turns <n>        Max agent turns
      --timeout <ms>         Wall-clock timeout
  -w, --workspace <dir>      Workspace root (default cwd)
      --title <text>         Task title
      --task <id>            Attach the turn to an existing task
`,
  resume: `Usage: capsa resume <task_id> [-p "<instruction>" ...]

Without -p: print a JSON summary (ledger, todos, pending tool calls).
With -p: recover pending tool calls and continue the task with a new turn.

Options:
  -p, --prompt <text>        New instruction for the resumed task
  -o, --output <format>      Output format: json|jsonl|text
      --plan                 Start the new turn in PLAN mode
  -m, --model <id>           Override the main model
      --thinking <level>     Reasoning depth: off|low|medium|high
      --max-usd <n>          Task budget in USD
      --on-ask <mode>        Behavior when policy says ASK: deny|fail
      --context <text>       Add L3 pasted context (repeatable)
      --timeout <ms>         Wall-clock timeout
  -w, --workspace <dir>      Workspace root (default cwd)
      --task <id>            Task id (alternative to the positional)
`,
  undo: `Usage: capsa undo [--task <id>] [--yes] [--force]

Restore files from the latest write checkpoint of a task.

Options:
      --task <id>            Task id (default: latest task in this workspace)
      --yes, --force         Force restore when external edits conflict
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  status: `Usage: capsa status [--task <id>] [--json]

Show the task summary, sandbox badge, security badge and policy digest.

Options:
      --task <id>            Task id (default: latest task in this workspace)
      --json                 Emit JSON (the default payload is JSON)
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  sessions: `Usage: capsa sessions [query] [--limit <n>] [--json]

List or search sessions for the workspace.

Options:
      --limit <n>            Max rows (default 20)
      --json                 Emit JSON
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  goal: `Usage: capsa goal show | capsa goal set "<text>" [--task <id>]

Show or update the task goal (bumps constraints_version).

Options:
      --task <id>            Task id (default: latest task in this workspace)
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  model: `Usage: capsa model list|set|add|rm|providers [options]

Manage models and providers stored in ~/.config/capsa/models.yaml.

Subcommands:
  list                       List models, providers and routing (default)
  set <model-id>             Select the main model
  add <id> --provider <p>     Add or replace a model entry
  rm <model-id>              Remove a model
  providers                  List resolved provider configuration (incl. built-in presets)

Options:
      --json                 Emit JSON (list)
      --provider <id>        Provider id (add)
      --api <dialect>        openai|anthropic|mock|ollama (add)
      --base-url <url>       Provider base URL (add)
      --api-key-env <VAR>    Env var holding the API key (add)
      --egress <class>       local|private_enterprise|public_cloud (add)
      --context <n>          Context limit in tokens (add)
      --quality-window <n>   Quality window in tokens (add)
      --price-input <n>      USD per 1M input tokens (add)
      --price-cached <n>     USD per 1M cached tokens (add)
      --price-output <n>     USD per 1M output tokens (add)
      --header "K: V"        Extra HTTP header (repeatable, add)
      --reasoning            Model supports reasoning (add)
      --vision               Model supports vision (add)
      --no-cache             Disable prompt caching (add)
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  thinking: `Usage: capsa thinking [off|low|medium|high]

Show the available thinking levels or validate one.

Options:
      --task <id>            Task id (accepted for symmetry)
`,
  plan: `Usage: capsa plan [on|off|plan|exec] [--task <id>]

Set the task execution mode (toggles when no argument is given).

Options:
      --task <id>            Task id (default: latest task in this workspace)
`,
  constraint: `Usage: capsa constraint <subcommand> [args] [--task <id>]

Subcommands:
  list                       Show goal, constraints, decisions and facts (default)
  add "<text>"              Add a user constraint
  confirm <proposalId>      Confirm a pending constraint proposal
  revoke <itemId>           Revoke a ledger item

Options:
      --task <id>            Task id (default: latest task in this workspace)
`,
  grants: `Usage: capsa grants list | capsa grants revoke <grantId|all> [--task <id>]

List or revoke approval grants for a task.

Options:
      --task <id>            Task id (default: latest task in this workspace)
`,
  breaker: `Usage: capsa breaker status | reset [--task <id>]

Show or reset the circuit breaker state.

Options:
      --task <id>            Task id (default: latest task in this workspace)
`,
  skill: `Usage: capsa skill list | show <name> | pin <name> [-w <dir>]

List installed skills, render one, or pin a workspace skill.

Options:
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  docs: `Usage: capsa docs [list|confirm <CAPSA.md|AGENTS.md>] [-w <dir>]

Review project docs (CAPSA.md/AGENTS.md) and pin their hashes.

Options:
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  audit: `Usage: capsa audit verify | list [--task <id>] [--json]

Verify the hash chain of audit rows or list them.

Options:
      --task <id>            Task id (default: latest task in this workspace)
      --json                 Emit JSON (list)
`,
  export: `Usage: capsa export [task_id] [--out <file>] [--format json|jsonl|md]

Export the full task transcript, ledger and audit trail.

Options:
  -f, --format <fmt>         json|jsonl|md (default json)
      --out <file>           Write to a file instead of stdout
      --task <id>            Task id (alternative to the positional)
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  connect: `Usage: capsa connect [provider] [key] | capsa connect mcp <subcommand> | capsa connect import opencode [--dry-run]

Store provider credentials in the secret broker or manage MCP servers.

Providers (built-in presets: deepseek, qwen, moonshot, zhipu, minimax, baichuan,
stepfun, hunyuan, doubao, siliconflow, yi, openai, anthropic, gemini, mistral,
xai, groq, openrouter, together, fireworks, perplexity, opencode, ollama,
lmstudio, vllm):
  capsa connect                       Show credential status for each provider
  capsa connect <provider> <api-key>   Store a credential
  capsa connect <provider>            Check whether a credential exists

Import (read-only discovery; API keys only, OAuth is never copied):
  connect import opencode --dry-run   Show what would be imported
  connect import opencode            Store the discovered API keys

MCP (mcp.yaml, pinned argv/exe hashes):
  connect mcp list                    List configured servers
  connect mcp add <id> -- <cmd...>     Add a server (disabled, pinned)
  connect mcp rm|enable|disable <id>   Manage a server
  connect mcp test <id>                Start it and list its tools
  connect mcp health|verify           Show pin health

Options:
      --dry-run              Do not store credentials (import)
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  tools: `Usage: capsa tools [--json]

List built-in, custom, extension and MCP tools.

Options:
      --json                 Emit JSON
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  commands: `Usage: capsa commands [--json]

List built-in slash commands, custom prompt templates and extension commands.

Options:
      --json                 Emit JSON
  -w, --workspace <dir>      Workspace root (default cwd)
`,
  doctor: `Usage: capsa doctor

Print policy digest, sandbox capabilities, model routing, providers and config paths as JSON.
`,
};

function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

function suggestCommand(input: string): string | undefined {
  let best: { command: string; distance: number } | undefined;
  for (const candidate of TOP_LEVEL_COMMANDS) {
    const distance = levenshtein(input, candidate);
    if (distance <= 2 && (!best || distance < best.distance)) best = { command: candidate, distance };
  }
  return best?.command;
}

export async function runCli(argv: string[], io: CliIO = defaultIO()): Promise<number> {
  const out = (s: string): void => io.stdout(s.endsWith("\n") ? s : `${s}\n`);
  const err = (s: string): void => io.stderr(s.endsWith("\n") ? s : `${s}\n`);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || (argv[0] === "help" && argv.length === 1)) {
    io.stdout(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "version") {
    out("capsa 0.1.0");
    return 0;
  }
  const command = argv[0]!;
  const rest = argv.slice(1);
  // Per-command help: `capsa help <command>`, `capsa <command> --help|-h`.
  const helpTarget = command === "help" ? rest[0] : undefined;
  const separator = rest.indexOf("--");
  const helpFlagIndex = rest.findIndex((a) => a === "--help" || a === "-h");
  const wantsHelp = helpTarget !== undefined || (helpFlagIndex >= 0 && (separator === -1 || helpFlagIndex < separator));
  if (wantsHelp) {
    const target = helpTarget ?? command;
    io.stdout(COMMAND_HELP[target] ?? USAGE);
    return 0;
  }
  try {
    switch (command) {
      case "run":
        return await cmdRun(rest, io, out, err);
      case "resume":
        return await cmdResume(rest, io, out, err);
      case "undo":
        return await cmdUndo(rest, io, out, err);
      case "status":
        return await withRuntime(rest, io, async (rt) => cmdStatus(rt, rest, out, err));
      case "sessions":
        return await cmdSessions(rest, io, out, err);
      case "goal":
        return await withRuntime(rest, io, async (rt) => cmdGoal(rt, rest, out, err));
      case "scope":
        return await withRuntime(rest, io, async (rt) => cmdScope(rt, rest, out, err));
      case "model":
        return await cmdModel(rest, io, out, err);
      case "thinking":
        return await withRuntime(rest, io, async (rt) => cmdThinking(rt, rest, out, err));
      case "plan":
        return await withRuntime(rest, io, async (rt) => cmdPlan(rt, rest, out, err));
      case "constraint":
        return await withRuntime(rest, io, async (rt) => cmdConstraint(rt, rest, out, err));
      case "grants":
        return await withRuntime(rest, io, async (rt) => cmdGrants(rt, rest, out, err));
      case "breaker":
        return await withRuntime(rest, io, async (rt) => cmdBreaker(rt, rest, out, err));
      case "skill":
        return await withRuntime(rest, io, async (rt) => cmdSkill(rt, rest, out, err));
      case "docs":
        return await withRuntime(rest, io, async (rt) => cmdDocs(rt, rest, out, err));
      case "audit":
        return await withRuntime(rest, io, async (rt) => cmdAudit(rt, rest, out, err));
      case "export":
        return await withRuntime(rest, io, async (rt) => cmdExport(rt, rest, out, err));
      case "connect":
        return await withRuntime(rest, io, async (rt) => cmdConnect(rt, rest, out, err, io));
      case "tools":
        return await withRuntime(rest, io, async (rt) => cmdTools(rt, rest, out));
      case "commands":
        return await withRuntime(rest, io, async (rt) => cmdCommands(rt, rest, out));
      case "doctor":
        return await withRuntime(rest, io, async (rt) => cmdDoctor(rt, out));
      case "completion": {
        const shell = rest[0];
        const script = shell ? completionScript(shell) : undefined;
        if (!script) {
          err(`completion requires a shell: zsh|bash|fish${shell ? ` (got '${shell}')` : ""}`);
          return 1;
        }
        io.stdout(script);
        return 0;
      }
      default: {
        const suggestion = suggestCommand(command);
        err(`unknown command: ${command}`);
        if (suggestion) err(`Did you mean '${suggestion}'? Run 'capsa help' for usage.`);
        else err("Run 'capsa help' for usage.");
        return 1;
      }
    }
  } catch (e) {
    err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

