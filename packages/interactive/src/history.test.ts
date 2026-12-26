import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendPromptHistory,
  getCompletions,
  historyPath,
  HISTORY_FILENAME,
  loadPromptHistory,
  shouldSkipHistory,
  type CompletionContext,
} from "../src/index.ts";

function tempDir(prefix = "capsa-history-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("history path uses the config dir", () => {
  assert.equal(HISTORY_FILENAME, "history");
  assert.equal(historyPath("/tmp/cfg"), join("/tmp/cfg", "history"));
});

test("shouldSkipHistory: blank, private (leading space), /connect with key and secrets", () => {
  assert.equal(shouldSkipHistory(""), true);
  assert.equal(shouldSkipHistory("   \t "), true);
  assert.equal(shouldSkipHistory(" hidden prompt"), true);
  assert.equal(shouldSkipHistory("/connect anthropic sk-ant-api03-secret"), true);
  assert.equal(shouldSkipHistory("/connect mcp"), false);
  // Conservative: any /connect with a second argument may carry a key.
  assert.equal(shouldSkipHistory("/connect mcp status"), true);
  assert.equal(shouldSkipHistory("use sk-abcdefghijklmnop1234 here"), true);
  assert.equal(shouldSkipHistory("sk-short"), false);
  assert.equal(shouldSkipHistory("token ghp_abcdefghijklmnop"), true);
  assert.equal(shouldSkipHistory("aws AKIAIOSFODNN7EXAMPLE"), true);
  assert.equal(shouldSkipHistory("slack xoxb-123-456"), true);
  assert.equal(shouldSkipHistory(`curl -H "Authorization: Bearer ${"a".repeat(20)}"`), true);
  assert.equal(shouldSkipHistory("Bearer short"), false);
  assert.equal(shouldSkipHistory("explain this code"), false);
});

