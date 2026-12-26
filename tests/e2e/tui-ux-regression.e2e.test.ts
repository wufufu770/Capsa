import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createRuntime } from "@capsa/cli/runtime";
import { VisionUnsupportedError } from "@capsa/gateway";
import type { ModelProvider, ToolDefinition } from "@capsa/shared-types";
type ModelCallRequest = Parameters<ModelProvider["complete"]>[0];
import { TuiSession } from "../../apps/terminal/src/tui.ts";

function makePng(width = 4, height = 4): Buffer {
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

function harness(extraPolicy?: string) {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
  writeFileSync(join(ws, "sample.png"), makePng());
  writeFileSync(join(ws, "note.txt"), "hello workspace file\n");
  if (extraPolicy) {
    mkdirSync(join(ws, ".capsa"), { recursive: true });
    writeFileSync(join(ws, ".capsa", "policy.yaml"), extraPolicy);
  }
  return {
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: join(home, ".config", "capsa") } as NodeJS.ProcessEnv,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const usage = { inputTokens: 120, outputTokens: 30, reasoningTokens: 10, cachedTokens: 0, retryTokens: 0, costUsd: 0.01 };
function reply(text: string, toolCalls: { id: string; name: string; args: Record<string, unknown> }[] = []) {
  return {
    text,
    toolCalls,
    usage,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId: "local_mock",
    modelId: "capsa-local-default",
    egressClass: "local",
  };
}
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
function typeAndSend(session: TuiSession, text: string): void {
  session.engine.handleInput(text);
  if (session.suggestions.length > 0) session.engine.handleInput("\x1b");
  session.engine.handleInput("\r");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
async function waitUntil(pred: () => boolean, ms = 4000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeSession(
  h: ReturnType<typeof harness>,
  provider: ModelProvider,
  noColor: boolean,
  extraTools?: ToolDefinition[],
) {
  const runtime = createRuntime({
    workspaceRoot: h.ws,
    env: noColor ? { ...h.env, NO_COLOR: "1" } : h.env,
    providers: new Map([["local_mock", provider]]),
    ...(extraTools ? { extraTools } : {}),
  });
  // Enable vision on local_mock so image turns can run when desired.
  const model = runtime.modelRegistry.models.find((m) => m.id === "capsa-local-default");
  if (model) model.capabilities = { ...(model.capabilities ?? { textInput: true, imageInput: true, streaming: true, toolCalling: true }), imageInput: true };
  const session = new TuiSession({
    runtime,
    noColor,
    stdoutIsTty: false,
    columns: 128,
    rows: 36,
  });
  return { runtime, session };
}

for (const noColor of [false, true]) {
  const modeLabel = noColor ? "NO_COLOR=1" : "color";

  test(`unified input, bracketed paste (L3), image attach, file ref, idle Ctrl+C retention (${modeLabel})`, async () => {
    const h = harness();
    const seenRequests: ModelCallRequest[] = [];
    const provider = {
      id: "local_mock",
      egressClass: "local",
      complete: async (req: ModelCallRequest) => {
        seenRequests.push(req);
        return reply("Observed L0 + L3 inputs cleanly.");
      },
    } as unknown as ModelProvider;
    const { runtime, session } = makeSession(h, provider, noColor);
    try {
      // 1. Type partial L0 text in editor.
      session.engine.handleInput("Analyze ");
      // 2. Bracketed paste of untrusted L3 text must NOT overwrite editor text.
      await session.onIntent({ type: "paste", text: "secret log line 1\nsecret log line 2" });
      // 3. Bracketed paste of image path must attach L3 image and NOT overwrite editor text.
      await session.onIntent({ type: "paste", text: '"./sample.png"\n' });

      assert.equal(session.engine.inputText, "Analyze ");
      assert.equal(session.pendingPastes.length, 1);
      assert.equal(session.pendingImages.length, 1);

      const rawFrame = session.render();
      if (noColor) assert.equal(/\x1b\[/.test(rawFrame), false);
      else assert.equal(/\x1b\[/.test(rawFrame), true);
      const frameBeforeClear = stripAnsi(rawFrame);
      assert.match(frameBeforeClear, /\[images: 1 attached · L3 untrusted/);
      assert.match(frameBeforeClear, /\[pastes: 1 queued \(2 lines, L3 untrusted context\)/);

      // 4. Idle Ctrl+C clears only editor text, keeping BOTH pending L3 image & L3 paste.
      session.engine.handleInput("\x03");
      assert.equal(session.engine.inputText, "");
      assert.equal(session.pendingImages.length, 1);
      assert.equal(session.pendingPastes.length, 1);
      assert.match(stripAnsi(session.render()), /Input cleared .*1 pending L3 image.*1 pending L3 paste/);

      // 5. Inspect via /attachments (shows both L3 image and L3 paste clearly).
      typeAndSend(session, "/attachments");
      await waitUntil(() => stripAnsi(session.render()).includes("[L3 paste]"));
      const attFrame = stripAnsi(session.render());
      assert.match(attFrame, /\[L3 image\]/);
      assert.match(attFrame, /\[L3 paste\]/);

      // 6. Send combined L0 instruction + @note.txt file ref + queued L3 image + queued L3 paste.
      typeAndSend(session, "Inspect @note.txt carefully");
      await waitUntil(() => !session.busy && seenRequests.length >= 1);
      const sent = stripAnsi(session.render());
      assert.match(sent, /Observed L0 \+ L3 inputs cleanly\./);
      assert.match(sent, /\[L3 1 image: sample\.png · L3 1 paste\]/);
      assert.equal(session.pendingImages.length, 0);
      assert.equal(session.pendingPastes.length, 0);
    } finally {
      session.destroy();
      runtime.close();
      h.cleanup();
    }
  });

  test(`Agent Monitor, 8 streaming/error/compaction events, approval, abort sync, command palette, /tree, resume (${modeLabel})`, async () => {
    const h = harness("budget:\n  max_tokens_per_task: 50000\n  max_usd_per_task: 5.0\n");
    const gate = deferred();
    const started = deferred();
    let callNum = 0;

    const slowTool: ToolDefinition = {
      name: "slow_probe",
      description: "slow cancellable probe",
      jsonSchema: { type: "object" },
      idempotencyClass: "pure_read",
      requiresWriteLock: false,
      allowedInPlanMode: true,
      allowedInReadonlyBranch: true,
      cancellable: true,
      execute: async (ctx) => {
        started.resolve();
        await new Promise<void>((resolve, reject) => {
          gate.promise.then(resolve);
          ctx.signal.addEventListener("abort", () => {
            setTimeout(() => reject(new Error("aborted")), 40);
          }, { once: true });
        });
        return "PROBE_DONE";
      },
    };

    const provider = {
      id: "local_mock",
      egressClass: "local",
      complete: async (req: ModelCallRequest, opts?: { onEvent?: (e: unknown) => void }) => {
        callNum += 1;
        if (callNum === 1) {
          // Turn 1: thinking delta + text delta + tool call requiring approval (run_command)
          opts?.onEvent?.({ type: "thinking_start" });
          opts?.onEvent?.({ type: "thinking_delta", text: "planning step..." });
          opts?.onEvent?.({ type: "thinking_end", durationMs: 12, tokens: 4 });
          opts?.onEvent?.({ type: "text_delta", text: "Checking command..." });
          return reply("Checking command...", [{ id: "c_cmd", name: "run_command", args: { command: "echo hi" } }]);
        }
        if (callNum === 2) {
          opts?.onEvent?.({ type: "text_delta", text: "Approval handled." });
          return reply("Approval handled.");
        }
        if (callNum === 3) {
          // Turn 2: slow cancellable tool for Abort sync test
          return reply("Running probe", [{ id: "c_slow", name: "slow_probe", args: {} }]);
        }
        if (callNum === 4) {
          // Turn 3: Provider error (VisionUnsupportedError) must preserve attachments & pastes
          throw new VisionUnsupportedError("capsa-local-default", "model does not support vision");
        }
        return reply("Recovered turn ok.");
      },
    } as unknown as ModelProvider;

    const { runtime, session } = makeSession(h, provider, noColor, [slowTool]);
    runtime.policyEngine.resolved.budget.maxTokensPerTask = 50000;
    try {
      // A. Command palette (Ctrl+K) + filter + Esc close (pure keyboard).
      session.engine.handleInput("\x0b"); // Ctrl+K
      assert.ok(session.overlay?.kind === "palette");
      session.engine.handleInput("agents");
      const palFrame = stripAnsi(session.render());
      assert.match(palFrame, /agents/i);
      session.engine.handleInput("\x1b"); // Esc closes palette
      assert.equal(session.overlay, undefined);

      // B. Turn 1: triggers approval card -> Agent Monitor shows waiting_approval + slots 1/3 + token budget.
      session.engine.handleInput("run echo");
      session.engine.handleInput("\r");
      await waitUntil(() => session.approvalQueue.length === 1);
      const approvalFrame = stripAnsi(session.render());
      assert.match(approvalFrame, /\[agent: main=waiting_approval · slots 1\/3 · .*waiting approval \(1: run_command\)/);
      assert.match(approvalFrame, /tok 50\.0k\/50\.0k left/);
      // Deny via pure keyboard 'd' -> tool_end shows [denied] clearly.
      session.engine.handleInput("d");
      await waitUntil(() => !session.busy && callNum >= 2);
      const afterDeny = stripAnsi(session.render());
      assert.match(afterDeny, /\[denied\]/);
      assert.match(afterDeny, /Approval handled\./);

      // C. Simulate live Branch status + Compaction committed/rejected events -> verify Agent Monitor & /agents panel.
      session.onRuntimeEvent({ type: "branch_status", branchId: "br_inspect", status: "running", objective: "audit auth.ts" });
      session.onRuntimeEvent({ type: "compaction", agentId: "main", beforeTokens: 4000, afterTokens: 1200, reinjectedTokens: 200, status: "committed" });
      session.onRuntimeEvent({ type: "compaction", agentId: "main", beforeTokens: 4200, afterTokens: 1100, reinjectedTokens: 0, status: "rejected", reason: "missing evidence" });
      const monFrame = stripAnsi(session.render());
      assert.match(monFrame, /\[branch br_inspect: running · audit auth\.ts\]/);
      assert.match(monFrame, /\[compaction: committed\]/);
      assert.match(monFrame, /\[compaction: rejected\]/);

      // Open /agents panel via keyboard and close with Esc.
      typeAndSend(session, "/agents");
      await waitUntil(() => session.overlay?.kind === "plain");
      const agentsPanel = stripAnsi(session.render());
      assert.match(agentsPanel, /Main state:/);
      assert.match(agentsPanel, /br_inspect \[running\]/);
      assert.match(agentsPanel, /audit auth\.ts/);
      session.engine.handleInput("\x1b");
      assert.equal(session.overlay, undefined);

      // D. Turn 2: Abort synchronization — Ctrl+C during slow_probe shows [task: cancelling] before runtime finishes, then [task: cancelled].
      session.engine.handleInput("run slow probe");
      session.engine.handleInput("\r");
      // Approve slow_probe if policy asks for unknown tool.
      await waitUntil(() => session.approvalQueue.length > 0 || session.activeTools.size > 0);
      if (session.approvalQueue.length > 0) session.engine.handleInput("a");
      await started.promise;
      await waitUntil(() => session.activeTools.size === 1);
      assert.match(stripAnsi(session.render()), /tool:slow_probe/);
      session.engine.handleInput("\x03"); // Ctrl+C
      // Immediately after Ctrl+C while runtime is still stopping:
      assert.equal(session.cancelling, true);
      assert.match(stripAnsi(session.render()), /\[task: cancelling\]/);
      assert.doesNotMatch(stripAnsi(session.render()), /\[task: cancelled\]/);
      // Wait for runtime finally:
      await waitUntil(() => !session.busy);
      const cancelledFrame = stripAnsi(session.render());
      assert.match(cancelledFrame, /\[task: cancelled\]/);
      assert.match(cancelledFrame, /main=cancelled/);

      // E. Turn 3: Provider error (VisionUnsupportedError) keeps both L3 image and L3 paste intact.
      session.attachImage("sample.png");
      session.pendingPastes.push("important L3 snippet");
      session.engine.handleInput("describe attached image");
      session.engine.handleInput("\r");
      await waitUntil(() => !session.busy && callNum >= 4);
      const errFrame = stripAnsi(session.render());
      assert.match(errFrame, /does not support vision|image/i);
      assert.equal(session.pendingImages.length, 1);
      assert.equal(session.pendingPastes.length, 1);
      session.detachImage("all");

      // F. Session Tree (/tree) pure keyboard: open -> 'n' new branch -> 'o' origin -> Esc close.
      const originalTaskId = session.taskId!;
      assert.ok(originalTaskId);
      typeAndSend(session, "/tree");
      await waitUntil(() => session.overlay?.kind === "tree");
      session.engine.handleInput("n");
      await waitUntil(() => stripAnsi(session.render()).includes("created branch"));
      session.engine.handleInput("o");
      assert.match(stripAnsi(session.render()), /origin of /);
      // Enter switches to the newly created branch and closes /tree.
      session.engine.handleInput("\r");
      await waitUntil(() => session.overlay === undefined && session.taskId !== originalTaskId);

      // G. Resume previous session via /resume <taskId> (palette -> Enter) and verify transcript reload.
      typeAndSend(session, "/resume");
      await waitUntil(() => session.overlay?.kind === "palette");
      // Select originalTaskId entry in the sessions picker with keyboard arrows + Enter.
      const ov = session.overlay as { kind: string; filtered?: { item: { label: string; description?: string } }[] } | undefined;
      if (ov?.kind === "palette" && ov.filtered) {
        const targetIdx = ov.filtered.findIndex(
          (e) => e.item.label.includes(originalTaskId) || (e.item.description ?? "").includes(originalTaskId),
        );
        assert.ok(targetIdx >= 0, "original task should be listed in /resume picker");
        for (let i = 0; i < targetIdx; i++) session.engine.handleInput("\x1b[B"); // Down arrow
      }
      session.engine.handleInput("\r");
      await waitUntil(() => session.taskId === originalTaskId);
      assert.match(stripAnsi(session.render()), /Approval handled\./);
    } finally {
      gate.resolve();
      session.destroy();
      runtime.close();
      h.cleanup();
    }
  });
}
