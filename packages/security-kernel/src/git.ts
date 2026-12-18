import { CapsaError } from "@capsa/shared-types";

const WHITELIST = new Set([
  "status",
  "diff",
  "rev-parse",
  "hash-object",
  "update-index",
  "write-tree",
  "commit-tree",
  "update-ref",
  "rev-list",
  "show",
  "add",
  "commit",
]);

/** Fixed config that closes known git execution vectors. Model input cannot add `-c`. */
export const HARDENED_GIT_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.pager=cat",
  "-c",
  "diff.external=",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.clean=",
] as const;

export const HARDENED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

export class GitHygieneError extends CapsaError {
  constructor(message: string) {
    super("GIT_HYGIENE", message);
  }
}

function forbidden(arg: string): boolean {
  return (
    arg === "-c" ||
    arg.startsWith("-c") ||
    arg === "--config-env" ||
    arg.startsWith("--config-env=") ||
    arg === "--git-dir" ||
    arg.startsWith("--git-dir=") ||
    arg === "--work-tree" ||
    arg.startsWith("--work-tree=") ||
    arg === "--exec-path" ||
    arg.startsWith("--exec-path=") ||
    arg === "--super-prefix" ||
    arg.startsWith("--super-prefix=")
  );
}

export function assertSafeGitArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (forbidden(arg)) {
      throw new GitHygieneError(`git argument ${arg} is not allowed.`);
    }
  }
}

export function buildHardenedGitArgv(subcommand: string, args: readonly string[] = []): string[] {
  if (!WHITELIST.has(subcommand)) {
    throw new GitHygieneError(`git ${subcommand} is not in the runtime allow list.`);
  }
  assertSafeGitArgs(args);
  if (subcommand === "update-ref") {
    const ref = args[0];
    if (ref === undefined || !ref.startsWith("refs/capsa/")) {
      throw new GitHygieneError("update-ref may only write refs/capsa/.");
    }
  }
  return ["git", ...HARDENED_GIT_CONFIG, subcommand, ...args];
}
