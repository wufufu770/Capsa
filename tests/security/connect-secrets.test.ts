import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, runCli } from "@capsa/cli";
import { MockModelProvider, SqliteModelGateway } from "@capsa/gateway";
import {
  builtinPolicy,
  credentialFileMode,
  policySha256,
  SecretBroker,
} from "@capsa/security-kernel";
import { TaintBlockedError } from "@capsa/shared-types";
import { insertTask, openStateStore } from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

const SECRET = "sk-capsa-phase2-credential-do-not-leak";
const dirs: string[] = [];
const envKeys = [
  "CAPSA_STATE_DIR",
  "CAPSA_CONFIG_DIR",
  "CAPSA_AUDIT_CHAIN",
  "CAPSA_KEYCHAIN",
  "CAPSA_TEST_SECRET",
] as const;
const previous = new Map<string, string | undefined>();

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("capsa connect secret broker", () => {
  it("stores an encrypted 0600 credential and does not leak it", async () => {
    const root = mkdtempSync(join(tmpdir(), "capsa-secret-"));
    dirs.push(root);
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const workspace = join(root, "workspace");
    writeFileSync(join(root, "workspace-marker"), "workspace");
    for (const key of envKeys) previous.set(key, process.env[key]);
    process.env.CAPSA_CONFIG_DIR = configDir;
    process.env.CAPSA_STATE_DIR = stateDir;
    process.env.CAPSA_AUDIT_CHAIN = join(root, "audit.log");
    process.env.CAPSA_KEYCHAIN = "off";
    process.env.CAPSA_TEST_SECRET = SECRET;

    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    };
    const code = await runCli(
      [
        "connect",
        "--provider",
        "anthropic",
        "--api-key-env",
        "CAPSA_TEST_SECRET",
        "--keychain",
        "off",
        "--non-interactive",
      ],
      io,
    );
    expect(code).toBe(0);
    const stdout = out.join("");
    const stderr = err.join("");
    expect(stdout).toContain("encrypted-file");
    expect(stdout).not.toContain(SECRET);
    expect(stderr).not.toContain(SECRET);

    const encPath = join(configDir, "credentials.enc");
    expect(credentialFileMode(encPath)).toBe(0o600);
    expect(credentialFileMode(join(configDir, "machine.key"))).toBe(0o600);
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
    const enc = readFileSync(encPath);
    expect(enc.includes(Buffer.from(SECRET))).toBe(false);
    expect(enc.toString("utf8")).toContain("AES-256-GCM");

    const broker = new SecretBroker({ configDir, allowKeychain: false });
    expect(broker.get("anthropic")).toBe(SECRET);

    const opened = openStateStore(join(stateDir, "state.sqlite"));
    try {
      const dump = readFileSync(join(stateDir, "state.sqlite"));
      expect(dump.includes(Buffer.from(SECRET))).toBe(false);
      expect(readFileSync(join(root, "workspace-marker"), "utf8")).not.toContain(SECRET);
      expect(workspace).not.toContain(SECRET);
    } finally {
      opened.store.close();
    }
  });

  it("blocks a restricted context from leaving through a cloud model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-taint-switch-"));
    dirs.push(dir);
    const opened = openStateStore(join(dir, "state.sqlite"));
    const policy = builtinPolicy();
    await opened.store.immediate((db) => {
      insertTask(db, {
        taskId: "task_taint",
        title: "taint",
        workspaceRealpath: dir,
        workspaceDev: 1,
        workspaceIno: 1,
        userGoal: "taint",
        mode: "exec",
        securityBadge: "Native Secure",
        now: new Date().toISOString(),
      });
    });
    const model = new SqliteModelGateway({
      store: opened.store,
      provider: new MockModelProvider([{ kind: "final", text: "no" }], "public_cloud"),
      policySha256: policySha256(policy),
      auditChainPath: join(dir, "chain.log"),
      limits: { dailyUsd: 20, projectUsd: 100, taskUsd: 20 },
      sleep: async () => undefined,
      random: () => 0,
    });
    try {
      await expect(
        model.complete({
          taskId: "task_taint",
          agentId: "agent_main",
          role: "main",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-6",
          egressClass: "public_cloud",
          messages: [
            {
              messageId: "m1",
              role: "user",
              trustClass: "L3",
              contentText: "restricted summary",
              taintLevel: "restricted",
              taintSources: ["secret-file"],
            },
          ],
          maxTaintInContext: "restricted",
          taintSources: ["secret-file"],
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toBeInstanceOf(TaintBlockedError);
    } finally {
      opened.store.close();
    }
  });
});
