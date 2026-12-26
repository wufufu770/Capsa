import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * User-authoritative configuration directory (spec §1.4, ADR-006).
 *
 * Everything security-relevant (policy.yaml, models.yaml, mcp.yaml, pins.yaml,
 * hooks.yaml, skills/, credentials.enc) lives in `~/.config/capsa/` (0700),
 * overridable with CAPSA_HOME for tests. A workspace can only ship a
 * policy.yaml that TIGHTENS the user policy; it can never register hooks,
 * MCP servers, models, or pins.
 */
export interface ConfigPaths {
  home: string;
  policy: string;
  models: string;
  mcp: string;
  pins: string;
  hooks: string;
  ui: string;
  skills: string;
  /** Optional skills configuration (e.g. skills.disabled). */
  skillsConfig: string;
  credentials: string;
  stateDir: string;
  /** Custom declarative tools (`tools.yaml`). */
  tools: string;
  /** Custom extension modules (`extensions/*.mjs|js|ts`). */
  extensions: string;
  /** Prompt templates exposed as `/name` commands (`commands/*.md`). */
  commands: string;
  /** Alias directory for prompt templates (`prompts/*.md`, pi-compatible). */
  prompts: string;
  /** Custom theme palettes (`themes/<name>.yaml|json`). */
  themes: string;
  /** User keybinding overrides (`keybindings.yaml`). */
  keybindings: string;
  /** Extra system prompt appended to every main session (`APPEND_SYSTEM.md`). */
  appendSystem: string;
  /** Full user system prompt override (`SYSTEM.md`). */
  system: string;
}

export function resolveConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CAPSA_HOME && env.CAPSA_HOME.trim().length > 0) return env.CAPSA_HOME;
  return join(env.HOME || homedir(), ".config", "capsa");
}

export function configPaths(env: NodeJS.ProcessEnv = process.env): ConfigPaths {
  const home = resolveConfigHome(env);
  return {
    home,
    policy: join(home, "policy.yaml"),
    models: join(home, "models.yaml"),
    mcp: join(home, "mcp.yaml"),
    pins: join(home, "pins.yaml"),
    hooks: join(home, "hooks.yaml"),
    ui: join(home, "ui.yaml"),
    skills: join(home, "skills"),
    skillsConfig: join(home, "skills.yaml"),
    credentials: join(home, "credentials.enc"),
    stateDir: join(home, "state"),
    tools: join(home, "tools.yaml"),
    extensions: join(home, "extensions"),
    commands: join(home, "commands"),
    prompts: join(home, "prompts"),
    themes: join(home, "themes"),
    keybindings: join(home, "keybindings.yaml"),
    appendSystem: join(home, "APPEND_SYSTEM.md"),
    system: join(home, "SYSTEM.md"),
  };
}

/** Create the config home (and state dir) with 0700 permissions. */
export function ensureConfigHome(paths: ConfigPaths): void {
  for (const dir of [paths.home, paths.stateDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // chmod may be unsupported on some filesystems (e.g. Windows).
    }
  }
  // Existing installs may predate the private-directory policy. Tighten
  // database/config files on every startup without touching their contents.
  const privateFiles = [paths.models, paths.credentials, join(paths.stateDir, "state.db")];
  try {
    for (const entry of readdirSync(paths.stateDir)) {
      if (/^state\.db(?:-wal|-shm|\.bak-.+)?$/.test(entry)) privateFiles.push(join(paths.stateDir, entry));
    }
  } catch {
    // The state directory may not be readable on a degraded filesystem.
  }
  for (const file of privateFiles) {
    if (!existsSync(file)) continue;
    try {
      chmodSync(file, 0o600);
    } catch {
      // Best effort: startup must remain usable on filesystems without chmod.
    }
  }
}

export function isPrivateDir(path: string): boolean {
  if (!existsSync(path)) return false;
  const mode = statSync(path).mode & 0o777;
  return (mode & 0o077) === 0;
}

/** Workspace-local config dir (`.capsa`) - project policy can only tighten. */
export function workspaceConfigDir(workspaceRoot: string): string {
  return join(workspaceRoot, ".capsa");
}
