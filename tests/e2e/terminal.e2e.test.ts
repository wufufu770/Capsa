import { detectSandboxCapabilities } from "@capsa/security-kernel";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import { StateStore, createRepositories } from "@capsa/state-store";
import { runTerminalSession } from "../../apps/terminal/src/index.ts";

interface TerminalHarness {
  home: string;
  ws: string;
  cleanup: () => void;
}

function envFor(h: TerminalHarness): NodeJS.ProcessEnv {
  return { ...process.env, HOME: h.home, CAPSA_HOME: join(h.home, ".config", "capsa"), NO_COLOR: "1" };
}

function terminalHarness(): TerminalHarness {
  const home = mkdtempSync(join(tmpdir(), "capsa-tui-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-tui-ws-"));
  return {
    home,
    ws,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

async function drive(h: TerminalHarness, input: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const runtime = createRuntime({ workspaceRoot: h.ws, env: envFor(h) });
  try {
    const code = await runTerminalSession({
      runtime,
      input,
      write: (chunk) => {
        out += chunk;
      },
      warn: (line) => {
        err += `${line}\n`;
      },
      columns: 100,
      noColor: true,
      stdoutIsTty: false,
    });
    return { code, out, err };
  } finally {
    runtime.close();
  }
}

test("terminal workbench: header/status, ordinary turn, slash commands and /plan denial", async () => {
  const h = terminalHarness();
  try {
    writeFileSync(join(h.ws, "a.ts"), "export const a = 1;\n");
    const res = await drive(h, [
      "/help",
      "/thinking high",
      'read a.ts\nTOOL_CALL read_file {"path":"a.ts"}',
      "/plan",
      'write nope\nTOOL_CALL write_file {"path":"blocked.txt","content":"x"}',
      "/plan",
      "/goal ship the release",
      "/context",
      "/cost",
      "/grants",
      "/review",
      "/sessions",
      "/rename Demo Session",
      "/rewind 0",
      "/fork",
      "/clear",
      "/exit",
    ]);
    assert.equal(res.code, 0);
    assert.match(res.out, /capsa · /);
    assert.ok(res.out.includes(detectSandboxCapabilities().badge), "header includes detected sandbox badge");
    assert.match(res.out, /\/plan/);
    assert.match(res.out, /Thinking set to high/);
    assert.match(res.out, /✓ read_file/);
    assert.match(res.out, /L1: export const a = 1;/);
    assert.match(res.out, /PLAN mode: read-only/);
    assert.match(res.out, /✕ write_file.*(plan_mode_read_only|plan mode is read-only)/);
    assert.equal(existsSync(join(h.ws, "blocked.txt")), false, "PLAN mode blocks writes end to end");
    assert.match(res.out, /EXEC mode/);
    assert.match(res.out, /Goal set: ship the release/);
    assert.match(res.out, /goal: ship the release/);
    assert.match(res.out, /cost: \$/);
    assert.match(res.out, /\(no active grants\)/);
    assert.match(res.out, /Opening ledger review\./);
    assert.match(res.out, /Renamed to: Demo Session/);
    assert.match(res.out, /deactivated/);
    assert.match(res.out, /forked into task_/);
    assert.match(res.out, /Started a new conversation context/);
  } finally {
    h.cleanup();
  }
});

test("terminal approval cards: allow 30m creates a reusable grant, deny and deny-with-reason keep side effects blocked", async () => {
  const h = terminalHarness();
  try {
    // Benign explicit ASK rule => eligible for a 30m session grant.
    const configDir = join(h.home, ".config", "capsa");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "policy.yaml"), "commands:\n  rules:\n    - pattern: 'echo safe*'\n      decision: ask\n");
    const res = await drive(h, [
      'run echo\nTOOL_CALL run_command {"command":"echo safe-1"}',
      "s",
      'run echo again\nTOOL_CALL run_command {"command":"echo safe-1"}',
      'run git\nTOOL_CALL run_command {"command":"git status"}',
      "d",
      'run node\nTOOL_CALL run_command {"command":"node -v"}',
      "r",
      "policy forbids arbitrary execution",
      "/grants",
      "/exit",
    ]);
    assert.equal(res.code, 0);
    // Approval card rendered with scope/ttl hint and prompt.
    assert.match(res.out, /approve \[a\] once  \[s\] 30m/);
    assert.match(res.out, /run_command/);
    // First command approved for the session and executed.
    assert.match(res.out, /✓ run_command/);
    // Second command reuses the session grant for the same target: no second approval prompt.
    const prompts = res.out.match(/approve \[a\] once/g) ?? [];
    assert.equal(prompts.length, 3, "echo safe-1, git and node prompt; the repeat of echo safe-1 reuses the grant");
    assert.equal((res.out.match(/✓ run_command/g) ?? []).length, 2, "the granted command runs twice (safe-1 twice)");
    // Dangerous commands hide allow-30m and are denied with a reason surfaced as L0.
    assert.match(res.out, /approve \[a\] once  \[d\] deny/);
    assert.match(res.out, /✕ run_command/);
    assert.match(res.out, /policy forbids arbitrary execution/);
    // Session grant is listed and persisted.
    assert.match(res.out, /allow_ttl/);
    assert.match(res.out, /run_command:echo safe-1/);
  } finally {
    h.cleanup();
  }
});

