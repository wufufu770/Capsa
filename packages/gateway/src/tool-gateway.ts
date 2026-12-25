import {
  type ApprovalChoice,
  AUDIT_GENESIS,
  appendChainHead,
  auditRowHash,
  type EffectivePolicy,
  evaluateFilesystem,
  evaluateGrants,
  evaluateProcess,
  type GrantView,
  storedGrantDecision,
  toWorkspaceRelative,
} from "@capsa/security-kernel";
import type { SandboxBackend, SandboxHandle } from "@capsa/shared-types";
import {
  CapsaError,
  estimateTokens,
  idempotencyKey,
  manifestHandle,
  maxTaint,
  type PendingRecoveryPlan,
  recoveryActionFor,
  type TaintLevel,
  type ToolCallOutcome,
  type ToolDefinition,
  type ToolGateway,
  type ToolInvokeRequest,
} from "@capsa/shared-types";
import {
  type CasStore,
  finishToolCall,
  getToolCall,
  insertArtifact,
  insertAudit,
  insertGrant,
  insertMessage,
  insertProvenanceEdge,
  insertToolCall,
  latestAudit,
  listGrants,
  listToolCallsByStatus,
  nextMessageSeq,
  revokeGrant,
  type StateStore,
  type ToolCallRow,
} from "@capsa/state-store";
import { isReadOnlyArgv } from "./plan-mode.js";
import { redactPreservingLines } from "./redact.js";

const SPILL_BYTES = 8 * 1024;

function readOnlyPlanProcess(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName !== "run_command") return false;
  const argv = Array.isArray(args.argv) ? args.argv.map((part) => String(part)) : [];
  return isReadOnlyArgv(argv);
}

export interface ToolTextResult {
  readonly text: string;
  readonly bytes?: Uint8Array;
  readonly truncated?: boolean;
  readonly taintLevel?: TaintLevel;
  readonly taintSources?: readonly string[];
}

export interface ToolGatewayOptions {
  readonly store: StateStore;
  readonly cas: CasStore;
  readonly registry: ReadonlyMap<string, ToolDefinition>;
  readonly policy: EffectivePolicy;
  readonly policySha256: string;
  readonly sandbox: SandboxBackend;
  readonly sandboxHandle: SandboxHandle;
  readonly workspaceRoot: string;
  readonly home: string;
  readonly auditChainPath: string;
  readonly writeLockHeld: boolean;
  /** Plan mode may run a read-only process only when the sandbox mount is read-only. */
  readonly sandboxReadOnly?: boolean;
  readonly approval?: (input: {
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
  }) => Promise<ApprovalChoice>;
}

export class SqliteToolGateway implements ToolGateway {
  constructor(private readonly options: ToolGatewayOptions) {}

  async invoke(req: ToolInvokeRequest): Promise<ToolCallOutcome> {
    const tool = this.options.registry.get(req.toolName);
    const key = idempotencyKey(req.taskId, req.agentId, req.callSeq);
    if (!tool)
      return this.deny(req, key, "non_idempotent", "none", `Unknown tool ${req.toolName}.`);
    const planProcess = req.mode === "plan" && readOnlyPlanProcess(tool.name, req.args);
    if (req.mode === "plan" && !tool.allowedInPlanMode && !planProcess) {
      return this.deny(
        req,
        key,
        tool.idempotencyClass,
        "none",
        `${tool.name} is not available while planning.`,
      );
    }
    if (planProcess && this.options.sandboxReadOnly !== true) {
      return this.deny(
        req,
        key,
        tool.idempotencyClass,
        "none",
        "Plan mode refused the process because the sandbox is not mounted read-only.",
      );
    }
    if (tool.requiresWriteLock && !this.options.writeLockHeld) {
      return this.deny(
        req,
        key,
        tool.idempotencyClass,
        "none",
        "The workspace write lock is not held.",
      );
    }
    const decision = this.decide(tool, req.args);
    const grant = await this.matchGrant(req.taskId, decision.actionKind, decision.target);
    if (grant.effect === "deny") {
      return this.deny(req, key, tool.idempotencyClass, decision.taintLevel, grant.reason);
    }
    let allowed = decision.decision === "ALLOW" || grant.effect === "allow";
    if (planProcess && this.options.sandboxReadOnly === true && decision.decision !== "DENY") {
      allowed = true;
    }
    if (!allowed && decision.decision === "ASK" && this.options.approval) {
      const choice = await this.options.approval({
        toolName: tool.name,
        args: req.args,
        reason: decision.reason,
      });
      await this.recordChoice(req.taskId, decision.actionKind, decision.target, choice);
      if (choice === "deny" || choice === "deny_with_reason") {
        return this.deny(req, key, tool.idempotencyClass, decision.taintLevel, choice);
      }
      allowed = true;
    }
    if (!allowed) {
      return this.deny(
        req,
        key,
        tool.idempotencyClass,
        decision.taintLevel,
        decision.decision === "DENY" ? decision.reason : "approval required",
      );
    }
    if (grant.effect === "allow" && grant.consume) await this.consume(grant.grantId);
    const callId = await this.begin(req, tool, key, decision.taintLevel);
    return this.executeCall(req, tool, callId, key, decision.taintLevel, decision.sources);
  }

