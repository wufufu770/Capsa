import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import { NativeCompactor, estimateTokens, parseCompactionRecords, verifyCompactionIntegrity } from "@capsa/agent-core";
import type { LedgerItem, ModelGateway, ModelProvider, TaintedMessage } from "@capsa/shared-types";

const usage = { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };

function harness() {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  mkdirSync(join(home, ".config", "capsa"), { recursive: true });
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

function msg(role: TaintedMessage["role"], content: string, extra: Partial<TaintedMessage> = {}): TaintedMessage {
  return { role, trustClass: role === "tool" ? "L3" : "L0", taintLevel: "none", taintSources: [], content, ...extra };
}

function ledgerItem(kind: "constraint" | "decision", text: string, pins: LedgerItem["evidencePins"] = []): LedgerItem {
  return {
    itemId: "li_" + Math.random().toString(36).slice(2), taskId: "t", trustClass: "D", kind, textContent: text, evidencePins: pins,
    dependsOn: [], status: "active", taintLevel: "none", taintSources: [], mergedBy: "user", rev: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
}

function lossyGateway(summary = "nothing useful"): ModelGateway & { inputs: string[] } {
  const inputs: string[] = [];
  return {
    inputs,
    async complete(req) {
      inputs.push(req.messages.map((m) => m.content).join("\n"));
      return { text: summary, toolCalls: [], usage, finishReason: "stop", providerId: req.providerId, modelId: req.modelId, egressClass: req.egressClass };
    },
  };
}

const base = { taskId: "task_p2", agentId: "main", window: 100000, providerId: "local", modelId: "m", egressClass: "local" as const, keepTail: 2 };
const allText = (messages: readonly TaintedMessage[]) => messages.map((m) => m.content).join("\n");

test("long tool output: summarized, but path, call id, result semantics and artifact ref stay traceable", async () => {
  const gw = lossyGateway();
  const compactor = new NativeCompactor(gw, estimateTokens);
  const big = "HEAD_MARKER " + "x".repeat(20000) + " TAIL_MARKER";
  const messages = [
    msg("user", "GOAL find the config"),
    msg("assistant", "", { toolCalls: [{ id: "c_big", name: "read_file", args: { path: "config/app.yaml" } }] }),
    msg("tool", big, { toolCallId: "c_big", toolName: "read_file" }),
    msg("assistant", "read it"),
    msg("user", "next"),
    msg("assistant", "ok"),
    msg("user", "again"),
  ];
  const res = await compactor.compact({
    ...base, messages, constraints: [],
    anchor: { goal: "GOAL find the config", constraintsVersion: 1, ledgerVersion: 0 },
    toolRows: [{ agentId: "main", callId: "gw_1", toolName: "read_file", argsJson: '{"path":"config/app.yaml"}', status: "completed", artifactId: "art_big" }],
  });
  assert.equal(res.accepted, true, JSON.stringify(res.integrity));
  const rec = parseCompactionRecords(res.messages)[0]!;
  const call = rec.toolCalls.find((c) => c.callId === "c_big")!;
  assert.ok(call, "call id preserved");
  assert.equal(call.toolName, "read_file");
  assert.match(call.args, /config\/app\.yaml/);
  assert.equal(call.status, "completed");
  assert.match(call.result, /HEAD_MARKER/);
  assert.equal(call.artifactRef, "artifact:art_big");
  assert.ok(rec.evidence.includes("path:config/app.yaml"));
  assert.ok(res.summary.content.length < big.length / 4, "large output is not copied verbatim into the summary");
  assert.match(gw.inputs[0]!, /tool_call id=c_big name=read_file/, "structured input carries call id");
});

test("consecutive tool calls in one turn: same-name calls and results stay paired by call id", async () => {
  const compactor = new NativeCompactor(lossyGateway(), estimateTokens);
  const messages = [
    msg("user", "GOAL compare"),
    msg("assistant", "", { toolCalls: [
      { id: "c_a", name: "read_file", args: { path: "a.txt" } },
      { id: "c_b", name: "read_file", args: { path: "b.txt" } },
    ] }),
    msg("tool", "alpha-result", { toolCallId: "c_a", toolName: "read_file" }),
    msg("tool", "beta-result", { toolCallId: "c_b", toolName: "read_file" }),
    msg("assistant", "done"),
    msg("user", "u2"),
    msg("assistant", "a2"),
    msg("user", "u3"),
  ];
  const res = await compactor.compact({ ...base, messages, constraints: [] });
  assert.equal(res.accepted, true, JSON.stringify(res.integrity));
  const rec = parseCompactionRecords(res.messages)[0]!;
  const a = rec.toolCalls.find((c) => c.callId === "c_a")!;
  const b = rec.toolCalls.find((c) => c.callId === "c_b")!;
  assert.match(a.args, /a\.txt/);
  assert.match(a.result, /alpha-result/);
  assert.doesNotMatch(a.result, /beta-result/);
  assert.match(b.args, /b\.txt/);
  assert.match(b.result, /beta-result/);
  assert.doesNotMatch(b.result, /alpha-result/);
});

test("multi-round tool calls: decisions, constraints, evidence and failures remain traceable", async () => {
  const compactor = new NativeCompactor(lossyGateway(), estimateTokens);
  const messages = [
    msg("user", "GOAL migrate db"),
    msg("assistant", "", { toolCalls: [{ id: "r1", name: "read_file", args: { path: "src/db.ts" } }] }),
    msg("tool", "engine sqlite", { toolCallId: "r1", toolName: "read_file" }),
    msg("assistant", "", { toolCalls: [{ id: "r2", name: "run_command", args: { command: "npm test" } }] }),
    msg("tool", JSON.stringify({ status: "cancelled", tool: "run_command", reason: "cancelled by user" }), { toolCallId: "r2", toolName: "run_command", trustClass: "L0" }),
    msg("assistant", "", { toolCalls: [{ id: "r3", name: "write_file", args: { path: "prod.env" } }] }),
    msg("tool", "denied: prod path is protected", { toolCallId: "r3", toolName: "write_file", trustClass: "L0" }),
    msg("assistant", "round done"),
    msg("user", "continue"),
    msg("assistant", "ok"),
    msg("user", "go on"),
  ];
  const decision = ledgerItem("decision", "use WAL mode", [{ artifactId: "art_pin", path: "src/db.ts", startLine: 1, endLine: 3, rangeSha256: "abc" }]);
  const res = await compactor.compact({
    ...base, messages,
    constraints: [ledgerItem("constraint", "never touch prod")],
    decisions: [decision],
    anchor: { goal: "GOAL migrate db", constraintsVersion: 1, ledgerVersion: 2, todos: [{ content: "write migration", status: "pending" }, { content: "done thing", status: "completed" }] },
  });
  assert.equal(res.accepted, true, JSON.stringify(res.integrity));
  const text = allText(res.messages);
  assert.match(text, /never touch prod/);
  assert.match(text, /use WAL mode/);
  assert.match(text, /artifact:art_pin path:src\/db\.ts:1-3/);
  assert.match(text, /write migration/);
  const rec = parseCompactionRecords(res.messages)[0]!;
  assert.deepEqual(rec.openTodos, ["[pending] write migration"]);
  assert.equal(rec.toolCalls.find((c) => c.callId === "r2")!.status, "cancelled");
  assert.equal(rec.toolCalls.find((c) => c.callId === "r3")!.status, "denied");
  assert.equal(rec.toolCalls.find((c) => c.callId === "r1")!.status, "completed");
  assert.ok(rec.failures.some((f) => f.includes("r2") && f.includes("cancelled")));
  assert.ok(rec.failures.some((f) => f.includes("r3") && f.includes("denied")));
});

test("steering: mid-run guidance summarized away from the tail is kept in the structured record", async () => {
  const gw = lossyGateway();
  const compactor = new NativeCompactor(gw, estimateTokens);
  const steering = "STEER: keep the public API stable\n    indented code";
  const messages = [
    msg("user", "GOAL refactor"),
    msg("assistant", "working"),
    msg("user", steering, { source: "steering" }),
    msg("assistant", "ack"),
    msg("user", "u2"),
    msg("assistant", "a2"),
    msg("user", "u3"),
    msg("assistant", "a3"),
  ];
  const res = await compactor.compact({ ...base, messages, constraints: [], anchor: { goal: "GOAL refactor", constraintsVersion: 1, ledgerVersion: 0 } });
  assert.equal(res.accepted, true, JSON.stringify(res.integrity));
  assert.equal(res.messages.some((m) => m.source === "steering"), false, "steering was in the summarized head");
  const rec = parseCompactionRecords(res.messages)[0]!;
  assert.deepEqual(rec.steering, [steering], "steering text kept verbatim, including indentation");
  assert.match(gw.inputs[0]!, /\[user source=steering\]/, "compaction input labels steering origin");
});

test("repeated compaction: anchors, decisions, constraints, steering and evidence do not decay", async () => {
  const compactor = new NativeCompactor(lossyGateway("lossy"), estimateTokens);
  const steering = "STEER: never rename exported symbols";
  let messages: TaintedMessage[] = [
    msg("user", "GOAL build parser"),
    msg("assistant", "", { toolCalls: [{ id: "k1", name: "read_file", args: { path: "src/parser.ts" } }] }),
    msg("tool", "parser source", { toolCallId: "k1", toolName: "read_file" }),
    msg("user", steering, { source: "steering" }),
    msg("assistant", "ack"),
  ];
  const constraints = [ledgerItem("constraint", "no new dependencies")];
  const decisions = [ledgerItem("decision", "use recursive descent")];
  const anchor = { goal: "GOAL build parser", constraintsVersion: 1, ledgerVersion: 1 };
  for (let round = 1; round <= 3; round++) {
    messages = [...messages, msg("user", `follow up ${round} ` + "y".repeat(300)), msg("assistant", `reply ${round}`), msg("user", `more ${round}`), msg("assistant", `ok ${round}`)];
    const res = await compactor.compact({ ...base, messages, constraints, decisions, anchor });
    assert.equal(res.accepted, true, `round ${round}: ${JSON.stringify(res.integrity)}`);
    messages = res.messages;
    const rec = parseCompactionRecords(messages)[0]!;
    assert.equal(rec.goal, "GOAL build parser", `goal round ${round}`);
    assert.deepEqual(rec.steering, [steering], `steering round ${round}`);
    assert.ok(rec.constraints.includes("no new dependencies"));
    assert.ok(rec.decisions.includes("use recursive descent"));
    const k1 = rec.toolCalls.find((c) => c.callId === "k1");
    assert.ok(k1, `tool call k1 traceable after compaction round ${round}`);
    assert.match(k1!.result, /parser source/);
    assert.ok(rec.evidence.includes("path:src/parser.ts"));
    assert.equal(messages.filter((m) => m.content.startsWith("<context_summary>")).length, 1, "one summary after each compaction");
  }
});

test("negative: lossy candidate is rejected, original history returned unchanged, failures are locatable", async () => {
  const compactor = new NativeCompactor(lossyGateway(), estimateTokens);
  const steering = "STEER: keep tests green";
  const messages = [
    msg("user", "GOAL ship feature"),
    msg("assistant", "", { toolCalls: [{ id: "n1", name: "read_file", args: { path: "src/feature.ts" } }] }),
    msg("tool", "feature source", { toolCallId: "n1", toolName: "read_file" }),
    msg("user", steering, { source: "steering" }),
    msg("assistant", "", { toolCalls: [{ id: "n2", name: "run_command", args: { command: "npm test" } }] }),
    msg("tool", JSON.stringify({ status: "cancelled", tool: "run_command" }), { toolCallId: "n2", toolName: "run_command", trustClass: "L0" }),
    msg("assistant", "a"),
    msg("user", "u2"),
    msg("assistant", "a2"),
    msg("user", "u3"),
  ];
  const snapshot = JSON.stringify(messages);
  const constraints = [ledgerItem("constraint", "never touch prod")];
  const decisions = [ledgerItem("decision", "use sqlite")];
  const anchor = { goal: "GOAL ship feature", constraintsVersion: 1, ledgerVersion: 1, todos: [{ content: "add docs", status: "in_progress" }] };
  const strip = (m: TaintedMessage[], needles: string[]) =>
    m.map((x) => ({ ...x, content: needles.reduce((c, n) => c.split(n).join(""), x.content) }));
  const cases: { name: string; check: string; transform: (m: TaintedMessage[]) => TaintedMessage[] }[] = [
    { name: "anchor", check: "task_anchor", transform: (m) => strip(m, ["GOAL ship feature", "task_p2"]) },
    { name: "constraint+steering", check: "user_constraints", transform: (m) => strip(m, ["never touch prod", JSON.stringify(steering).slice(1, -1)]).filter((x) => x.source !== "steering") },
    { name: "todo", check: "open_work", transform: (m) => strip(m, ["add docs"]) },
    { name: "evidence", check: "evidence", transform: (m) => strip(m, ["use sqlite", "path:src/feature.ts", "n1"]) },
    { name: "failure", check: "failure_state", transform: (m) => m.map((x) => ({ ...x, content: x.content.replace(/n2 run_command cancelled[^"]*/g, "") })) },
    { name: "record dropped", check: "task_anchor", transform: (m) => m.map((x) => ({ ...x, content: x.content.replace(/<compaction_record[\s\S]*<\/compaction_record>/, "") })) },
  ];
  for (const c of cases) {
    const res = await compactor.compact({ ...base, messages, constraints, decisions, anchor, candidateTransform: c.transform });
    assert.equal(res.accepted, false, `${c.name}: must reject`);
    assert.equal(JSON.stringify(res.messages), snapshot, `${c.name}: original history preserved`);
    assert.equal(JSON.stringify(messages), snapshot, `${c.name}: input not mutated`);
    const failure = res.integrity.failures.find((f) => f.check === c.check);
    assert.ok(failure, `${c.name}: expected check ${c.check}, got ${JSON.stringify(res.integrity.failures)}`);
    assert.ok(failure!.missing.length > 0 && failure!.reason.length > 0, `${c.name}: locatable reason`);
  }

  const pendingHistory = [...messages, msg("assistant", "", { toolCalls: [{ id: "p_open", name: "read_file", args: { path: "z.txt" } }] })];
  const pendingSnap = JSON.stringify(pendingHistory);
  const res = await compactor.compact({
    ...base, messages: pendingHistory, constraints, decisions, anchor,
    candidateTransform: (m) => m.map((x) => (x.toolCalls ? { ...x, toolCalls: x.toolCalls.filter((c) => c.id !== "p_open") } : x)),
  });
  assert.equal(res.accepted, false);
  assert.equal(JSON.stringify(res.messages), pendingSnap);
  assert.ok(res.integrity.failures.some((f) => f.check === "pending_tool_calls" && f.missing.some((s) => s.includes("p_open"))), JSON.stringify(res.integrity));

  const ok = await compactor.compact({ ...base, messages, constraints, decisions, anchor });
  assert.equal(ok.accepted, true, JSON.stringify(ok.integrity));
  assert.equal(verifyCompactionIntegrity(ok.messages, { taskId: base.taskId, record: ok.record, original: messages }).ok, true);
});

test("pending tool call is never summarized away", () => {
  const compactor = new NativeCompactor(lossyGateway(), estimateTokens);
  const messages = [
    msg("user", "a"),
    msg("assistant", "", { toolCalls: [{ id: "open1", name: "read_file", args: { path: "a" } }] }),
    msg("user", "b"),
    msg("assistant", "c"),
  ];
  const { tail } = compactor.split(messages, 1);
  assert.ok(tail.some((m) => m.toolCalls?.some((c) => c.id === "open1")), "pending call kept in tail");
});

// ---------- runtime-level scenarios ----------

type Reply = { text: string; toolCalls?: { id: string; name: string; args: Record<string, unknown> }[] };
type Log = { role: string; messages: TaintedMessage[]; systemPrompt: string };

function runtimeProvider(main: (turn: number, req: { messages: TaintedMessage[] }) => Reply, log: Log[]): ModelProvider {
  let turn = 0;
  return {
    id: "local_mock",
    egressClass: "local",
    async complete(req: { role: string; messages: TaintedMessage[]; systemPrompt: string; modelId: string }) {
      log.push({ role: req.role, messages: req.messages.map((m) => ({ ...m })), systemPrompt: req.systemPrompt });
      const r = req.role === "compaction" ? { text: "model summary" } : main(++turn, req);
      return { text: r.text, toolCalls: r.toolCalls ?? [], usage, finishReason: r.toolCalls?.length ? "tool_calls" : "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
    },
  } as unknown as ModelProvider;
}

const w = () => undefined;

test("compaction then resume: reloaded session matches the compacted state and keeps the task anchor", async () => {
  const h = harness();
  writeFileSync(join(h.ws, "a.txt"), "alpha\n");
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env });
  try {
    const log: Log[] = [];
    rt.providers.set("local_mock", runtimeProvider((turn) => {
      if (turn === 1) return { text: "", toolCalls: [{ id: "ra", name: "read_file", args: { path: "a.txt" } }] };
      return { text: `answer ${turn}` };
    }, log));
    const r1 = await runHeadless(rt, { instruction: "GOAL resume anchor", output: "text", write: w, warn: w });
    const taskId = r1.taskId;
    for (const t of ["two", "three", "four"]) await runHeadless(rt, { instruction: t, taskId, output: "text", write: w, warn: w });
    await runHeadless(rt, { instruction: "five", taskId, compactNow: {}, output: "text", write: w, warn: w });
    const compactedView = log.filter((l) => l.role !== "compaction").at(-1)!.messages;
    assert.ok(compactedView[0]!.content.startsWith("<context_summary>"), "in-memory state starts at summary");
    await runHeadless(rt, { instruction: "after resume", taskId, output: "text", write: w, warn: w });
    const resumed = log.filter((l) => l.role !== "compaction").at(-1)!.messages;
    const key = (m: TaintedMessage) => [m.role, m.content, m.toolCallId ?? "", m.source ?? ""];
    assert.deepEqual(resumed.slice(0, compactedView.length).map(key), compactedView.map(key), "resume restores exactly the compacted state");
    assert.equal(resumed.filter((m) => m.content === "GOAL resume anchor").length, 0, "pre-compaction raw history is not replayed");
    const rec = parseCompactionRecords(resumed)[0]!;
    assert.equal(rec.goal, "GOAL resume anchor");
    assert.ok(rec.toolCalls.some((c) => c.callId === "ra" && c.artifactRef?.startsWith("artifact:")), "tool call and artifact ref survive resume");
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("steering survives compaction and resume in the runtime", async () => {
  const h = harness();
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip" });
  try {
    const log: Log[] = [];
    rt.providers.set("local_mock", runtimeProvider((turn) => ({ text: `answer ${turn}` }), log));
    const queue: string[] = [];
    const drainSteering = () => queue.splice(0);
    const r1 = await runHeadless(rt, { instruction: "GOAL steering runtime", output: "text", write: w, warn: w, drainSteering });
    const taskId = r1.taskId;
    queue.push("STEER-RUNTIME: do not edit generated files");
    await runHeadless(rt, { instruction: "two", taskId, output: "text", write: w, warn: w, drainSteering });
    const stored = rt.repos.messages.listForAgent(taskId, "main", true).filter((r) => (r.content_text ?? "").includes("STEER-RUNTIME"));
    assert.ok(stored.length > 0, "steering persisted");
    for (const t of ["three", "four", "five"]) await runHeadless(rt, { instruction: t, taskId, output: "text", write: w, warn: w });
    await runHeadless(rt, { instruction: "six", taskId, compactNow: {}, output: "text", write: w, warn: w });
    await runHeadless(rt, { instruction: "seven", taskId, output: "text", write: w, warn: w });
    const resumed = log.filter((l) => l.role !== "compaction").at(-1)!.messages;
    const rec = parseCompactionRecords(resumed)[0];
    const kept = resumed.some((m) => m.source === "steering" && m.content.includes("STEER-RUNTIME"));
    assert.ok(kept || rec?.steering.some((s) => s.includes("STEER-RUNTIME")), "steering guidance present after compaction + resume: " + JSON.stringify(resumed.map((m) => [m.role, m.content.slice(0, 60), m.source])));
  } finally {
    rt.close();
    h.cleanup();
  }
});

test("compaction then fork: branch context stays isolated and capsule keeps constraints and decisions", async () => {
  const h = harness();
  mkdirSync(join(h.ws, "src"), { recursive: true });
  writeFileSync(join(h.ws, "src", "db.ts"), "engine: sqlite\n");
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip" });
  try {
    const log: Log[] = [];
    let turn = 0;
    const provider = {
      id: "local_mock",
      egressClass: "local",
      async complete(req: { role: string; messages: TaintedMessage[]; systemPrompt: string; modelId: string }) {
        log.push({ role: req.role, messages: req.messages.map((m) => ({ ...m })), systemPrompt: req.systemPrompt });
        const done = (text: string, toolCalls: Reply["toolCalls"] = []) => ({ text, toolCalls, usage, finishReason: toolCalls.length ? "tool_calls" : "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" });
        if (req.role === "compaction") return done("model summary");
        if (req.role === "branch") {
          const last = req.messages[req.messages.length - 1];
          if (last?.role === "tool") return done("branch done");
          const snapshotId = /snapshot_id="(snap_[^"]+)"/.exec(req.systemPrompt)?.[1] ?? "";
          return done("", [{ id: "b1", name: "submit_handoff", args: { schema_version: 2, branch_id: "branch_test", summary: "sqlite", claims: [{ claim_id: "c1", claim_type: "observed", statement: "engine sqlite", quote: "engine: sqlite", evidence_refs: [`snapshot://${snapshotId}/src/db.ts#L1-L1`], depends_on: [], declared_impact: "low" }] } }]);
        }
        turn++;
        if (turn === 1) return done("", [{ id: "fr", name: "read_file", args: { path: "src/db.ts" } }]);
        if (req.messages.at(-1)?.content === "delegate work" && !req.messages.some((m) => m.role === "tool" && m.toolName === "delegate")) {
          return done("", [{ id: "dg", name: "delegate", args: { objective: "Find engine", brief: "Read src/db.ts", deliverables: ["engine"], prohibitions: ["no writes"], read_set: ["src/db.ts"], write_set: [], critical_scope: [], capsule_budget_tokens: 4000, budget_tokens: 4000 } }]);
        }
        return done(`mainreply ${turn}`);
      },
    } as unknown as ModelProvider;
    rt.providers.set("local_mock", provider);
    const r1 = await runHeadless(rt, { instruction: "GOAL fork after compaction", output: "text", write: w, warn: w });
    const taskId = r1.taskId;
    await rt.ledger.addConstraint(taskId, "CONSTRAINT-FORK never touch prod");
    await rt.ledger.addDecision(taskId, "DECISION-FORK use sqlite", { mergedBy: "main" });
    for (const t of ["two", "three", "four"]) await runHeadless(rt, { instruction: t, taskId, output: "text", write: w, warn: w });
    await runHeadless(rt, { instruction: "five", taskId, compactNow: {}, output: "text", write: w, warn: w });
    const compacted = log.filter((l) => l.role === "main").at(-1)!.messages;
    assert.ok(compacted[0]!.content.startsWith("<context_summary>"), "compaction happened before fork");
    const before = log.length;
    const rf = await runHeadless(rt, { instruction: "delegate work", taskId, output: "text", write: w, warn: w });
    assert.equal(rf.exitCode, 0, rf.error);
    const branchReqs = log.slice(before).filter((l) => l.role === "branch");
    assert.ok(branchReqs.length > 0, "branch ran");
    const branchText = branchReqs.map((b) => b.systemPrompt + "\n" + b.messages.map((m) => m.content).join("\n")).join("\n");
    assert.doesNotMatch(branchText, /<context_summary>/, "branch does not receive main compacted history");
    assert.doesNotMatch(branchText, /mainreply/, "branch does not receive main replies");
    assert.match(branchText, /CONSTRAINT-FORK never touch prod/, "capsule keeps constraint");
    assert.match(branchText, /DECISION-FORK use sqlite/, "capsule keeps decision");
    assert.match(branchText, /src\/db\.ts/, "capsule keeps read-set evidence path");
    const mainAfter = log.slice(before).filter((l) => l.role === "main").at(-1)!.messages;
    const rec = parseCompactionRecords(mainAfter)[0]!;
    assert.ok(rec.toolCalls.some((c) => c.callId === "fr"), "main keeps tool evidence reference after fork");
  } finally {
    rt.close();
    h.cleanup();
  }
});
