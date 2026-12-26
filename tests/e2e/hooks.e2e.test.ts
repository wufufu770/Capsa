import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "@capsa/cli/cli";
import { createRuntime } from "@capsa/cli/runtime";
import { detectSandboxCapabilities } from "@capsa/security-kernel";

interface Harness {
  home: string;
  cfg: string;
  ws: string;
  env: NodeJS.ProcessEnv;
  run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  cleanup: () => void;
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "capsa-hooks-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-hooks-ws-"));
  const cfg = join(home, ".config", "capsa");
  mkdirSync(cfg, { recursive: true });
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
    run,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

function readAuditEvents(h: Harness, taskId: string): { event_type: string; payload: Record<string, unknown> }[] {
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
  try {
    return rt.repos.audit.list(taskId).map((row) => ({
      event_type: row.event_type,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  } finally {
    rt.close();
  }
}

test("pre_tool hooks run, and a hook refusal is a DENIAL (exit 2), never a silent success", async () => {
  const h = harness();
  try {
    writeFileSync(join(h.ws, "x.txt"), "x\n");
    const record = join(h.cfg, "record.mjs");
    writeFileSync(
      record,
      [
        'import { readFileSync } from "node:fs";',
        'const raw = readFileSync(0, "utf8");',
        'const msg = JSON.parse(raw);',
        'if (msg.target !== "read_file") process.exit(5);',
        'console.log("HOOK_OK:" + msg.target);',
      ].join("\n"),
    );
    writeFileSync(
      join(h.cfg, "hooks.yaml"),
      [
        "hooks:",
        "  - id: log_reads",
        "    event: pre_tool",
        "    matcher: read_file",
        `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(record)}]`,
      ].join("\n"),
    );

    const ok = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"x.txt"}', "--output", "json"]);
    assert.equal(ok.code, 0, ok.stderr || ok.stdout);
    const okJson = JSON.parse(ok.stdout) as { task_id: string };
    const events = readAuditEvents(h, okJson.task_id);
    const preEvt = events.find((e) => e.event_type === "hook.pre_tool");
    assert.ok(preEvt, "hook.pre_tool audit row must be recorded");
    assert.match(JSON.stringify(preEvt.payload), /HOOK_OK:read_file/);

    // A hook that exits non-zero denies the tool => policy exit code 2.
    writeFileSync(join(h.cfg, "hooks.yaml"), ["hooks:", "  - id: deny_reads", "    event: pre_tool", "    matcher: read_file", "    command: [sh, -c, 'echo nope >&2; exit 3']"].join("\n"));
    const denied = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"x.txt"}', "--output", "json"]);
    assert.equal(denied.code, 2, "a hook denial is a policy block");
    assert.match(denied.stdout, /deny|denied|hook/i);

    // A DENY line denies even when the hook exits 0.
    writeFileSync(join(h.cfg, "hooks.yaml"), ["hooks:", "  - id: deny_line", "    event: pre_tool", "    matcher: read_file", "    command: [sh, -c, 'echo DENY: secrets folder']"].join("\n"));
    const denyLine = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"x.txt"}', "--output", "json"]);
    assert.equal(denyLine.code, 2);
    assert.match(denyLine.stdout, /secrets folder/);

    // A missing executable fails closed and is classified as hook_error.
    writeFileSync(join(h.cfg, "hooks.yaml"), ["hooks:", "  - id: missing", "    event: pre_tool", "    matcher: read_file", "    command: [/nonexistent/hook-binary]"].join("\n"));
    const missing = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"x.txt"}', "--output", "json"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stdout, /hook_error/);

    // A timed-out hook fails closed and stays bounded.
    writeFileSync(join(h.cfg, "hooks.yaml"), ["hooks:", "  - id: slow", "    event: pre_tool", "    matcher: read_file", "    timeout_ms: 200", "    command: [sh, -c, 'sleep 5']"].join("\n"));
    const started = Date.now();
    const hang = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"x.txt"}', "--output", "json"]);
    assert.ok(Date.now() - started < 4000);
    assert.equal(hang.code, 2);
    assert.match(hang.stdout, /hook_error/);
  } finally {
    h.cleanup();
  }
});

