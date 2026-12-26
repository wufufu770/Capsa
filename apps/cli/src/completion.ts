/** Shell completion scripts for the Capsa CLI (`capsa completion <shell>`). */

export const TOP_LEVEL_COMMANDS: readonly string[] = [
  "run",
  "resume",
  "undo",
  "status",
  "sessions",
  "goal",
  "scope",
  "model",
  "thinking",
  "plan",
  "constraint",
  "grants",
  "breaker",
  "skill",
  "docs",
  "audit",
  "export",
  "connect",
  "tools",
  "commands",
  "doctor",
  "completion",
  "help",
  "version",
];

const COMMAND_SUMMARIES: Record<string, string> = {
  run: "Run a task headlessly",
  resume: "Resume a task (summary or new turn)",
  undo: "Restore files from the latest write checkpoint",
  status: "Show task, sandbox badge and policy digest",
  sessions: "List or search sessions",
  goal: "Show or update the task goal",
  scope: "Authorized network scope (domains/IPs/CIDR)",
  model: "List, add, remove or select models",
  thinking: "Show or set reasoning depth",
  plan: "Set the task execution mode",
  constraint: "Inspect and manage the constraint ledger",
  grants: "List or revoke approval grants",
  breaker: "Show or reset the circuit breaker",
  skill: "List, show or pin skills",
  docs: "Review and pin project docs",
  audit: "Verify or list audit rows",
  export: "Export a task transcript/ledger/audit",
  connect: "Store provider credentials or manage MCP servers",
  tools: "List available tools",
  commands: "List slash commands and prompt templates",
  doctor: "Show environment and policy diagnostics",
  completion: "Print a shell completion script",
  help: "Show usage or per-command help",
  version: "Print the CLI version",
};

export function completionScript(shell: string): string | undefined {
  if (shell === "zsh") return zshCompletion();
  if (shell === "bash") return bashCompletion();
  if (shell === "fish") return fishCompletion();
  return undefined;
}

function zshCompletion(): string {
  const commandEntries = TOP_LEVEL_COMMANDS.map((c) => `    '${c}:${COMMAND_SUMMARIES[c] ?? c}'`).join("\n");
  return `#compdef capsa

_capsa() {
  local -a commands
  commands=(
${commandEntries}
  )

  _arguments -C \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '1:command:->command' \\
    '*::arg:->args'

  case $state in
    command)
      _describe -t commands 'capsa command' commands
      ;;
    args)
      case $words[1] in
        run)
          _arguments \\
            '(-p --prompt)'{-p,--prompt}'[Instruction]:text:' \\
            '(-o --output)'{-o,--output}'[Output format]:format:(json jsonl text)' \\
            '--json[Shorthand for --output json]' \\
            '--plan[Start in PLAN (read-only) mode]' \\
            '(-m --model)'{-m,--model}'[Override the main model]:model:' \\
            '--thinking[Reasoning depth]:level:(off low medium high)' \\
            '--max-usd[Task budget in USD]:usd:' \\
            '--on-ask[Behavior when policy says ASK]:mode:(deny fail)' \\
            '--context[Add L3 pasted context]:text:' \\
            '--max-turns[Max agent turns]:n:' \\
            '--timeout[Wall-clock timeout]:ms:' \\
            '(-w --workspace)'{-w,--workspace}'[Workspace root]:dir:_files -/' \\
            '--title[Task title]:text:' \\
            '--task[Attach to an existing task]:id:'
          ;;
        resume)
          _arguments \\
            '1:task_id:' \\
            '(-p --prompt)'{-p,--prompt}'[New instruction]:text:' \\
            '(-o --output)'{-o,--output}'[Output format]:format:(json jsonl text)' \\
            '--plan[Start the new turn in PLAN mode]' \\
            '(-m --model)'{-m,--model}'[Override the main model]:model:' \\
            '--thinking[Reasoning depth]:level:(off low medium high)' \\
            '--max-usd[Task budget in USD]:usd:' \\
            '--on-ask[Behavior when policy says ASK]:mode:(deny fail)' \\
            '--context[Add L3 pasted context]:text:' \\
            '--timeout[Wall-clock timeout]:ms:' \\
            '(-w --workspace)'{-w,--workspace}'[Workspace root]:dir:_files -/' \\
            '--task[Task id]:id:'
          ;;
        model)
          _arguments \\
            '1:subcommand:(list set add rm providers)' \\
            '--json[Emit JSON]' \\
            '--provider[Provider id]:provider:' \\
            '--api[API dialect]:api:(openai anthropic mock ollama)' \\
            '--base-url[Base URL]:url:' \\
            '--api-key-env[Env var holding the key]:var:' \\
            '--egress[Egress class]:class:(local private_enterprise public_cloud)' \\
            '--context[Context limit]:tokens:' \\
            '--quality-window[Quality window]:tokens:' \\
            '--price-input[USD per 1M input tokens]:usd:' \\
            '--price-cached[USD per 1M cached tokens]:usd:' \\
            '--price-output[USD per 1M output tokens]:usd:' \\
            '--header[Extra HTTP header]:header:' \\
            '--reasoning[Model supports reasoning]' \\
            '--vision[Model supports vision]' \\
            '--no-cache[Disable prompt caching]' \\
            '(-w --workspace)'{-w,--workspace}'[Workspace root]:dir:_files -/'
          ;;
        connect)
          _arguments \\
            '1:provider or mcp:' \\
            '2:key or mcp subcommand:(list add rm enable disable health test)' \\
            '(-w --workspace)'{-w,--workspace}'[Workspace root]:dir:_files -/'
          ;;
        export)
          _arguments \\
            '1:task_id:' \\
            '(-f --format)'{-f,--format}'[Export format]:format:(json jsonl md)' \\
            '--out[Write to a file]:file:_files' \\
            '--task[Task id]:id:' \\
            '(-w --workspace)'{-w,--workspace}'[Workspace root]:dir:_files -/'
          ;;
        completion)
          _arguments '1:shell:(zsh bash fish)'
          ;;
      esac
      ;;
  esac
}

_capsa "$@"
`;
}

