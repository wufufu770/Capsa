#!/usr/bin/env node
import { runTerminalMain } from "./index.ts";

/**
 * Single user-facing entry point: `capsa` opens the interactive TUI.
 *
 * Capsa only supports TUI mode. The former `--headless` / `--line` switches
 * (and the CAPSA_HEADLESS / CAPSA_HEADLESS_COMMAND / CAPSA_LINE_MODE
 * environment variables) are no longer entry points: passing `--headless` or
 * `--line` is rejected with a non-zero exit code, and the environment
 * variables are ignored.
 *
 * Supported options: `-w`/`--workspace <dir>`, `--plan`, `--alt`, `--skip`.
 */
const args = process.argv.slice(2);
let workspace: string | undefined;
const rejected: string[] = [];

const isRejectedFlag = (arg: string): boolean =>
  arg === "--headless" || arg.startsWith("--headless=") || arg === "--line" || arg.startsWith("--line=");

for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (isRejectedFlag(arg)) {
    rejected.push(arg.split("=")[0]!);
    continue;
  }
  if (arg === "--workspace" || arg === "-w") {
    workspace = args[++i];
    continue;
  }
  if (arg === "--alt") {
    process.env.CAPSA_TUI_ALT = "1";
    continue;
  }
  if (arg === "--skip" || arg === "--dangerously-skip-permissions") {
    process.env.CAPSA_APPROVAL_MODE = "skip";
    continue;
  }
  if (arg === "--plan") {
    process.env.CAPSA_APPROVAL_MODE = "plan";
    continue;
  }
}

if (rejected.length > 0) {
  process.stderr.write(`capsa: 仅支持 TUI 模式 (TUI only); unsupported option: ${[...new Set(rejected)].join(", ")}\n`);
  process.exitCode = 2;
} else {
  // Legacy mode switches must not change the entry point.
  delete process.env.CAPSA_HEADLESS;
  delete process.env.CAPSA_HEADLESS_COMMAND;
  delete process.env.CAPSA_LINE_MODE;
  runTerminalMain(workspace)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
