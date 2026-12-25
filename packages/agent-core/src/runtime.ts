import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { ModelProvider } from "@capsa/gateway";
import {
  type BudgetLimits,
  imageChannelText,
  SqliteModelGateway,
  SqliteToolGateway,
  storeImageArtifact,
} from "@capsa/gateway";
import {
  buildHardenedGitArgv,
  createSandboxBackend,
  HARDENED_GIT_ENV,
  loadLayeredPolicy,
  loadUserHooks,
  nativeSessionBadge,
  verifyAuditChain,
} from "@capsa/security-kernel";
import {
  createTaskStateMachine,
  type EgressClass,
  inheritContextTaint,
  isTaskStatus,
  manifestEntry,
  manifestHandle,
  type SandboxBackend,
  type SandboxHandle,
  type TaintedMessage,
  type TaintLevel,
  type ToolDefinition,
  type TrustClass,
} from "@capsa/shared-types";
import {
  type ArtifactRow,
  acquireWorkspaceLock,
  CasStore,
  type CheckpointRow,
  countRunningSlots,
  getCheckpoint,
  getTask,
  insertArtifact,
  insertCheckpoint,
  insertMessage,
  insertTask,
  listArtifacts,
  listAudit,
  listCheckpoints,
  listLedger,
  listMessages,
  listTasks,
  type MessageRow,
  nextMessageSeq,
  openStateStore,
  updateCheckpointManifest,
  updateTaskStatus,
} from "@capsa/state-store";
import { indexUserSkills, loadUserSkill, skillIndexPrompt } from "./skills.js";
import { createBuiltinTools, workspaceIo } from "./tools.js";

export interface LoopEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface RuntimePaths {
  readonly stateDir: string;
  readonly configDir: string;
  readonly auditChainPath: string;
  readonly workspace: string;
}

export interface UntrustedContext {
  readonly origin: string;
  readonly text: string;
  readonly taintLevel?: TaintLevel;
  readonly taintSources?: readonly string[];
}

export interface ProjectGuidanceInput {
  readonly text: string;
  readonly trustClass: "D" | "L3";
  readonly origin: string;
}

export interface RunRequest {
  readonly paths: RuntimePaths;
  readonly prompt: string;
  readonly provider: ModelProvider;
  readonly model: string;
  readonly mode?: "plan" | "exec";
  readonly signal?: AbortSignal;
  readonly maxTurns?: number;
  readonly limits?: BudgetLimits;
  readonly untrusted?: readonly UntrustedContext[];
  readonly projectGuidance?: ProjectGuidanceInput;
  readonly images?: readonly { readonly bytes: Uint8Array; readonly mime?: string }[];
}

interface Manifest {
  entries: { path: string; sha256: string | null }[];
  mutations: { path: string; postSha256: string | null }[];
}

const AGENT_ID = "agent_main";