function bashCompletion(): string {
  const commands = TOP_LEVEL_COMMANDS.join(" ");
  return `# bash completion for capsa
_capsa() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  local commands="${commands}"
  local run_flags="--prompt --output --json --plan --model --thinking --max-usd --on-ask --context --max-turns --timeout --workspace --title --task"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )
    return 0
  fi

  case "\${COMP_WORDS[1]}" in
    run)
      if [[ "\${cur}" == -* ]]; then
        COMPREPLY=( $(compgen -W "\${run_flags}" -- "\${cur}") )
        return 0
      fi
      ;;
    completion)
      COMPREPLY=( $(compgen -W "zsh bash fish" -- "\${cur}") )
      return 0
      ;;
  esac

  COMPREPLY=()
  return 0
}
complete -F _capsa capsa
`;
}

function fishCompletion(): string {
  const lines: string[] = ["# fish completion for capsa", "complete -c capsa -f"];
  for (const c of TOP_LEVEL_COMMANDS) {
    lines.push(`complete -c capsa -n '__fish_use_subcommand' -a ${c} -d '${COMMAND_SUMMARIES[c] ?? c}'`);
  }
  const runFlags = [
    "-l output -x -a 'json jsonl text' -d 'Output format'",
    "-l plan -d 'Start in PLAN (read-only) mode'",
    "-l model -x -d 'Override the main model'",
    "-l thinking -x -a 'off low medium high' -d 'Reasoning depth'",
    "-l max-usd -x -d 'Task budget in USD'",
    "-l on-ask -x -a 'deny fail' -d 'Behavior when policy says ASK'",
    "-l context -x -d 'Add L3 pasted context'",
    "-l max-turns -x -d 'Max agent turns'",
    "-l timeout -x -d 'Wall-clock timeout'",
    "-l workspace -x -d 'Workspace root'",
  ];
  for (const f of runFlags) lines.push(`complete -c capsa -n '__fish_seen_subcommand_from run' ${f}`);
  lines.push("complete -c capsa -n '__fish_seen_subcommand_from completion' -a 'zsh bash fish' -d 'Shell'");
  return `${lines.join("\n")}\n`;
}
