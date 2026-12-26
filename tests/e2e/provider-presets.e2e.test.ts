import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "@capsa/cli/cli";

interface Harness {
  home: string;
  configHome: string;
  ws: string;
  env: NodeJS.ProcessEnv;
  run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  cleanup: () => void;
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "capsa-presets-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-presets-ws-"));
  const configHome = join(home, ".config", "capsa");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: configHome, NO_COLOR: "1" };
  delete env.XDG_DATA_HOME;
  delete env.XDG_CONFIG_HOME;
  const run: Harness["run"] = async (args) => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(args, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      env,
      cwd: ws,
    });
    return { code, stdout, stderr };
  };
  return {
    home,
    configHome,
    ws,
    env,
    run,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const DEEPSEEK_KEY = "sk-deepseek-e2e-secret-0123456789";
const ACME_KEY = "acme-e2e-secret-abcdefghij";

/** Simulate an existing opencode install under the temp HOME. */
function writeOpencode(h: Harness): void {
  const dataDir = join(h.home, ".local", "share", "opencode");
  const configDir = join(h.home, ".config", "opencode");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(dataDir, "auth.json"), JSON.stringify({ deepseek: { type: "api", key: DEEPSEEK_KEY }, acme: { type: "api", key: ACME_KEY } }));
  writeFileSync(
    join(configDir, "opencode.json"),
    JSON.stringify({
      provider: {
        deepseek: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://api.deepseek.com/v1" }, models: { "deepseek-chat": {}, "deepseek-reasoner": {} } },
        acme: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://llm.acme.test/v1" }, models: { "acme-coder": {} } },
      },
    }),
  );
}

test("connect import opencode: dry-run prints providers without the key, then stores it", async () => {
  const h = harness();
  try {
    writeOpencode(h);
    const dry = await h.run(["connect", "import", "opencode", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /deepseek\s+api=openai\s+base_url=https:\/\/api\.deepseek\.com\/v1\s+models=2\s+key=yes/);
    assert.match(dry.stdout, /acme\s+api=openai\s+base_url=https:\/\/llm\.acme\.test\/v1\s+models=1\s+key=yes/);
    assert.ok(!dry.stdout.includes(DEEPSEEK_KEY), "dry-run never prints the secret");
    assert.ok(!dry.stdout.includes(ACME_KEY), "dry-run never prints the secret");
    assert.ok(!dry.stderr.includes(DEEPSEEK_KEY));
    assert.match(dry.stdout, /dry-run: 2 provider\(s\), 2 api key\(s\) found; nothing stored/);
    assert.equal(existsSync(join(h.configHome, "credentials.enc")), false, "dry-run stores nothing");

    const real = await h.run(["connect", "import", "opencode"]);
    assert.equal(real.code, 0, real.stderr);
    assert.match(real.stdout, /imported 2 credential\(s\)/);
    assert.match(real.stdout, /capsa model add deepseek-chat --provider deepseek/);
    assert.ok(!real.stdout.includes(DEEPSEEK_KEY), "import output never prints the secret");
    const credentials = readFileSync(join(h.configHome, "credentials.enc"));
    assert.ok(!credentials.includes(Buffer.from(DEEPSEEK_KEY)), "credentials.enc is encrypted");

    const status = await h.run(["connect", "status"]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /deepseek\s+credential=yes source=secret-broker/);
    assert.match(status.stdout, /acme\s+credential=yes source=secret-broker/);
  } finally {
    h.cleanup();
  }
});

test("connect import opencode: nothing found exits 1", async () => {
  const h = harness();
  try {
    const res = await h.run(["connect", "import", "opencode"]);
    assert.equal(res.code, 1);
    assert.match(res.stdout, /no opencode providers found/);
  } finally {
    h.cleanup();
  }
});

test("connect <preset> works even when no model references the provider", async () => {
  const h = harness();
  try {
    // The default registry has no deepseek model at all.
    const list = await h.run(["model", "list"]);
    assert.ok(!/provider=deepseek/.test(list.stdout));

    const connect = await h.run(["connect", "deepseek", DEEPSEEK_KEY]);
    assert.equal(connect.code, 0, connect.stderr);
    assert.match(connect.stdout, /stored credential for 'deepseek'/);
    assert.match(connect.stdout, /preset 'deepseek' \(DeepSeek\): api=openai base_url=https:\/\/api\.deepseek\.com\/v1 egress=public_cloud region=cn/);
    assert.ok(!connect.stdout.includes(DEEPSEEK_KEY), "connect never echoes the key");

    const again = await h.run(["connect", "deepseek"]);
    assert.equal(again.code, 0);
    assert.match(again.stdout, /provider 'deepseek' already has a credential/);

    const status = await h.run(["connect", "status"]);
    assert.match(status.stdout, /deepseek\s+credential=yes source=secret-broker/);
  } finally {
    h.cleanup();
  }
});

test("connect: unknown provider and empty key are usage errors with actionable hints", async () => {
  const h = harness();
  try {
    const unknown = await h.run(["connect", "acme", "sk-x"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown provider 'acme'/);
    assert.match(unknown.stderr, /model add .*--provider acme/);
    assert.ok(!unknown.stderr.includes("sk-x"), "the key is never echoed");

    await h.run(["connect", "deepseek", DEEPSEEK_KEY]);
    const empty = await h.run(["connect", "deepseek", ""]);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /empty API key/);
    // Omitting the key still just reports the stored credential.
    const omitted = await h.run(["connect", "deepseek"]);
    assert.equal(omitted.code, 0);
    assert.match(omitted.stdout, /already has a credential/);
  } finally {
    h.cleanup();
  }
});

test("model providers lists built-in presets and imported providers", async () => {
  const h = harness();
  try {
    writeOpencode(h);
    await h.run(["connect", "import", "opencode"]);
    const providers = await h.run(["model", "providers"]);
    assert.equal(providers.code, 0, providers.stderr);
    // A preset that has no model and no credential still appears.
    assert.match(providers.stdout, /^deepseek\s+api=openai\s+base_url=https:\/\/api\.deepseek\.com\/v1\s+api_key_env=DEEPSEEK_API_KEY\s+region=cn\s+credential=yes/m);
    assert.match(providers.stdout, /^ollama\s+api=ollama\s+base_url=http:\/\/127\.0\.0\.1:11434\/v1\s+api_key_env=OLLAMA_API_KEY\s+region=local\s+credential=no/m);
    // The imported custom provider (credential stored by the import) is listed too.
    assert.match(providers.stdout, /^acme\s+.*credential=yes \(secret-broker\)/m);
  } finally {
    h.cleanup();
  }
});