export async function runTask(
  request: RunRequest,
): Promise<{ code: number; events: LoopEvent[]; taskId: string }> {
  const events: LoopEvent[] = [];
  const signal = request.signal ?? new AbortController().signal;
  const root = realpathSync(request.paths.workspace);
  const home = homedir();
  const layered = loadLayeredPolicy({
    userPolicyPath: join(request.paths.configDir, "policy.yaml"),
    projectPolicyPath: join(root, ".capsa", "policy.yaml"),
  });
  for (const warning of layered.warnings)
    events.push({ type: "warning", message: warning.message });
  const sandbox = createSandboxBackend();
  const caps = await sandbox.capabilities();
  const handle = await sandbox.prepare({
    taskId: "pending",
    agentId: AGENT_ID,
    workspaceRoot: root,
    mode: request.mode ?? "exec",
    readOnly: request.mode === "plan",
    maxOutputBytes: layered.policy.maxOutputBytes,
    network: "deny",
    restrictedPaths: request.provider.egressClass === "local" ? [] : layered.policy.restrictedPaths,
  });
  const opened = openStateStore(join(request.paths.stateDir, "state.sqlite"));
  const cas = new CasStore(join(request.paths.stateDir, "cas"));
  const lock = acquireWorkspaceLock({
    workspaceRoot: root,
    lockDirectory: join(request.paths.stateDir, "locks"),
    mode: "exclusive",
    nonBlocking: true,
  });
  const taskId = randomUUID();
  const now = new Date().toISOString();
  const stat = statSync(root);
  try {
    const skills = indexUserSkills({
      configDir: request.paths.configDir,
      workspaceRoot: root,
    });
    const hooks = loadUserHooks({
      configDir: request.paths.configDir,
      workspaceRoot: root,
    });
    for (const ignored of [...skills.ignoredWorkspace, ...hooks.ignoredWorkspaceFiles]) {
      events.push({
        type: "warning",
        message: `Ignored workspace registration at ${ignored}. User-level config is authoritative.`,
      });
    }
    const skillIndex = skillIndexPrompt(skills.index);
    await opened.store.immediate((db) => {
      insertTask(db, {
        taskId,
        title: request.prompt.slice(0, 80),
        workspaceRealpath: root,
        workspaceDev: Number(stat.dev),
        workspaceIno: Number(stat.ino),
        userGoal: request.prompt,
        mode: request.mode ?? "exec",
        securityBadge: nativeSessionBadge(caps),
        now,
      });
    });
    const machine = createTaskStateMachine(taskId, "created");
    await machine.transition("running", "start", "runtime");
    await opened.store.immediate((db) => {
      updateTaskStatus(db, taskId, "running", new Date().toISOString());
      const seq = nextMessageSeq(db, taskId, AGENT_ID);
      insertMessage(db, {
        taskId,
        agentId: AGENT_ID,
        seq,
        role: "system",
        trustClass: "L0",
        taintLevel: "none",
        taintSources: [],
        contentText:
          skillIndex.length === 0
            ? "You are Capsa. Use the provided tools for workspace access. Do not assume unstated permissions."
            : `You are Capsa. Use the provided tools for workspace access. Do not assume unstated permissions.\n${skillIndex}`,
        now: new Date().toISOString(),
      });
      let nextSeq = seq + 1;
      if (request.prompt.length > 0) {
        insertMessage(db, {
          taskId,
          agentId: AGENT_ID,
          seq: nextSeq,
          role: "user",
          trustClass: "L0",
          taintLevel: "none",
          taintSources: [],
          contentText: request.prompt,
          now: new Date().toISOString(),
        });
        nextSeq += 1;
      }
      if (request.projectGuidance) {
        insertMessage(db, {
          taskId,
          agentId: AGENT_ID,
          seq: nextSeq,
          role: "user",
          trustClass: request.projectGuidance.trustClass,
          taintLevel: "none",
          taintSources: [],
          contentText: request.projectGuidance.text,
          now: new Date().toISOString(),
        });
        nextSeq += 1;
      }
      for (const item of request.untrusted ?? []) {
        insertMessage(db, {
          taskId,
          agentId: AGENT_ID,
          seq: nextSeq,
          role: "user",
          trustClass: "L3",
          taintLevel: item.taintLevel ?? "none",
          taintSources: item.taintSources ?? [],
          contentText: item.text,
          now: new Date().toISOString(),
        });
        nextSeq += 1;
      }
      for (const image of request.images ?? []) {
        const stored = storeImageArtifact(cas, image.bytes, image.mime);
        const artifactId = insertArtifact(db, {
          taskId,
          kind: "image",
          sha256: stored.sha256,
          byteSize: stored.byteSize,
          trustClass: "L3",
          taintLevel: stored.taintLevel,
          taintSources: [],
          origin: "image",
          now: new Date().toISOString(),
        });
        insertMessage(db, {
          taskId,
          agentId: AGENT_ID,
          seq: nextSeq,
          role: "user",
          trustClass: "L3",
          taintLevel: stored.taintLevel,
          taintSources: [artifactId],
          contentText: imageChannelText(stored),
          contentArtifactId: artifactId,
          now: new Date().toISOString(),
        });
        nextSeq += 1;
      }
    });
    events.push({ type: "task", taskId, status: "running", badge: nativeSessionBadge(caps) });
    const registry = withPhase5Tools(
      createBuiltinTools(workspaceIo({ root, sandbox, handle })),
      request.paths.configDir,
    );
    const gateway = new SqliteToolGateway({
      store: opened.store,
      cas,
      registry,
      policy: layered.policy,
      policySha256: layered.sha256,
      sandbox,
      sandboxHandle: handle,
      workspaceRoot: root,
      home,
      auditChainPath: request.paths.auditChainPath,
      writeLockHeld: true,
    });
    const model = new SqliteModelGateway({
      store: opened.store,
      provider: request.provider,
      policySha256: layered.sha256,
      auditChainPath: request.paths.auditChainPath,
      limits: request.limits ?? {
        dailyUsd: layered.policy.dailyUsd,
        projectUsd: layered.policy.projectUsd,
        taskUsd: layered.policy.taskUsd,
      },
    });
    const code = await loop({
      events,
      taskId,
      root,
      signal,
      maxTurns: request.maxTurns ?? 8,
      mode: request.mode ?? "exec",
      providerId: request.provider.id,
      modelId: request.model,
      egressClass: request.provider.egressClass,
      gateway,
      registry,
      model,
      sandbox,
      handle,
      store: opened.store,
      cas,
      machine,
    });
    return { code, events, taskId };
  } finally {
    lock.release();
    await sandbox.cleanup(handle);
    opened.store.close();
  }
}

