import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelCompleteRequest, ModelResponse, ToolExecContext } from "@capsa/shared-types";
import {
  AnthropicProvider,
  LocalMockProvider,
  OpenAICompatibleProvider,
  ScriptedProvider,
  createBuiltinTools,
  createProvider,
  parseToolDirectives,
  type BuiltinToolDeps,
} from "../src/index.ts";

function ctx(workspaceRoot: string): ToolExecContext {
  return {
    taskId: "t",
    agentId: "main",
    callId: "c",
    callSeq: 0,
    workspaceRoot,
    mode: "exec",
    signal: new AbortController().signal,
  };
}

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "capsa-tools-"));
  mkdirSync(join(root, "src", "db"), { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "src", "db", "pool.ts"), "export const pool = 1;\n// engine: postgres\n");
  writeFileSync(join(root, "config", "db.yaml"), "engine: postgres\napi_key: sk-abcdefghijklmnopqrstuvwxyz\n");
  writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  return root;
}

function makeDeps(root: string, overrides: Partial<BuiltinToolDeps> = {}): BuiltinToolDeps {
  const tools: BuiltinToolDeps = {
    workspaceRoot: root,
    resolvePath: (rel) => {
      if (rel.startsWith("/") || rel.includes("..")) throw new Error("path escapes workspace");
      return resolve(root, rel);
    },
    redact: (text) => {
      const lines = text.split("\n");
      const redactedLines: number[] = [];
      const out = lines.map((line, i) => {
        if (/sk-[A-Za-z0-9]{10,}/.test(line)) {
          redactedLines.push(i + 1);
          return line.replace(/sk-[A-Za-z0-9]+/g, "[REDACTED]");
        }
        return line;
      });
      return { text: out.join("\n"), redactedLines };
    },
    ...overrides,
  };
  return tools;
}

