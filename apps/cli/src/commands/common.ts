import { resolve } from "node:path";
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "@capsa/interactive";
import { createRuntime, type CliRuntime } from "../runtime.ts";
import { flagStr, parseArgs, type ParsedArgs } from "../args.ts";

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export function defaultIO(): CliIO {
  return {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    env: process.env,
    cwd: process.cwd(),
  };
}

export function workspaceFlag(parsed: ParsedArgs): string | undefined {
  return flagStr(parsed, "workspace") ?? flagStr(parsed, "w");
}

export async function withRuntime<T>(argv: string[], io: CliIO, fn: (rt: CliRuntime) => Promise<T>): Promise<T> {
  const wsFlagIndex = argv.findIndex((a) => a === "--workspace" || a === "-w");
  const workspace = wsFlagIndex >= 0 ? argv[wsFlagIndex + 1] : undefined;
  const rt = createRuntime({ workspaceRoot: workspace ?? io.cwd, env: io.env });
  try {
    return await fn(rt);
  } finally {
    rt.close();
  }
}

/** Parse a numeric flag, reporting (instead of silently dropping) non-numeric input. */
export function numericFlag(parsed: ParsedArgs, name: string, opts: { min?: number; integer?: boolean } = {}): { value?: number; error?: string } {
  const raw = flagStr(parsed, name);
  if (raw === undefined) return {};
  const value = Number(raw);
  const label = name.replace(/_/g, "-");
  if (raw.trim() === "" || !Number.isFinite(value)) {
    return { error: `invalid --${label} '${raw}'; expected a number` };
  }
  if (opts.min !== undefined && value < opts.min) {
    return { error: `invalid --${label} '${raw}'; expected a number >= ${opts.min}` };
  }
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    return { error: `invalid --${label} '${raw}'; exceeds Number.MAX_SAFE_INTEGER` };
  }
  if (opts.integer && !Number.isInteger(value)) {
    return { error: `invalid --${label} '${raw}'; expected an integer` };
  }
  return { value };
}

export function parseThinking(parsed: ParsedArgs, err: (s: string) => void): ThinkingLevel | undefined | null {
  const raw = flagStr(parsed, "thinking");
  if (!raw) return undefined;
  if (!isThinkingLevel(raw)) {
    err(`invalid --thinking '${raw}'; expected ${THINKING_LEVELS.join("|")}`);
    return null;
  }
  return raw;
}

export const RUN_SPEC = {
  value: ["prompt", "output", "model", "thinking", "max_usd", "on_ask", "context", "workspace", "max_turns", "timeout", "title", "task"],
  bool: ["plan", "json"],
  alias: { p: "prompt", o: "output", w: "workspace", m: "model" },
  repeat: ["context"],
};


export function normalizeOutput(raw: string | undefined, jsonFlag: boolean): "json" | "jsonl" | "text" {
  if (raw === "json" || raw === "jsonl" || raw === "text") return raw;
  if (jsonFlag) return "json";
  return "text";
}

export const RESUME_SPEC = { ...RUN_SPEC, bool: [...RUN_SPEC.bool] };


export function resolveTask(runtime: CliRuntime, parsed: ParsedArgs): import("@capsa/state-store").TaskRow | undefined {
  const id = flagStr(parsed, "task");
  if (id) return runtime.repos.tasks.get(id);
  return runtime.repos.tasks.listByWorkspace(runtime.workspaceReal, 1)[0];
}

