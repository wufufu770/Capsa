#!/usr/bin/env node
// Minimal test runner: discovers *.test.ts files and runs them with `node --test` via tsx.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["tests", "packages", "apps"];

function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries.sort()) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const files = [...new Set(targets.flatMap((target) => walk(resolve(ROOT, target))))];
if (files.length === 0) {
  console.error(`No test files found under ${targets.join(", ")}`);
  process.exit(1);
}

const args = [
  "--import", "tsx",
  "--test",
  "--test-reporter", process.env.CAPSA_TEST_REPORTER ?? "spec",
  ...files,
];
const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
process.exit(res.status ?? 1);