test("appendPromptHistory writes 0600 lines, skips sensitive input and creates a 0700 dir", () => {
  const dir = join(tempDir(), "capsa-home");
  try {
    appendPromptHistory(dir, "first prompt");
    appendPromptHistory(dir, "   ");
    appendPromptHistory(dir, " second private");
    appendPromptHistory(dir, "/connect openai sk-1234567890abcdef");
    appendPromptHistory(dir, "second prompt");
    const file = historyPath(dir);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o077, 0, "config dir must be private");
    assert.equal(readFileSync(file, "utf8"), "first prompt\nsecond prompt\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPromptHistory drops consecutive duplicates and keeps the last `limit` entries oldest-first", () => {
  const dir = tempDir();
  try {
    writeFileSync(historyPath(dir), "a\na\nb\na\nc\n");
    assert.deepEqual(loadPromptHistory(dir), ["a", "b", "a", "c"]);
    assert.deepEqual(loadPromptHistory(dir, 2), ["a", "c"]);
    assert.deepEqual(loadPromptHistory(dir, 0), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendPromptHistory trims the file to the last `limit` lines", () => {
  const dir = tempDir();
  try {
    for (let i = 1; i <= 5; i++) appendPromptHistory(dir, `prompt ${i}`, 3);
    assert.deepEqual(loadPromptHistory(dir), ["prompt 3", "prompt 4", "prompt 5"]);
    assert.equal(readFileSync(historyPath(dir), "utf8"), "prompt 3\nprompt 4\nprompt 5\n");
    appendPromptHistory(dir, "prompt 6", 3);
    assert.deepEqual(loadPromptHistory(dir), ["prompt 4", "prompt 5", "prompt 6"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPromptHistory refuses symlinks and oversized files", () => {
  const dir = tempDir();
  try {
    const target = join(dir, "target.txt");
    writeFileSync(target, "secret history\n");
    symlinkSync(target, historyPath(dir));
    assert.deepEqual(loadPromptHistory(dir), []);
    appendPromptHistory(dir, "should not follow the link");
    assert.equal(readFileSync(target, "utf8"), "secret history\n");

    const big = tempDir("capsa-history-big-");
    try {
      writeFileSync(historyPath(big), `${"x".repeat(1024 * 1024 + 1)}\n`);
      assert.deepEqual(loadPromptHistory(big), []);
    } finally {
      rmSync(big, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPromptHistory tolerates a missing history file", () => {
  const dir = tempDir();
  try {
    assert.deepEqual(loadPromptHistory(dir), []);
    assert.equal(existsSync(historyPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CTX: CompletionContext = {
  commands: [
    { name: "model", description: "Switch model" },
    { name: "help" },
    { name: "connect", description: "Connect provider" },
    { name: "compact" },
    { name: "cost" },
  ],
  models: ["claude-sonnet-4-6", "qwen2.5-coder-32b-local"],
  themes: ["solarized"],
  skills: ["frontend-design", "data-visualization"],
  providers: ["anthropic_api", "openai_api"],
  files: (prefix) => ["src/index.ts", "src/history.ts", "README.md"].filter((f) => f.startsWith(prefix)),
};

test("completion: command names rank prefix > substring > subsequence, capped at 8", () => {
  const prefix = getCompletions("/co", CTX)!;
  assert.equal(prefix.prefix, "/co");
  assert.deepEqual(
    prefix.candidates.map((c) => c.label),
    ["/connect", "/compact", "/cost"],
  );
  assert.equal(prefix.candidates[0]!.value, "/connect ");
  assert.equal(prefix.candidates[0]!.description, "Connect provider");

  // substring match (no prefix match)
  const substring = getCompletions("/del", CTX)!;
  assert.deepEqual(substring.candidates.map((c) => c.label), ["/model"]);

  // subsequence match: c-n-t only fits "connect"
  const subseq = getCompletions("/cnt", CTX)!;
  assert.deepEqual(subseq.candidates.map((c) => c.label), ["/connect"]);

  const many = getCompletions("/a", { commands: Array.from({ length: 10 }, (_, i) => ({ name: `action-${i}` })) })!;
  assert.equal(many.candidates.length, 8);

  assert.equal(getCompletions("/zzzz", CTX), null);
  assert.equal(getCompletions("/", { commands: [] }), null);
});

test("completion: command argument values", () => {
  const thinking = getCompletions("/thinking ", CTX)!;
  assert.equal(thinking.prefix, "");
  assert.deepEqual(thinking.candidates.map((c) => c.label), ["off", "low", "medium", "high"]);
  assert.equal(thinking.candidates[0]!.value, "off ");

  assert.deepEqual(getCompletions("/thinking m", CTX)!.candidates.map((c) => c.label), ["medium"]);
  assert.equal(getCompletions("/thinking m", CTX)!.prefix, "m");

  assert.deepEqual(getCompletions("/theme ", CTX)!.candidates.map((c) => c.label), ["auto", "dark", "light", "solarized"]);
  assert.deepEqual(getCompletions("/theme d", CTX)!.candidates.map((c) => c.label), ["dark"]);
  assert.deepEqual(getCompletions("/plan ", CTX)!.candidates.map((c) => c.label), ["on", "off"]);
  assert.deepEqual(getCompletions("/model cl", CTX)!.candidates.map((c) => c.label), ["claude-sonnet-4-6"]);
  assert.deepEqual(getCompletions("/skill d", CTX)!.candidates.map((c) => c.label), ["data-visualization"]);
  assert.deepEqual(getCompletions("/connect ", CTX)!.candidates.map((c) => c.label), ["anthropic_api", "openai_api", "mcp", "status"]);
  assert.deepEqual(getCompletions("/grants ", CTX)!.candidates.map((c) => c.label), ["list", "revoke"]);
  assert.deepEqual(getCompletions("/goal ", CTX)!.candidates.map((c) => c.label), ["show", "set"]);

  assert.equal(getCompletions("/thinking zzz", CTX), null);
  assert.equal(getCompletions("/help some", CTX), null, "commands without argument completions return null");
});

test("completion: @file references at token boundaries", () => {
  const at = getCompletions("@src", CTX)!;
  assert.equal(at.prefix, "@src");
  assert.deepEqual(at.candidates.map((c) => c.value), ["@src/index.ts", "@src/history.ts"]);

  const mid = getCompletions("look at @REA", CTX)!;
  assert.deepEqual(mid.candidates.map((c) => c.label), ["@README.md"]);

  assert.equal(getCompletions("foo@bar", CTX), null, "not a token boundary");
  assert.equal(getCompletions("@src", { commands: [] }), null, "no files provider");
  assert.equal(getCompletions("@nope", CTX), null);
});

test("completion: null for ordinary text", () => {
  assert.equal(getCompletions("hello world", CTX), null);
  assert.equal(getCompletions("", CTX), null);
});
