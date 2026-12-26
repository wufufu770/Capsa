import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCustomToolArgv,
  createCustomToolDefinitions,
  dispatchSlash,
  expandCustomCommand,
  loadCustomCommands,
  loadCustomTools,
  loadExtensions,
  loadMcpConfig,
  loadModelRegistry,
  loadSystemPromptExtras,
  loadUiConfig,
  parseCustomToolsYaml,
  parseKeybindings,
  pinMcpServer,
  providerCredentialEnvNames,
  resolveCustomCommandInput,
  resolveProviderConfig,
  saveMcpConfig,
  saveModelRegistry,
  verifyMcpPin,
} from "./index.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("models.yaml: custom providers, per-model overrides and round-trip save", () => {
  const dir = tempDir("capsa-models-");
  try {
    writeFileSync(
      join(dir, "models.yaml"),
      [
        "providers:",
        "  - id: acme",
        "    api: openai",
        "    base_url: https://llm.acme.test/v1",
        "    api_key_env: ACME_API_KEY",
        "    headers:",
        "      X-Tenant: caps",
        "  - id: claude-proxy",
        "    api: anthropic",
        "    base_url: https://proxy.acme.test",
        "models:",
        "  - id: acme-coder",
        "    provider: acme",
        "    egress_class: private_enterprise",
        "    context_limit: 64000",
        "    supports_reasoning: true",
        "    pricing_per_1m_usd: { input: 1, cached_input: 0.1, output: 2 }",
        "    base_url: https://override.acme.test/v1",
        "    headers:",
        "      X-Model: coder",
        "  - id: acme-claude",
        "    provider: claude-proxy",
        "    egress_class: public_cloud",
        "    context_limit: 200000",
        "routing:",
        "  main: acme-coder",
        "  branch: acme-coder",
        "  stage_b: acme-claude",
        "  compaction: capsa-local-default",
      ].join("\n"),
      "utf8",
    );
    const loaded = loadModelRegistry(dir);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.registry.routing.main, "acme-coder");
    assert.equal(loaded.registry.providers?.length, 2);

    const coder = loaded.registry.models.find((m) => m.id === "acme-coder")!;
    assert.equal(coder.egressClass, "private_enterprise");
    assert.equal(coder.contextLimit, 64000);
    const resolved = resolveProviderConfig(loaded.registry, coder);
    assert.equal(resolved.api, "openai");
    assert.equal(resolved.baseUrl, "https://override.acme.test/v1");
    assert.equal(resolved.apiKeyEnv, "ACME_API_KEY");
    assert.deepEqual(resolved.headers, { "X-Tenant": "caps", "X-Model": "coder" });

    const claude = loaded.registry.models.find((m) => m.id === "acme-claude")!;
    const resolvedClaude = resolveProviderConfig(loaded.registry, claude);
    assert.equal(resolvedClaude.api, "anthropic");
    assert.equal(resolvedClaude.baseUrl, "https://proxy.acme.test");

    assert.deepEqual(providerCredentialEnvNames("acme", "ACME_API_KEY"), ["ACME_API_KEY", "CAPSA_ACME_API_KEY"]);

    saveModelRegistry(join(dir, "models.yaml"), loaded.registry);
    const reloaded = loadModelRegistry(dir);
    assert.equal(reloaded.registry.providers?.length, 2);
    assert.equal(reloaded.registry.providers?.[0]?.baseUrl, "https://llm.acme.test/v1");
    assert.equal(reloaded.registry.models.find((m) => m.id === "acme-coder")?.apiKeyEnv, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("custom commands: load from commands/ and prompts/, expand placeholders, dispatch via slash", () => {
  const dir = tempDir("capsa-cmds-");
  try {
    mkdirSync(join(dir, "commands"), { recursive: true });
    mkdirSync(join(dir, "prompts"), { recursive: true });
    writeFileSync(
      join(dir, "commands", "code_review.md"),
      "---\nname: code_review\ndescription: Review a file\nargument-hint: <path>\n---\nReview $1 carefully.\nArgs: $ARGUMENTS\n",
      "utf8",
    );
    writeFileSync(join(dir, "prompts", "explain.md"), "---\ndescription: Explain code\n---\nExplain the following:\n", "utf8");
    writeFileSync(join(dir, "commands", "plain_note.md"), "Summarize the current file briefly.\n", "utf8");
    writeFileSync(join(dir, "commands", "broken.md"), "---\ndescription: [unclosed\n---\nbody\n", "utf8");

    const loaded = loadCustomCommands(dir);
    assert.equal(loaded.commands.length, 3);
    assert.ok(loaded.warnings.some((w) => w.includes("broken.md")));
    const plain = loaded.commands.find((c) => c.name === "plain_note")!;
    assert.equal(plain.body, "Summarize the current file briefly.");
    assert.match(plain.description, /Summarize the current file briefly/);
    const review = loaded.commands.find((c) => c.name === "code_review")!;
    assert.equal(review.description, "Review a file");
    assert.equal(review.argumentHint, "<path>");
    assert.equal(expandCustomCommand(review, "src/a.ts extra"), "Review src/a.ts carefully.\nArgs: src/a.ts extra");
    const explain = loaded.commands.find((c) => c.name === "explain")!;
    assert.equal(expandCustomCommand(explain, "foo()"), "Explain the following:\n\nfoo()");

    const resolved = resolveCustomCommandInput("/code_review src/a.ts", loaded.commands);
    assert.equal(resolved?.prompt, "Review src/a.ts carefully.\nArgs: src/a.ts");
    assert.equal(resolveCustomCommandInput("/unknown x", loaded.commands), null);

    const slash = dispatchSlash("/code_review src/a.ts", { customCommands: loaded.commands });
    assert.equal(slash.ok, true);
    assert.equal(slash.intent?.type, "prompt");
    if (slash.intent?.type === "prompt") {
      assert.equal(slash.intent.name, "code_review");
      assert.match(slash.intent.text, /Review src\/a\.ts carefully/);
    }
    const help = dispatchSlash("/help", { customCommands: loaded.commands });
    assert.match(help.message, /Custom commands/);
    assert.match(help.message, /\/code_review/);

    const tools = dispatchSlash("/tools", { tools: [{ name: "my_tool", source: "user", description: "demo" }] });
    assert.equal(tools.ok, true);
    assert.match(tools.message, /my_tool/);
    assert.match(tools.message, /user/);

    const theme = dispatchSlash("/theme", { themes: ["ocean"] });
    assert.match(theme.message, /ocean/);
    const badTheme = dispatchSlash("/theme nope", { themes: ["ocean"] });
    assert.equal(badTheme.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ui.yaml + keybindings.yaml + APPEND_SYSTEM.md parse with warnings for invalid entries", () => {
  const dir = tempDir("capsa-ui-");
  try {
    writeFileSync(
      join(dir, "ui.yaml"),
      [
        "theme: ocean",
        "sidebar:",
        "  open: true",
        "  auto: true",
        "diff:",
        "  max_lines: 12",
        "show_timestamps: true",
        "keybindings:",
        "  toggle_sidebar: ctrl+p",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(dir, "keybindings.yaml"), "toggle_mode: [ctrl+p, 'shift+tab']\nopen_command_palette: ctrl+space\n", "utf8");
    writeFileSync(join(dir, "APPEND_SYSTEM.md"), "Always cite file paths.\n", "utf8");

    const loaded = loadUiConfig(dir);
    assert.equal(loaded.config.theme, "ocean");
    assert.equal(loaded.config.sidebarOpen, true);
    assert.equal(loaded.config.sidebarAuto, true);
    assert.equal(loaded.config.maxDiffLines, 12);
    assert.equal(loaded.config.showTimestamps, true);
    assert.deepEqual(loaded.config.keybindings.toggle_sidebar, ["ctrl+p"]);
    assert.deepEqual(loaded.config.keybindings.toggle_mode, ["ctrl+p", "shift+tab"]);
    assert.deepEqual(loaded.config.keybindings.open_command_palette, ["ctrl+space"]);

    const warnings: string[] = [];
    const parsed = parseKeybindings({ bogus_action: "ctrl+x", toggle_fold: "ctrl+not a key" }, warnings);
    assert.equal((parsed as Record<string, unknown>).bogus_action, undefined);
    assert.equal(parsed.toggle_fold, undefined);
    assert.ok(warnings.some((w) => w.includes("unknown action 'bogus_action'")));
    assert.ok(warnings.some((w) => w.includes("invalid key")));

    const extras = loadSystemPromptExtras(dir);
    assert.equal(extras.append, "Always cite file paths.");
    assert.equal(extras.system, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("custom tools: YAML validation, argv templating and execution through the runner", async () => {
  const parsed = parseCustomToolsYaml(
    [
      "tools:",
      "  - name: git_log",
      "    description: Show recent commits",
      "    command: [git, log, --oneline, -n, '{count}']",
      "    idempotency_class: pure_read",
      "    timeout_ms: 5000",
      "    schema:",
      "      type: object",
      "      properties:",
      "        count: { type: integer, default: 5, minimum: 1, maximum: 50 }",
      "  - name: bad name",
      "    description: nope",
      "    command: [echo]",
      "  - name: runner",
      "    description: Run echo",
      "    command: [echo, '{msg}']",
      "    idempotency_class: locally_idempotent",
      "    schema:",
      "      type: object",
      "      required: [msg]",
      "      properties:",
      "        msg: { type: string }",
    ].join("\n"),
  );
  assert.equal(parsed.specs.length, 2);
  assert.ok(parsed.warnings.some((w) => w.includes("invalid name")));
  const gitLog = parsed.specs.find((s) => s.name === "git_log")!;
  assert.equal(gitLog.idempotencyClass, "pure_read");
  assert.equal(gitLog.allowedInPlanMode, true);
  assert.equal(gitLog.requiresWriteLock, false);
  assert.equal(gitLog.timeoutMs, 5000);

  assert.deepEqual(buildCustomToolArgv(gitLog.command, { count: 7 }), ["git", "log", "--oneline", "-n", "7"]);
  assert.throws(() => buildCustomToolArgv(gitLog.command, {}), /missing argument 'count'/);

  const calls: { argv: string[]; readOnly: boolean; timeoutMs: number }[] = [];
  const defs = createCustomToolDefinitions(parsed.specs, {
    runCommand: async (input) => {
      calls.push({ argv: input.argv, readOnly: input.readOnly, timeoutMs: input.timeoutMs });
      if (input.argv[0] === "fail") return { exitCode: 2, stdout: "", stderr: "boom" };
      return { exitCode: 0, stdout: `out:${input.argv.join(" ")}`, stderr: "" };
    },
  });
  const gitTool = defs.find((d) => d.name === "git_log")!;
  assert.equal(gitTool.source, "user");
  const out = await gitTool.execute({} as never, { count: 3 });
  assert.equal(out, "out:git log --oneline -n 3\n[exit 0]");
  assert.equal(calls[0]!.readOnly, true);
  assert.equal(calls[0]!.timeoutMs, 5000);

  const runner = defs.find((d) => d.name === "runner")!;
  assert.equal(runner.allowedInPlanMode, false);
  assert.equal(runner.requiresWriteLock, true);
  const runnerOut = await runner.execute({} as never, { msg: "hi" });
  assert.equal(runnerOut, "out:echo hi\n[exit 0]");
  await assert.rejects(() => runner.execute({} as never, {}), /missing required argument 'msg'/);

  const dir = tempDir("capsa-tools-");
  try {
    writeFileSync(join(dir, "tools.yaml"), "tools:\n  - name: broken\n    command: [echo]\n  - name: ok_tool\n    description: ok\n    command: [echo, hi]\n", "utf8");
    const loaded = loadCustomTools(join(dir, "tools.yaml"));
    assert.equal(loaded.specs.length, 1);
    assert.equal(loaded.specs[0]!.name, "ok_tool");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extensions: load a user module that registers a tool and a command", async () => {
  const dir = tempDir("capsa-ext-");
  try {
    mkdirSync(join(dir, "extensions"), { recursive: true });
    writeFileSync(
      join(dir, "extensions", "hello.mjs"),
      [
        "export default function register(api) {",
        "  api.registerTool({",
        "    name: 'ping_tool',",
        "    description: 'Ping the extension',",
        "    jsonSchema: { type: 'object', properties: {} },",
        "    idempotencyClass: 'pure_read',",
        "    requiresWriteLock: false,",
        "    allowedInPlanMode: true,",
        "    allowedInReadonlyBranch: false,",
        "    async execute(_ctx, args) { return `pong:${args.who ?? 'world'}`; },",
        "  });",
        "  api.registerCommand({",
        "    name: 'ext_cmd',",
        "    description: 'Extension command',",
        "    argumentHint: '[arg]',",
        "    async handler(argsText) { return { message: `ext got:${argsText}`, prompt: `say ${argsText}` }; },",
        "  });",
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(dir, "extensions", "broken.mjs"), "export default function () { throw new Error('boom'); }", "utf8");
    const loaded = await loadExtensions({ configDir: dir, workspaceRoot: dir, homeDir: dir });
    assert.equal(loaded.tools.length, 1);
    assert.equal(loaded.tools[0]!.name, "ping_tool");
    assert.equal(loaded.tools[0]!.source, "extension");
    assert.equal(loaded.commands.length, 1);
    assert.equal(loaded.commands[0]!.name, "ext_cmd");
    assert.ok(loaded.warnings.some((w) => w.includes("broken.mjs")));
    const toolOut = await loaded.tools[0]!.execute({} as never, { who: "capsa" });
    assert.equal(toolOut, "pong:capsa");
    const cmdOut = await loaded.commands[0]!.handler("x", { workspaceRoot: dir, homeDir: dir, configDir: dir });
    assert.deepEqual(cmdOut, { message: "ext got:x", prompt: "say x" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp.yaml: pin/verify/save/load round-trip including script files", () => {
  const dir = tempDir("capsa-mcp-");
  try {
    const path = join(dir, "mcp.yaml");
    const script = join(dir, "server.mjs");
    writeFileSync(script, "console.log('mcp');\n", "utf8");
    const command = [process.execPath, script];
    const pin = pinMcpServer(command);
    assert.equal(pin.pin_sha256.length, 64);
    assert.equal(pin.exe_sha256?.length, 64);
    assert.equal(pin.files_sha256?.[script]?.length, 64);
    saveMcpConfig(path, { mcp_servers: [{ id: "demo", command, ...pin, enabled: true, timeout_ms: 5000 }] });
    const loaded = loadMcpConfig(path);
    assert.equal(loaded.config.mcp_servers.length, 1);
    const server = loaded.config.mcp_servers[0]!;
    assert.equal(server.enabled, true);
    assert.equal(server.timeout_ms, 5000);
    assert.equal(server.files_sha256?.[script]?.length, 64);
    assert.equal(verifyMcpPin(server).ok, true);
    assert.equal(verifyMcpPin({ ...server, command: [process.execPath, "-e", "console.log('changed')"] }).ok, false);
    assert.equal(verifyMcpPin({ ...server, pin_sha256: "0".repeat(64) }).reason, "command changed since pin");
    writeFileSync(script, "console.log('tampered');\n", "utf8");
    const tampered = verifyMcpPin(server);
    assert.equal(tampered.ok, false);
    assert.match(tampered.reason ?? "", /pinned file changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
