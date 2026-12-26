import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type CliRuntime } from "@capsa/cli/runtime";
import { runCli } from "@capsa/cli/cli";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

interface Harness {
  home: string;
  cfg: string;
  ws: string;
  env: NodeJS.ProcessEnv;
  runtime: () => CliRuntime;
  run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  cleanup: () => void;
}

function harness(policyYaml?: string): Harness {
  const home = mkdtempSync(join(tmpdir(), "capsa-scope-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-scope-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
  if (policyYaml) writeFileSync(join(cfg, "policy.yaml"), policyYaml, "utf8");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAPSA_HOME: cfg, NO_COLOR: "1" };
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
    cfg,
    ws,
    env,
    runtime: () => createRuntime({ workspaceRoot: ws, env }),
    run,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

test("scope: CLI list/add/rm persists on the task and rejects invalid targets", async () => {
  const h = harness();
  try {
    const run = await h.run(["run", "-p", "scope journey", "--output", "json"]);
    assert.equal(run.code, 0, run.stderr);
    const taskId = (JSON.parse(run.stdout) as { task_id: string }).task_id;

    const empty = await h.run(["scope", "list", "--task", taskId]);
    assert.equal(empty.code, 0, empty.stderr);
    assert.match(empty.stdout, /\(no authorized scope\)/);

    const add = await h.run(["scope", "add", "Example.COM", "--task", taskId]);
    assert.equal(add.code, 0, add.stderr);
    assert.match(add.stdout, /scope added: example\.com/);
    const cidr = await h.run(["scope", "add", "10.0.0.0/8", "--task", taskId]);
    assert.equal(cidr.code, 0, cidr.stderr);

    const list = await h.run(["scope", "list", "--task", taskId]);
    assert.deepEqual(list.stdout.trim().split("\n"), ["example.com", "10.0.0.0/8"]);

    const bad = await h.run(["scope", "add", "not a host", "--task", taskId]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /invalid scope target/);

    const rm = await h.run(["scope", "rm", "example.com", "--task", taskId]);
    assert.equal(rm.code, 0, rm.stderr);
    const missing = await h.run(["scope", "rm", "example.com", "--task", taskId]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /not in the authorized scope/);

    const rt = h.runtime();
    try {
      assert.deepEqual(rt.repos.tasks.getScope(taskId), ["10.0.0.0/8"]);
    } finally {
      rt.close();
    }
  } finally {
    h.cleanup();
  }
});

test("scope: TUI /scope add|rm|list updates the task scope", async () => {
  const h = harness();
  const rt = h.runtime();
  try {
    const session = new TuiSession({ runtime: rt, columns: 100, rows: 30, noColor: true, stdoutIsTty: false });
    session.render();
    const send = async (text: string): Promise<void> => {
      session.setInput(text);
      session.typeKey("\r");
      await session.waitForIdle();
    };
    await send("scope turn");
    const taskId = rt.repos.tasks.list(1)[0]!.task_id;

    await send("/scope");
    assert.match(session.render(), /Authorized scope: \(none\)/);
    await send("/scope add api.example.com");
    assert.match(session.render(), /Scope added: api\.example\.com/);
    assert.deepEqual(rt.repos.tasks.getScope(taskId), ["api.example.com"]);
    await send("/scope add bad target");
    assert.match(session.render(), /invalid scope target/);
    await send("/scope rm api.example.com");
    assert.deepEqual(rt.repos.tasks.getScope(taskId), []);
    await send("/scope rm api.example.com");
    assert.match(session.render(), /not in the authorized scope/);
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("scope: network authorization requires policy AND scope, and every decision is audited", async () => {
  const h = harness("network:\n  allowDomains: [example.com, '*.example.com']\n");
  const rt = h.runtime();
  try {
    const run = await h.run(["run", "-p", "network journey", "--output", "json"]);
    assert.equal(run.code, 0, run.stderr);
    const taskId = (JSON.parse(run.stdout) as { task_id: string }).task_id;

    // Policy allows example.com, but there is no scope yet: ask, not allow.
    const noScope = await rt.authorizeNetwork({ taskId, target: "https://example.com/login" });
    assert.equal(noScope.allowed, false);
    assert.equal(noScope.scope, "no_scope");
    assert.equal(noScope.decision, "ask");

    // Adding the target to scope turns it into an allow.
    await rt.repos.tasks.setScope(taskId, ["example.com"]);
    const inScope = await rt.authorizeNetwork({ taskId, target: "https://example.com/login" });
    assert.equal(inScope.allowed, true);
    assert.equal(inScope.scope, "in_scope");

    // Out of scope is refused even though policy would allow the target.
    const outOfScope = await rt.authorizeNetwork({ taskId, target: "https://api.example.com/x" });
    assert.equal(outOfScope.allowed, false);
    assert.equal(outOfScope.scope, "out_of_scope");
    assert.equal(outOfScope.decision, "ask");
    // ... unless the user explicitly confirms this one call.
    const confirmed = await rt.authorizeNetwork({ taskId, target: "https://api.example.com/x", userConfirmed: true });
    assert.equal(confirmed.allowed, true);

    // A target denied by policy stays denied even when it is in scope.
    await rt.repos.tasks.setScope(taskId, ["other.test"]);
    const policyDenied = await rt.authorizeNetwork({ taskId, target: "https://other.test/x" });
    assert.equal(policyDenied.allowed, false);
    assert.equal(policyDenied.decision, "deny");
    assert.match(policyDenied.reason, /deny/);

    // Every call above left an audit row with target, decision and policy digest.
    const rows = rt.repos.audit.list(taskId).filter((r) => r.event_type === "network.target");
    assert.equal(rows.length, 5);
    const payloads = rows.map((r) => JSON.parse(r.payload_json) as { host: string; decision: string; scope: string; allowed: boolean });
    assert.deepEqual(payloads.map((p) => p.host), ["example.com", "example.com", "api.example.com", "api.example.com", "other.test"]);
    assert.deepEqual(payloads.map((p) => p.allowed), [false, true, false, true, false]);
    assert.ok(rows.every((r) => r.policy_sha256 === rt.policyEngine.sha256 && r.policy_sha256 !== "0".repeat(64)));
  } finally {
    rt.close();
    h.cleanup();
  }
});
