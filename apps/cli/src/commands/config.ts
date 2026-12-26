import { join, resolve } from "node:path";
import type { ModelEntry } from "@capsa/shared-types";
import {
  PROVIDER_PRESETS,
  SLASH_COMMANDS,
  THINKING_BUDGETS,
  THINKING_LEVELS,
  confirmProjectDocPin,
  discoverProjectDocs,
  findProviderPreset,
  formatSkillSource,
  isThinkingLevel,
  loadMcpConfig,
  loadModelRegistry,
  loadPins,
  pinMcpServer,
  pinWorkspaceSkill,
  readOpencodeInstall,
  resolveProviderConfig,
  saveMcpConfig,
  saveModelRegistry,
  verifyMcpPin,
} from "@capsa/interactive";
import { McpClient } from "@capsa/agent-core";
import { createRuntime, credentialFromEnv, type CliRuntime } from "../runtime.ts";
import { flagBool, flagList, flagStr, parseArgs } from "../args.ts";
import { resolveTask, withRuntime, workspaceFlag, type CliIO } from "./common.ts";

export async function cmdModel(argv: string[], io: CliIO, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, {
    value: [
      "workspace",
      "provider",
      "api",
      "base_url",
      "api_key_env",
      "egress",
      "context",
      "quality_window",
      "price_input",
      "price_cached",
      "price_output",
      "header",
    ],
    bool: ["json", "reasoning", "vision", "no_cache"],
    alias: { w: "workspace" },
    repeat: ["header"],
  });
  const ws = workspaceFlag(parsed) ?? io.cwd;
  const rt = createRuntime({ workspaceRoot: ws, env: io.env });
  try {
    const sub = parsed.positionals[0] ?? "list";
    if (sub === "list") {
      if (flagBool(parsed, "json")) {
        out(JSON.stringify({ routing: rt.modelRegistry.routing, models: rt.modelRegistry.models, providers: rt.modelRegistry.providers ?? [] }, null, 2));
        return 0;
      }
      const routing = rt.modelRegistry.routing;
      for (const m of rt.modelRegistry.models) {
        const roles = (Object.keys(routing) as (keyof typeof routing)[]).filter((r) => routing[r] === m.id).join(",");
        out(`${m.id.padEnd(28)} ${m.egressClass.padEnd(18)} ctx=${m.contextLimit} win=${m.qualityWindow ?? m.contextLimit} provider=${m.provider} ${roles ? `[${roles}]` : ""}`);
      }
      for (const p of rt.modelRegistry.providers ?? []) {
        out(`provider ${p.id.padEnd(20)} api=${p.api ?? "-"}${p.baseUrl ? ` base_url=${p.baseUrl}` : ""}${p.apiKeyEnv ? ` api_key_env=${p.apiKeyEnv}` : ""}`);
      }
      out(`routing: main=${routing.main} branch=${routing.branch} stage_b=${routing.stageB} compaction=${routing.compaction}`);
      return 0;
    }
    if (sub === "set") {
      const id = parsed.positionals[1];
      if (!id) {
        err("usage: capsa model set <model-id>");
        return 1;
      }
      const loaded = loadModelRegistry(rt.paths.home);
      const entry = loaded.registry.models.find((m) => m.id === id);
      if (!entry) {
        err(`unknown model '${id}'; run 'capsa model list'`);
        return 1;
      }
      const next = { ...loaded.registry, routing: { ...loaded.registry.routing, main: id } };
      saveModelRegistry(join(rt.paths.home, "models.yaml"), next);
      out(`main model set to ${id} (${entry.egressClass}${entry.egressClass !== "local" ? " — tainted context may require confirmation" : ""})`);
      return 0;
    }
    if (sub === "add") {
      const id = parsed.positionals[1];
      const provider = flagStr(parsed, "provider");
      if (!id || !provider) {
        err("usage: capsa model add <id> --provider <provider> [--api openai|anthropic|mock|ollama] [--base-url <url>] [--api-key-env <VAR>] [--egress local|private_enterprise|public_cloud] [--context <n>] [--price-input n --price-cached n --price-output n] [--reasoning] [--vision] [--header 'K: V']");
        return 1;
      }
      const apiRaw = flagStr(parsed, "api");
      if (apiRaw && !["openai", "anthropic", "mock", "ollama"].includes(apiRaw)) {
        err(`invalid --api '${apiRaw}'; expected openai|anthropic|mock|ollama`);
        return 1;
      }
      const egressRaw = flagStr(parsed, "egress");
      const egressClass: ModelEntry["egressClass"] =
        egressRaw === "private_enterprise" ? "private_enterprise" : egressRaw === "public_cloud" ? "public_cloud" : egressRaw === "local" || !egressRaw ? "local" : "public_cloud";
      if (egressRaw && !["local", "private_enterprise", "public_cloud"].includes(egressRaw)) {
        err(`invalid --egress '${egressRaw}'; expected local|private_enterprise|public_cloud`);
        return 1;
      }
      const contextLimit = flagStr(parsed, "context") ? Number(flagStr(parsed, "context")) : 128_000;
      if (!Number.isFinite(contextLimit) || contextLimit <= 0) {
        err("--context must be a positive number");
        return 1;
      }
      const qualityWindow = flagStr(parsed, "quality_window") ? Number(flagStr(parsed, "quality_window")) : Math.min(contextLimit, 128_000);
      if (!Number.isFinite(qualityWindow) || qualityWindow <= 0) {
        err("--quality-window must be a positive number");
        return 1;
      }
      const prices: Record<string, number> = {};
      for (const name of ["price_input", "price_cached", "price_output"]) {
        const raw = flagStr(parsed, name);
        const value = raw === undefined ? 0 : Number(raw);
        if (!Number.isFinite(value) || value < 0) {
          err(`--${name.replace(/_/g, "-")} must be a non-negative number`);
          return 1;
        }
        prices[name] = value;
      }
      const headers: Record<string, string> = {};
      for (const h of flagList(parsed, "header")) {
        const idx = h.indexOf(":");
        if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
      }
      const entry: ModelEntry = {
        id,
        provider,
        egressClass,
        contextLimit,
        qualityWindow,
        supportsReasoning: flagBool(parsed, "reasoning"),
        supportsPromptCache: flagBool(parsed, "no_cache") ? "none" : "automatic",
        pricingPer1mUsd: {
          input: prices.price_input,
          cachedInput: prices.price_cached,
          output: prices.price_output,
        },
        supportsVision: flagBool(parsed, "vision"),
        ...(apiRaw ? { api: apiRaw as ModelEntry["api"] } : {}),
        ...(flagStr(parsed, "base_url") ? { baseUrl: flagStr(parsed, "base_url")! } : {}),
        ...(flagStr(parsed, "api_key_env") ? { apiKeyEnv: flagStr(parsed, "api_key_env")! } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
      const loaded = loadModelRegistry(rt.paths.home);
      const models = loaded.registry.models.filter((m) => m.id !== id);
      const next = { ...loaded.registry, models: [...models, entry] };
      saveModelRegistry(join(rt.paths.home, "models.yaml"), next);
      out(`model '${id}' added (provider=${provider}${apiRaw ? ` api=${apiRaw}` : ""} egress=${egressClass} ctx=${contextLimit}). Use 'capsa model set ${id}' to select it.`);
      return 0;
    }
    if (sub === "rm" || sub === "remove") {
      const id = parsed.positionals[1];
      if (!id) {
        err("usage: capsa model rm <model-id>");
        return 1;
      }
      const loaded = loadModelRegistry(rt.paths.home);
      if (!loaded.registry.models.some((m) => m.id === id)) {
        err(`unknown model '${id}'`);
        return 1;
      }
      const models = loaded.registry.models.filter((m) => m.id !== id);
      const routing = { ...loaded.registry.routing };
      for (const role of Object.keys(routing) as (keyof typeof routing)[]) {
        if (routing[role] === id) routing[role] = models[0]?.id ?? routing[role];
      }
      saveModelRegistry(join(rt.paths.home, "models.yaml"), { ...loaded.registry, models, routing });
      out(`model '${id}' removed from models.yaml`);
      return 0;
    }
    if (sub === "providers") {
      const providers = new Map<string, { api?: string; baseUrl?: string; apiKeyEnv?: string; region?: string; source: string }>();
      for (const p of rt.modelRegistry.providers ?? []) {
        providers.set(p.id, { ...(p.api ? { api: p.api } : {}), ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}), source: "models.yaml providers" });
      }
      for (const m of rt.modelRegistry.models) {
        if (providers.has(m.provider)) continue;
        const resolved = resolveProviderConfig(rt.modelRegistry, m);
        providers.set(m.provider, { ...(resolved.api ? { api: resolved.api } : {}), ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}), ...(resolved.apiKeyEnv ? { apiKeyEnv: resolved.apiKeyEnv } : {}), source: "built-in/model" });
      }
      // Providers with a stored credential (e.g. after 'connect import opencode') are listed too.
      for (const name of await rt.secretBroker.listSecrets().catch(() => [])) {
        if (!providers.has(name)) providers.set(name, { source: "secret-broker" });
      }
      // Built-in presets are always listed; user config (above) wins field by field.
      for (const preset of PROVIDER_PRESETS) {
        const existing = providers.get(preset.id);
        if (!existing) {
          providers.set(preset.id, { api: preset.api, baseUrl: preset.baseUrl, apiKeyEnv: preset.apiKeyEnv, region: preset.region, source: "preset" });
          continue;
        }
        existing.api ??= preset.api;
        existing.baseUrl ??= preset.baseUrl;
        existing.apiKeyEnv ??= preset.apiKeyEnv;
        existing.region ??= preset.region;
      }
      for (const [id, info] of providers) {
        const stored = await rt.secretBroker.getSecret(id).catch(() => null);
        const envKey = credentialFromEnv(id, io.env, info.apiKeyEnv);
        out(
          `${id.padEnd(22)} api=${(info.api ?? "-").padEnd(10)} ${info.baseUrl ? `base_url=${info.baseUrl} ` : ""}${info.apiKeyEnv ? `api_key_env=${info.apiKeyEnv} ` : ""}${info.region ? `region=${info.region} ` : ""}credential=${stored || envKey ? "yes" : "no"} (${info.source})`,
        );
      }
      return 0;
    }
    err(`unknown model subcommand '${sub}'`);
    return 1;
  } finally {
    rt.close();
  }
}