  async recoverPendingExecutions(taskId: string): Promise<PendingRecoveryPlan[]> {
    const pending = await this.options.store.immediate((db) =>
      listToolCallsByStatus(db, taskId, "pending_exec"),
    );
    const plans: PendingRecoveryPlan[] = [];
    for (const row of pending) {
      plans.push(await this.recoverOne(row));
    }
    return plans;
  }

  async resolveUnknown(
    callId: string,
    choice: "completed" | "skip" | "retry",
    signal: AbortSignal = AbortSignal.timeout(30_000),
  ): Promise<ToolCallOutcome> {
    const row = await this.options.store.immediate((db) => getToolCall(db, callId));
    if (!row || (row.status !== "unknown_outcome" && row.status !== "pending_exec")) {
      throw new CapsaError("UNKNOWN_OUTCOME", `Tool call ${callId} is not waiting for a decision.`);
    }
    if (row.idempotency_class !== "non_idempotent" && row.status === "unknown_outcome") {
      throw new CapsaError(
        "UNKNOWN_OUTCOME",
        "Explicit resolution is only for non-idempotent outcomes.",
      );
    }
    if (choice === "retry") {
      if (row.idempotency_class !== "non_idempotent") {
        throw new CapsaError("UNKNOWN_OUTCOME", "Automatic classes do not take an explicit retry.");
      }
      const tool = this.options.registry.get(row.tool_name);
      if (!tool)
        throw new CapsaError("UNKNOWN_OUTCOME", `Tool ${row.tool_name} is not registered.`);
      const args = JSON.parse(row.args_json) as Record<string, unknown>;
      return this.executeCall(
        {
          taskId: row.task_id,
          agentId: row.agent_id,
          callSeq: row.call_seq,
          toolName: row.tool_name,
          args,
          mode: "exec",
          signal,
        },
        tool,
        row.call_id,
        row.idempotency_key,
        row.taint_level as TaintLevel,
        [],
      );
    }
    const status = choice === "completed" ? "completed" : "failed";
    const now = new Date().toISOString();
    await this.finish(
      row.task_id,
      row.agent_id,
      row.call_id,
      status,
      choice === "skip" ? "skipped by operator" : null,
      null,
      row.taint_level as TaintLevel,
      now,
      `operator ${choice}`,
    );
    return {
      callId: row.call_id,
      status,
      idempotencyKey: row.idempotency_key,
      idempotencyClass: row.idempotency_class as ToolCallOutcome["idempotencyClass"],
      taintLevel: row.taint_level as TaintLevel,
      ...(choice === "skip" ? { denyReason: "skipped by operator" } : {}),
    };
  }

  private async recoverOne(row: ToolCallRow): Promise<PendingRecoveryPlan> {
    const idempotencyClass = row.idempotency_class as PendingRecoveryPlan["idempotencyClass"];
    const action = recoveryActionFor(idempotencyClass);
    const plan: PendingRecoveryPlan = {
      callId: row.call_id,
      idempotencyKey: row.idempotency_key,
      idempotencyClass,
      action,
      requiresHuman: action === "require_human_decision",
    };
    if (idempotencyClass === "non_idempotent") {
      const now = new Date().toISOString();
      await this.finish(
        row.task_id,
        row.agent_id,
        row.call_id,
        "unknown_outcome",
        "crashed before a known outcome",
        null,
        row.taint_level as TaintLevel,
        now,
        "unknown_outcome",
      );
      return plan;
    }
    const tool = this.options.registry.get(row.tool_name);
    const args = JSON.parse(row.args_json) as Record<string, unknown>;
    if (!tool) {
      const now = new Date().toISOString();
      await this.finish(
        row.task_id,
        row.agent_id,
        row.call_id,
        "failed",
        "tool is no longer registered",
        null,
        "none",
        now,
        "recovery failed",
      );
      return plan;
    }
    if (idempotencyClass === "locally_idempotent") {
      const verified = tool.verifyLocalPostState
        ? await tool.verifyLocalPostState(args, this.options.workspaceRoot)
        : false;
      if (verified) {
        const now = new Date().toISOString();
        await this.finish(
          row.task_id,
          row.agent_id,
          row.call_id,
          "completed",
          null,
          null,
          row.taint_level as TaintLevel,
          now,
          "local post-state verified",
        );
        return plan;
      }
    }
    await this.executeCall(
      {
        taskId: row.task_id,
        agentId: row.agent_id,
        callSeq: row.call_seq,
        toolName: row.tool_name,
        args,
        mode: "exec",
        signal: AbortSignal.timeout(30_000),
      },
      tool,
      row.call_id,
      row.idempotency_key,
      row.taint_level as TaintLevel,
      [],
    );
    return plan;
  }

