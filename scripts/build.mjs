#!/usr/bin/env node
// Bundles the single Capsa entry into dist/capsa.js with esbuild (single-file, node22 target).
// The published entry is TUI-only (`--headless` / `--line` are rejected by bin.ts).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { generateBuiltinSkills } from "./gen-builtin-skills.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const generated = generateBuiltinSkills();
console.log(`validated ${generated.length} builtin skills: ${generated.map((s) => `${s.name}@${s.version}`).join(", ")}`);

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Bundle workspace TS sources (Node strip-only mode rejects parameter properties)
  // and the pure-JS yaml package; CJS interop needs a require() shim in ESM output.
  packages: "bundle",
  banner: { js: 'import { createRequire as __capsaCreateRequire } from "node:module"; const require = __capsaCreateRequire(import.meta.url);' },
  logLevel: "info",
};

const app = await build({
  ...common,
  entryPoints: [resolve(ROOT, "apps/terminal/src/bin.ts")],
  outfile: resolve(ROOT, "dist/capsa.js"),
});

if (!app.errors.length) {
  // Ship migrations and builtin-skills next to the bundle so `dist/` is self-contained.
  const distMigrations = resolve(ROOT, "dist/migrations");
  mkdirSync(distMigrations, { recursive: true });
  cpSync(resolve(ROOT, "packages/state-store/migrations"), distMigrations, { recursive: true });

  const distBuiltinSkills = resolve(ROOT, "dist/builtin-skills");
  mkdirSync(distBuiltinSkills, { recursive: true });
  cpSync(resolve(ROOT, "builtin-skills"), distBuiltinSkills, { recursive: true });

  console.log("built dist/capsa.js (+ dist/migrations, dist/builtin-skills)");
}
