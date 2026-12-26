import type { ExecRequest, ExecResult, SandboxBackend, SandboxHandle } from "@capsa/shared-types";

/** Environment hardening applied to every runtime git invocation (spec §7.12). */
export const GIT_HARDENING_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/bin/true",
  SSH_ASKPASS: "/bin/true",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_EDITOR: "/bin/true",
  GIT_SEQUENCE_EDITOR: "/bin/true",
  GIT_SSH_COMMAND: "false",
  GCM_INTERACTIVE: "never",
  LC_ALL: "C",
});

/** Full config-disable prefix prepended before the whitelisted subcommand. */
export const HARDENED_GIT_CONFIG_ARGS: readonly string[] = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.allow=never",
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
  "-c",
  "credential.helper=",
  "-c",
  "safe.directory=*",
]);

/** Fixed whitelist of git subcommands used by the runtime. */
export const GIT_SUBCOMMAND_ALLOWLIST: ReadonlySet<string> = new Set([
  "status",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "diff",
  "diff-tree",
  "diff-index",
  "show",
  "log",
  "cat-file",
  "rev-list",
  "for-each-ref",
  "show-ref",
  "update-ref",
  "name-rev",
  "describe",
  "hash-object",
  "read-tree",
  "write-tree",
  "merge-tree",
  "apply",
  "worktree",
  "add",
  "commit",
  "restore",
  "reset",
  "checkout",
  "switch",
  "stash",
  "branch",
  "tag",
  "init",
  "fsck",
]);

/** Options that must never be accepted from model/external input. */
const FORBIDDEN_GIT_OPTIONS = new Set([
  "-c",
  "-C",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--exec",
  "--ext-diff",
  "--textconv",
  "--filters",
  "--recurse-submodules",
  "--no-index",
]);

export class GitArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitArgError";
  }
}

function isForbiddenGitOption(arg: string): boolean {
  if (arg.startsWith("-c") && arg !== "-c" && !arg.startsWith("--")) return true;
  if (arg.startsWith("--config-env=")) return true;
  if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) return true;
  if (arg.startsWith("--exec-path=") || arg.startsWith("--upload-pack=") || arg.startsWith("--receive-pack=")) return true;
  if (arg.startsWith("--exec=")) return true;
  if (arg.startsWith("--config=") || arg === "--config") return true;
  const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
  return FORBIDDEN_GIT_OPTIONS.has(name);
}

/** Validate subcommand + arguments; rejects any config/exec vector. */
export function validateGitSubcommandAndArgs(args: readonly string[]): { subcommand: string; rest: string[] } {
  if (args.length === 0) throw new GitArgError("git subcommand is required");
  const subcommand = args[0]!;
  if (subcommand.startsWith("-")) {
    throw new GitArgError(`global git option not allowed: ${subcommand}`);
  }
  if (!GIT_SUBCOMMAND_ALLOWLIST.has(subcommand)) {
    throw new GitArgError(`git subcommand not allowlisted: ${subcommand}`);
  }
  const rest: string[] = [];
  let afterDoubleDash = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.includes("\0")) throw new GitArgError("git argument contains NUL byte");
    if (arg === "--") {
      afterDoubleDash = true;
      rest.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && isForbiddenGitOption(arg)) {
      throw new GitArgError(`forbidden git option: ${arg}`);
    }
    rest.push(arg);
  }
  return { subcommand, rest };
}

/** Build the complete hardened git argv (`git` binary excluded). */
export function buildHardenedGitArgs(args: readonly string[]): string[] {
  const { subcommand, rest } = validateGitSubcommandAndArgs(args);
  return [...HARDENED_GIT_CONFIG_ARGS, subcommand, ...rest];
}

/** Merge hardening env on top of explicit env (hardening always wins). */
export function hardenedGitEnv(env: Record<string, string> = {}): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:http|https|all|no)_proxy$/i.test(key)) continue;
    cleaned[key] = value;
  }
  return { ...cleaned, ...GIT_HARDENING_ENV };
}

export interface HardenedGitDeps {
  sandbox: SandboxBackend;
  handle: SandboxHandle;
  /** Working directory (inside the sandbox workspace). */
  cwd: string;
  gitBinary?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/**
 * Hardened git wrapper: always executed through the `SandboxBackend` using the
 * fixed config-disable prefix and a whitelisted subcommand.
 */
export class HardenedGit {
  private readonly gitBinary: string;

  constructor(private readonly deps: HardenedGitDeps) {
    this.gitBinary = deps.gitBinary ?? "git";
  }

  /** Hardening env that will be applied to the sandbox handle. */
  get env(): Record<string, string> {
    return hardenedGitEnv({ ...this.deps.handle.spec.env, ...(this.deps.env ?? {}) });
  }

  buildExecRequest(args: readonly string[], overrides: Partial<ExecRequest> = {}): ExecRequest {
    // Apply hardening env onto the sandbox handle's spec before execution.
    this.deps.handle.spec.env = this.env;
    return {
      argv: [this.gitBinary, ...buildHardenedGitArgs(args)],
      cwd: overrides.cwd ?? this.deps.cwd,
      stdin: overrides.stdin,
      timeoutMs: overrides.timeoutMs ?? this.deps.timeoutMs,
      maxOutputBytes: overrides.maxOutputBytes ?? this.deps.maxOutputBytes,
    };
  }

  async run(args: readonly string[], overrides: Partial<ExecRequest> = {}): Promise<ExecResult> {
    const request = this.buildExecRequest(args, overrides);
    return await this.deps.sandbox.execute(this.deps.handle, request);
  }
}

export function createHardenedGit(deps: HardenedGitDeps): HardenedGit {
  return new HardenedGit(deps);
}
