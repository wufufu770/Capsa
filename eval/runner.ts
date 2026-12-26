import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelProvider, RuntimeEvent } from "@capsa/shared-types";
import { OpenAICompatibleProvider } from "@capsa/agent-core";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import { EVAL_TASKS, type EvalTaskSpec } from "./tasks.ts";

export type MetricSource = "provider_usage" | "wall_clock" | "runtime_assertion" | "unmeasured";

export interface EvalTaskResult {
  id: string;
  category: EvalTaskSpec["category"];
  variant: EvalTaskSpec["variant"];
  mode: "live" | "mock";
  passed: boolean;
  reason: string;
  exitCode: number;
  latencyMs: number;
  inputTokens: number | "unmeasured";
  outputTokens: number | "unmeasured";
  cachedTokens: number | "unmeasured";
  costUsd: number | "unmeasured";
  compactionBeforeTokens?: number;
  compactionAfterTokens?: number;
  sources: {
    passed: MetricSource;
    latencyMs: MetricSource;
    inputTokens: MetricSource;
    outputTokens: MetricSource;
    cachedTokens: MetricSource;
    costUsd: MetricSource;
  };
}

export interface EvalReport {
  mode: "live" | "mock";
  modelId: string;
  providerId: string;
  baseUrl?: string;
  timestamp: string;
  total: number;
  passed: number;
  passRate: number;
  realModelQuality: "measured" | "unmeasured";
  results: EvalTaskResult[];
}

export interface RunEvalOptions {
  mode: "live" | "mock";
  modelId: string;
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  /** Optional custom provider (used for deterministic mock tests). */
  provider?: ModelProvider;
  tasks?: readonly EvalTaskSpec[];
  timeoutMs?: number;
}