test("read_file supports line ranges, redacts secrets and rejects binary/escape", async () => {
  const root = makeWorkspace();
  try {
    const tools = createBuiltinTools(makeDeps(root));
    const read = tools.find((t) => t.name === "read_file")!;
    const full = (await read.execute(ctx(root), { path: "config/db.yaml" })) as string;
    assert.match(full, /L1: engine: postgres/);
    assert.match(full, /api_key: \[REDACTED\]/);
    assert.ok(!full.includes("sk-abcdef"));
    const range = (await read.execute(ctx(root), { path: "config/db.yaml", start_line: 1, end_line: 1 })) as string;
    assert.equal(range.includes("api_key"), false);
    await assert.rejects(() => read.execute(ctx(root), { path: "binary.bin" }), /binary file/);
    await assert.rejects(() => read.execute(ctx(root), { path: "../etc/passwd" }), /escapes/);
    await assert.rejects(() => read.execute(ctx(root), { path: "missing.ts" }), /not found/);
    assert.equal(read.idempotencyClass, "pure_read");
    assert.equal(read.allowedInReadonlyBranch, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("list_dir and search_text stay inside the workspace and filter globs", async () => {
  const root = makeWorkspace();
  try {
    const tools = createBuiltinTools(makeDeps(root));
    const list = tools.find((t) => t.name === "list_dir")!;
    const listing = (await list.execute(ctx(root), {})) as string;
    assert.match(listing, /d config/);
    assert.match(listing, /d src/);
    const search = tools.find((t) => t.name === "search_text")!;
    const matches = (await search.execute(ctx(root), { pattern: "engine" })) as string;
    assert.match(matches, /config\/db\.yaml:1: engine: postgres/);
    assert.match(matches, /src\/db\/pool\.ts:2:/);
    const filtered = (await search.execute(ctx(root), { pattern: "engine", glob: "*.ts" })) as string;
    assert.ok(filtered.includes("src/db/pool.ts"));
    assert.ok(!filtered.includes("config/db.yaml"));
    const none = (await search.execute(ctx(root), { pattern: "zzzz-not-found" })) as string;
    assert.match(none, /no matches/);
    await assert.rejects(() => search.execute(ctx(root), { pattern: "(" }), /invalid regex/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write_file and edit_file are locally idempotent with post-state verification", async () => {
  const root = makeWorkspace();
  try {
    const tools = createBuiltinTools(makeDeps(root));
    const write = tools.find((t) => t.name === "write_file")!;
    const edit = tools.find((t) => t.name === "edit_file")!;
    assert.equal(write.allowedInPlanMode, false);
    assert.equal(write.requiresWriteLock, true);
    assert.equal(write.idempotencyClass, "locally_idempotent");
    assert.equal(await write.verifyLocalPostState!({ path: "new/file.txt", content: "hello" }, root), false);
    await write.execute(ctx(root), { path: "new/file.txt", content: "hello" });
    assert.equal(readFileSync(join(root, "new/file.txt"), "utf8"), "hello");
    assert.equal(await write.verifyLocalPostState!({ path: "new/file.txt", content: "hello" }, root), true);

    await edit.execute(ctx(root), { path: "new/file.txt", old_text: "hello", new_text: "world" });
    assert.equal(readFileSync(join(root, "new/file.txt"), "utf8"), "world");
    assert.equal(await edit.verifyLocalPostState!({ path: "new/file.txt", old_text: "hello", new_text: "world" }, root), true);
    await assert.rejects(() => edit.execute(ctx(root), { path: "new/file.txt", old_text: "nope", new_text: "x" }), /not found/);

    writeFileSync(join(root, "dup.txt"), "aa aa");
    await assert.rejects(() => edit.execute(ctx(root), { path: "dup.txt", old_text: "aa", new_text: "bb" }), /ambiguous/);
    await edit.execute(ctx(root), { path: "dup.txt", old_text: "aa", new_text: "bb", replace_all: true });
    assert.equal(readFileSync(join(root, "dup.txt"), "utf8"), "bb bb");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run_command requires an injected sandbox runner and reports exit details", async () => {
  const root = makeWorkspace();
  try {
    const without = createBuiltinTools(makeDeps(root)).find((t) => t.name === "run_command")!;
    assert.equal(without.allowedInPlanMode, false);
    assert.equal(without.allowedInReadonlyBranch, false);
    assert.equal(without.idempotencyClass, "non_idempotent");
    await assert.rejects(() => without.execute(ctx(root), { command: "ls" }), /sandbox_unavailable/);

    let seen: { command: string; cwd: string; timeoutMs: number } | undefined;
    const withRunner = createBuiltinTools(
      makeDeps(root, {
        runCommand: async (input) => {
          seen = input;
          return { exitCode: 0, stdout: "ok-out", stderr: "" };
        },
      }),
    ).find((t) => t.name === "run_command")!;
    const out = (await withRunner.execute(ctx(root), { command: "echo ok", timeout_ms: 5000 })) as string;
    assert.match(out, /ok-out/);
    assert.match(out, /\[exit 0\]/);
    assert.equal(seen?.cwd, root);
    assert.equal(seen?.timeoutMs, 5000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("artifact_read, todo_update, record_decision, propose_constraint and load_skill delegate to runtime", async () => {
  const root = makeWorkspace();
  try {
    const calls: string[] = [];
    const tools = createBuiltinTools(
      makeDeps(root, {
        readArtifact: (id) => (id === "art_1" ? "line1\nline2\nline3" : null),
        updateTodos: async (todos) => {
          calls.push(`todos:${todos.length}`);
        },
        recordDecision: async (input) => {
          calls.push(`decision:${input.text}`);
          return { itemId: "dec_1" };
        },
        proposeConstraint: async (text) => {
          calls.push(`propose:${text}`);
          return { proposalId: "prop_1" };
        },
        loadSkill: (name) => ({ content: `<skill name="${name}">BODY</skill>`, trustClass: "L3" }),
      }),
    );
    const byName = new Map(tools.map((t) => [t.name, t]));
    const art = (await byName.get("artifact_read")!.execute(ctx(root), { artifact_id: "art_1", start_line: 2, end_line: 2 })) as string;
    assert.equal(art, "L2: line2");
    await assert.rejects(() => byName.get("artifact_read")!.execute(ctx(root), { artifact_id: "nope" }), /not found/);
    await byName.get("todo_update")!.execute(ctx(root), { todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "bogus" }] });
    assert.equal(calls[0], "todos:2");
    const dec = (await byName.get("record_decision")!.execute(ctx(root), { text: "look at pool.ts", rationale: "slow" })) as string;
    assert.match(dec, /dec_1/);
    const prop = (await byName.get("propose_constraint")!.execute(ctx(root), { text: "never touch prod" })) as string;
    assert.match(prop, /awaiting user confirmation/);
    const skill = (await byName.get("load_skill")!.execute(ctx(root), { name: "deploy" })) as string;
    assert.match(skill, /BODY/);
    assert.equal(byName.get("read_file")!.allowedInReadonlyBranch, true);
    assert.equal(byName.get("write_file")!.allowedInReadonlyBranch, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function req(overrides: Partial<ModelCompleteRequest> = {}): ModelCompleteRequest {
  return {
    taskId: "t",
    agentId: "main",
    role: "main",
    providerId: "p",
    modelId: "m",
    egressClass: "local",
    messages: [{ role: "user", trustClass: "L0", taintLevel: "none", taintSources: [], content: "hello" }],
    maxTaintInContext: "none",
    taintSources: [],
    systemPrompt: "sys",
    tools: [],
    ...overrides,
  };
}

test("LocalMockProvider parses TOOL_CALL directives and finishes after a tool result", async () => {
  const provider = new LocalMockProvider();
  const withTool = req({
    tools: [{ name: "read_file", description: "read", jsonSchema: {} }],
    messages: [{ role: "user", trustClass: "L0", taintLevel: "none", taintSources: [], content: 'please check\nTOOL_CALL read_file {"path":"a.ts"}\nthanks' }],
  });
  const first = await provider.complete(withTool);
  assert.equal(first.finishReason, "tool_calls");
  assert.equal(first.toolCalls.length, 1);
  assert.equal(first.toolCalls[0]!.name, "read_file");
  assert.deepEqual(first.toolCalls[0]!.args, { path: "a.ts" });

  const second = await provider.complete(
    req({ messages: [{ role: "tool", trustClass: "L3", taintLevel: "none", taintSources: [], content: "file contents", toolName: "read_file" }] }),
  );
  assert.equal(second.finishReason, "stop");
  assert.match(second.text, /file contents/);

  const plain = await provider.complete(req());
  assert.match(plain.text, /Mock response: hello/);
  assert.deepEqual(parseToolDirectives('TOOL_CALL read_file {"path":"x"}\nTOOL_CALL unknown_tool {}', new Set(["read_file"])).length, 1);
});

test("ScriptedProvider replays responses and records requests", async () => {
  const response: ModelResponse = {
    text: "hi",
    toolCalls: [],
    finishReason: "stop",
    providerId: "scripted",
    modelId: "m",
    egressClass: "local",
    usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 },
  };
  const p = new ScriptedProvider({ responses: [response] });
  const r1 = await p.complete(req());
  const r2 = await p.complete(req());
  assert.equal(r1.text, "hi");
  assert.equal(r2.text, "hi");
  assert.equal(p.attempts, 2);
  assert.equal(p.requests.length, 2);
});

test("OpenAICompatibleProvider maps request/usage and errors on HTTP failures", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: { content: "answer", tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    id: "openai_api",
    egressClass: "public_cloud",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    pricing: { input: 1, cachedInput: 0.5, output: 2 },
    fetchImpl: fakeFetch,
  });
  const res = await provider.complete(req({ tools: [{ name: "read_file", description: "read", jsonSchema: { type: "object" } }], maxOutputTokens: 128 }));
  assert.equal(res.text, "answer");
  assert.equal(res.toolCalls[0]!.name, "read_file");
  assert.deepEqual(res.toolCalls[0]!.args, { path: "a.ts" });
  assert.equal(res.usage.costUsd > 0, true);
  assert.equal(bodies[0]!.model, "m");
  assert.equal((bodies[0]!.tools as unknown[]).length, 1);
  assert.equal(bodies[0]!.max_tokens, 128);

  const failing = new OpenAICompatibleProvider({
    id: "x",
    egressClass: "local",
    fetchImpl: (async () => ({ ok: false, status: 429, text: async () => "rate limited" })) as unknown as typeof fetch,
  });
  await assert.rejects(() => failing.complete(req()), /HTTP 429/);
});

test("AnthropicProvider parses text, thinking and tool_use blocks; missing key fails", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        content: [
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "hello" },
          { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    }) as unknown as Response) as unknown as typeof fetch;
  const provider = new AnthropicProvider({ id: "anthropic_api", egressClass: "public_cloud", apiKey: "k", fetchImpl: fakeFetch });
  const res = await provider.complete(req({ tools: [{ name: "read_file", description: "read", jsonSchema: {} }] }));
  assert.equal(res.text, "hello");
  assert.equal(res.reasoning, "let me think");
  assert.equal(res.toolCalls[0]!.name, "read_file");
  assert.equal(res.finishReason, "tool_calls");
  assert.equal(res.usage.inputTokens, 10);

  const noKey = new AnthropicProvider({ id: "anthropic_api", egressClass: "public_cloud" });
  await assert.rejects(() => noKey.complete(req()), /missing credentials/);
});

test("createProvider selects by registry provider id", () => {
  const base = {
    id: "x",
    egressClass: "local" as const,
    contextLimit: 1000,
    supportsReasoning: false,
    supportsPromptCache: "none" as const,
    pricingPer1mUsd: { input: 0, cachedInput: 0, output: 0 },
  };
  assert.equal(createProvider({ ...base, provider: "local_mock" }).id, "local_mock");
  assert.equal(createProvider({ ...base, provider: "local_ollama" }).egressClass, "local");
  assert.equal(createProvider({ ...base, provider: "anthropic_api", egressClass: "public_cloud" }, { apiKey: "k" }).egressClass, "public_cloud");
  assert.equal(createProvider({ ...base, provider: "openai_api", egressClass: "public_cloud" }, { apiKey: "k" }).id, "openai_api");
  assert.throws(() => createProvider({ ...base, provider: "mystery" }), /unsupported provider/);
});

test("createProvider supports custom providers via api/base_url/headers", async () => {
  const base = {
    id: "acme-coder",
    provider: "acme",
    egressClass: "private_enterprise" as const,
    contextLimit: 32000,
    supportsReasoning: true,
    supportsPromptCache: "none" as const,
    pricingPer1mUsd: { input: 1, cachedInput: 0.1, output: 2 },
  };
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  const provider = createProvider(
    { ...base, api: "openai", baseUrl: "https://llm.acme.test/v1" },
    {
      apiKey: "sk-test",
      fetchImpl: fakeFetch,
      provider: { id: "acme", api: "openai", baseUrl: "https://ignored.acme.test", headers: { "X-Tenant": "caps" } },
    },
  );
  const res = await provider.complete({
    taskId: "t",
    agentId: "main",
    role: "main",
    providerId: "acme",
    modelId: "acme-coder",
    egressClass: "private_enterprise",
    messages: [],
    maxTaintInContext: "none",
    taintSources: [],
    systemPrompt: "sys",
    tools: [],
  });
  assert.equal(res.text, "ok");
  assert.equal(calls[0]!.url, "https://llm.acme.test/v1/chat/completions");
  assert.equal(calls[0]!.headers["X-Tenant"], "caps");
  assert.equal(calls[0]!.headers.authorization, "Bearer sk-test");

  const anthropic = createProvider(
    { ...base, id: "acme-claude", provider: "claude-proxy", egressClass: "public_cloud" },
    { apiKey: "sk-ant", fetchImpl: fakeFetch, provider: { id: "claude-proxy", api: "anthropic", baseUrl: "https://proxy.acme.test", headers: { "X-Custom": "1" } } },
  );
  assert.equal(anthropic.id, "claude-proxy");
});