  private decide(
    tool: ToolDefinition,
    args: Record<string, unknown>,
  ): {
    decision: "ALLOW" | "ASK" | "DENY";
    reason: string;
    taintLevel: TaintLevel;
    sources: string[];
    actionKind: string;
    target: string;
  } {
    const vars = { workspace: this.options.workspaceRoot, home: this.options.home };
    if (tool.name === "load_skill") {
      return {
        decision: "ALLOW",
        reason: "User-level skill bodies load on demand.",
        taintLevel: "none",
        sources: [],
        actionKind: "skill.read",
        target: String(args.name ?? ""),
      };
    }
    if (tool.name.startsWith("mcp__")) {
      return {
        decision: this.options.policy.defaultDecision === "DENY" ? "DENY" : "ASK",
        reason: "MCP tools are untrusted and require policy approval.",
        taintLevel: "none",
        sources: [],
        actionKind: "mcp",
        target: tool.name,
      };
    }
    if (tool.name === "run_command") {
      const argv = Array.isArray(args.argv) ? args.argv.map((part) => String(part)) : [];
      const evaluated = evaluateProcess({ policy: this.options.policy, argv });
      return {
        decision: evaluated.decision,
        reason: evaluated.reason,
        taintLevel: evaluated.taintLevel,
        sources: [],
        actionKind: "process",
        target: argv[0] ?? tool.name,
      };
    }
    const rawPath = typeof args.path === "string" ? args.path : ".";
    let relative = rawPath;
    try {
      relative = toWorkspaceRelative(this.options.workspaceRoot, rawPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : "path rejected";
      return {
        decision: "DENY",
        reason: message,
        taintLevel: "none",
        sources: [],
        actionKind: "fs.write",
        target: rawPath,
      };
    }
    const absolute =
      relative === "." ? this.options.workspaceRoot : `${this.options.workspaceRoot}/${relative}`;
    const kind =
      tool.requiresWriteLock || tool.idempotencyClass === "locally_idempotent" ? "write" : "read";
    const evaluated = evaluateFilesystem({
      policy: this.options.policy,
      kind,
      path: absolute,
      vars,
    });
    const restricted = evaluateFilesystem({
      policy: this.options.policy,
      kind: "read",
      path: absolute,
      vars,
    }).taintLevel;
    return {
      decision: evaluated.decision,
      reason: evaluated.reason,
      taintLevel: maxTaint([evaluated.taintLevel, restricted]),
      sources: restricted === "restricted" ? [relative] : [],
      actionKind: kind === "write" ? "fs.write" : "fs.read",
      target: absolute,
    };
  }

  private async matchGrant(taskId: string, actionKind: string, target: string) {
    const now = new Date().toISOString();
    const grants = await this.options.store.immediate((db) => listGrants(db, taskId));
    return evaluateGrants({
      grants: grants.map(toGrantView),
      actionKind,
      target,
      now,
    });
  }

  private async begin(
    req: ToolInvokeRequest,
    tool: ToolDefinition,
    key: string,
    taintLevel: TaintLevel,
  ): Promise<string> {
    const now = new Date().toISOString();
    const written = await this.options.store.immediate((db) => {
      const callId = insertToolCall(db, {
        taskId: req.taskId,
        agentId: req.agentId,
        callSeq: req.callSeq,
        idempotencyKey: key,
        idempotencyClass: tool.idempotencyClass,
        toolName: tool.name,
        argsJson: JSON.stringify(req.args),
        status: "pending_exec",
        taintLevel,
        now,
      });
      const audit = this.appendAudit(
        db,
        req.taskId,
        req.agentId,
        "tool.pending_exec",
        { callId, tool: tool.name, key },
        now,
      );
      return { callId, audit };
    });
    appendChainHead(
      this.options.auditChainPath,
      written.audit.auditSeq,
      written.audit.rowHash,
      now,
    );
    return written.callId;
  }

  private async executeCall(
    req: ToolInvokeRequest,
    tool: ToolDefinition,
    callId: string,
    key: string,
    taintLevel: TaintLevel,
    sources: readonly string[],
  ): Promise<ToolCallOutcome> {
    const now = new Date().toISOString();
    try {
      const raw = await tool.execute(
        {
          taskId: req.taskId,
          agentId: req.agentId,
          callSeq: req.callSeq,
          workspaceRoot: this.options.workspaceRoot,
          mode: req.mode,
          signal: req.signal,
          taint: { taintLevel, taintSources: sources },
          idempotencyKey: key,
        },
        req.args,
      );
      const rendered = renderResult(raw);
      const taint = maxTaint([taintLevel, rendered.taintLevel ?? "none"]);
      const taintSources = [...new Set([...sources, ...(rendered.taintSources ?? [])])];
      const capped = capText(rendered.text, this.options.policy.maxOutputBytes);
      const bytes = rendered.bytes ?? Buffer.from(capped.text);
      const spill = capped.truncated || bytes.byteLength > SPILL_BYTES;
      let artifactId: string | undefined;
      let modelText = capped.text;
      if (spill) {
        const redacted = redactPreservingLines(capped.text);
        const payload = Buffer.from(redacted.text);
        const stored = this.options.cas.put(payload);
        const origin = `tool:${tool.name}`;
        artifactId = await this.options.store.immediate((db) =>
          insertArtifact(db, {
            taskId: req.taskId,
            kind: "tool_output",
            sha256: stored.sha256,
            byteSize: stored.byteSize,
            trustClass: "L3",
            taintLevel: taint,
            taintSources,
            redactedLines: redacted.redactedLines,
            origin,
            now,
          }),
        );
        modelText = manifestHandle({
          artifactId,
          kind: "tool_output",
          locator: origin,
          tokenEstimate: estimateTokens(redacted.text),
          sha256: stored.sha256,
        });
      }
      await this.finish(
        req.taskId,
        req.agentId,
        callId,
        "completed",
        null,
        artifactId ?? null,
        taint,
        now,
        "completed",
        modelText,
        taintSources,
      );
      return {
        callId,
        status: "completed",
        idempotencyKey: key,
        idempotencyClass: tool.idempotencyClass,
        taintLevel: taint,
        ...(artifactId === undefined ? {} : { resultArtifactId: artifactId }),
        outputText: modelText,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "tool failed";
      await this.finish(
        req.taskId,
        req.agentId,
        callId,
        "failed",
        message,
        null,
        taintLevel,
        now,
        "failed",
      );
      return {
        callId,
        status: "failed",
        idempotencyKey: key,
        idempotencyClass: tool.idempotencyClass,
        taintLevel,
        denyReason: message,
        outputText: message,
      };
    }
  }

  private async deny(
    req: ToolInvokeRequest,
    key: string,
    idempotencyClass: ToolCallOutcome["idempotencyClass"],
    taintLevel: TaintLevel,
    reason: string,
  ): Promise<ToolCallOutcome> {
    const now = new Date().toISOString();
    const written = await this.options.store.immediate((db) => {
      const id = insertToolCall(db, {
        taskId: req.taskId,
        agentId: req.agentId,
        callSeq: req.callSeq,
        idempotencyKey: key,
        idempotencyClass,
        toolName: req.toolName,
        argsJson: JSON.stringify(req.args),
        status: "denied",
        denyReason: reason,
        taintLevel,
        now,
      });
      const seq = nextMessageSeq(db, req.taskId, req.agentId);
      insertMessage(db, {
        taskId: req.taskId,
        agentId: req.agentId,
        seq,
        role: "tool",
        trustClass: "L3",
        taintLevel,
        taintSources: [],
        contentText: reason,
        now,
      });
      const audit = this.appendAudit(
        db,
        req.taskId,
        req.agentId,
        "tool.denied",
        { callId: id, reason },
        now,
      );
      return { id, audit };
    });
    appendChainHead(
      this.options.auditChainPath,
      written.audit.auditSeq,
      written.audit.rowHash,
      now,
    );
    const callId = written.id;
    return {
      callId,
      status: "denied",
      idempotencyKey: key,
      idempotencyClass,
      taintLevel,
      denyReason: reason,
      outputText: reason,
    };
  }

  private async finish(
    taskId: string,
    agentId: string,
    callId: string,
    status: string,
    denyReason: string | null,
    artifactId: string | null,
    taintLevel: TaintLevel,
    now: string,
    event: string,
    content: string | null = null,
    taintSources: readonly string[] = [],
  ): Promise<void> {
    const written = await this.options.store.immediate((db) => {
      finishToolCall(db, {
        callId,
        status,
        ...(denyReason === null ? {} : { denyReason }),
        ...(artifactId === null ? {} : { resultArtifactId: artifactId }),
        taintLevel,
        now,
      });
      let messageId: string | null = null;
      if (content !== null) {
        const seq = nextMessageSeq(db, taskId, agentId);
        messageId = insertMessage(db, {
          taskId,
          agentId,
          seq,
          role: "tool",
          trustClass: "L3",
          taintLevel,
          taintSources,
          contentText: content,
          ...(artifactId === null ? {} : { contentArtifactId: artifactId }),
          now,
        });
      }
      if (artifactId !== null) {
        insertProvenanceEdge(db, {
          taskId,
          srcType: "artifact",
          srcId: artifactId,
          dstType: "tool_call",
          dstId: callId,
          relation: "read_into",
          propagatedTaint: taintLevel,
          now,
        });
        if (messageId !== null) {
          insertProvenanceEdge(db, {
            taskId,
            srcType: "artifact",
            srcId: artifactId,
            dstType: "message",
            dstId: messageId,
            relation: "read_into",
            propagatedTaint: taintLevel,
            now,
          });
        }
      }
      return this.appendAudit(db, taskId, agentId, `tool.${event}`, { callId, status }, now);
    });
    appendChainHead(this.options.auditChainPath, written.auditSeq, written.rowHash, now);
  }

  private appendAudit(
    db: Parameters<typeof latestAudit>[0],
    taskId: string,
    agentId: string,
    eventType: string,
    payload: Record<string, unknown>,
    now: string,
  ): { auditSeq: number; rowHash: string } {
    const previous = latestAudit(db);
    const prevHash = previous?.row_hash ?? AUDIT_GENESIS;
    const auditSeq = (previous?.audit_seq ?? 0) + 1;
    const payloadJson = JSON.stringify(payload);
    const rowHash = auditRowHash({
      auditSeq,
      taskId,
      agentId,
      eventType,
      policySha256: this.options.policySha256,
      payloadJson,
      prevHash,
      createdAt: now,
    });
    const inserted = insertAudit(db, {
      taskId,
      agentId,
      eventType,
      policySha256: this.options.policySha256,
      payloadJson,
      prevHash,
      rowHash,
      now,
    });
    if (inserted !== auditSeq) {
      throw new CapsaError("AUDIT_CHAIN", `audit sequence ${inserted} did not match ${auditSeq}.`);
    }
    return { auditSeq, rowHash };
  }

  private async recordChoice(
    taskId: string,
    actionKind: string,
    target: string,
    choice: ApprovalChoice,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.options.store.immediate((db) => {
      const grantId = insertGrant(db, {
        taskId,
        scopePattern: target,
        actionKind,
        decision: storedGrantDecision(choice),
        ...(choice === "deny_with_reason" ? { reason: "denied with reason" } : {}),
        now,
      });
      if (choice === "allow_once") revokeGrant(db, grantId, now);
    });
  }

  private async consume(grantId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.options.store.immediate((db) => {
      revokeGrant(db, grantId, now);
    });
  }
}

function toGrantView(row: {
  grant_id: string;
  scope_pattern: string;
  action_kind: string;
  decision: string;
  reason: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}): GrantView {
  const decision = row.decision;
  if (
    decision !== "allow_once" &&
    decision !== "allow_ttl" &&
    decision !== "deny" &&
    decision !== "deny_with_reason"
  ) {
    throw new CapsaError("GRANT", `Unknown grant decision ${decision}.`);
  }
  return {
    grantId: row.grant_id,
    scopePattern: row.scope_pattern,
    actionKind: row.action_kind,
    decision,
    reason: row.reason,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function renderResult(raw: unknown): ToolTextResult {
  if (typeof raw === "string") return { text: raw };
  if (raw instanceof Uint8Array) return { text: Buffer.from(raw).toString("utf8"), bytes: raw };
  if (isToolText(raw)) return raw;
  return { text: JSON.stringify(raw) ?? "" };
}

function isToolText(value: unknown): value is ToolTextResult {
  return (
    typeof value === "object" && value !== null && "text" in value && typeof value.text === "string"
  );
}

function capText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}