async function loop(input: {
  events: LoopEvent[];
  taskId: string;
  root: string;
  signal: AbortSignal;
  maxTurns: number;
  mode: "plan" | "exec";
  providerId: string;
  modelId: string;
  egressClass: EgressClass;
  gateway: SqliteToolGateway;
  registry: Map<string, ToolDefinition>;
  model: SqliteModelGateway;
  sandbox: SandboxBackend;
  handle: SandboxHandle;
  store: ReturnType<typeof openStateStore>["store"];
  cas: CasStore;
  machine: ReturnType<typeof createTaskStateMachine>;
}): Promise<number> {
  let callSeq = 0;
  const loaded = await input.store.immediate((db) => ({
    messages: listMessages(db, input.taskId, AGENT_ID),
    ledger: listLedger(db, input.taskId),
    artifacts: listArtifacts(db, input.taskId),
  }));
  let messages: TaintedMessage[] = loaded.messages
    .filter((row) => row.is_active_branch !== 0)
    .map(toTainted);
  const pinned = pinnedContext(input.taskId, loaded.ledger, loaded.artifacts);
  for (let turn = 0; turn < input.maxTurns; turn += 1) {
    if (input.signal.aborted) {
      await transition(input, "cancelled", "cancelled");
      input.events.push({ type: "done", taskId: input.taskId, status: "cancelled" });
      return 1;
    }
    const context = [...pinned, ...messages];
    const taint = inheritContextTaint(
      context.map((message) => ({
        id: message.messageId,
        taintLevel: message.taintLevel,
        taintSources: message.taintSources,
      })),
    );
    let response: Awaited<ReturnType<SqliteModelGateway["complete"]>>;
    try {
      response = await input.model.complete({
        taskId: input.taskId,
        agentId: AGENT_ID,
        role: "main",
        providerId: input.providerId,
        modelId: input.modelId,
        egressClass: input.egressClass,
        messages: context,
        maxTaintInContext: taint.taintLevel,
        taintSources: taint.taintSources,
        signal: input.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "model call failed";
      await transition(input, "failed", message);
      input.events.push({ type: "error", message });
      input.events.push({ type: "done", taskId: input.taskId, status: "failed" });
      return 1;
    }
    messages = [...messages, response.message];
    input.events.push({
      type: "message",
      role: "assistant",
      text: response.message.contentText ?? "",
    });
    const calls = response.toolCalls ?? [];
    if (calls.length === 0 || response.stopReason === "end_turn") {
      await transition(input, "completed", "final");
      input.events.push({ type: "done", taskId: input.taskId, status: "completed" });
      return 0;
    }
    for (const call of calls) {
      const tool = input.registry.get(call.name);
      const paths =
        tool && tool.idempotencyClass !== "pure_read"
          ? pathsFor(input.root, call.name, call.arguments)
          : [];
      const checkpointId = paths.length > 0 ? await snapshot(input, paths, callSeq) : undefined;
      const outcome = await input.gateway.invoke({
        taskId: input.taskId,
        agentId: AGENT_ID,
        callSeq,
        toolName: call.name,
        args: call.arguments,
        mode: input.mode,
        signal: input.signal,
      });
      callSeq += 1;
      if (checkpointId) await recordMutation(input, checkpointId, paths);
      const toolMessage: TaintedMessage = {
        messageId: outcome.callId,
        role: "tool",
        trustClass: "L3",
        contentText: outcome.outputText ?? "",
        taintLevel: outcome.taintLevel,
        taintSources: outcome.taintLevel === "none" ? [] : [outcome.callId],
      };
      messages = [...messages, toolMessage];
      input.events.push({
        type: "tool",
        name: call.name,
        status: outcome.status,
        callId: outcome.callId,
        text: outcome.outputText ?? "",
      });
    }
  }
  await transition(input, "failed", "turn limit");
  input.events.push({ type: "error", message: "Turn limit reached." });
  input.events.push({ type: "done", taskId: input.taskId, status: "failed" });
  return 1;
}

function pathsFor(root: string, name: string, args: Record<string, unknown>): string[] {
  if (name === "write_file" || name === "edit_file") {
    return [toRelative(root, args.path)];
  }
  if (name === "run_command") return listFiles(root);
  return [];
}

function toRelative(root: string, value: unknown): string {
  const raw = String(value ?? ".");
  if (raw === root) return ".";
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0 && out.length < 2000) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) out.push(abs.slice(root.length + 1));
    }
  }
  return out;
}

