import { readAndValidateImageFile } from "@capsa/security-kernel";
import { shortId } from "@capsa/state-store";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname, isAbsolute } from "node:path";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ImageAttachment,
  TaintLevel,
  ModelEntry,
  ModelProvider,
  ModelRegistryFile,
  PolicyRequest,
  PolicyVerdict,
  SandboxCapabilities,
  SandboxHandle,
  ToolDefinition,
  ToolInvokeRequest,
} from "@capsa/shared-types";
import { ContentAddressedStore, StateStore, createRepositories, type Repositories } from "@capsa/state-store";
import {
  LinuxSandboxBackend,
  PolicyEngine,
  SecretBroker,
  authorizeNetworkTarget,
  detectSandboxCapabilities,
  evaluatePolicy as evaluatePolicyWith,
  matchGlob,
  redactLines,
  resolveInsideWorkspace,
  type NetworkTargetVerdict,
} from "@capsa/security-kernel";
import { LedgerService, SlotManager, SnapshotService, TaskBudgetLedger, appendAudit } from "@capsa/fork-join";
import { ToolDeniedError } from "@capsa/gateway";
import {
  HookRunner,
  SkillCatalog,
  configPaths,
  createCustomToolDefinitions,
  discoverProjectDocs,
  ensureConfigHome,
  loadCustomCommands,
  loadCustomTools,
  loadExtensions,
  loadHooks,
  loadMcpConfig,
  loadModelRegistry,
  loadPins,
  loadSystemPromptExtras,
  loadUiConfig,
  providerCredentialEnvNames,
  resolveProviderConfig,
  verifyMcpPin,
  type ConfigPaths,
  type CustomCommand,
  type ExtensionCommand,
  type McpServerEntry,
  type ProjectDoc,
  type UiConfig,
} from "@capsa/interactive";
import { createBuiltinTools, createProvider, McpClient } from "@capsa/agent-core";
import { CheckpointService } from "./checkpoint.ts";

/**
 * Wires the Capsa runtime for the CLI: state store, CAS, policy, sandbox,
 * model registry/providers, hooks, skills, ledger, slots and checkpoints.
 * Every external effect in the CLI goes through the two Gateways built here.
 */
export interface RuntimeOptions {
  workspaceRoot?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  dbPath?: string;
  casRoot?: string;
  sandbox?: LinuxSandboxBackend;
  providers?: Map<string, ModelProvider>;
  extraTools?: ToolDefinition[];
  credentialLookup?: (providerId: string) => string | undefined;
  maxLiveAgents?: number;
  /** Task TOKEN budget override (unit: tokens). Falls back to policy budget.maxTokensPerTask; undefined = unbounded by tokens. */
  taskBudgetTokens?: number;
  /** Initial approval mode (`ask`, `plan` or Claude-Code-style `skip`). */
  approvalMode?: "ask" | "plan" | "skip";
  onAudit?: (input: { taskId: string; agentId: string; eventType: string; payload: unknown }) => Promise<void>;
}

export interface CliRuntime {
  attachImageFile: (
    filePath: string,
    opts?: { maxBytes?: number; maxDimension?: number; maxPixels?: number; mode?: "plan" | "exec" },
  ) => ImageAttachment & { strippedMetadata: boolean; taintLevel: TaintLevel; relativePath: string };
  workspaceRoot: string;
  workspaceReal: string;
  homeDir: string;
  paths: ConfigPaths;
  store: StateStore;
  repos: Repositories;
  cas: ContentAddressedStore;
  policyEngine: PolicyEngine;
  sandbox: LinuxSandboxBackend;
  sandboxCaps: SandboxCapabilities;
  securityBadge: "Native Secure" | "External Isolated" | "Limited";
  /**
   * Approval mode for this session:
   *  - `ask`  : mode-level approvals (a/s/d/r cards) for operations policy marks ASK
   *  - `plan` : read-only plan mode, no writes
   *  - `skip` : auto-allow ASK operations (Claude Code skip mode); hard policy
   *             denies and dangerous operations still require explicit approval
   */
  approvalMode: "ask" | "plan" | "skip";
  setApprovalMode: (mode: "ask" | "plan" | "skip") => void;
  /** Honest notes about gaps between the network policy and actual enforcement. */
  sandboxWarnings: string[];
  /** Subscribe to runtime sandbox degradation events (returns unsubscribe fn). */
  onSandboxDegrade: (listener: (info: { reason: string; previousLevel: string; nextLevel: string }) => void) => () => void;
  snapshots: SnapshotService;
  ledger: LedgerService;
  slots: SlotManager;
  /** Authoritative task token budget ledger. */
  taskBudget: TaskBudgetLedger;
  /** Warnings about taskBudgetTokens configuration. */
  taskBudgetWarnings: string[];
  modelRegistry: ModelRegistryFile;
  providers: Map<string, ModelProvider>;
  secretBroker: SecretBroker;
  hooks: HookRunner;
  hookWarnings: string[];
  skills: SkillCatalog;
  projectDocs: ProjectDoc[];
  checkpoints: CheckpointService;
  /** Presentational UI configuration from `ui.yaml` + `keybindings.yaml`. */
  uiConfig: UiConfig;
  /** User prompt templates from `commands/` + `prompts/`. */
  customCommands: CustomCommand[];
  /** Extension commands (filled after `loadDynamicTools()`). */
  extensionCommands: ExtensionCommand[];
  /** Non-fatal warnings from customizations (tools/extensions/mcp/ui). */
  customizationWarnings: string[];
  /** User `APPEND_SYSTEM.md` / `SYSTEM.md` extras (user config dir only). */
  systemPromptOverride?: string;
  appendSystemPrompt?: string;
  mcpServers: McpServerEntry[];
  /** Load extension modules and enabled MCP servers into the tool registry. */
  loadDynamicTools: () => Promise<void>;
  /** Loaded MCP server clients (closed by `close()`). */
  mcpClients: Map<string, McpClient>;
  redact: (text: string) => { text: string; redactedLines: number[] };
  resolvePath: (rel: string) => string;
  buildTools: () => ToolDefinition[];
  evaluatePolicy: (req: ToolInvokeRequest, tool: ToolDefinition) => PolicyVerdict;
  runSandboxed: (input: { command?: string; argv?: string[]; cwd?: string; timeoutMs?: number; maxOutputBytes?: number; readOnly?: boolean; signal?: AbortSignal }) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    aborted?: boolean;
  }>;
  /**
   * Authorize one network target for a task: policy AND the task's authorized
   * scope must allow it. Writes an audit row with the target, decision and
   * policy digest. Network tools must go through this instead of evaluating
   * policy themselves.
   */
  authorizeNetwork: (input: { taskId: string; target: string; userConfirmed?: boolean; origin?: string }) => Promise<NetworkTargetVerdict>;
  close: () => void;
}

