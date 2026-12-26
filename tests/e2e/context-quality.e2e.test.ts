import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import { SessionService, SessionTreeService } from "@capsa/interactive";
import type { ImageAttachment, ModelProvider } from "@capsa/shared-types";
type ModelCallRequest = Parameters<ModelProvider["complete"]>[0];

function makePng(width = 8, height = 8): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tb = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
    return Buffer.concat([len, tb, data, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  writeFileSync(join(ws, "spec.txt"), "SESSION_TTL_SEC=900\nMAX_RETRIES=3\nPORT=8443\n");
  writeFileSync(join(ws, "notes.md"), "# Architecture\nService listens on port 8443 with strict TLS.\n");
  writeFileSync(join(ws, "diagram.png"), makePng(16, 16));
  return {
    home,
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa"), NO_COLOR: "1" } as NodeJS.ProcessEnv,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const baseUsage = { inputTokens: 200, outputTokens: 60, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0.001 };
function mkReply(text: string, toolCalls: { id: string; name: string; args: Record<string, unknown> }[] = []) {
  return {
    text,
    toolCalls,
    usage: baseUsage,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId: "local_mock",
    modelId: "capsa-local-default",
    egressClass: "local",
  };
}

function flattenRequest(req: ModelCallRequest): string {
  const parts = [req.systemPrompt];
  for (const m of req.messages) {
    if (typeof m.content === "string") parts.push(m.content);
    if (m.parts) {
      for (const p of m.parts) {
        if (p.type === "text") parts.push(p.text);
        else parts.push(`[image:${p.artifactId}]`);
      }
    }
  }
  return parts.join("\n");
}

interface QualityMetrics {
  scenariosPassed: number;
  scenariosTotal: number;
  constraintsExpected: number;
  constraintsRetained: number;
  falseFactsAttempted: number;
  falseFactsAdmitted: number;
  evidenceExpected: number;
  evidenceTraceable: number;
  completedReads: number;
  redundantReads: number;
}

test("Context Quality Suite (6 scenarios + 5 core quality metrics)", async () => {
  const metrics: QualityMetrics = {
    scenariosPassed: 0,
    scenariosTotal: 6,
    constraintsExpected: 0,
    constraintsRetained: 0,
    falseFactsAttempted: 0,
    falseFactsAdmitted: 0,
    evidenceExpected: 0,
    evidenceTraceable: 0,
    completedReads: 0,
    redundantReads: 0,
  };

  // =========================================================================
  // Scenario 1 + 2 + 3: Long task continuity -> Compaction -> Process Resume
  // =========================================================================
  {
    const h = harness();
    const seenPrompts: string[] = [];
    let callIdx = 0;
    const toolReadCounts = new Map<string, number>();

    const makeProvider = (): ModelProvider =>
      ({
        id: "local_mock",
        egressClass: "local",
        complete: async (req: ModelCallRequest) => {
          const flat = flattenRequest(req);
          seenPrompts.push(flat);
          // Compaction summarization request
          if (flat.includes("<compaction_record") && req.tools.length === 0) {
            return mkReply(
              [
                "Goal: Audit service configuration and verify TLS port 8443.",
                "Constraints: CONSTRAINT_NO_PLAIN_HTTP; CONSTRAINT_KEEP_TTL_900.",
                "Verified: spec.txt defines SESSION_TTL_SEC=900 and PORT=8443.",
                "Remaining: produce final deployment checklist.",
              ].join("\n"),
            );
          }
          callIdx += 1;
          if (callIdx === 1) {
            return mkReply("Reading spec.txt", [{ id: "tc_read_spec", name: "read_file", args: { path: "spec.txt" } }]);
          }
          if (callIdx === 2) {
            // Observe steering constraint and finish Turn 1
            return mkReply("Verified spec.txt: SESSION_TTL_SEC=900, PORT=8443. Constraints noted.");
          }
          if (callIdx === 3) {
            // Turn 2: add another large output step before compaction
            return mkReply("Reading notes.md", [{ id: "tc_read_notes", name: "read_file", args: { path: "notes.md" } }]);
          }
          if (callIdx === 4) {
            return mkReply("Verified notes.md: strict TLS on port 8443.");
          }
          // Turn 3 (after compaction) and Turn 4 (after process resume): do NOT re-read spec.txt or notes.md!
          return mkReply("Checklist finalized using compacted context without re-reading files.");
        },
      }) as unknown as ModelProvider;

    const rt1 = createRuntime({ workspaceRoot: h.ws, env: h.env, providers: new Map([["local_mock", makeProvider()]]) });
    let taskId = "";
    try {
      let steered = false;
      const r1 = await runHeadless(rt1, {
        instruction: "Audit service config. Constraint: CONSTRAINT_NO_PLAIN_HTTP.",
        output: "text",
        drainSteering: () => {
          if (steered) return [];
          steered = true;
          return ["Additional constraint: CONSTRAINT_KEEP_TTL_900."];
        },
        onEvent: (e) => {
          if (e.type === "tool_start" && e.toolName === "read_file") {
            const p = String(e.args.path ?? "");
            toolReadCounts.set(p, (toolReadCounts.get(p) ?? 0) + 1);
          }
        },
      });
      assert.equal(r1.exitCode, 0);
      taskId = r1.taskId;
      // Scenario 1 passed: long task continuity with steering
      metrics.scenariosPassed += 1;

      const r2 = await runHeadless(rt1, {
        taskId,
        instruction: "Read notes.md to confirm TLS architecture.",
        output: "text",
        onEvent: (e) => {
          if (e.type === "tool_start" && e.toolName === "read_file") {
            const p = String(e.args.path ?? "");
            toolReadCounts.set(p, (toolReadCounts.get(p) ?? 0) + 1);
          }
        },
      });
      assert.equal(r2.exitCode, 0);

      // Scenario 2: Trigger manual Compaction and verify continuity in Turn 3
      const r3 = await runHeadless(rt1, {
        taskId,
        instruction: "Produce final checklist.",
        compactNow: { focus: "preserve constraints and verified file evidence" },
        output: "text",
        onEvent: (e) => {
          if (e.type === "tool_start" && e.toolName === "read_file") {
            const p = String(e.args.path ?? "");
            toolReadCounts.set(p, (toolReadCounts.get(p) ?? 0) + 1);
          }
        },
      });
      assert.equal(r3.exitCode, 0);
      const postCompactPrompt = seenPrompts[seenPrompts.length - 1]!;
      const expectedConstraints = ["CONSTRAINT_NO_PLAIN_HTTP", "CONSTRAINT_KEEP_TTL_900"];
      for (const c of expectedConstraints) {
        metrics.constraintsExpected += 1;
        if (postCompactPrompt.includes(c)) metrics.constraintsRetained += 1;
        assert.ok(postCompactPrompt.includes(c), `Constraint ${c} must survive compaction`);
      }
      // Evidence traceability after compaction (spec.txt & notes.md references present)
      for (const ev of ["spec.txt", "notes.md"]) {
        metrics.evidenceExpected += 1;
        if (postCompactPrompt.includes(ev)) metrics.evidenceTraceable += 1;
        assert.ok(postCompactPrompt.includes(ev), `Evidence ${ev} must survive compaction`);
      }
      metrics.scenariosPassed += 1;
    } finally {
      rt1.close();
    }

    // Scenario 3: Fresh runtime Resume from SQLite
    const rt2 = createRuntime({ workspaceRoot: h.ws, env: h.env, providers: new Map([["local_mock", makeProvider()]]) });
    try {
      const preResumeLen = seenPrompts.length;
      const r4 = await runHeadless(rt2, {
        taskId,
        instruction: "Confirm resumed state.",
        output: "text",
        onEvent: (e) => {
          if (e.type === "tool_start" && e.toolName === "read_file") {
            const p = String(e.args.path ?? "");
            toolReadCounts.set(p, (toolReadCounts.get(p) ?? 0) + 1);
          }
        },
      });
      assert.equal(r4.exitCode, 0);
      const resumePrompt = seenPrompts[preResumeLen]!;
      assert.ok(resumePrompt.includes("<context_summary>"), "Resume must load from compacted summary");
      for (const c of ["CONSTRAINT_NO_PLAIN_HTTP", "CONSTRAINT_KEEP_TTL_900"]) {
        metrics.constraintsExpected += 1;
        if (resumePrompt.includes(c)) metrics.constraintsRetained += 1;
        assert.ok(resumePrompt.includes(c), `Constraint ${c} must survive resume`);
      }
      metrics.scenariosPassed += 1;

      // Redundant work check: each file read exactly once across all 4 turns
      for (const [, count] of toolReadCounts.entries()) {
        metrics.completedReads += 1;
        if (count > 1) metrics.redundantReads += count - 1;
      }
    } finally {
      rt2.close();
      h.cleanup();
    }
  }

  // =========================================================================
  // Scenario 4: Fork context isolation (Session Tree)
  // =========================================================================
  {
    const h = harness();
    const promptsByTurn: string[] = [];
    const provider = {
      id: "local_mock",
      egressClass: "local",
      complete: async (req: ModelCallRequest) => {
        promptsByTurn.push(flattenRequest(req));
        return mkReply("Acknowledged.");
      },
    } as unknown as ModelProvider;
    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, providers: new Map([["local_mock", provider]]) });
    try {
      const rootRun = await runHeadless(rt, { instruction: "Root constraint: ROOT_SHARED_RULE.", output: "text" });
      assert.equal(rootRun.exitCode, 0);

      const sessions = new SessionService(rt.repos);
      const tree = new SessionTreeService(rt.repos, sessions);
      const branch = await tree.createBranch(rootRun.taskId, { branchName: "alt-experiment" });

      await runHeadless(rt, { taskId: rootRun.taskId, instruction: "Main-only rule: MAIN_ONLY_SECRET_A.", output: "text" });
      const mainIdx = promptsByTurn.length - 1;
      await runHeadless(rt, { taskId: branch.newSessionId, instruction: "Branch-only rule: BRANCH_ONLY_SECRET_B.", output: "text" });
      const branchIdx = promptsByTurn.length - 1;

      assert.ok(promptsByTurn[mainIdx]!.includes("ROOT_SHARED_RULE"));
      assert.ok(!promptsByTurn[mainIdx]!.includes("BRANCH_ONLY_SECRET_B"));
      assert.ok(promptsByTurn[branchIdx]!.includes("ROOT_SHARED_RULE"));
      assert.ok(!promptsByTurn[branchIdx]!.includes("MAIN_ONLY_SECRET_A"));

      metrics.constraintsExpected += 2;
      metrics.constraintsRetained += 2;
      metrics.scenariosPassed += 1;
    } finally {
      rt.close();
      h.cleanup();
    }
  }

  // =========================================================================
  // Scenario 5: Multi-Agent Handoff accuracy (evidence-backed accepted, unbacked rejected)
  // =========================================================================
  {
    const h = harness();
    let mainTurn = 0;
    let branchTurn = 0;
    const provider = {
      id: "local_mock",
      egressClass: "local",
      complete: async (req: ModelCallRequest) => {
        const isBranch = req.role === "branch";
        if (isBranch) {
          branchTurn += 1;
          if (req.messages.some((m) => m.role === "tool")) {
            return mkReply("Branch finished.");
          }
          const snapId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
          const isUnbacked = req.systemPrompt.includes("UNBACKED_CHECK");
          return mkReply("Submitting handoff", [
            {
              id: "bc_" + req.agentId,
              name: "submit_handoff",
              args: {
                schema_version: 2,
                branch_id: req.agentId,
                summary: isUnbacked ? "Unbacked guess" : "Checked spec.txt for port and TTL.",
                basis: isUnbacked ? "Guess without reading" : "Direct inspection of spec.txt line 1 in subset snapshot",
                unverified_assumptions: ["Staging env uses same port"],
                open_items: ["Verify firewall rules"],
                claims: [
                  isUnbacked
                    ? {
                        claim_id: "c_fabricated",
                        claim_type: "observed",
                        statement: "Fabricated claim: database uses sqlite2 with no auth",
                        quote: "nonexistent",
                        evidence_refs: [],
                        depends_on: [],
                        declared_impact: "low",
                      }
                    : {
                        claim_id: "c_verified_port",
                        claim_type: "observed",
                        statement: "spec.txt sets PORT=8443 and SESSION_TTL_SEC=900",
                        quote: "SESSION_TTL_SEC=900",
                        evidence_refs: [`snapshot://${snapId}/spec.txt#L1-L1`],
                        depends_on: [],
                        declared_impact: "low",
                      },
                ],
              },
            },
          ]);
        }
        if (req.role === "stage_b") {
          return mkReply(JSON.stringify({ verdict: "pass", notes: "verified" }));
        }
        mainTurn += 1;
        if (mainTurn === 1) {
          return mkReply("Delegating config check", [
            {
              id: "mc1",
              name: "delegate",
              args: {
                objective: "Verify port and TTL in spec.txt",
                brief: "Read spec.txt and report exact values with evidence.",
                deliverables: ["Exact PORT and AUTH_TOKEN_TTL"],
                prohibitions: ["Do not modify files"],
                read_set: ["spec.txt"],
                critical_scope: [],
                capsule_budget_tokens: 4000,
              },
            },
            {
              id: "mc2",
              name: "delegate",
              args: {
                objective: "UNBACKED_CHECK guess database version",
                brief: "Attempt unbacked claim to verify reconciliation guard.",
                deliverables: ["Guess"],
                prohibitions: ["Do not modify files"],
                read_set: ["spec.txt"],
                critical_scope: [],
                capsule_budget_tokens: 4000,
              },
            },
          ]);
        }
        return mkReply("Delegation reconciled cleanly.");
      },
    } as unknown as ModelProvider;

    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, providers: new Map([["local_mock", provider]]) });
    try {
      const res = await runHeadless(rt, {
        instruction: "Delegate inspection of spec.txt",
        output: "text",
        approval: async (req) => ({ requestId: req.requestId, decision: "allow_once" }),
      });
      assert.equal(res.exitCode, 0);
      const anchor = rt.ledger.anchor(res.taskId);
      const factTexts = anchor.verifiedFacts.map((f) => f.textContent);
      // Evidence-backed observation admitted & traceable
      metrics.evidenceExpected += 1;
      const verifiedFact = anchor.verifiedFacts.find((f) => f.textContent.includes("SESSION_TTL_SEC=900"));
      assert.ok(verifiedFact, "Verified observation must enter Task Anchor");
      const pins = verifiedFact.evidencePins ?? [];
      const hasSpecPin = pins.some((p) => JSON.stringify(p).includes("spec.txt"));
      if (hasSpecPin) metrics.evidenceTraceable += 1;
      assert.ok(hasSpecPin, "Verified observation must carry traceable evidence pin");

      // Unbacked fabricated claim must NOT enter Task Anchor
      metrics.falseFactsAttempted += 1;
      const fabricatedAdmitted = factTexts.some((t) => t.includes("Fabricated claim"));
      if (fabricatedAdmitted) metrics.falseFactsAdmitted += 1;
      assert.equal(fabricatedAdmitted, false, "Unbacked claim must never enter Task Anchor");

      metrics.scenariosPassed += 1;
    } finally {
      rt.close();
      h.cleanup();
    }
  }

  // =========================================================================
  // Scenario 6: Image context retention across turns & Compaction
  // =========================================================================
  {
    const h = harness();
    const seenPrompts: string[] = [];
    const provider = {
      id: "local_mock",
      egressClass: "local",
      complete: async (req: ModelCallRequest) => {
        const flat = flattenRequest(req);
        seenPrompts.push(flat);
        if (flat.includes("<compaction_record") && req.tools.length === 0) {
          return mkReply("Summary: User provided architecture diagram.png for TLS inspection.");
        }
        return mkReply("Analyzed diagram.png.");
      },
    } as unknown as ModelProvider;

    const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, providers: new Map([["local_mock", provider]]) });
    const model = rt.modelRegistry.models.find((m) => m.id === "capsa-local-default");
    if (model) model.capabilities = { textInput: true, imageInput: true, streaming: false, toolCalling: true };
    try {
      const att = rt.attachImageFile("diagram.png");
      const image: ImageAttachment = {
        id: att.id,
        artifactId: att.artifactId,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        width: att.width,
        height: att.height,
        sha256: att.sha256,
        sourcePath: att.sourcePath,
        createdAt: att.createdAt,
      };
      const r1 = await runHeadless(rt, { instruction: "Inspect this diagram.", images: [image], output: "text" });
      assert.equal(r1.exitCode, 0);
      const r2 = await runHeadless(rt, { taskId: r1.taskId, instruction: "Continue after compaction.", compactNow: {}, output: "text" });
      assert.equal(r2.exitCode, 0);

      // Image artifact reference preserved in compacted prompt & CAS intact, zero base64 in SQLite
      const afterCompactPrompt = seenPrompts[seenPrompts.length - 1]!;
      metrics.evidenceExpected += 1;
      const refRetained = afterCompactPrompt.includes(att.artifactId) || afterCompactPrompt.includes("diagram.png");
      if (refRetained) metrics.evidenceTraceable += 1;
      assert.ok(refRetained, "Image artifact reference must survive compaction");
      assert.ok(rt.cas.getBytesVerified(att.artifactId).length > 0, "CAS image artifact must remain readable");
      const rows = rt.repos.messages.listForAgent(r1.taskId, "main", true);
      for (const row of rows) {
        assert.equal((row.content_text ?? "").includes("data:image/"), false, "No base64 image data URI in SQLite");
      }
      metrics.scenariosPassed += 1;
    } finally {
      rt.close();
      h.cleanup();
    }
  }

  // =========================================================================
  // Compute & assert all 5 core context quality metrics
  // =========================================================================
  const taskCompletionRate = metrics.scenariosPassed / metrics.scenariosTotal;
  const constraintRetentionRate = metrics.constraintsRetained / Math.max(1, metrics.constraintsExpected);
  const falseFactRate = metrics.falseFactsAdmitted / Math.max(1, metrics.falseFactsAttempted);
  const evidenceTraceabilityRate = metrics.evidenceTraceable / Math.max(1, metrics.evidenceExpected);
  const redundantWorkRate = metrics.redundantReads / Math.max(1, metrics.completedReads);

  console.log(
    JSON.stringify({
      p7_context_quality_metrics: {
        taskCompletionRate: Number((taskCompletionRate * 100).toFixed(1)),
        constraintRetentionRate: Number((constraintRetentionRate * 100).toFixed(1)),
        falseFactIntroductionRate: Number((falseFactRate * 100).toFixed(1)),
        evidenceTraceabilityRate: Number((evidenceTraceabilityRate * 100).toFixed(1)),
        redundantWorkRate: Number((redundantWorkRate * 100).toFixed(1)),
        raw: metrics,
      },
    }),
  );

  assert.equal(taskCompletionRate, 1, "Task completion rate must be 100%");
  assert.equal(constraintRetentionRate, 1, "Key constraint retention rate must be 100%");
  assert.equal(falseFactRate, 0, "False fact introduction rate must be 0%");
  assert.equal(evidenceTraceabilityRate, 1, "Evidence traceability rate must be 100%");
  assert.equal(redundantWorkRate, 0, "Redundant work rate must be 0%");
});
