import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPSA_PRODUCT } from "@capsa/shared-types";

const COMMANDS = ["run", "resume", "undo", "status", "connect"] as const;
type CommandName = (typeof COMMANDS)[number];

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export function readCliVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
    version?: string;
  };
  return manifest.version ?? "0.0.0-phase0";
}

export function formatVersion(version = readCliVersion()): string {
  return `${CAPSA_PRODUCT.cli} ${version}\n`;
}

export function helpText(): string {
  return [
    `${CAPSA_PRODUCT.cli} — ${CAPSA_PRODUCT.subtitle}`,
    "",
    "Usage:",
    `  ${CAPSA_PRODUCT.cli} --help`,
    `  ${CAPSA_PRODUCT.cli} --version`,
    `  ${CAPSA_PRODUCT.cli} run [options]`,
    `  ${CAPSA_PRODUCT.cli} resume [<task_id>]`,
    `  ${CAPSA_PRODUCT.cli} undo [<task_id>]`,
    `  ${CAPSA_PRODUCT.cli} status [<task_id>]`,
    `  ${CAPSA_PRODUCT.cli} connect [provider|mcp]`,
    "",
    "Commands:",
    "  run       Run a task from the command line (Phase 1).",
    "  resume    Recover a task with the idempotency contract (Phase 1).",
    "  undo      Roll back harness edits after a checkpoint check (Phase 1).",
    "  status    Show the task and its session security badge (Phase 1).",
    "  connect   Store a provider or MCP credential (Phase 1).",
    "",
    "Phase 0 registers these commands. run, resume, undo, status, and connect",
    "exit 3 until Phase 1 implements them.",
    "",
    `Config directory: ${CAPSA_PRODUCT.configDir}`,
    `Project policy: ${CAPSA_PRODUCT.projectPolicyPath}`,
    `Instruction file: ${CAPSA_PRODUCT.instructionFile} (compatible with ${CAPSA_PRODUCT.compatibleInstructionFile}).`,
    "",
  ].join("\n");
}

export function runCli(argv: readonly string[], io: CliIo = defaultIo): number {
  const positionals: string[] = [];
  let help = false;
  let version = false;
  for (const token of argv) {
    if (token === "--help" || token === "-h") help = true;
    else if (token === "--version" || token === "-V") version = true;
    else if (token.startsWith("-")) continue;
    else positionals.push(token);
  }

  const command = positionals[0];
  if (help || command === "help" || (command === undefined && !version)) {
    io.stdout(helpText());
    return 0;
  }
  if (version && command === undefined) {
    io.stdout(formatVersion());
    return 0;
  }
  if (command === undefined || !isCommand(command)) {
    io.stderr(`Unknown command: ${command ?? "(none)"}\n`);
    io.stderr(`Run ${CAPSA_PRODUCT.cli} --help to see commands.\n`);
    return 1;
  }
  if (version) {
    io.stdout(formatVersion());
    return 0;
  }
  io.stderr(`${command} is registered but not implemented in this build.\n`);
  io.stderr("Next step: Phase 1 implements run, resume, undo, status, and connect.\n");
  return 3;
}

function isCommand(value: string): value is CommandName {
  return (COMMANDS as readonly string[]).includes(value);
}