async function snapshot(
  input: {
    taskId: string;
    root: string;
    store: ReturnType<typeof openStateStore>["store"];
    cas: CasStore;
    sandbox: SandboxBackend;
    handle: SandboxHandle;
  },
  paths: readonly string[],
  callSeq: number,
): Promise<string> {
  const manifest: Manifest = { entries: [], mutations: [] };
  for (const path of paths) {
    const file = readHostFile(input.root, path);
    if (file.bytes) input.cas.put(file.bytes);
    manifest.entries.push({ path, sha256: file.sha256 });
  }
  const gitRef = await capsaRef(
    input.sandbox,
    input.handle,
    input.root,
    `ckpt-${callSeq}-${randomUUID().slice(0, 8)}`,
  );
  const now = new Date().toISOString();
  return input.store.immediate((db) =>
    insertCheckpoint(db, {
      taskId: input.taskId,
      ...(gitRef === null ? {} : { gitRef }),
      filesManifestJson: JSON.stringify(manifest),
      now,
    }),
  );
}

async function recordMutation(
  input: { root: string; store: ReturnType<typeof openStateStore>["store"] },
  checkpointId: string,
  paths: readonly string[],
): Promise<void> {
  const row = await input.store.immediate((db) => getCheckpoint(db, checkpointId));
  if (!row) return;
  const manifest = JSON.parse(row.files_manifest_json) as Manifest;
  manifest.mutations = paths.map((path) => ({ path, postSha256: hashFile(input.root, path) }));
  await input.store.immediate((db) => {
    updateCheckpointManifest(db, checkpointId, JSON.stringify(manifest));
  });
}

async function capsaRef(
  sandbox: SandboxBackend,
  handle: SandboxHandle,
  root: string,
  name: string,
): Promise<string | null> {
  try {
    const inside = await sandbox.execute(handle, {
      argv: buildHardenedGitArgv("rev-parse", ["--is-inside-work-tree"]),
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      env: HARDENED_GIT_ENV,
    });
    if (inside.exitCode !== 0 || !Buffer.from(inside.stdout).toString("utf8").includes("true"))
      return null;
    const head = await sandbox.execute(handle, {
      argv: buildHardenedGitArgv("rev-parse", ["HEAD"]),
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      env: HARDENED_GIT_ENV,
    });
    if (head.exitCode !== 0) return null;
    const sha = Buffer.from(head.stdout).toString("utf8").trim();
    const ref = `refs/capsa/${name}`;
    const updated = await sandbox.execute(handle, {
      argv: buildHardenedGitArgv("update-ref", [ref, sha]),
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      env: HARDENED_GIT_ENV,
    });
    return updated.exitCode === 0 ? ref : null;
  } catch {
    return null;
  }
}