/** Built-in tool names that user tools/extensions/MCP may never shadow. */
const RESERVED_TOOL_NAMES = new Set([
  "read_file",
  "list_dir",
  "search_text",
  "write_file",
  "edit_file",
  "run_command",
  "artifact_read",
  "todo_update",
  "record_decision",
  "propose_constraint",
  "load_skill",
  "delegate",
  "submit_handoff",
]);

const CREDENTIAL_ENV: Record<string, string[]> = {
  anthropic_api: ["ANTHROPIC_API_KEY", "CAPSA_ANTHROPIC_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "CAPSA_ANTHROPIC_API_KEY"],
  openai_api: ["OPENAI_API_KEY", "CAPSA_OPENAI_API_KEY"],
  openai: ["OPENAI_API_KEY", "CAPSA_OPENAI_API_KEY"],
  openai_compatible: ["CAPSA_OPENAI_API_KEY", "OPENAI_API_KEY"],
  vendor_api: ["CAPSA_API_KEY"],
};

export function credentialFromEnv(providerId: string, env: NodeJS.ProcessEnv = process.env, apiKeyEnv?: string): string | undefined {
  const candidates = [...(apiKeyEnv ? [apiKeyEnv] : []), ...(CREDENTIAL_ENV[providerId] ?? []), ...providerCredentialEnvNames(providerId, apiKeyEnv)];
  for (const key of new Set(candidates)) {
    const v = env[key];
    if (v && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

/** Build a provider for a model entry using registry provider config + injected credentials. */
export function providerForModel(
  registry: ModelRegistryFile,
  entry: ModelEntry,
  apiKey?: string,
  extra?: { readArtifactBytes?: (artifactId: string) => Buffer },
): ModelProvider {
  const providerCfg = registry.providers?.find((p) => p.id === entry.provider);
  return createProvider(entry, {
    apiKey,
    ...(providerCfg ? { provider: providerCfg } : {}),
    ...(extra?.readArtifactBytes ? { readArtifactBytes: extra.readArtifactBytes } : {}),
  });
}

export function createRuntime(opts: RuntimeOptions = {}): CliRuntime {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? env.HOME ?? homedir();
  const paths = configPaths({ ...env, HOME: homeDir });
  ensureConfigHome(paths);

  const workspaceInput = resolve(opts.workspaceRoot ?? process.cwd());
  if (!existsSync(workspaceInput) || !statSync(workspaceInput).isDirectory()) {
    throw new Error(`workspace directory does not exist: ${workspaceInput}`);
  }
  const workspaceReal = realpathSync(workspaceInput);

  const store = StateStore.open({ dbPath: opts.dbPath ?? join(opts.stateDir ?? paths.stateDir, "state.db") });
  const repos = createRepositories(store);
  const cas = new ContentAddressedStore({ root: opts.casRoot ?? join(opts.stateDir ?? paths.stateDir, "cas") });
  const secretBroker = new SecretBroker({ dir: paths.home });

  const policyEngine = PolicyEngine.fromInputs({
    workspaceRoot: workspaceReal,
    homeDir,
    userPolicyPath: paths.policy,
    projectPolicyPath: join(workspaceReal, ".capsa", "policy.yaml"),
  });

  const sandboxCaps = detectSandboxCapabilities();
  let securityBadge = sandboxCaps.badge;
  let sandboxDegraded = false;
  const sandboxDegradeListeners = new Set<(info: { reason: string; previousLevel: string; nextLevel: string }) => void>();
  const onSandboxDegrade: CliRuntime["onSandboxDegrade"] = (listener) => {
    sandboxDegradeListeners.add(listener);
    return () => {
      sandboxDegradeListeners.delete(listener);
    };
  };
  const sandboxWarnings: string[] = [];
  const downgradeSandbox = (reason: string): void => {
    if (sandboxCaps.level === "limited" || sandboxCaps.level === "degraded" || sandboxCaps.level === "none") return;
    const previousLevel = sandboxCaps.level;
    sandboxCaps.level = "limited";
    sandboxCaps.badge = "Limited";
    if (!sandboxCaps.missing.includes("runtime_probe")) sandboxCaps.missing.push("runtime_probe");
    securityBadge = "Limited";
    sandboxDegraded = true;
    if (!sandboxWarnings.includes(reason)) sandboxWarnings.push(reason);
    for (const listener of sandboxDegradeListeners) {
      try {
        listener({ reason, previousLevel, nextLevel: "limited" });
      } catch {
        // listener errors must not break runtime
      }
    }
  };
  const sandboxRequireStrong =
    policyEngine.resolved.sandbox.mode === "strong" || policyEngine.resolved.sandbox.allowDegrade === false;
  const sandbox =
    opts.sandbox ??
    new LinuxSandboxBackend({
      capabilities: sandboxCaps,
      failClosed: sandboxRequireStrong,
      onDegrade: (info) => downgradeSandbox(info.reason),
    });
  let approvalMode: CliRuntime["approvalMode"] = opts.approvalMode ?? "ask";
  const setApprovalMode = (next: CliRuntime["approvalMode"]): void => {
    approvalMode = next;
  };
  if (sandboxCaps.level !== "strong") {
    sandboxWarnings.push("network: sandbox is limited; commands may reach the network even when policy denies it");
  } else if (policyEngine.resolved.network.allowDomains.length > 0) {
    sandboxWarnings.push("network: strong sandbox has no network; policy allowDomains only applies to network tools");
  }

  const redact = (text: string): { text: string; redactedLines: number[] } => {
    const res = redactLines(text);
    return { text: res.text, redactedLines: res.redactedLines };
  };

  const resolvePath = (rel: string): string => resolveInsideWorkspace(workspaceReal, rel, { rejectSymlinks: true });

  const uiLoad = loadUiConfig(paths.home);
  const customCommandsLoad = loadCustomCommands(paths.home);
  const systemExtras = loadSystemPromptExtras(paths.home);
  const customToolsLoad = loadCustomTools(paths.tools);
  const mcpLoad = loadMcpConfig(paths.mcp);
  const customizationWarnings: string[] = [
    ...uiLoad.warnings,
    ...customCommandsLoad.warnings,
    ...systemExtras.warnings,
    ...customToolsLoad.warnings,
    ...mcpLoad.warnings,
  ];
  const usedToolNames = new Set<string>(RESERVED_TOOL_NAMES);
  const usableCustomSpecs = customToolsLoad.specs.filter((spec) => {
    if (usedToolNames.has(spec.name)) {
      customizationWarnings.push(`tools.yaml: tool '${spec.name}' collides with an existing tool; ignored`);
      return false;
    }
    usedToolNames.add(spec.name);
    return true;
  });

  const modelLoad = loadModelRegistry(paths.home);
  customizationWarnings.push(...modelLoad.warnings);
  // Ensure the local mock provider is always available (no network, no cost).
  const providers = opts.providers ?? new Map<string, ModelProvider>();
  if (!providers.has("local_mock")) {
    const lookup = opts.credentialLookup ?? ((id: string) => credentialFromEnv(id, env));
    const readArtifactBytes = (artifactId: string): Buffer => cas.getBytesVerified(artifactId);
  const built = createProvidersFromRegistry(modelLoad.registry, lookup, env, readArtifactBytes);
    for (const [id, p] of built) if (!providers.has(id)) providers.set(id, p);
  }

  const snapshots = new SnapshotService(cas, redact);
  const ledger = new LedgerService({ repos });
  // SlotManager clamps to the hard limit of 3 (Main included); surface any clamp.
  const slots = new SlotManager(store, { maxLiveAgents: opts.maxLiveAgents ?? policyEngine.resolved.delegation.maxLiveAgents });
  const budgetWarnings: string[] = [];
  const budgetRaw = opts.taskBudgetTokens ?? policyEngine.resolved.budget.maxTokensPerTask;
  let taskBudgetTokens: number | null = null;
  if (budgetRaw !== undefined) {
    if (typeof budgetRaw === "number" && Number.isFinite(budgetRaw) && budgetRaw >= 0 && budgetRaw <= Number.MAX_SAFE_INTEGER) taskBudgetTokens = budgetRaw;
    else {
      taskBudgetTokens = 0;
      budgetWarnings.push("taskBudgetTokens " + String(budgetRaw) + " is invalid; task token budget set to 0 (delegation refused)");
    }
  }
  const taskBudget = new TaskBudgetLedger(taskBudgetTokens);
  for (const w of slots.configWarnings) customizationWarnings.push(opts.maxLiveAgents !== undefined ? w.replace("SlotManager", "runtime option") : w);

  const collectHookReadOnlyPaths = (argv: readonly string[]): string[] => {
    const mounts = new Set<string>();
    const cfgReal = existsSync(paths.home) ? realpathSync(paths.home) : resolve(paths.home);
    const homeReal = existsSync(homeDir) ? realpathSync(homeDir) : resolve(homeDir);
    const alreadyMounted = (p: string): boolean =>
      p === "/usr" ||
      p.startsWith("/usr/") ||
      p === "/bin" ||
      p.startsWith("/bin/") ||
      p === "/lib" ||
      p.startsWith("/lib/") ||
      p === "/lib64" ||
      p.startsWith("/lib64/") ||
      p === workspaceReal ||
      p.startsWith(`${workspaceReal}/`);
    for (const arg of argv) {
      if (!isAbsolute(arg) || !existsSync(arg)) continue;
      let real: string;
      try {
        real = realpathSync(arg);
      } catch {
        continue;
      }
      if (alreadyMounted(real)) continue;
      const parent = dirname(real);
      // Never mount the top-level config directory itself (contains credentials.enc and pins.yaml).
      if (parent === cfgReal || parent === homeReal || parent === "/" || parent === "/tmp" || parent === "/home") {
        mounts.add(real);
      } else {
        mounts.add(parent);
      }
    }
    return [...mounts];
  };

  const hookLoad = loadHooks(paths.home, workspaceReal);
  const hookRunner = new HookRunner(hookLoad.hooks, async (req) => {
    const readOnlyPaths = collectHookReadOnlyPaths(req.argv);
    const handle = await sandbox.prepare({
      workspaceRoot: workspaceReal,
      readOnlyPaths,
      denyPaths: [...policyEngine.resolved.filesystem.deny, paths.credentials, paths.pins],
      networkAllow: [],
      writePaths: [],
      maxOutputBytes: req.maxOutputBytes,
      timeoutMs: req.timeoutMs,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: homeDir, LANG: "C.UTF-8" },
      readOnly: true,
    });
    try {
      const res = await sandbox.execute(handle, {
        argv: req.argv,
        cwd: workspaceReal,
        stdin: req.stdin,
        timeoutMs: req.timeoutMs,
        maxOutputBytes: req.maxOutputBytes,
      });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, timedOut: res.timedOut, truncated: res.truncated };
    } finally {
      await sandbox.cleanup(handle);
    }
  });

  const pins = loadPins(paths.pins);
  const skills = SkillCatalog.load(paths.home, { workspaceRoot: workspaceReal, pins });
  customizationWarnings.push(...skills.warnings);
  const projectDocs = discoverProjectDocs(workspaceReal, pins);

  const checkpoints = new CheckpointService({ repos, cas, workspaceRoot: workspaceReal });

  const runSandboxed: CliRuntime["runSandboxed"] = async (input) => {
    const readOnly = input.readOnly === true;
    const timeoutMs = input.timeoutMs ?? 120_000;
    const maxOutputBytes = input.maxOutputBytes ?? 10 * 1024 * 1024;
    const handle = await sandbox.prepare({
      workspaceRoot: workspaceReal,
      readOnlyPaths: [],
      denyPaths: policyEngine.resolved.filesystem.deny,
      networkAllow: policyEngine.resolved.network.allowDomains,
      writePaths: readOnly ? [] : [workspaceReal],
      maxOutputBytes,
      timeoutMs,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: homeDir, LANG: "C.UTF-8" },
      readOnly,
    });
    try {
      const argv = input.argv ?? ["/bin/sh", "-c", input.command ?? ""];
      const res = await sandbox.execute(handle, {
        argv,
        cwd: resolveInsideWorkspace(workspaceReal, input.cwd ?? ".", { mustExist: true }),
        timeoutMs,
        maxOutputBytes,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const runtimeError = `${res.stderr}\n${res.stdout}`.toLowerCase();
      if (sandboxCaps.level === "strong" && (runtimeError.includes("rtm_newaddr") || runtimeError.includes("operation not permitted") && runtimeError.includes("bwrap"))) {
        downgradeSandbox("sandbox: bwrap runtime probe failed; security badge downgraded to Limited");
      }
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, truncated: res.truncated, timedOut: res.timedOut, aborted: res.aborted === true };
    } finally {
      await sandbox.cleanup(handle);
    }
  };

  const customToolDefs = createCustomToolDefinitions(usableCustomSpecs, {
    runCommand: async (input) => {
      const res = await runSandboxed({
        argv: input.argv,
        timeoutMs: input.timeoutMs,
        readOnly: input.readOnly,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, truncated: res.truncated, timedOut: res.timedOut };
    },
  });
  const extensionTools: ToolDefinition[] = [];
  const extensionCommands: ExtensionCommand[] = [];
  const mcpTools: ToolDefinition[] = [];
  const mcpClients = new Map<string, McpClient>();
  const mcpSandboxHandles: SandboxHandle[] = [];
  let dynamicToolsLoaded = false;

  const withHooks = (tool: ToolDefinition): ToolDefinition => ({
    ...tool,
    execute: async (execCtx, args) => {
      const hook = await hookRunner.runPreTool({ toolName: tool.name, args: args as Record<string, unknown>, agentId: execCtx.agentId });
      if (hook.results.length > 0 && execCtx.taskId) {
        await appendAudit(repos, {
          taskId: execCtx.taskId,
          agentId: execCtx.agentId,
          eventType: hook.errorKind === "hook_error" ? "hook.error" : "hook.pre_tool",
          policySha256: policyEngine.sha256,
          payload: { toolName: tool.name, decision: hook.decision, errorKind: hook.errorKind, deniedBy: hook.deniedBy, reason: hook.reason, results: hook.results.map((r) => ({ hookId: r.hookId, exitCode: r.exitCode, stdout: r.stdout.slice(0, 500), stderr: r.stderr.slice(0, 500), errorKind: r.errorKind })) },
        });
      }
      if (hook.decision === "deny") {
        const prefix = hook.errorKind === "hook_error" ? "hook_error" : "hook";
        throw new ToolDeniedError(`${prefix} ${hook.deniedBy ?? ""} denied ${tool.name}: ${hook.reason ?? "denied"}`);
      }
      const out = await tool.execute(execCtx, args);
      if ((tool.name === "write_file" || tool.name === "edit_file") && typeof (args as Record<string, unknown>).path === "string") {
        const post = await hookRunner.runPostEdit({ path: String((args as Record<string, unknown>).path), agentId: execCtx.agentId, taskId: execCtx.taskId });
        if (post.results.length > 0 && execCtx.taskId) {
          await appendAudit(repos, {
            taskId: execCtx.taskId,
            agentId: execCtx.agentId,
            eventType: "hook.post_edit",
            policySha256: policyEngine.sha256,
            payload: { path: String((args as Record<string, unknown>).path), results: post.results.map((r) => ({ hookId: r.hookId, exitCode: r.exitCode, stdout: r.stdout.slice(0, 500), stderr: r.stderr.slice(0, 500), errorKind: r.errorKind })) },
          });
        }
      }
      return out;
    },
  });

  const loadDynamicTools: CliRuntime["loadDynamicTools"] = async () => {
    if (dynamicToolsLoaded) return;
    dynamicToolsLoaded = true;
    const ext = await loadExtensions({ configDir: paths.home, workspaceRoot: workspaceReal, homeDir });
    customizationWarnings.push(...ext.warnings);
    for (const tool of ext.tools) {
      if (usedToolNames.has(tool.name)) {
        customizationWarnings.push(`extensions: tool '${tool.name}' collides with an existing tool; ignored`);
        continue;
      }
      usedToolNames.add(tool.name);
      extensionTools.push(withHooks(tool));
    }
    for (const command of ext.commands) extensionCommands.push(command);
    for (const server of mcpLoad.config.mcp_servers) {
      if (!server.enabled) continue;
      const pin = verifyMcpPin(server);
      if (!pin.ok) {
        customizationWarnings.push(`mcp ${server.id}: refusing to start (${pin.reason})`);
        continue;
      }
      const mcpCwd = server.cwd ? resolveInsideWorkspace(workspaceReal, server.cwd, { mustExist: true }) : workspaceReal;
      const mcpEnv: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", ...(server.env ?? {}) };
      // Collect read-only mounts needed for the MCP server's own script/executable directory.
      const roPaths = new Set<string>();
      for (const arg of server.command) {
        const candidate = isAbsolute(arg) ? arg : resolve(mcpCwd, arg);
        if (existsSync(candidate)) {
          try {
            const real = realpathSync(candidate);
            const parent = dirname(real);
            if (parent !== "/" && !parent.startsWith("/usr") && !parent.startsWith("/bin") && !parent.startsWith("/lib")) {
              roPaths.add(parent);
            }
          } catch {
            // ignore unresolvable args
          }
        }
      }
      for (const extraRo of server.read_only_paths ?? []) {
        if (existsSync(extraRo)) {
          try {
            roPaths.add(realpathSync(extraRo));
          } catch {
            // ignore
          }
        }
      }
      const allowMcpNetwork = server.network === true && policyEngine.resolved.network.allowDomains.length > 0;
      const client = new McpClient({
        id: server.id,
        command: server.command,
        cwd: mcpCwd,
        env: mcpEnv,
        timeoutMs: server.timeout_ms ?? 15_000,
        spawnProcess: async (argv, spawnOpts) => {
          const handle = await sandbox.prepare({
            workspaceRoot: mcpCwd,
            readOnlyPaths: [...roPaths],
            denyPaths: [...policyEngine.resolved.filesystem.deny, paths.credentials, paths.pins],
            networkAllow: allowMcpNetwork ? policyEngine.resolved.network.allowDomains : [],
            writePaths: [],
            maxOutputBytes: 1024 * 1024,
            timeoutMs: server.timeout_ms ?? 15_000,
            env: spawnOpts.env,
            readOnly: true,
          });
          mcpSandboxHandles.push(handle);
          return sandbox.spawnProcess(handle, {
            argv,
            cwd: spawnOpts.cwd,
            env: spawnOpts.env,
            allowNetwork: allowMcpNetwork,
            requireStrong: sandboxRequireStrong,
          });
        },
      });
      try {
        await client.start();
        const infos = await client.listTools();
        mcpClients.set(server.id, client);
        for (const info of infos) {
          const name = mcpToolName(server.id, info.name);
          if (!name) {
            customizationWarnings.push(`mcp ${server.id}: tool name '${info.name}' cannot be mapped to a valid Capsa tool name`);
            continue;
          }
          if (usedToolNames.has(name)) {
            customizationWarnings.push(`mcp ${server.id}: tool '${name}' collides with an existing tool; ignored`);
            continue;
          }
          usedToolNames.add(name);
          // The server's inputSchema.required is enforced here so a missing
          // argument is a clear local error instead of a server-specific one.
          const required = Array.isArray(info.inputSchema.required)
            ? (info.inputSchema.required as unknown[]).filter((r): r is string => typeof r === "string")
            : [];
          mcpTools.push(
            withHooks({
              name,
              description: `[MCP ${server.id}] ${info.description || info.name}`,
              jsonSchema: info.inputSchema,
              idempotencyClass: "non_idempotent",
              requiresWriteLock: false,
              allowedInPlanMode: false,
              allowedInReadonlyBranch: false,
              source: "mcp",
              cancellable: false,
              execute: async (_ctx, args) => {
                const missing = required.filter((key) => args[key] === undefined);
                if (missing.length > 0) {
                  throw new Error(`MCP tool '${info.name}' is missing required argument(s): ${missing.join(", ")}`);
                }
                return redact(await client.callTool(info.name, args)).text;
              },
            }),
          );
        }
      } catch (err) {
        client.close();
        customizationWarnings.push(`mcp ${server.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const buildTools = (): ToolDefinition[] => {
    const tools = createBuiltinTools({
      workspaceRoot: workspaceReal,
      resolvePath,
      redact,
      fileTaint: (rel) => (policyEngine.resolved.filesystem.restrictedPaths.some((p) => matchGlob(p, rel) || matchGlob(p, resolve(workspaceReal, rel))) ? "restricted" : "none"),
      runCommand: async (input) => {
        const res = await runSandboxed({ command: input.command, cwd: input.cwd, timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) });
        return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, truncated: res.truncated, timedOut: res.timedOut, aborted: res.aborted === true };
      },
      readArtifact: (artifactId) => {
        try {
          const row = repos.artifacts.get(artifactId);
          if (row && row.taint_level === "restricted") return null;
          return cas.get(artifactId);
        } catch {
          return null;
        }
      },
      recordDecision: async (input) => {
        const item = await ledger.addDecision("", input.text, { mergedBy: "main" });
        return { itemId: item.itemId };
      },
      proposeConstraint: async (text) => {
        const artifact = cas.put(JSON.stringify({ text, status: "pending" }), {
          kind: "constraint_proposal",
          origin: "main",
          trustClass: "L3",
          taintLevel: "none",
        });
        return { proposalId: artifact.artifactId };
      },
      loadSkill: (name, ref) => {
        const loaded = skills.renderLoaded(name, ref);
        return { content: loaded.content, trustClass: loaded.trustClass };
      },
      updateTodos: async (todos) => {
        // Context is injected per-call; the actual taskId is resolved at execution time in the wrapper below.
        throw new Error(`todo_update requires task context (${todos.length})`);
      },
    });
    // Wrap tools so task-scoped handlers receive the real taskId and pre_tool hooks run first.
    const wrapped = tools.map((tool) => ({
      ...tool,
      execute: async (execCtx: Parameters<ToolDefinition["execute"]>[0], args: Record<string, unknown>) => {
        if (tool.name === "record_decision" && typeof args.text === "string") {
          const item = await ledger.addDecision(execCtx.taskId, args.text, {
            mergedBy: "main",
            rationale: typeof args.rationale === "string" ? args.rationale : undefined,
            dependsOn: Array.isArray(args.depends_on) ? args.depends_on.map(String) : [],
          });
          return `recorded decision ${item.itemId}`;
        }
        if (tool.name === "todo_update") {
          const raw = Array.isArray(args.todos) ? args.todos : [];
          type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
          const todos: { content: string; status: TodoStatus }[] = raw.slice(0, 10).map((t) => {
            const rec = (t ?? {}) as Record<string, unknown>;
            const status: TodoStatus = rec.status === "in_progress" || rec.status === "completed" || rec.status === "cancelled" ? rec.status : "pending";
            return { content: typeof rec.content === "string" ? rec.content : "", status };
          });
          await repos.todos.replaceAll(execCtx.taskId, todos);
          return `updated ${todos.length} todo items`;
        }
        if (tool.name === "propose_constraint") {
          const text = String(args.text ?? "");
          const artifact = cas.put(JSON.stringify({ text, status: "pending", taskId: execCtx.taskId }), {
            kind: "constraint_proposal",
            origin: "main",
            trustClass: "L3",
            taintLevel: "none",
          });
          await repos.artifacts.insert({
            artifactId: artifact.artifactId,
            taskId: execCtx.taskId,
            // artifacts.kind is a closed CHECK list; the proposal is tagged
            // instead of using a CAS-only kind the table rejects.
            kind: "other",
            sha256: artifact.sha256,
            byteSize: artifact.byteSize,
            trustClass: "L3",
            origin: "main",
            tags: ["constraint_proposal", "pending"],
          });
          return `constraint proposal ${artifact.artifactId} recorded; awaiting user confirmation (capsa constraint confirm ${artifact.artifactId})`;
        }
        const hook = await hookRunner.runPreTool({ toolName: tool.name, args, agentId: execCtx.agentId });
        if (hook.results.length > 0 && execCtx.taskId) {
          await appendAudit(repos, {
            taskId: execCtx.taskId,
            agentId: execCtx.agentId,
            eventType: hook.errorKind === "hook_error" ? "hook.error" : "hook.pre_tool",
            policySha256: policyEngine.sha256,
            payload: { toolName: tool.name, decision: hook.decision, errorKind: hook.errorKind, deniedBy: hook.deniedBy, reason: hook.reason, results: hook.results.map((r) => ({ hookId: r.hookId, exitCode: r.exitCode, stdout: r.stdout.slice(0, 500), stderr: r.stderr.slice(0, 500), errorKind: r.errorKind })) },
          });
        }
        if (hook.decision === "deny") {
          const prefix = hook.errorKind === "hook_error" ? "hook_error" : "hook";
          throw new ToolDeniedError(`${prefix} ${hook.deniedBy ?? ""} denied ${tool.name}: ${hook.reason ?? "denied"}`);
        }
        const out = await tool.execute(execCtx, args);
        if ((tool.name === "write_file" || tool.name === "edit_file") && typeof args.path === "string") {
          const post = await hookRunner.runPostEdit({ path: args.path, agentId: execCtx.agentId, taskId: execCtx.taskId });
          if (post.results.length > 0 && execCtx.taskId) {
            await appendAudit(repos, {
              taskId: execCtx.taskId,
              agentId: execCtx.agentId,
              eventType: "hook.post_edit",
              policySha256: policyEngine.sha256,
              payload: { path: args.path, results: post.results.map((r) => ({ hookId: r.hookId, exitCode: r.exitCode, stdout: r.stdout.slice(0, 500), stderr: r.stderr.slice(0, 500), errorKind: r.errorKind })) },
            });
          }
        }
        return out;
      },
    }));
    return [
      ...wrapped,
      ...customToolDefs.map(withHooks),
      ...extensionTools,
      ...mcpTools,
      ...(opts.extraTools ?? []),
    ];
  };

  const evaluatePolicy = (req: ToolInvokeRequest, tool: ToolDefinition): PolicyVerdict => {
    const args = req.args ?? {};
    const rawPath = typeof args.path === "string" ? args.path : undefined;
    let abs: string | undefined;
    if (rawPath) {
      try {
        abs = resolve(workspaceReal, rawPath);
      } catch {
        abs = rawPath;
      }
    }
    const isBuiltinExec = tool.name === "run_command" || tool.name === "shell" || tool.name === "exec";
    const isBuiltinWrite = tool.name === "write_file" || tool.name === "edit_file" || tool.name === "apply_patch";
    const isCustom = tool.source === "user" || tool.source === "extension";
    const isMcp = tool.source === "mcp";
    const policy = policyEngine.resolved;
    const explicitDeny = policy.tools.deny.includes(tool.name) || policy.tools.deny.includes("*");
    const explicitAsk = policy.tools.ask.includes(tool.name) || policy.tools.ask.includes("*");
    const explicitAllow = policy.tools.allow.includes(tool.name) || policy.tools.allow.includes("*");

    let actionKind: PolicyRequest["actionKind"];
    if (tool.name === "delegate") actionKind = "delegate";
    else if (tool.name === "submit_handoff") actionKind = "handoff";
    else if (isMcp) {
      // MCP servers run arbitrary code with the host's permissions, so a
      // declared read class does not make them read-only.
      actionKind = tool.idempotencyClass === "pure_read" ? "read" : "exec";
    }
    else if (isCustom) {
      if (tool.idempotencyClass === "pure_read") actionKind = "read";
      else if (tool.idempotencyClass === "locally_idempotent") actionKind = rawPath !== undefined ? "write" : "read";
      else if (explicitAllow && typeof args.command !== "string") actionKind = "read";
      else actionKind = "exec";
    } else if (isBuiltinExec || tool.idempotencyClass === "non_idempotent" || tool.idempotencyClass === "externally_idempotent") actionKind = "exec";
    else if (isBuiltinWrite || (tool.idempotencyClass === "locally_idempotent" && rawPath !== undefined)) actionKind = "write";
    else actionKind = "read";

    const policyReq: PolicyRequest = {
      toolName: tool.name,
      actionKind,
      ...(abs ? { paths: [abs] } : {}),
      ...(typeof args.command === "string" ? { command: args.command } : {}),
      mode: req.mode,
      agentKind: req.agentId.startsWith("branch") ? "branch_readonly" : "main",
    };

    // User-authored tools (tools.yaml / extensions) are user-authoritative: they are
    // allowed by default unless the policy explicitly lists them in tools.ask/deny.
    // MCP tools stay default-ask until the user allowlists them in policy.yaml.
    if (isCustom && !explicitDeny && !explicitAsk && !explicitAllow) {
      const widened = { ...policy, tools: { ...policy.tools, allow: [...policy.tools.allow, tool.name] } };
      return evaluatePolicyWith(widened, policyReq, { workspaceRoot: workspaceReal, homeDir });
    }
    const verdict = policyEngine.evaluate(policyReq);
    if (sandboxDegraded && verdict.decision === "allow" && (actionKind === "write" || actionKind === "exec")) {
      return {
        decision: "ask",
        reason: "sandbox degraded to limited mode; writes and commands require approval",
        matchedRule: "sandbox.degraded",
        dangerous: verdict.dangerous,
      };
    }
    return verdict;
  };

  const authorizeNetwork: CliRuntime["authorizeNetwork"] = async (input) => {
    const task = repos.tasks.get(input.taskId);
    if (!task) {
      return { allowed: false, host: input.target, scope: "no_scope", decision: "deny", reason: `unknown task: ${input.taskId}` };
    }
    const host = input.target.includes("://") ? (() => { try { return new URL(input.target).hostname.toLowerCase(); } catch { return ""; } })() : input.target.trim().toLowerCase();
    const policyVerdict = policyEngine.evaluate({
      toolName: "fetch_url",
      actionKind: "network",
      domain: host,
      mode: task.mode,
      agentKind: "main",
    });
    const verdict = authorizeNetworkTarget({
      target: input.target,
      scope: repos.tasks.getScope(input.taskId),
      policyAllows: policyVerdict.decision === "allow",
      policyReason: policyVerdict.reason,
      ...(input.userConfirmed ? { userConfirmed: true } : {}),
    });
    await appendAudit(repos, {
      taskId: input.taskId,
      agentId: "main",
      eventType: "network.target",
      payload: {
        target: input.target,
        host: verdict.host,
        origin: input.origin ?? "tool",
        scope: verdict.scope,
        decision: verdict.decision,
        allowed: verdict.allowed,
        reason: verdict.reason,
        policy_reason: policyVerdict.reason,
      },
      policySha256: policyEngine.sha256,
    }).catch(() => undefined);
    return verdict;
  };

  return {
    workspaceRoot: workspaceInput,
    workspaceReal,
    homeDir,
    paths,
    store,
    repos,
    cas,
    policyEngine,
    sandbox,
    sandboxCaps,
    get securityBadge() {
      return securityBadge;
    },
    get approvalMode() {
      return approvalMode;
    },
    setApprovalMode,
    sandboxWarnings,
    onSandboxDegrade,
    snapshots,
    ledger,
    slots,
    taskBudget,
    taskBudgetWarnings: budgetWarnings,
    modelRegistry: modelLoad.registry,
    providers,
    secretBroker,
    hooks: hookRunner,
    hookWarnings: hookLoad.warnings,
    skills,
    projectDocs,
    checkpoints,
    uiConfig: uiLoad.config,
    customCommands: customCommandsLoad.commands,
    extensionCommands,
    customizationWarnings,
    ...(systemExtras.system ? { systemPromptOverride: systemExtras.system } : {}),
    ...(systemExtras.append ? { appendSystemPrompt: systemExtras.append } : {}),
    mcpServers: mcpLoad.config.mcp_servers,
    loadDynamicTools,
    mcpClients,
    redact,
    resolvePath,
    attachImageFile: (filePath, imgOpts) => {
      const validated = readAndValidateImageFile(workspaceReal, filePath, {
        policyEngine,
        mode: imgOpts?.mode ?? "exec",
        ...(imgOpts?.maxBytes !== undefined ? { maxBytes: imgOpts.maxBytes } : {}),
        ...(imgOpts?.maxDimension !== undefined ? { maxDimension: imgOpts.maxDimension } : {}),
        ...(imgOpts?.maxPixels !== undefined ? { maxPixels: imgOpts.maxPixels } : {}),
      });
      const manifest = cas.put(validated.bytes, {
        kind: "image",
        origin: `image:${validated.relativePath}`,
        trustClass: "L3",
        taintLevel: validated.taintLevel,
        taintSources: [`image_attachment:${validated.relativePath}`],
      });
      return {
        id: shortId("img"),
        artifactId: manifest.artifactId,
        mimeType: validated.mimeType,
        sizeBytes: validated.sizeBytes,
        width: validated.width,
        height: validated.height,
        sha256: validated.sha256,
        sourcePath: validated.relativePath,
        createdAt: Date.now(),
        strippedMetadata: validated.strippedMetadata,
        taintLevel: validated.taintLevel,
        relativePath: validated.relativePath,
      };
    },
    buildTools,
    evaluatePolicy,
    runSandboxed,
    authorizeNetwork,
    close: () => {
      for (const client of mcpClients.values()) client.close();
      mcpClients.clear();
      for (const h of mcpSandboxHandles) {
        void sandbox.cleanup(h).catch(() => undefined);
      }
      mcpSandboxHandles.length = 0;
      store.close();
    },
  };
}

function mcpToolName(serverId: string, toolName: string): string | null {
  const clean = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  let name = `mcp__${clean(serverId)}__${clean(toolName)}`;
  if (name.length > 64) name = name.slice(0, 64).replace(/_+$/g, "");
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) return null;
  return name;
}

function createProvidersFromRegistry(
  registry: ModelRegistryFile,
  lookup: (providerId: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readArtifactBytes?: (artifactId: string) => Buffer,
): Map<string, ModelProvider> {
  const providers = new Map<string, ModelProvider>();
  for (const model of registry.models) {
    if (providers.has(model.provider)) continue;
    try {
      const resolved = resolveProviderConfig(registry, model);
      const apiKey = lookup(model.provider) ?? credentialFromEnv(model.provider, env, resolved.apiKeyEnv);
      const needsKey = resolved.api !== "mock" && resolved.api !== "ollama";
      if (needsKey && !apiKey) continue;
      const providerCfg = registry.providers?.find((p) => p.id === model.provider);
      providers.set(model.provider, createProvider(model, { apiKey, ...(providerCfg ? { provider: providerCfg } : {}), ...(readArtifactBytes ? { readArtifactBytes } : {}) }));
    } catch {
      // Unavailable providers fail closed in Model Gateway if selected.
    }
  }
  if (!providers.has("local_mock")) {
    const base = registry.models.find((m) => m.provider === "local_mock");
    if (base) providers.set("local_mock", createProvider(base));
  }
  return providers;
}

/** Default approval handler for headless mode: NEVER silently approves. */
export function headlessApproval(onAsk: "deny" | "fail"): (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision> {
  return async (req: ApprovalRequest) => ({
    requestId: req.requestId,
    decision: onAsk === "fail" ? "deny" : "deny",
    reason: onAsk === "fail" ? `ask_not_supported_in_headless(--on-ask fail): ${req.policyReason}` : `ask_default_deny_in_headless: ${req.policyReason}`,
    decidedBy: "headless",
  });
}
