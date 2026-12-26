import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  const home = mkdtempSync(join(tmpdir(), "capsa-ux-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ux-ws-"));
  const configHome = join(home, ".config", "capsa");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: configHome, NO_COLOR: "1" };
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

const TOP_LEVEL_COMMANDS = [
  "run",
  "resume",
  "undo",
  "status",
  "sessions",
  "goal",
  "model",
  "thinking",
  "plan",
  "constraint",
  "grants",
  "breaker",
  "skill",
  "docs",
  "audit",
  "export",
  "connect",
  "tools",
  "commands",
  "doctor",
  "completion",
  "help",
  "version",
];

test("per-command help prints a focused block and exits 0 without executing", async () => {
  const h = harness();
  try {
    for (const args of [
      ["run", "--help"],
      ["run", "-h"],
      ["model", "--help"],
      ["connect", "--help"],
      ["help", "run"],
      ["help", "model"],
    ]) {
      const res = await h.run(args);
      assert.equal(res.code, 0, `${args.join(" ")} exits 0: ${res.stderr}`);
      assert.match(res.stdout, /^Usage: capsa /, `${args.join(" ")} prints a usage block`);
    }

    const runHelp = await h.run(["run", "--help"]);
    for (const flag of ["--output", "--plan", "--model", "--thinking", "--max-usd", "--on-ask", "--context", "--workspace", "--timeout"]) {
      assert.ok(runHelp.stdout.includes(flag), `run help documents ${flag}`);
    }
    const modelHelp = await h.run(["model", "--help"]);
    for (const flag of ["--provider", "--api", "--base-url", "--api-key-env", "--egress", "--context"]) {
      assert.ok(modelHelp.stdout.includes(flag), `model help documents ${flag}`);
    }
    const connectHelp = await h.run(["connect", "--help"]);
    assert.match(connectHelp.stdout, /mcp/);

    // `capsa help` with no argument still prints the full usage.
    const full = await h.run(["help"]);
    assert.equal(full.code, 0);
    assert.match(full.stdout, /capsa run -p/);

    // A --help after the `--` separator belongs to the command, not to the CLI.
    const runWithPromptHelp = await h.run(["run", "-p", "x", "--", "--help"]);
    assert.equal(runWithPromptHelp.code, 0, runWithPromptHelp.stderr);
  } finally {
    h.cleanup();
  }
});

test("unknown command suggests the closest known command and keeps exit code 1", async () => {
  const h = harness();
  try {
    const res = await h.run(["modle"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /unknown command: modle/);
    assert.match(res.stderr, /Did you mean 'model'\? Run 'capsa help' for usage\./);

    const far = await h.run(["zzzzzz"]);
    assert.equal(far.code, 1);
    assert.match(far.stderr, /unknown command: zzzzzz/);
    assert.doesNotMatch(far.stderr, /Did you mean/);
  } finally {
    h.cleanup();
  }
});

test("shell completion scripts cover commands and flags", async () => {
  const h = harness();
  try {
    const zsh = await h.run(["completion", "zsh"]);
    assert.equal(zsh.code, 0);
    assert.ok(zsh.stdout.includes("#compdef capsa"));
    assert.match(zsh.stdout, /_capsa\(\)/);
    assert.match(zsh.stdout, /_arguments/);
    for (const cmd of TOP_LEVEL_COMMANDS) {
      assert.ok(zsh.stdout.includes(cmd), `zsh script mentions '${cmd}'`);
    }
    for (const flag of ["--output", "--plan", "--model", "--thinking", "--max-usd", "--on-ask", "--context", "--workspace", "--timeout"]) {
      assert.ok(zsh.stdout.includes(flag), `zsh script completes ${flag}`);
    }

    const bash = await h.run(["completion", "bash"]);
    assert.equal(bash.code, 0);
    assert.match(bash.stdout, /_capsa\(\)/);
    assert.ok(bash.stdout.includes("complete -F _capsa capsa"));
    assert.ok(bash.stdout.includes("--thinking"));

    const fish = await h.run(["completion", "fish"]);
    assert.equal(fish.code, 0);
    assert.ok(fish.stdout.includes("complete -c capsa"));
    assert.ok(fish.stdout.includes("-l max-usd"));
    assert.ok(fish.stdout.includes("-n '__fish_seen_subcommand_from run'"));

    const bad = await h.run(["completion", "nope"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /completion requires a shell/);
    const missing = await h.run(["completion"]);
    assert.equal(missing.code, 1);
  } finally {
    h.cleanup();
  }
});

test("existing CLI behavior is intact: unknown flags fail, --version works", async () => {
  const h = harness();
  try {
    const bogus = await h.run(["run", "-p", "x", "--bogus"]);
    assert.equal(bogus.code, 1);
    assert.match(bogus.stderr, /unknown flag/);

    const version = await h.run(["--version"]);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /capsa 0\.1\.0/);
  } finally {
    h.cleanup();
  }
});

test("numeric flags are validated instead of silently ignored", async () => {
  const h = harness();
  try {
    for (const args of [
      ["run", "-p", "x", "--max-usd", "abc"],
      ["run", "-p", "x", "--timeout", "soon"],
      ["run", "-p", "x", "--max-turns", "1.5"],
      ["run", "-p", "x", "--max-usd", "-1"],
      ["run", "-p", "x", "--timeout", "0"],
      ["run", "-p", "x", "--thinking", "turbo"],
      ["sessions", "--limit", "abc"],
    ]) {
      const res = await h.run(args);
      assert.equal(res.code, 1, `${args.join(" ")} is rejected: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, /invalid|must be/, `${args.join(" ")} explains the problem: ${res.stderr}`);
    }
    // Well-formed values still work.
    const ok = await h.run(["run", "-p", "ok", "--output", "json", "--max-usd", "0.5", "--timeout", "60000", "--max-turns", "2"]);
    assert.equal(ok.code, 0, ok.stderr);
  } finally {
    h.cleanup();
  }
});