export async function cmdTools(rt: CliRuntime, argv: string[], out: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["workspace"], bool: ["json"], alias: { w: "workspace" } });
  await rt.loadDynamicTools();
  const tools = rt.buildTools();
  if (flagBool(parsed, "json")) {
    out(
      JSON.stringify(
        tools.map((t) => ({
          name: t.name,
          source: t.source ?? "builtin",
          idempotency_class: t.idempotencyClass,
          requires_write_lock: t.requiresWriteLock,
          allowed_in_plan_mode: t.allowedInPlanMode,
          allowed_in_readonly_branch: t.allowedInReadonlyBranch,
          description: t.description,
        })),
        null,
        2,
      ),
    );
    return 0;
  }
  for (const t of tools) {
    out(
      `${t.name.padEnd(28)} ${(t.source ?? "builtin").padEnd(9)} ${t.idempotencyClass.padEnd(22)} ${t.description.slice(0, 70)}`,
    );
  }
  out(`\n${tools.length} tool(s); custom tools: ${rt.paths.tools}; extensions: ${rt.paths.extensions}; MCP: ${rt.paths.mcp}`);
  for (const w of rt.customizationWarnings) out(`warning: ${w}`);
  return 0;
}

export async function cmdCommands(rt: CliRuntime, argv: string[], out: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["workspace"], bool: ["json"], alias: { w: "workspace" } });
  await rt.loadDynamicTools();
  const payload = {
    builtin: SLASH_COMMANDS.map((c) => ({ name: c.name, usage: c.usage, description: c.description })),
    custom: rt.customCommands.map((c) => ({ name: c.name, description: c.description, argument_hint: c.argumentHint, source: c.source, path: c.path })),
    extensions: rt.extensionCommands.map((c) => ({ name: c.name, description: c.description, argument_hint: c.argumentHint, source: c.source })),
  };
  if (flagBool(parsed, "json")) {
    out(JSON.stringify(payload, null, 2));
    return 0;
  }
  for (const c of payload.builtin) out(`${c.usage.padEnd(36)} ${c.description}`);
  if (payload.custom.length > 0) {
    out("\nCustom commands (~/.config/capsa/commands|prompts):");
    for (const c of payload.custom) out(`/${c.name}${c.argument_hint ? ` ${c.argument_hint}` : ""}`.padEnd(36) + ` ${c.description}`);
  }
  if (payload.extensions.length > 0) {
    out("\nExtension commands (~/.config/capsa/extensions):");
    for (const c of payload.extensions) out(`/${c.name}${c.argument_hint ? ` ${c.argument_hint}` : ""}`.padEnd(36) + ` ${c.description}`);
  }
  for (const w of rt.customizationWarnings) out(`warning: ${w}`);
  return 0;
}