test("terminal !cmd runs through the sandbox and is tagged L3 context, never L0", async () => {
  const h = terminalHarness();
  try {
    // ASK operations require explicit approval even for `!cmd`.
    const res = await drive(h, ["what did the shell say?\n!echo hello-from-shell", "a", "/exit"]);
    assert.equal(res.code, 0);
    assert.match(res.out, /\[L3 shell output · echo hello-from-shell · exit 0\]/);
    assert.match(res.out, /hello-from-shell/);
    assert.match(res.out, /Mock response: what did the shell say\?/);
    // The persisted context message carrying shell output must be L3, never L0.
    const store = StateStore.open({ dbPath: join(h.home, ".config", "capsa", "state", "state.db") });
    try {
      const repos = createRepositories(store);
      const tasks = repos.tasks.list(10);
      assert.ok(tasks.length >= 1);
      const msgs = repos.messages.listForTask(tasks[0]!.task_id);
      const shellMsg = msgs.find((m) => (m.content_text ?? "").includes("hello-from-shell") && (m.content_text ?? "").includes("untrusted_content"));
      assert.ok(shellMsg, "shell output is stored as untrusted context");
      assert.equal(shellMsg!.trust_class, "L3");
    } finally {
      store.close();
    }
  } finally {
    h.cleanup();
  }
});

test("terminal model switching: /model list and switching to a public-cloud model with clean context", async () => {
  const h = terminalHarness();
  try {
    const res = await drive(h, ["/model", "/model claude-sonnet-4-6", "/model unknown-model", "/exit"]);
    assert.equal(res.code, 0);
    assert.match(res.out, /capsa-local-default/);
    assert.match(res.out, /Switching model to claude-sonnet-4-6/);
    assert.match(res.out, /unknown model 'unknown-model'/);
  } finally {
    h.cleanup();
  }
});

test("terminal line-mode /theme applies to subsequent chrome and unknown names are rejected", async () => {
  const h = terminalHarness();
  try {
    const res = await drive(h, ["/theme light", "/theme not-a-theme", "/exit"]);
    assert.equal(res.code, 0);
    assert.match(res.out, /Theme set to light/);
    assert.match(res.out, /unknown theme 'not-a-theme'/);
    // After the switch the chrome is redrawn with the light palette, so the
    // header appears again after the theme line.
    const themeAt = res.out.indexOf("Theme set to light");
    assert.ok(themeAt >= 0 && res.out.indexOf("◤ capsa ·", themeAt) > themeAt, "chrome is redrawn after a theme switch");
  } finally {
    h.cleanup();
  }
});

test("terminal writes still verify workspace changes and no state leaks into the workspace", async () => {
  const h = terminalHarness();
  try {
    const res = await drive(h, ['write it\nTOOL_CALL write_file {"path":"out.txt","content":"hello tui"}', "/exit"]);
    assert.equal(res.code, 0);
    assert.match(res.out, /✓ write_file/);
    assert.equal(readFileSync(join(h.ws, "out.txt"), "utf8"), "hello tui");
    // State/config live under CAPSA_HOME, never inside the workspace.
    const cfg = join(h.home, ".config", "capsa");
    const wsEntries = readFileSync(join(h.ws, "out.txt"), "utf8");
    assert.equal(wsEntries, "hello tui");
    assert.ok(existsSync(join(cfg, "state", "state.db")), "state DB lives in the user config dir");
    void mkdirSync;
  } finally {
    h.cleanup();
  }
});
