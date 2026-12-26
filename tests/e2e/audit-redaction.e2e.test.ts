import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { appendAudit, redactAuditPayload, verifyAuditRows } from "@capsa/fork-join";
import { SessionService, SessionTreeService } from "@capsa/interactive";
import { createRuntime, runHeadless } from "../../apps/cli/src/index.ts";
import type { ModelProvider, ModelResponse } from "@capsa/shared-types";

function makeMinimalPng(): Buffer {
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0]));
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "capsa-audit-"));
  const ws = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, ws, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Audit Trail Coverage & Secret/Base64 Redaction", () => {
  it("redacts API keys, Bearer tokens, passwords, and base64 image payloads in audit rows while preserving valid hash chain", async () => {
    const env = makeTempEnv();
    try {
      const rt = createRuntime({ workspaceRoot: env.ws, homeDir: env.home });
      try {
        const b64 = "A".repeat(128);
        const secretKey = "sk-ant-api03-SUPERSECRETKEYVALUE1234567890";
        const bearer = "Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig12345";
        const res = await runHeadless(rt, {
          instruction: `Use ${secretKey} and ${bearer} and data:image/png;base64,${b64}`,
          output: "json",
        });

        await appendAudit(rt.repos, {
          taskId: res.taskId,
          agentId: "main",
          eventType: "test.sensitive",
          payload: {
            api_key: "raw-api-key-value",
            password: "raw-password-123",
            image_base64: b64,
            nested: { note: `Authorization: ${bearer} and data:image/jpeg;base64,${b64}` },
          },
        });

        const rows = rt.repos.audit.list(res.taskId);
        const chain = verifyAuditRows(rows);
        assert.equal(chain.ok, true, `audit hash chain must verify cleanly: ${chain.reason ?? ""}`);

        const dumped = rows.map((r) => r.payload_json).join("\n");
        assert.equal(dumped.includes(secretKey), false, "Anthropic API key must never appear in audit logs");
        assert.equal(dumped.includes("payload12345"), false, "Bearer/JWT must never appear in audit logs");
        assert.equal(dumped.includes("raw-api-key-value"), false, "api_key field must be redacted");
        assert.equal(dumped.includes("raw-password-123"), false, "password field must be redacted");
        assert.equal(dumped.includes(b64), false, "raw base64 image must never appear in audit logs");
        assert.ok(dumped.includes("[REDACTED:"), "redaction placeholders must be present");

        // Direct helper check
        const clean = redactAuditPayload({ token: "sk-proj-12345678901234567890123456", dataUri: `data:image/webp;base64,${b64}` }) as Record<string, string>;
        assert.equal(clean.token!.includes("1234567890"), false);
        assert.equal(clean.dataUri!.includes(b64), false);
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("audits all 9 key categories: user input, tool calls, approvals, image attachments, provider requests, compaction, and session tree mutations", async () => {
    const env = makeTempEnv();
    try {
      writeFileSync(join(env.ws, "sample.png"), makeMinimalPng());
      writeFileSync(join(env.ws, "hello.txt"), "hello world\n");

      let turn = 0;
      const mockProvider: ModelProvider = {
        id: "local_mock",
        egressClass: "local",
        async complete(req): Promise<ModelResponse> {
          if (req.role === "compaction") {
            return {
              text: "Compacted summary keeping goal and sample.png reference.",
              toolCalls: [],
              usage: { inputTokens: 60, outputTokens: 20, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
              finishReason: "stop",
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local",
            };
          }
          turn++;
          if (turn === 1) {
            return {
              text: "running command",
              toolCalls: [{ id: "tc_1", name: "run_command", args: { command: "echo audited" } }],
              usage: { inputTokens: 50, outputTokens: 15, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
              finishReason: "tool_calls",
              providerId: "local_mock",
              modelId: req.modelId,
              egressClass: "local",
            };
          }
          return {
            text: "all done",
            toolCalls: [],
            usage: { inputTokens: 70, outputTokens: 15, cachedTokens: 0, reasoningTokens: 0, retryTokens: 0, costUsd: 0 },
            finishReason: "stop",
            providerId: "local_mock",
            modelId: req.modelId,
            egressClass: "local",
          };
        },
      };

      const rt = createRuntime({
        workspaceRoot: env.ws,
        homeDir: env.home,
        providers: new Map([["local_mock", mockProvider]]),
      });
      try {
        const entry = rt.modelRegistry.models.find((m) => m.provider === "local_mock");
        if (entry) entry.capabilities = { ...(entry.capabilities ?? {}), imageInput: true };
        const img = rt.attachImageFile("sample.png");

        // Turn 1: user input + image attachment + provider request + approval + tool call
        const res = await runHeadless(rt, {
          instruction: "Inspect sample.png and run echo",
          images: [img],
          modelId: entry?.id ?? "local-mock-main",
          approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" as const, reason: "approved in test" }),
          output: "json",
        });
        assert.equal(res.exitCode, 0);

        // Turn 2: manual compaction to verify compaction.committed audit
        const res2 = await runHeadless(rt, {
          taskId: res.taskId,
          instruction: "compact now",
          modelId: entry?.id ?? "local-mock-main",
          compactNow: { focus: "keep image ref" },
          output: "json",
        });
        assert.equal(res2.exitCode, 0);

        // Session Tree fork, archive, restore
        const sessions = new SessionService(rt.repos);
        const tree = new SessionTreeService(rt.repos, sessions);
        const branch = await tree.createBranch(res.taskId, { branchName: "audit-branch" });
        await tree.archiveBranch(branch.newSessionId, { confirm: true });
        await tree.restoreBranch(branch.newSessionId);

        const rootRows = rt.repos.audit.list(res.taskId);
        const rootTypes = new Set(rootRows.map((r) => r.event_type));
        assert.equal(verifyAuditRows(rootRows).ok, true, "root task audit chain valid");

        // Check categories 1, 2, 3, 4, 5, 6, 7, 8
        assert.ok(rootTypes.has("task.start"), "1. user input / task.start audited");
        assert.ok(rootTypes.has("task.end"), "6. task.end audited");
        assert.ok(rootTypes.has("tool.call"), "2. tool.call audited");
        assert.ok(rootTypes.has("approval.decision"), "3. approval.decision audited");
        assert.ok(rootTypes.has("image.attach"), "4. image.attach audited");
        assert.ok(rootTypes.has("provider.request"), "5. provider.request audited");
        assert.ok(rootTypes.has("compaction.committed"), "7. compaction.committed audited");
        assert.ok(rootTypes.has("session.fork"), "8. session.fork audited");

        // Verify image.attach payload has metadata and zero base64
        const imgRow = rootRows.find((r) => r.event_type === "image.attach")!;
        const imgPayload = JSON.parse(imgRow.payload_json) as Record<string, unknown>;
        assert.equal(imgPayload.artifactId, img.artifactId);
        assert.equal(imgPayload.sha256, img.sha256);
        assert.equal(imgPayload.mimeType, "image/png");
        assert.equal(imgPayload.sizeBytes, img.sizeBytes);
        assert.equal(imgRow.payload_json.includes("base64"), false);

        // Verify provider.request payload records imageCount and usage, zero apiKey/base64
        const provRow = rootRows.find((r) => r.event_type === "provider.request")!;
        const provPayload = JSON.parse(provRow.payload_json) as Record<string, unknown>;
        assert.equal(provPayload.imageCount, 1);
        assert.equal(provPayload.ok, true);
        assert.ok(provPayload.usage);
        assert.equal(provRow.payload_json.includes("apiKey"), false);

        // Verify branch archive/restore audit chain
        const branchRows = rt.repos.audit.list(branch.newSessionId);
        const branchTypes = new Set(branchRows.map((r) => r.event_type));
        assert.equal(verifyAuditRows(branchRows).ok, true, "branch session audit chain valid");
        assert.ok(branchTypes.has("session.archive"), "8. session.archive audited");
        assert.ok(branchTypes.has("session.restore"), "8. session.restore audited");
      } finally {
        rt.close();
      }
    } finally {
      env.cleanup();
    }
  });
});