export async function cmdThinking(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: [] });
  const level = parsed.positionals[0];
  if (!level) {
    out("Thinking levels: " + THINKING_LEVELS.map((l) => `${l} (${THINKING_BUDGETS[l]} tok)`).join(", ") + " — default medium");
    return 0;
  }
  if (!isThinkingLevel(level)) {
    err(`invalid thinking level '${level}'; expected ${THINKING_LEVELS.join("|")}`);
    return 1;
  }
  void rt;
  out(`thinking=${level} (reasoning budget ${THINKING_BUDGETS[level]} tokens)`);
  return 0;
}

export async function cmdPlan(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["task"], bool: [] });
  const task = resolveTask(rt, parsed);
  if (!task) {
    err("no task found; pass --task <id>");
    return 1;
  }
  const sub = parsed.positionals[0];
  let mode: "plan" | "exec";
  if (sub === "on" || sub === "plan") mode = "plan";
  else if (sub === "off" || sub === "exec") mode = "exec";
  else mode = task.mode === "plan" ? "exec" : "plan";
  await rt.repos.tasks.setMode(task.task_id, mode);
  out(mode === "plan" ? "PLAN mode: read-only, enforced by policy and sandbox" : "EXEC mode: writes follow normal policy and checkpoints");
  void out;
  return 0;
}

