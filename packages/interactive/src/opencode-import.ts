import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderApi } from "@capsa/shared-types";
import { findProviderPreset } from "./provider-presets.ts";

/**
 * Read-only discovery of an existing opencode installation (spec §9.2).
 *
 * Capsa only ever copies plain API keys that the user already stored in
 * opencode; OAuth access/refresh tokens are refused with a warning so a
 * subscription login can never be replayed by Capsa. Secrets are returned in
 * the plan and are never printed or logged by this module.
 */
export interface OpencodeProviderPlan {
  id: string;
  api?: ProviderApi;
  baseUrl?: string;
  apiKey?: string;
  apiKeySource?: string;
  models: string[];
}

export interface OpencodeImportPlan {
  providers: OpencodeProviderPlan[];
  warnings: string[];
  sourceFiles: string[];
}

export interface ReadOpencodeOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const MAX_JSON_BYTES = 1024 * 1024;

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value : undefined;
}

function readJsonObject(file: string, warnings: string[]): Record<string, unknown> | undefined {
  try {
    if (!existsSync(file)) return undefined;
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      warnings.push(`opencode: refusing symlink or non-file ${file}`);
      return undefined;
    }
    if (st.size > MAX_JSON_BYTES) {
      warnings.push(`opencode: ${file} is larger than 1MB; ignored`);
      return undefined;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      warnings.push(`opencode: ${file} is not a JSON object; ignored`);
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    warnings.push(`opencode: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function apiFromNpm(npm: unknown): ProviderApi | undefined {
  if (typeof npm !== "string") return undefined;
  const id = npm.toLowerCase();
  if (id.includes("anthropic")) return "anthropic";
  if (id.includes("openai")) return "openai";
  return undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Discover opencode providers, models and API keys without mutating anything. */
export function readOpencodeInstall(opts: ReadOpencodeOptions = {}): OpencodeImportPlan {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const sourceFiles: string[] = [];
  try {
    const home = opts.homeDir ?? nonEmpty(env.HOME) ?? homedir();
    const dataHome = nonEmpty(env.XDG_DATA_HOME) ?? join(home, ".local", "share");
    const configHome = nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, ".config");
    const authPath = join(dataHome, "opencode", "auth.json");
    const configPath = join(configHome, "opencode", "opencode.json");

    const auth = readJsonObject(authPath, warnings);
    if (auth) sourceFiles.push(authPath);
    const config = readJsonObject(configPath, warnings);
    if (config) sourceFiles.push(configPath);

    const plans = new Map<string, OpencodeProviderPlan>();
    const ensure = (id: string): OpencodeProviderPlan => {
      let plan = plans.get(id);
      if (!plan) {
        plan = { id, models: [] };
        plans.set(id, plan);
      }
      return plan;
    };

    // 1) Config: provider.<id>.{ npm, options.baseURL, models }.
    const configProviders = asObject(config?.provider);
    for (const [id, raw] of Object.entries(configProviders ?? {})) {
      const entry = asObject(raw);
      if (!entry) continue;
      const plan = ensure(id);
      const api = apiFromNpm(entry.npm);
      if (api) plan.api = api;
      const options = asObject(entry.options);
      const baseURL = options && typeof options.baseURL === "string" ? options.baseURL.trim() : "";
      if (baseURL) plan.baseUrl = baseURL;
      const models = asObject(entry.models);
      if (models) plan.models = Object.keys(models).sort();
    }

    // 2) Auth: only plain API keys are imported; OAuth is refused with a warning.
    for (const [id, raw] of Object.entries(auth ?? {})) {
      const entry = asObject(raw);
      if (!entry) continue;
      const type = typeof entry.type === "string" ? entry.type : "unknown";
      if (type === "oauth") {
        warnings.push(`opencode: provider '${id}' is logged in with oauth; Capsa cannot import OAuth credentials (refresh tokens are never copied) - run 'capsa connect ${id} <api-key>' instead`);
        ensure(id);
        continue;
      }
      if (type !== "api") {
        warnings.push(`opencode: provider '${id}' has unsupported auth type '${type}'; skipped`);
        continue;
      }
      if (typeof entry.key !== "string" || entry.key.trim().length === 0) {
        warnings.push(`opencode: provider '${id}' has an empty api key; skipped`);
        continue;
      }
      const plan = ensure(id);
      plan.apiKey = entry.key.trim();
      plan.apiKeySource = authPath;
    }

    // 3) Fill gaps from built-in presets (auth-only ids, missing api/baseUrl).
    for (const plan of plans.values()) {
      if (plan.api && plan.baseUrl) continue;
      const preset = findProviderPreset(plan.id);
      if (!preset) continue;
      if (!plan.api) plan.api = preset.api;
      if (!plan.baseUrl) plan.baseUrl = preset.baseUrl;
    }

    const providers = [...plans.values()].sort((a, b) => a.id.localeCompare(b.id));
    return { providers, warnings, sourceFiles };
  } catch (err) {
    warnings.push(`opencode: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    return { providers: [], warnings, sourceFiles };
  }
}
