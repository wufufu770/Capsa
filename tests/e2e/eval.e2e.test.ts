import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleProvider, ScriptedProvider } from "@capsa/agent-core";
import { runEvalSuite, formatEvalReportMarkdown } from "../../eval/runner.ts";

test("OpenAICompatibleProvider sets cachedTokensMeasured only when provider reports cached_tokens", async () => {
  // 1. Provider omits prompt_tokens_details -> cachedTokensMeasured must be false (unmeasured).
  const pNoCache = new OpenAICompatibleProvider({
    id: "mock_nocache",
    egressClass: "local",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const r1 = await pNoCache.complete({
    taskId: "t", agentId: "main", role: "main", providerId: "mock_nocache", modelId: "m", egressClass: "local",
    messages: [{ role: "user", trustClass: "L0", taintLevel: "none", taintSources: [], content: "hi" }],
    maxTaintInContext: "none", taintSources: [], systemPrompt: "sys", tools: [],
  });
  assert.equal(r1.usage.cachedTokens, 0);
  assert.equal(r1.usage.cachedTokensMeasured, false);

  // 2. Provider explicitly reports cached_tokens -> cachedTokensMeasured must be true.
  const pWithCache = new OpenAICompatibleProvider({
    id: "mock_cache",
    egressClass: "local",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 64 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const r2 = await pWithCache.complete({
    taskId: "t", agentId: "main", role: "main", providerId: "mock_cache", modelId: "m", egressClass: "local",
    messages: [{ role: "user", trustClass: "L0", taintLevel: "none", taintSources: [], content: "hi" }],
    maxTaintInContext: "none", taintSources: [], systemPrompt: "sys", tools: [],
  });
  assert.equal(r2.usage.cachedTokens, 64);
  assert.equal(r2.usage.cachedTokensMeasured, true);
});

test("offline eval suite reports metric sources, marks missing cached_tokens as unmeasured, and compares skills/compaction", async () => {
  const provider = new ScriptedProvider({
    id: "local_mock",
    handler: (req) => {
      if (req.role === "compaction") {
        return {
          text: "Summary: Capsa uses SQLite WAL single-writer queue.",
          toolCalls: [],
          usage: { inputTokens: 120, outputTokens: 25, reasoningTokens: 0, cachedTokens: 0, cachedTokensMeasured: false, retryTokens: 0, costUsd: 0 },
          finishReason: "stop",
          providerId: "local_mock",
          modelId: req.modelId,
          egressClass: "local",
        };
      }
      const prompt = req.messages.map((m) => m.content).join("\n");
      if (prompt.includes("computeInvoiceTotal")) {
        return {
          text: "Bug in computeInvoiceTotal: divide discountPct by 100 (subtotalCents * (discountPct / 100)).",
          toolCalls: [],
          usage: { inputTokens: 90, outputTokens: 30, reasoningTokens: 0, cachedTokens: 48, cachedTokensMeasured: true, retryTokens: 0, costUsd: 0 },
          finishReason: "stop",
          providerId: "local_mock",
          modelId: req.modelId,
          egressClass: "local",
        };
      }
      if (prompt.includes("api/routes.ts")) {
        return {
          text: "Checklist: 1) SQL injection via string concat -> use parameterized query; 2) IDOR / authorization check on :id.",
          toolCalls: [],
          usage: { inputTokens: 85, outputTokens: 28, reasoningTokens: 0, cachedTokens: 0, cachedTokensMeasured: false, retryTokens: 0, costUsd: 0 },
          finishReason: "stop",
          providerId: "local_mock",
          modelId: req.modelId,
          egressClass: "local",
        };
      }
      return {
        text: "Confirmed: SQLite WAL single-writer invariant is preserved.",
        toolCalls: [],
        usage: { inputTokens: 70, outputTokens: 18, reasoningTokens: 0, cachedTokens: 0, cachedTokensMeasured: false, retryTokens: 0, costUsd: 0 },
        finishReason: "stop",
        providerId: "local_mock",
        modelId: req.modelId,
        egressClass: "local",
      };
    },
  });

  const report = await runEvalSuite({ mode: "mock", modelId: "capsa-local-default", provider });
  assert.equal(report.total, 5);
  assert.equal(report.passed, 5);
  assert.equal(report.realModelQuality, "unmeasured", "mock mode must mark realModelQuality as unmeasured");

  const withCache = report.results.find((r) => r.id === "loop-thinking-on")!;
  assert.equal(withCache.cachedTokens, 48);
  assert.equal(withCache.sources.cachedTokens, "provider_usage");

  const withoutCache = report.results.find((r) => r.id === "pentest-reminder-on")!;
  assert.equal(withoutCache.cachedTokens, "unmeasured");
  assert.equal(withoutCache.sources.cachedTokens, "unmeasured");

  const comp = report.results.find((r) => r.id === "compaction-retention")!;
  assert.ok(comp.compactionBeforeTokens !== undefined && comp.compactionAfterTokens !== undefined);

  const md = formatEvalReportMarkdown(report);
  assert.match(md, /Real-model quality: unmeasured/);
  assert.match(md, /cache:provider_usage/);
  assert.match(md, /cache:unmeasured/);
});
