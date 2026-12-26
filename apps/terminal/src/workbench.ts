import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  loadNamedTheme,
  resolveBuiltinTheme,
  resolveTheme,
  type ResolvedTheme,
  type ThemePalette,
} from "@capsa/terminal-ui";
import type { CliRuntime } from "@capsa/cli";

/**
 * Shared helpers for the line-mode and full-screen workbenches: theme
 * resolution from `ui.yaml` + `themes/`, git branch detection, and compact
 * tool-argument summaries.
 */
export interface WorkbenchThemeResult {
  resolved: ResolvedTheme;
  themeName: string;
  warnings: string[];
}

function detectTerminalBackground(env: NodeJS.ProcessEnv): "dark" | "light" {
  const fgbg = env.COLORFGBG;
  if (fgbg) {
    const parts = fgbg.split(";");
    const bg = Number(parts[parts.length - 1]);
    if (Number.isFinite(bg) && bg >= 7) return "light";
  }
  return "dark";
}

export function resolveWorkbenchTheme(
  runtime: CliRuntime,
  opts: { env?: NodeJS.ProcessEnv; themeName?: string; noColor?: boolean; terminalBackground?: "dark" | "light" } = {},
): WorkbenchThemeResult {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.env ?? {}) };
  if (opts.noColor === true) env.NO_COLOR = "1";
  else if (opts.noColor === false) delete env.NO_COLOR;
  const warnings: string[] = [];
  const envTheme = env.CAPSA_THEME?.trim();
  const themeName = (opts.themeName ?? envTheme ?? runtime.uiConfig.theme ?? "auto").trim() || "auto";
  const background = opts.terminalBackground ?? detectTerminalBackground(env);
  let palette: ThemePalette | undefined;
  let baseMode: "dark" | "light" = background;
  if (themeName !== "auto" && themeName !== "dark" && themeName !== "light") {
    const loaded = loadNamedTheme(runtime.paths.themes, themeName, background);
    if (loaded) {
      palette = loaded.palette;
      baseMode = loaded.base;
      warnings.push(...loaded.warnings);
    } else {
      const builtin = resolveBuiltinTheme(themeName);
      if (builtin) {
        palette = builtin.palette;
        baseMode = builtin.base;
      } else {
        warnings.push(`theme '${themeName}' not found in ${runtime.paths.themes}; using ${background}`);
      }
    }
  } else if (themeName === "dark" || themeName === "light") {
    baseMode = themeName;
  }
  const resolved = resolveTheme({
    env,
    terminalBackground: baseMode,
    configTheme: baseMode,
    ...(palette ? { palette } : {}),
  });
  return { resolved, themeName, warnings };
}

/** Best-effort git branch name without spawning a process (walks up to .git/HEAD). */
export function detectGitBranch(workspaceRoot: string): string {
  let dir = resolve(workspaceRoot);
  for (let depth = 0; depth < 8; depth += 1) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        let gitDir = dotGit;
        if (st.isFile()) {
          const pointer = readFileSync(dotGit, "utf8").trim();
          const m = /^gitdir:\s*(.+)$/.exec(pointer);
          if (!m) return "main";
          gitDir = resolve(dir, m[1]!);
        }
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        if (ref) return ref[1]!;
        if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
      } catch {
        return "main";
      }
      return "main";
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "main";
}

/** One-line argument summary for tool capsules (`read src/db/pool.ts:1-120`). */
export function summarizeToolArgs(toolName: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = a[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return undefined;
  };
  switch (toolName) {
    case "read_file":
    case "write_file":
    case "edit_file": {
      const path = pick("path", "file") ?? "";
      if (toolName === "read_file" && typeof a.start_line === "number") {
        return `${path}:${a.start_line}${typeof a.end_line === "number" ? `-${a.end_line}` : ""}`;
      }
      return path;
    }
    case "list_dir":
      return pick("path") ?? ".";
    case "search_text":
      return `${pick("pattern") ?? ""}${pick("path") ? ` in ${pick("path")}` : ""}`;
    case "run_command":
      return pick("command") ?? "";
    case "todo_update":
      return `${Array.isArray(a.todos) ? a.todos.length : 0} items`;
    case "load_skill":
      return pick("name") ?? "";
    case "artifact_read":
      return pick("artifact_id") ?? "";
    case "record_decision":
      return (pick("text") ?? "").slice(0, 60);
    case "propose_constraint":
      return (pick("text") ?? "").slice(0, 60);
    case "delegate":
      return (pick("brief") ?? pick("task") ?? "").slice(0, 60);
    default: {
      const direct = pick("path", "command", "query", "url", "name");
      if (direct) return direct.slice(0, 80);
      const keys = Object.keys(a);
      return keys.length > 0 ? keys.slice(0, 3).join(",") : "";
    }
  }
}