export async function undoTask(input: {
  paths: RuntimePaths;
  taskId: string;
  checkpointId?: string;
}): Promise<{ code: number; events: LoopEvent[] }> {
  const opened = openStateStore(join(input.paths.stateDir, "state.sqlite"));
  const cas = new CasStore(join(input.paths.stateDir, "cas"));
  try {
    const task = await opened.store.immediate((db) => getTask(db, input.taskId));
    if (!task) return { code: 1, events: [{ type: "error", message: `No task ${input.taskId}.` }] };
    const checkpoints = await opened.store.immediate((db) => listCheckpoints(db, input.taskId));
    const row = input.checkpointId
      ? checkpoints.find((item) => item.checkpoint_id === input.checkpointId)
      : checkpoints[0];
    if (!row) return { code: 1, events: [{ type: "error", message: "No checkpoint." }] };
    const conflict = restoreCheckpoint(task.workspace_realpath, row, cas);
    if (conflict.length > 0) {
      return {
        code: 4,
        events: [
          {
            type: "checkpoint_conflict",
            taskId: input.taskId,
            checkpointId: row.checkpoint_id,
            paths: conflict,
          },
        ],
      };
    }
    return {
      code: 0,
      events: [
        { type: "undo", taskId: input.taskId, checkpointId: row.checkpoint_id, status: "restored" },
      ],
    };
  } finally {
    opened.store.close();
  }
}