export async function cmdSkill(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["workspace", "ref"], bool: [], alias: { w: "workspace" } });
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const list = rt.skills.list();
    if (list.length === 0) out("(no skills available)");
    for (const s of list) {
      const sourceLabel = formatSkillSource(s);
      const versionLabel = s.version ? `v${s.version}` : "-";
      const statusLabel = s.error
        ? "error"
        : s.shadowed
          ? "shadowed"
          : s.disabled
            ? "disabled"
            : s.enabled
              ? "enabled"
              : "unpinned";
      const detail = s.error ? `[error: ${s.error}]` : s.description;
      out(`${s.name.padEnd(22)} ${sourceLabel.padEnd(20)} ${versionLabel.padEnd(8)} ${statusLabel.padEnd(9)} ${detail}`);
    }
    return 0;
  }
  if (sub === "show") {
    const name = parsed.positionals[1];
    const ref = typeof parsed.flags.ref === "string" ? parsed.flags.ref : parsed.positionals[2];
    if (!name) {
      err("usage: capsa skill show <name> [ref]");
      return 1;
    }
    out(rt.skills.renderLoaded(name, ref).content);
    return 0;
  }
  if (sub === "pin") {
    const name = parsed.positionals[1];
    if (!name) {
      err("usage: capsa skill pin <name>");
      return 1;
    }
    const entry = pinWorkspaceSkill(rt.paths.pins, rt.workspaceReal, name);
    out(`pinned workspace skill '${name}' (sha256 ${entry.sha256.slice(0, 12)})`);
    return 0;
  }
  err(`unknown skill subcommand '${sub}'`);
  return 1;
}

