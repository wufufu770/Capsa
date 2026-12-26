#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { runEvalSuite, formatEvalReportMarkdown } from "./runner.ts";

function parseArgs(argv) {
  const out = { mode: "mock", model: "capsa-local-default", baseUrl: "http://127.0.0.1:11434/v1", provider: undefined, outPath: undefined, timeoutMs: 60_000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode" && argv[i + 1]) out.mode = argv[++i];
    else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--provider" && argv[i + 1]) out.provider = argv[++i];
    else if (a === "--out" && argv[i + 1]) out.outPath = argv[++i];
    else if (a === "--timeout-ms" && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 60_000;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const report = await runEvalSuite({
  mode: args.mode === "live" ? "live" : "mock",
  modelId: args.model,
  ...(args.provider ? { providerId: args.provider } : {}),
  ...(args.mode === "live" ? { baseUrl: args.baseUrl } : {}),
  timeoutMs: args.timeoutMs,
});

const md = formatEvalReportMarkdown(report);
console.log(md);
if (args.outPath) {
  writeFileSync(args.outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
}