function restoreCheckpoint(root: string, row: CheckpointRow, cas: CasStore): string[] {
  const manifest = JSON.parse(row.files_manifest_json) as Manifest;
  const conflicts: string[] = [];
  for (const mutation of manifest.mutations) {
    if (hashFile(root, mutation.path) !== mutation.postSha256) conflicts.push(mutation.path);
  }
  if (conflicts.length > 0) return conflicts;
  for (const mutation of manifest.mutations) {
    const entry = manifest.entries.find((item) => item.path === mutation.path);
    const abs = guardedPath(root, mutation.path);
    if (!entry || entry.sha256 === null) {
      rmSync(abs, { force: true });
      continue;
    }
    const bytes = cas.get(entry.sha256);
    mkdirSync(dirname(abs), { recursive: true });
    const fd = openSync(
      abs,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      writeSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
  }
  return [];
}

export async function resumeTask(input: {
  paths: RuntimePaths;
  taskId: string;
  confirm?: readonly { callId: string; choice: "completed" | "skip" | "retry" }[];
  provider?: ModelProvider;
  model?: string;
}): Promise<{ code: number; events: LoopEvent[] }> {
  const opened = openStateStore(join(input.paths.stateDir, "state.sqlite"));
  const events: LoopEvent[] = [];
  try {
    const task = await opened.store.immediate((db) => getTask(db, input.taskId));
    if (!task || !isTaskStatus(task.status)) {
      return { code: 1, events: [{ type: "error", message: `No task ${input.taskId}.` }] };
    }
    const integrity = opened.store.integrityCheck();
    const audit = await opened.store.immediate((db) => listAudit(db));
    const chain = verifyAuditChain(
      audit.map((row) => ({
        auditSeq: row.audit_seq,
        taskId: row.task_id,
        agentId: row.agent_id,
        eventType: row.event_type,
        policySha256: row.policy_sha256,
        payloadJson: row.payload_json,
        prevHash: row.prev_hash,
        rowHash: row.row_hash,
        createdAt: row.created_at,
      })),
    );
    const runningSlots = await opened.store.immediate((db) => countRunningSlots(db));
    if (integrity !== "ok" || !chain.ok || runningSlots > 0) {
      const machine = createTaskStateMachine(input.taskId, task.status);
      if (task.status !== "quarantined") {
        try {
          await machine.transition("quarantined", "integrity", "runtime");
          await opened.store.immediate((db) =>
            updateTaskStatus(db, input.taskId, "quarantined", new Date().toISOString()),
          );
        } catch {
          // The current status cannot enter quarantine. Report it anyway.
        }
      }
      const reason =
        integrity !== "ok"
          ? integrity
          : !chain.ok
            ? chain.reason
            : "running slot without a live process";
      return { code: 1, events: [{ type: "error", message: `Task quarantined: ${reason}` }] };
    }
    const root = task.workspace_realpath;
    const layered = loadLayeredPolicy({
      userPolicyPath: join(input.paths.configDir, "policy.yaml"),
      projectPolicyPath: join(root, ".capsa", "policy.yaml"),
    });
    const sandbox = createSandboxBackend();
    const handle = await sandbox.prepare({
      taskId: input.taskId,
      agentId: AGENT_ID,
      workspaceRoot: root,
      mode: task.mode === "plan" ? "plan" : "exec",
      readOnly: task.mode === "plan",
      maxOutputBytes: layered.policy.maxOutputBytes,
      network: "deny",
    });
    const cas = new CasStore(join(input.paths.stateDir, "cas"));
    const gateway = new SqliteToolGateway({
      store: opened.store,
      cas,
      registry: withPhase5Tools(
        createBuiltinTools(workspaceIo({ root, sandbox, handle })),
        input.paths.configDir,
      ),
      policy: layered.policy,
      policySha256: layered.sha256,
      sandbox,
      sandboxHandle: handle,
      workspaceRoot: root,
      home: homedir(),
      auditChainPath: input.paths.auditChainPath,
      writeLockHeld: true,
    });
    try {
      const plans = await gateway.recoverPendingExecutions(input.taskId);
      for (const plan of plans) {
        events.push({ type: "recovery", ...plan });
      }
      for (const confirm of input.confirm ?? []) {
        const outcome = await gateway.resolveUnknown(confirm.callId, confirm.choice);
        events.push({
          type: "tool",
          name: "resolve",
          status: outcome.status,
          callId: outcome.callId,
          text: outcome.outputText ?? "",
        });
      }
      if (plans.some((plan) => plan.requiresHuman) && (input.confirm ?? []).length === 0) {
        events.push({
          type: "approval_required",
          taskId: input.taskId,
          message: "non-idempotent outcome needs confirmation",
        });
        return { code: 4, events };
      }
      events.push({ type: "done", taskId: input.taskId, status: task.status });
      return { code: 0, events };
    } finally {
      await sandbox.cleanup(handle);
    }
  } finally {
    opened.store.close();
  }
}

export async function statusTask(input: {
  paths: RuntimePaths;
  taskId?: string;
}): Promise<{ code: number; events: LoopEvent[] }> {
  const opened = openStateStore(join(input.paths.stateDir, "state.sqlite"));
  try {
    if (input.taskId) {
      const task = await opened.store.immediate((db) => getTask(db, input.taskId as string));
      if (!task)
        return { code: 1, events: [{ type: "error", message: `No task ${input.taskId}.` }] };
      return { code: 0, events: [{ type: "status", ...task }] };
    }
    const tasks = await opened.store.immediate((db) => listTasks(db));
    return { code: 0, events: tasks.map((task) => ({ type: "status", ...task })) };
  } finally {
    opened.store.close();
  }
}

async function transition(
  input: {
    taskId: string;
    store: ReturnType<typeof openStateStore>["store"];
    machine: ReturnType<typeof createTaskStateMachine>;
  },
  status: "running" | "completed" | "failed" | "cancelled" | "awaiting_approval",
  reason: string,
): Promise<void> {
  await input.machine.transition(status, reason, "runtime");
  await input.store.immediate((db) =>
    updateTaskStatus(db, input.taskId, status, new Date().toISOString()),
  );
}

function pinnedContext(
  taskId: string,
  ledger: readonly {
    item_id: string;
    trust_class: string;
    kind: string;
    text_content: string;
    taint_level: string;
    taint_sources_json: string;
  }[],
  artifacts: readonly ArtifactRow[],
): TaintedMessage[] {
  const pinned: TaintedMessage[] = [];
  for (const item of ledger) {
    const trustClass: TrustClass = item.trust_class === "F" ? "F" : "D";
    pinned.push({
      messageId: item.item_id,
      role: "user",
      trustClass,
      channelKind: item.kind,
      contentText: item.text_content,
      taintLevel: asTaint(item.taint_level),
      taintSources: parseSources(item.taint_sources_json),
    });
  }
  if (artifacts.length > 0) {
    const entries = artifacts.map((row) =>
      manifestEntry({
        artifactId: row.artifact_id,
        kind: row.kind,
        locator: row.origin,
        sha256: row.sha256,
        byteSize: row.byte_size,
        trustClass: asTrust(row.trust_class),
        taintLevel: asTaint(row.taint_level),
      }),
    );
    const taint = inheritContextTaint(
      entries.map((entry) => ({
        id: entry.artifactId,
        taintLevel: entry.taintLevel,
        taintSources: parseSources(
          artifacts.find((row) => row.artifact_id === entry.artifactId)?.taint_sources_json ?? "[]",
        ),
      })),
    );
    pinned.push({
      messageId: `manifest_${taskId}`,
      role: "user",
      trustClass: "L3",
      channelKind: "manifest",
      contentText: entries.map((entry) => manifestHandle(entry)).join("\n"),
      taintLevel: taint.taintLevel,
      taintSources: taint.taintSources,
    });
  }
  return pinned;
}

function asTrust(value: string): TrustClass {
  if (value === "L0" || value === "D" || value === "L2" || value === "F" || value === "L3") {
    return value;
  }
  return "L3";
}

function asTaint(value: string): TaintLevel {
  if (value === "none" || value === "internal" || value === "restricted") return value;
  return "none";
}

function parseSources(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function toTainted(row: MessageRow): TaintedMessage {
  const role =
    row.role === "system" || row.role === "user" || row.role === "assistant" || row.role === "tool"
      ? row.role
      : "tool";
  const trust =
    row.trust_class === "L0" ||
    row.trust_class === "D" ||
    row.trust_class === "L2" ||
    row.trust_class === "F" ||
    row.trust_class === "L3"
      ? row.trust_class
      : "L3";
  return {
    messageId: row.message_id,
    role,
    trustClass: trust,
    contentText: row.content_text,
    taintLevel: asTaint(row.taint_level),
    taintSources: parseSources(row.taint_sources_json),
    ...(row.content_artifact_id ? { contentArtifactId: row.content_artifact_id } : {}),
    ...((row.content_text ?? "").startsWith("[L3 image") ? { channelKind: "image" } : {}),
  };
}

function withPhase5Tools(
  registry: Map<string, ToolDefinition>,
  configDir: string,
): Map<string, ToolDefinition> {
  registry.set("load_skill", {
    name: "load_skill",
    description: "Load a user-level skill body by name.",
    jsonSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: false,
    async execute(_ctx, args) {
      const skill = loadUserSkill(configDir, String(args.name ?? ""));
      return skill.body;
    },
  });
  return registry;
}

function readHostFile(
  root: string,
  relativePath: string,
): { sha256: string | null; bytes: Uint8Array | null } {
  try {
    const abs = guardedPath(root, relativePath);
    const stat = lstatSync(abs);
    if (!stat.isFile()) return { sha256: null, bytes: null };
    const bytes = new Uint8Array(readFileSync(abs));
    return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
  } catch {
    return { sha256: null, bytes: null };
  }
}

function hashFile(root: string, relativePath: string): string | null {
  return readHostFile(root, relativePath).sha256;
}

function guardedPath(root: string, relativePath: string): string {
  if (relativePath.includes("\0") || relativePath.split(/[\\/]/).includes("..")) {
    throw new Error(`Refusing path ${relativePath}.`);
  }
  const abs = join(root, relativePath);
  const parent = dirname(abs);
  const realParent = realpathSync(parent);
  const realRoot = realpathSync(root);
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Refusing path ${relativePath}.`);
  }
  return abs;
}