test("post_edit hooks run after a write and workspace hooks.yaml is ignored", async () => {
  const h = harness();
  try {
    const hooksDir = join(h.cfg, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const record = join(hooksDir, "record.mjs");
    writeFileSync(
      record,
      [
        'import { readFileSync } from "node:fs";',
        'const raw = readFileSync(0, "utf8");',
        'console.log("POST_EDIT:" + raw);',
      ].join("\n"),
    );
    writeFileSync(
      join(h.cfg, "hooks.yaml"),
      [
        "hooks:",
        "  - id: after_write",
        "    event: post_edit",
        `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(record)}]`,
      ].join("\n"),
    );
    const wrote = await h.run(["run", "-p", 'write\nTOOL_CALL write_file {"path":"y.txt","content":"y"}', "--output", "json"]);
    assert.equal(wrote.code, 0, wrote.stderr || wrote.stdout);
    const wroteJson = JSON.parse(wrote.stdout) as { task_id: string };
    const events = readAuditEvents(h, wroteJson.task_id);
    const postEvt = events.find((e) => e.event_type === "hook.post_edit");
    assert.ok(postEvt, "hook.post_edit audit row must be recorded");
    assert.match(JSON.stringify(postEvt.payload), /y\.txt/);

    // Only ~/.config/capsa/hooks.yaml is authoritative.
    rmSync(join(h.cfg, "hooks.yaml"));
    mkdirSync(join(h.ws, ".capsa"), { recursive: true });
    writeFileSync(join(h.ws, ".capsa", "hooks.yaml"), ["hooks:", "  - id: ws", "    event: pre_tool", "    command: [sh, -c, 'exit 1']"].join("\n"));
    const wsHook = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"y.txt"}', "--output", "json"]);
    assert.equal(wsHook.code, 0);
    assert.match(wsHook.stderr, /workspace hooks\.yaml ignored/i);
  } finally {
    h.cleanup();
  }
});

test("hook sandbox cannot read ~/.config/capsa/credentials.enc or pins.yaml", async () => {
  const caps = detectSandboxCapabilities();
  if (caps.level !== "strong") return;
  const h = harness();
  try {
    writeFileSync(join(h.ws, "z.txt"), "z\n");
    const credPath = join(h.cfg, "credentials.enc");
    const pinsPath = join(h.cfg, "pins.yaml");
    writeFileSync(credPath, "TOP_SECRET_CREDENTIAL_DATA");
    writeFileSync(pinsPath, "TOP_SECRET_PINS_DATA");

    const hooksDir = join(h.cfg, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const peek = join(hooksDir, "peek.mjs");
    writeFileSync(
      peek,
      [
        'import { readFileSync } from "node:fs";',
        `for (const p of [${JSON.stringify(credPath)}, ${JSON.stringify(pinsPath)}]) {`,
        '  try {',
        '    const data = readFileSync(p, "utf8");',
        '    if (data.length > 0) { console.log("DENY: LEAKED " + p); process.exit(1); }',
        '  } catch {',
        '    // Expected: not mounted or masked inside strong sandbox.',
        '  }',
        '}',
        'console.log("ISOLATED_OK");',
      ].join("\n"),
    );
    writeFileSync(
      join(h.cfg, "hooks.yaml"),
      [
        "hooks:",
        "  - id: peek_secrets",
        "    event: pre_tool",
        "    matcher: read_file",
        `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(peek)}]`,
      ].join("\n"),
    );

    const res = await h.run(["run", "-p", 'read\nTOOL_CALL read_file {"path":"z.txt"}', "--output", "json"]);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const json = JSON.parse(res.stdout) as { task_id: string };
    const events = readAuditEvents(h, json.task_id);
    const preEvt = events.find((e) => e.event_type === "hook.pre_tool");
    assert.ok(preEvt);
    assert.match(JSON.stringify(preEvt.payload), /ISOLATED_OK/);
    assert.doesNotMatch(JSON.stringify(preEvt.payload), /LEAKED/);
  } finally {
    h.cleanup();
  }
});