export async function cmdDocs(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = parseArgs(argv, { value: ["workspace"], bool: [], alias: { w: "workspace" } });
  const sub = parsed.positionals[0] ?? "list";
  const pins = loadPins(rt.paths.pins);
  const docs = discoverProjectDocs(rt.workspaceReal, pins);
  if (sub === "list" || sub === "show") {
    if (docs.length === 0) out("(no CAPSA.md / AGENTS.md in workspace)");
    for (const d of docs) {
      out(`${d.name.padEnd(10)} ${d.status.padEnd(15)} ${d.sha256 ? d.sha256.slice(0, 12) : "-"} ${d.lines ?? 0} lines`);
    }
    return 0;
  }
  if (sub === "confirm") {
    const name = parsed.positionals[1];
    if (!name) {
      err("usage: capsa docs confirm <CAPSA.md|AGENTS.md>");
      return 1;
    }
    const entry = confirmProjectDocPin(rt.paths.pins, rt.workspaceReal, name);
    out(`pinned ${name} sha256=${entry.sha256}`);
    return 0;
  }
  err(`unknown docs subcommand '${sub}'`);
  return 1;
}

export async function cmdConnect(rt: CliRuntime, argv: string[], out: (s: string) => void, err: (s: string) => void, io: CliIO): Promise<number> {
  // Everything after `connect mcp add <id>` is the server command line: its own
  // flags (-e, --port, ...) must not be parsed as Capsa flags.
  const rawAddIndex = argv[0] === "mcp" && argv[1] === "add" ? 3 : -1;
  const rawAdd = rawAddIndex > 0 ? argv.slice(rawAddIndex) : [];
  // `connect mcp add <id> -- <cmd>`: the separator is CLI syntax, not part of the command.
  const addCommand = rawAdd[0] === "--" ? rawAdd.slice(1) : rawAdd;
  const parsed = parseArgs(rawAddIndex > 0 ? argv.slice(0, rawAddIndex) : argv, { value: ["workspace"], bool: ["dry_run"], alias: { w: "workspace" } });
  if (parsed.positionals[0] === "mcp") {
    const mcpPath = join(rt.paths.home, "mcp.yaml");
    const sub = parsed.positionals[1] ?? "list";
    const loaded = loadMcpConfig(mcpPath);
    const db = loaded.config;
    if (sub === "list") {
      if (db.mcp_servers.length === 0) out("(no MCP servers configured)");
      for (const s of db.mcp_servers) {
        const pin = verifyMcpPin(s);
        out(`${s.id} ${s.enabled ? "enabled" : "disabled"}${pin.ok ? "" : " PIN-MISMATCH"} pin=${s.pin_sha256.slice(0, 12)} cmd=${s.command.join(" ")}`);
      }
      for (const w of loaded.warnings) out(`warning: ${w}`);
      return 0;
    }
    if (sub === "add") {
      const id = parsed.positionals[2];
      const cmd = addCommand;
      if (!id || cmd.length === 0) {
        err("usage: capsa connect mcp add <id> <command...>");
        return 1;
      }
      // The server runs with cwd = its configured cwd (or the workspace), so
      // pin script args against that same directory.
      const mcpCwd = (() => {
        try {
          return resolve(rt.workspaceReal, db.mcp_servers.find((s) => s.id === id)?.cwd ?? ".");
        } catch {
          return rt.workspaceReal;
        }
      })();
      const pin = pinMcpServer(cmd, mcpCwd);
      const rest = db.mcp_servers.filter((s) => s.id !== id);
      const pinnedFiles = pin.files_sha256 ? Object.keys(pin.files_sha256).length : 0;
      saveMcpConfig(mcpPath, {
        mcp_servers: [
          ...rest,
          {
            id,
            command: cmd,
            pin_sha256: pin.pin_sha256,
            ...(pin.exe_sha256 ? { exe_sha256: pin.exe_sha256 } : {}),
            ...(pin.files_sha256 ? { files_sha256: pin.files_sha256 } : {}),
            enabled: false,
          },
        ],
      });
      out(`MCP server '${id}' added (disabled, pin ${pin.pin_sha256.slice(0, 12)}${pin.exe_sha256 ? `, exe ${pin.exe_sha256.slice(0, 12)}` : ""}${pinnedFiles > 0 ? `, files ${pinnedFiles}` : ""}). Run 'capsa connect mcp enable ${id}' to activate.`);
      return 0;
    }
    if (sub === "rm" || sub === "enable" || sub === "disable") {
      const id = parsed.positionals[2];
      if (!id) {
        err(`usage: capsa connect mcp ${sub} <id>`);
        return 1;
      }
      const existing = db.mcp_servers.find((s) => s.id === id);
      if (!existing) {
        err(`MCP server not found: ${id}`);
        return 1;
      }
      if (sub === "rm") {
        saveMcpConfig(mcpPath, { mcp_servers: db.mcp_servers.filter((s) => s.id !== id) });
        out(`MCP server '${id}' removed`);
      } else if (sub === "enable") {
        const pin = verifyMcpPin(existing);
        if (!pin.ok) {
          err(`refusing to enable MCP server '${id}': ${pin.reason}. Re-run 'capsa connect mcp add ${id} ${existing.command.join(" ")}' to re-pin after review.`);
          return 2;
        }
        existing.enabled = true;
        saveMcpConfig(mcpPath, db);
        out(`MCP server '${id}' enabled`);
      } else {
        existing.enabled = false;
        saveMcpConfig(mcpPath, db);
        out(`MCP server '${id}' disabled`);
      }
      return 0;
    }
    if (sub === "health" || sub === "verify") {
      const servers = db.mcp_servers.map((s) => ({ id: s.id, enabled: s.enabled, pinned: !!s.pin_sha256, pin_ok: verifyMcpPin(s).ok, reason: verifyMcpPin(s).reason }));
      out(JSON.stringify({ servers }, null, 2));
      return servers.some((s) => !s.pin_ok) ? 2 : 0;
    }
    if (sub === "test") {
      const id = parsed.positionals[2];
      if (!id) {
        err("usage: capsa connect mcp test <id>");
        return 1;
      }
      const server = db.mcp_servers.find((s) => s.id === id);
      if (!server) {
        err(`MCP server not found: ${id}`);
        return 1;
      }
      const pin = verifyMcpPin(server);
      if (!pin.ok) {
        err(`refusing to start MCP server '${id}': ${pin.reason}`);
        return 2;
      }
      const client = new McpClient({
        id,
        command: server.command,
        cwd: rt.workspaceReal,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", ...(server.env ?? {}) },
        timeoutMs: server.timeout_ms ?? 15_000,
      });
      try {
        await client.start();
        const tools = await client.listTools();
        out(`MCP server '${id}' OK — ${tools.length} tool(s):`);
        for (const t of tools) out(`  ${t.name}${t.description ? ` — ${t.description.slice(0, 80)}` : ""}`);
        return 0;
      } catch (e) {
        err(`MCP server '${id}' failed: ${e instanceof Error ? e.message : String(e)}`);
        return 1;
      } finally {
        client.close();
      }
    }
    err(`unknown mcp subcommand '${sub}'`);
    return 1;
  }

  if (parsed.positionals[0] === "import") {
    const target = parsed.positionals[1];
    if (target !== "opencode") {
      err(`usage: capsa connect import opencode [--dry-run]${target ? ` (got '${target}')` : ""}`);
      return 1;
    }
    const dryRun = flagBool(parsed, "dry_run");
    const plan = readOpencodeInstall({ env: io.env, homeDir: rt.homeDir });
    for (const warning of plan.warnings) out(`warning: ${warning}`);
    if (plan.providers.length === 0) {
      out(`no opencode providers found (looked in ${plan.sourceFiles.length > 0 ? plan.sourceFiles.join(", ") : "auth.json and opencode.json"}); nothing to import`);
      return 1;
    }
    let withKey = 0;
    for (const provider of plan.providers) {
      const preset = findProviderPreset(provider.id);
      const api = provider.api ?? preset?.api ?? "-";
      const baseUrl = provider.baseUrl ?? "-";
      // NEVER print the key itself - only whether one was found and where.
      out(
        `${provider.id.padEnd(22)} api=${api.padEnd(10)} base_url=${baseUrl} models=${provider.models.length} key=${provider.apiKey ? `yes (${provider.apiKeySource ?? "opencode"})` : "no"}`,
      );
      if (provider.apiKey) withKey++;
    }
    if (dryRun) {
      out(`dry-run: ${plan.providers.length} provider(s), ${withKey} api key(s) found; nothing stored`);
      return 0;
    }
    let stored = 0;
    for (const provider of plan.providers) {
      if (!provider.apiKey) continue;
      await rt.secretBroker.setSecret(provider.id, provider.apiKey);
      stored++;
    }
    out(`imported ${stored} credential(s) from ${plan.sourceFiles.join(", ") || "opencode"} into ${rt.paths.credentials} (secret broker mode: ${rt.secretBroker.mode()})`);
    for (const provider of plan.providers) {
      const first = provider.models[0];
      const baseUrl = provider.baseUrl ?? findProviderPreset(provider.id)?.baseUrl;
      out(`  next: capsa model add ${first ?? "<model-id>"} --provider ${provider.id}${baseUrl ? ` --base-url ${baseUrl}` : ""}`);
    }
    return 0;
  }

  const sub = parsed.positionals[0];
  const known = new Set<string>([...PROVIDER_PRESETS.map((p) => p.id), ...rt.modelRegistry.models.map((m) => m.provider)]);
  for (const p of rt.modelRegistry.providers ?? []) known.add(p.id);
  if (!sub || sub === "status") {
    const providerIds = new Set<string>([...rt.modelRegistry.models.map((m) => m.provider), ...(rt.modelRegistry.providers ?? []).map((p) => p.id)]);
    // Imported/stored credentials may exist for providers with no model reference.
    for (const name of await rt.secretBroker.listSecrets().catch(() => [])) providerIds.add(name);
    out(`secret broker mode: ${rt.secretBroker.mode()} (${rt.paths.credentials})`);
    for (const provider of providerIds) {
      const sample = rt.modelRegistry.models.find((m) => m.provider === provider);
      const resolved = sample ? resolveProviderConfig(rt.modelRegistry, sample) : {};
      const stored = await rt.secretBroker.getSecret(provider).catch(() => null);
      const envKey = credentialFromEnv(provider, io.env, resolved.apiKeyEnv ?? findProviderPreset(provider)?.apiKeyEnv);
      out(`${provider.padEnd(22)} credential=${stored || envKey ? "yes" : "no"} source=${stored ? "secret-broker" : envKey ? "env" : "none"}`);
    }
    return 0;
  }
  if (!known.has(sub)) {
    err(`unknown provider '${sub}'; known: ${[...known].join(", ")}`);
    err(`to add a custom provider first register a model for it: capsa model add <model-id> --provider ${sub} --api openai --base-url <url>`);
    return 1;
  }
  // Distinguish "no key given" from an explicitly empty one: an empty key is a
  // usage error, not a silent no-op that reports an existing credential.
  const key = parsed.positionals.length > 1 ? parsed.positionals[1] : undefined;
  if (key !== undefined && key.trim() === "") {
    err(`empty API key for '${sub}'; pass a non-empty key or omit it to check the stored one`);
    return 1;
  }
  if (!key) {
    const existing = await rt.secretBroker.getSecret(sub).catch(() => null);
    if (existing) {
      out(`provider '${sub}' already has a credential (secret broker mode: ${rt.secretBroker.mode()})`);
      return 0;
    }
    err(`usage: capsa connect ${sub} <api-key>   (stored encrypted at ${rt.paths.credentials} when no keyring is available)`);
    return 1;
  }
  await rt.secretBroker.setSecret(sub, key);
  const preset = findProviderPreset(sub);
  out(`stored credential for '${sub}' (secret broker mode: ${rt.secretBroker.mode()})`);
  if (preset) {
    out(`  preset '${preset.id}' (${preset.label}): api=${preset.api} base_url=${preset.baseUrl} egress=${preset.egressClass} region=${preset.region}`);
    out(`  add a model with: capsa model add <model-id> --provider ${preset.id} --base-url ${preset.baseUrl} --api ${preset.api} --egress ${preset.egressClass}`);
  }
  return 0;
}