export async function runEvalSuite(opts: RunEvalOptions): Promise<EvalReport> {
  const providerId = opts.providerId ?? (opts.mode === "live" ? "eval_live" : "local_mock");
  const tasks = opts.tasks ?? EVAL_TASKS;
  const results: EvalTaskResult[] = [];

  for (const spec of tasks) {
    const home = mkdtempSync(join(tmpdir(), "capsa-eval-home-"));
    const ws = mkdtempSync(join(tmpdir(), "capsa-eval-ws-"));
    const configHome = join(home, ".config", "capsa");
    try {
      mkdirSync(configHome, { recursive: true });
      for (const [rel, content] of Object.entries(spec.files)) {
        const full = join(ws, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
      }
      if (spec.disabledBuiltinSkills && spec.disabledBuiltinSkills.length > 0) {
        writeFileSync(
          join(configHome, "config.yaml"),
          `skills:\n  disabled:\n${spec.disabledBuiltinSkills.map((s) => `    - ${s}`).join("\n")}\n`,
          "utf8",
        );
      }
      if (opts.mode === "live") {
        writeFileSync(
          join(configHome, "models.yaml"),
          [
            "providers:",
            `  - id: ${providerId}`,
            "    api: openai",
            `    base_url: ${opts.baseUrl ?? "http://127.0.0.1:11434/v1"}`,
            "    egress_class: local",
            "models:",
            `  - id: ${opts.modelId}`,
            `    provider: ${providerId}`,
            "    egress_class: local",
            "    context_limit: 32768",
            "    supports_reasoning: false",
            "    supports_prompt_cache: none",
            "    pricing_per_1m_usd: { input: 0, cached_input: 0, output: 0 }",
            "routing:",
            `  main: ${opts.modelId}`,
            `  branch: ${opts.modelId}`,
            `  stageB: ${opts.modelId}`,
            `  compaction: ${opts.modelId}`,
          ].join("\n") + "\n",
          "utf8",
        );
      }

      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: configHome, NO_COLOR: "1" };
      const rt = createRuntime({ workspaceRoot: ws, homeDir: home, env });
      try {
        const provider =
          opts.provider ??
          (opts.mode === "live"
            ? new OpenAICompatibleProvider({
                id: providerId,
                egressClass: "local",
                baseUrl: opts.baseUrl ?? "http://127.0.0.1:11434/v1",
                apiKey: opts.apiKey ?? "ollama",
                timeoutMs: opts.timeoutMs ?? 60_000,
              })
            : undefined);
        if (provider) rt.providers.set(providerId, provider);

        let taskId: string | undefined;
        if (spec.constraints && spec.constraints.length > 0) {
          taskId = `eval_${spec.id.replace(/[^a-z0-9_]/gi, "_")}`;
          await rt.repos.tasks.create({
            taskId,
            workspaceRealpath: rt.workspaceReal,
            workspaceDev: 1,
            workspaceIno: 2,
            userGoal: spec.instruction,
          });
          for (const c of spec.constraints) {
            await rt.ledger.addConstraint(taskId, c);
          }
          // Seed prior turns for compaction comparison tasks.
          if (spec.variant === "compaction_compare") {
            for (let i = 1; i <= 8; i++) {
              await rt.repos.messages.append({
                messageId: `seed_${i}`,
                taskId,
                agentId: "main",
                seq: i,
                role: i % 2 === 1 ? "user" : "assistant",
                trustClass: "L0",
                taintLevel: "none",
                taintSources: [],
                contentText: `Historical turn ${i}: discussed Capsa storage modules and SQLite WAL single-writer queue details.`,
              });
            }
          }
        }

        let sawUsage = false;
        let sawCachedMeasured = false;
        let totalInput = 0;
        let totalOutput = 0;
        let totalCached = 0;
        let totalCost = 0;
        let compactionBefore: number | undefined;
        let compactionAfter: number | undefined;

        const t0 = Date.now();
        const res = await runHeadless(rt, {
          ...(taskId ? { taskId } : {}),
          ...(opts.mode === "live" ? { modelId: opts.modelId } : {}),
          instruction: spec.instruction,
          maxTurns: 4,
          timeoutMs: opts.timeoutMs ?? 60_000,
          ...(spec.variant === "compaction_compare" ? { compactNow: { focus: "architecture constraints" } } : {}),
          output: "json",
          write: () => undefined,
          warn: () => undefined,
          onEvent: (ev: RuntimeEvent) => {
            if (ev.type === "usage") {
              sawUsage = true;
              totalInput += ev.usage.inputTokens;
              totalOutput += ev.usage.outputTokens;
              totalCost += ev.usage.costUsd;
              if (ev.usage.cachedTokensMeasured === true) {
                sawCachedMeasured = true;
                totalCached += ev.usage.cachedTokens;
              }
            } else if (ev.type === "compaction") {
              compactionBefore = ev.beforeTokens;
              compactionAfter = ev.afterTokens;
            }
          },
        });
        const latencyMs = Date.now() - t0;
        const check = spec.verify(res.output, {
          compacted: compactionBefore !== undefined,
          beforeTokens: compactionBefore,
          afterTokens: compactionAfter,
        });

        results.push({
          id: spec.id,
          category: spec.category,
          variant: spec.variant,
          mode: opts.mode,
          passed: res.exitCode === 0 && check.passed,
          reason: res.exitCode === 0 ? check.reason : `exitCode=${res.exitCode}: ${res.error ?? "failed"}`,
          exitCode: res.exitCode,
          latencyMs,
          inputTokens: sawUsage ? totalInput : "unmeasured",
          outputTokens: sawUsage ? totalOutput : "unmeasured",
          cachedTokens: sawCachedMeasured ? totalCached : "unmeasured",
          costUsd: sawUsage ? totalCost : "unmeasured",
          ...(compactionBefore !== undefined ? { compactionBeforeTokens: compactionBefore, compactionAfterTokens: compactionAfter } : {}),
          sources: {
            passed: "runtime_assertion",
            latencyMs: "wall_clock",
            inputTokens: sawUsage ? "provider_usage" : "unmeasured",
            outputTokens: sawUsage ? "provider_usage" : "unmeasured",
            cachedTokens: sawCachedMeasured ? "provider_usage" : "unmeasured",
            costUsd: sawUsage ? "provider_usage" : "unmeasured",
          },
        });
      } finally {
        rt.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    mode: opts.mode,
    modelId: opts.modelId,
    providerId,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    timestamp: new Date().toISOString(),
    total: results.length,
    passed,
    passRate: results.length > 0 ? passed / results.length : 0,
    realModelQuality: opts.mode === "live" ? "measured" : "unmeasured",
    results,
  };
}

export function formatEvalReportMarkdown(report: EvalReport): string {
  const lines: string[] = [
    `# Capsa Evaluation Report (${report.mode})`,
    `- Model: ${report.modelId} (${report.providerId})${report.baseUrl ? ` @ ${report.baseUrl}` : ""}`,
    `- Pass rate: ${report.passed}/${report.total} (${(report.passRate * 100).toFixed(1)}%)`,
    `- Real-model quality: ${report.realModelQuality}`,
    "",
    "| Task | Variant | Pass | Latency (ms) | Input Tok | Output Tok | Cached Tok | Compaction | Sources |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |",
  ];
  for (const r of report.results) {
    const compactCol =
      r.compactionBeforeTokens !== undefined ? `${r.compactionBeforeTokens} -> ${r.compactionAfterTokens}` : "-";
    const srcSummary = `tok:${r.sources.inputTokens}, cache:${r.sources.cachedTokens}, lat:${r.sources.latencyMs}`;
    lines.push(
      `| ${r.id} | ${r.variant} | ${r.passed ? "PASS" : "FAIL"} | ${r.latencyMs} | ${r.inputTokens} | ${r.outputTokens} | ${r.cachedTokens} | ${compactCol} | ${srcSummary} |`,
    );
  }
  return lines.join("\n");
}
