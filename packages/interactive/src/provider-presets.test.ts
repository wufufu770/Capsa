import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_PRESETS, findProviderPreset } from "./provider-presets.ts";
import { readOpencodeInstall } from "./opencode-import.ts";

const REQUIRED_IDS = [
  "deepseek",
  "qwen",
  "moonshot",
  "zhipu",
  "minimax",
  "baichuan",
  "stepfun",
  "hunyuan",
  "doubao",
  "siliconflow",
  "yi",
  "openai",
  "anthropic",
  "gemini",
  "mistral",
  "xai",
  "groq",
  "openrouter",
  "together",
  "fireworks",
  "perplexity",
  "opencode",
  "ollama",
  "lmstudio",
  "vllm",
];

const VALID_APIS = new Set(["openai", "anthropic", "mock", "ollama"]);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("provider presets: required ids exist and entries are well formed", () => {
  const ids = PROVIDER_PRESETS.map((p) => p.id);
  for (const required of REQUIRED_IDS) assert.ok(ids.includes(required), `missing preset '${required}'`);
  assert.equal(new Set(ids).size, ids.length, "preset ids are unique");
  assert.ok(PROVIDER_PRESETS.length >= REQUIRED_IDS.length);

  for (const preset of PROVIDER_PRESETS) {
    assert.ok(VALID_APIS.has(preset.api), `${preset.id}: invalid api '${preset.api}'`);
    assert.match(preset.apiKeyEnv, /^[A-Z][A-Z0-9_]*$/, `${preset.id}: apiKeyEnv must be UPPER_SNAKE`);
    if (preset.region === "local") {
      assert.match(preset.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/, `${preset.id}: local presets use localhost http`);
      assert.equal(preset.egressClass, "local");
    } else {
      assert.match(preset.baseUrl, /^https:\/\//, `${preset.id}: remote presets use https`);
      assert.equal(preset.egressClass, "public_cloud");
    }
    assert.ok(preset.label.length > 0);
  }
});

test("provider presets: local servers never leave the machine", () => {
  for (const id of ["ollama", "lmstudio", "vllm"]) {
    const preset = findProviderPreset(id)!;
    assert.equal(preset.region, "local");
    assert.equal(preset.egressClass, "local");
  }
  assert.equal(findProviderPreset("ollama")!.api, "ollama");
  assert.equal(findProviderPreset("anthropic")!.api, "anthropic");
  assert.equal(findProviderPreset("deepseek")!.api, "openai");
  assert.equal(findProviderPreset("qwen")!.apiKeyEnv, "DASHSCOPE_API_KEY");
  assert.equal(findProviderPreset("doubao")!.apiKeyEnv, "ARK_API_KEY");
  assert.equal(findProviderPreset("opencode")!.baseUrl, "https://opencode.ai/zen/v1");
});

test("findProviderPreset: exact match, case-insensitive, unknown returns undefined", () => {
  assert.equal(findProviderPreset("deepseek")?.id, "deepseek");
  assert.equal(findProviderPreset("DeepSeek")?.id, "deepseek");
  assert.equal(findProviderPreset("  openai ")?.id, "openai");
  assert.equal(findProviderPreset("nope"), undefined);
  assert.equal(findProviderPreset(""), undefined);
});

interface OpencodeHome {
  home: string;
  env: NodeJS.ProcessEnv;
  authPath: string;
  configPath: string;
  cleanup: () => void;
}

function opencodeHome(): OpencodeHome {
  const home = tempDir("capsa-opencode-");
  const dataDir = join(home, ".local", "share", "opencode");
  const configDir = join(home, ".config", "opencode");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const authPath = join(dataDir, "auth.json");
  const configPath = join(configDir, "opencode.json");
  return { home, env: { HOME: home }, authPath, configPath, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("readOpencodeInstall: parses auth.json + opencode.json, warns on oauth, keeps custom providers", () => {
  const h = opencodeHome();
  try {
    writeFileSync(
      h.authPath,
      JSON.stringify({
        deepseek: { type: "api", key: "sk-deepseek-abcdef" },
        openai: { type: "oauth", access: "access-token", refresh: "refresh-token" },
        acme: { type: "api", key: "acme-key-123" },
      }),
    );
    writeFileSync(
      h.configPath,
      JSON.stringify({
        provider: {
          deepseek: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://proxy.deepseek.test/v1" }, models: { "deepseek-chat": {}, "deepseek-reasoner": {} } },
          acme: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://llm.acme.test/v1" }, models: { "acme-coder": {} } },
          claude: { npm: "@ai-sdk/anthropic", options: { baseURL: "https://claude.acme.test" }, models: { "claude-sonnet": {} } },
          "my-anthropic": { npm: "@ai-sdk/anthropic" },
        },
      }),
    );
    const plan = readOpencodeInstall({ env: h.env, homeDir: h.home });
    assert.deepEqual(plan.sourceFiles, [h.authPath, h.configPath]);

    const deepseek = plan.providers.find((p) => p.id === "deepseek")!;
    assert.equal(deepseek.api, "openai");
    assert.equal(deepseek.baseUrl, "https://proxy.deepseek.test/v1", "config baseURL wins over the preset");
    assert.equal(deepseek.apiKey, "sk-deepseek-abcdef");
    assert.equal(deepseek.apiKeySource, h.authPath);
    assert.deepEqual(deepseek.models, ["deepseek-chat", "deepseek-reasoner"]);

    const acme = plan.providers.find((p) => p.id === "acme")!;
    assert.equal(acme.baseUrl, "https://llm.acme.test/v1", "custom provider with baseURL but no preset is included");
    assert.equal(acme.apiKey, "acme-key-123");
    assert.deepEqual(acme.models, ["acme-coder"]);

    const claude = plan.providers.find((p) => p.id === "claude")!;
    assert.equal(claude.api, "anthropic", "npm @ai-sdk/anthropic maps to api anthropic");
    assert.equal(claude.apiKey, undefined);

    const myAnthropic = plan.providers.find((p) => p.id === "my-anthropic")!;
    assert.equal(myAnthropic.api, "anthropic");
    assert.equal(myAnthropic.baseUrl, undefined);

    const openai = plan.providers.find((p) => p.id === "openai")!;
    assert.equal(openai.apiKey, undefined, "oauth entries never yield a key");
    assert.equal(openai.baseUrl, "https://api.openai.com/v1", "auth-only preset ids get the preset baseUrl");
    assert.ok(plan.warnings.some((w) => /openai/.test(w) && /oauth/i.test(w)), `expected oauth warning, got ${JSON.stringify(plan.warnings)}`);
    assert.ok(
      !plan.warnings.some((w) => w.includes("sk-deepseek-abcdef") || w.includes("acme-key-123") || w.includes("refresh-token")),
      "warnings never leak secrets",
    );
  } finally {
    h.cleanup();
  }
});

test("readOpencodeInstall: missing files => empty plan, no throw", () => {
  const home = tempDir("capsa-opencode-empty-");
  try {
    const plan = readOpencodeInstall({ env: { HOME: home }, homeDir: home });
    assert.deepEqual(plan.providers, []);
    assert.deepEqual(plan.sourceFiles, []);
    assert.deepEqual(plan.warnings, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readOpencodeInstall: XDG overrides and malformed json are handled", () => {
  const root = tempDir("capsa-opencode-xdg-");
  try {
    const dataHome = join(root, "data");
    const configHome = join(root, "config");
    mkdirSync(join(dataHome, "opencode"), { recursive: true });
    mkdirSync(join(configHome, "opencode"), { recursive: true });
    const authPath = join(dataHome, "opencode", "auth.json");
    writeFileSync(authPath, JSON.stringify({ moonshot: { type: "api", key: "sk-moonshot-1" } }));
    const configPath = join(configHome, "opencode", "opencode.json");
    writeFileSync(configPath, "{ this is not json");
    const plan = readOpencodeInstall({ env: { HOME: root, XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome }, homeDir: root });
    assert.deepEqual(plan.sourceFiles, [authPath], "unreadable config is not listed as a source");
    assert.ok(plan.warnings.some((w) => w.includes(configPath)), "malformed json produces a warning");
    const moonshot = plan.providers.find((p) => p.id === "moonshot")!;
    assert.equal(moonshot.apiKey, "sk-moonshot-1");
    assert.equal(moonshot.baseUrl, "https://api.moonshot.cn/v1", "preset fills baseUrl for auth-only ids");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readOpencodeInstall: symlinked auth.json is refused", () => {
  const h = opencodeHome();
  try {
    const real = join(h.home, "real-auth.json");
    writeFileSync(real, JSON.stringify({ deepseek: { type: "api", key: "sk-symlink-secret" } }));
    symlinkSync(real, h.authPath);
    const plan = readOpencodeInstall({ env: h.env, homeDir: h.home });
    assert.deepEqual(plan.providers, [], "symlinked auth.json is never followed");
    assert.deepEqual(plan.sourceFiles, []);
    assert.ok(plan.warnings.some((w) => w.includes(h.authPath) && /symlink/i.test(w)), `expected symlink warning, got ${JSON.stringify(plan.warnings)}`);
  } finally {
    h.cleanup();
  }
});