export async function cmdDoctor(rt: CliRuntime, out: (s: string) => void): Promise<number> {
  await rt.loadDynamicTools();
  out(
    JSON.stringify(
      {
        workspace: rt.workspaceReal,
        config_home: rt.paths.home,
        state_dir: rt.paths.stateDir,
        sandbox: rt.sandboxCaps,
        security_badge: rt.securityBadge,
        policy_sha256: rt.policyEngine.sha256,
        policy_warnings: rt.policyEngine.warnings,
        delegation: rt.policyEngine.resolved.delegation,
        budget: rt.policyEngine.resolved.budget,
        model_routing: rt.modelRegistry.routing,
        providers: [
          ...new Set([
            ...rt.modelRegistry.models.map((m) => m.provider),
            ...(rt.modelRegistry.providers ?? []).map((p) => p.id),
          ]),
        ],
        skills: rt.skills.list().map((s) => ({ name: s.name, enabled: s.enabled, source: formatSkillSource(s), ...(s.version ? { version: s.version } : {}), ...(s.shadowed ? { shadowed: true } : {}), ...(s.disabled ? { disabled: true } : {}), ...(s.error ? { error: s.error } : {}) })),
        project_docs: rt.projectDocs.map((d) => ({ name: d.name, status: d.status })),
        hooks: rt.hooks.list().map((h) => ({ id: h.id, event: h.event })),
        ui: {
          theme: rt.uiConfig.theme,
          sidebar_open: rt.uiConfig.sidebarOpen,
          sidebar_auto: rt.uiConfig.sidebarAuto,
          max_diff_lines: rt.uiConfig.maxDiffLines,
          show_timestamps: rt.uiConfig.showTimestamps,
          keybindings: rt.uiConfig.keybindings,
        },
        custom_commands: rt.customCommands.map((c) => ({ name: c.name, description: c.description, source: c.source })),
        extension_commands: rt.extensionCommands.map((c) => ({ name: c.name, description: c.description, source: c.source })),
        tools: rt.buildTools().map((t) => ({ name: t.name, source: t.source ?? "builtin", idempotency_class: t.idempotencyClass })),
        mcp_servers: rt.mcpServers.map((s) => ({ id: s.id, enabled: s.enabled, pin_ok: verifyMcpPin(s).ok, connected: rt.mcpClients.has(s.id) })),
        system_prompt: {
          append_system: !!rt.appendSystemPrompt,
          system_override: !!rt.systemPromptOverride,
        },
        customization_warnings: rt.customizationWarnings,
      },
      null,
      2,
    ),
  );
  return 0;
}

