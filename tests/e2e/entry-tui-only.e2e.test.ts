import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const BIN = join(ROOT, "dist/capsa.js");

function runEntry(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "capsa-entry-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-entry-ws-"));
  try {
    const res = spawnSync(process.execPath, [BIN, ...args], {
      cwd: ws,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        HOME: home,
        CAPSA_HOME: join(home, ".config", "capsa"),
        NO_COLOR: "1",
        ...extraEnv,
      },
    });
    return { code: res.status, out: res.stdout ?? "", err: res.stderr ?? "", signal: res.signal };
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
}

test("published entry rejects --headless with a non-zero exit", () => {
  const res = runEntry(["--headless", "status"]);
  assert.notEqual(res.code, 0);
  assert.match(res.err, /仅支持 TUI 模式|TUI only/);
  assert.doesNotMatch(res.out, /"task"/);
});

test("published entry rejects --line with a non-zero exit", () => {
  const res = runEntry(["--line"]);
  assert.notEqual(res.code, 0);
  assert.match(res.err, /仅支持 TUI 模式|TUI only/);
});

test("legacy headless/line environment variables do not open a non-TUI entry", () => {
  const res = runEntry([], {
    CAPSA_HEADLESS: "1",
    CAPSA_HEADLESS_COMMAND: "status",
    CAPSA_LINE_MODE: "1",
  });
  assert.equal(res.code, 0, res.err);
  assert.doesNotMatch(res.out + res.err, /仅支持 TUI/);
});

test("plain entry starts the TUI and exits cleanly without a TTY", () => {
  const res = runEntry(["-w", "."]);
  assert.equal(res.code, 0, res.err);
  assert.doesNotMatch(res.out + res.err, /仅支持 TUI/);
});
