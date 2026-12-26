import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  ApprovalDecision,
  ApprovalRequest,
  PendingRecoveryPlan,
  PolicyDecision,
  PolicyVerdict,
  ToolCallOutcome,
  ToolDefinition,
  ToolGateway,
  ToolInvokeRequest,
  TaintLevel,
} from "@capsa/shared-types";
import { canonicalJson, type Repositories } from "@capsa/state-store";
import { shortcutId } from "./util.ts";
import { computeIdempotencyKey, recoveryAction } from "./idempotency.ts";
import type { StaticToolRegistry } from "./registry.ts";

export interface ToolGatewayDeps {
  repos: Repositories;
  registry: StaticToolRegistry;
  /** Policy evaluation (security-kernel); injected so the gateway stays testable. */
  evaluate: (req: ToolInvokeRequest, tool: ToolDefinition) => PolicyVerdict;
  /** Request human approval; resolves with a decision (deny on abort). */
  requestApproval: (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;
  /** Persist tool output to the CAS (redacted upstream); returns artifact id and the redacted text for the model context. */
  persistOutput: (input: { callId: string; taskId: string; toolName: string; args?: Record<string, unknown>; content: string }) => Promise<{ artifactId: string; taintLevel: TaintLevel; contextText?: string }>;
  /** Optional checkpoint hook before write tools. */
  checkpoint?: (input: { taskId: string; callId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
  /** Workspace root passed to tools (informational; tools validate paths themselves). */
  workspaceRoot?: string;
  now?: () => string;
  emit?: (outcome: ToolCallOutcome) => void;
  /**
   * Auto-allow mode-level ASK decisions (Claude Code skip mode). Hard policy
   * denies, plan-mode restrictions and destructive operations are never bypassed.
   */
  autoAllowAsk?: () => boolean;
  /** Read and verify cached artifact content for pure_read replay. */
  readArtifact?: (artifactId: string) => string;
  /** Called when a pure_read replay misses (artifact missing/corrupt) and falls back to re-execution. */
  onReplayMiss?: (info: {
    taskId: string;
    agentId: string;
    toolName: string;
    callId: string;
    artifactId?: string;
    reason: string;
  }) => void;
}

/** Max bytes of tool output kept in context; larger output is CAS-only (spec §7.10). */
export const MAX_TOOL_OUTPUT_BYTES = 10 * 1024 * 1024;

/** Truncate to a UTF-8 byte budget without splitting a multibyte character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
}

/**
 * Content hash of a pure read's input state. A cached read is only replayed
 * while the target file is unchanged; otherwise the model would see stale
 * contents after an edit.
 */
function inputStateHash(req: ToolInvokeRequest, tool: ToolDefinition, workspaceRoot: string | undefined): string {
  const path = req.args.path ?? req.args.file_path ?? req.args.filePath;
  if (typeof path !== "string" || path.length === 0) return "";
  const root = workspaceRoot ?? process.cwd();
  try {
    const abs = isAbsolute(path) ? path : resolve(root, path);
    if (!existsSync(abs)) return "missing";
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return "unreadable";
  }
}

/**
 * Operations skip mode still stops on: destructive commands, interpreters,
 * network access, privilege escalation and anything the policy marks as a
 * hard deny-worthy risk. "Unknown executable" alone is not destructive.
 */
export function isDestructiveAsk(req: ToolInvokeRequest, verdict: Pick<PolicyVerdict, "matchedRule" | "reason">): boolean {
  if (req.toolName === "run_command" || req.toolName.startsWith("shell")) {
    const command = typeof req.args.command === "string" ? req.args.command : Array.isArray(req.args.argv) ? req.args.argv.join(" ") : "";
    return /(^|[\s;&|])(sudo|su|doas|dd|mkfs\S*|rm\s+-[a-z]*[rf]|chmod|chown|curl|wget|ssh|scp|rsync|nc|ncat|python\d*|node|bash|sh|zsh|perl|ruby|powershell)(\s|$)/i.test(command);
  }
  if (verdict.matchedRule?.startsWith("network")) return true;
  if (req.toolName === "write_file" || req.toolName === "edit_file") return true;
  if (req.toolName === "delegate") return false;
  return false;
}

/**
 * A tool refused the call for a security reason (e.g. a pre_tool hook).
 * The gateway records it as DENIED, so the run exits with the policy code
 * instead of treating it as an ordinary tool failure.
 */
export class ToolDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDeniedError";
  }
}

export class DefaultToolGateway implements ToolGateway {
  constructor(private readonly deps: ToolGatewayDeps) {}

  async invoke(req: ToolInvokeRequest): Promise<ToolCallOutcome> {
    const started = Date.now();
    const tool = this.deps.registry.get(req.toolName);
    if (!tool) {
      return { callId: shortcutId("call"), status: "denied", decision: "deny", denyReason: `unknown tool: ${req.toolName}`, durationMs: 0, taintLevel: "none" };
    }

    // 1. Policy (never bypassed).
    const verdict = this.deps.evaluate(req, tool);
    if (verdict.decision === "deny") {
      return this.deny(req, verdict, started);
    }
    if (req.mode === "plan" && !tool.allowedInPlanMode) {
      return this.deny(req, { reason: "plan_mode_read_only" }, started);
    }

    const callId = shortcutId("call");
    // Physical call identity: the DB-assigned monotonically increasing seq, so
    // two identical calls in one turn never share a key. (The agent loop passes
    // a turn number that repeats, which used to collide and silently replay.)
    const callSeq = this.deps.repos.toolCalls.nextSeq(req.taskId, req.agentId);
    // Only pure reads may replay a cached result, and only while their input
    // state is unchanged (a file read is keyed by the file's current hash).
    const replayable = tool.idempotencyClass === "pure_read";
    const idempotencyKey = replayable
      ? computeIdempotencyKey({ ...req, callSeq: 0, args: { ...req.args, __input: inputStateHash(req, tool, this.deps.workspaceRoot) } })
      : computeIdempotencyKey({ ...req, callSeq });

    // 2. Replay: a completed pure-read call with the same key returns the cached result.
    const replay = replayable ? this.deps.repos.toolCalls.getByKey(idempotencyKey) : undefined;
    let replayMiss = false;
    if (replay?.status === "completed") {
      const artifactId = replay.result_artifact_id ?? undefined;
      if (this.deps.readArtifact) {
        if (artifactId) {
          try {
            const raw = this.deps.readArtifact(artifactId);
            const outputText = truncateUtf8(raw, MAX_TOOL_OUTPUT_BYTES);
            return {
              callId: replay.call_id,
              status: "completed",
              decision: "allow",
              outputText,
              artifactId,
              durationMs: Date.now() - started,
              taintLevel: replay.taint_level,
              replayed: true,
            };
          } catch (err) {
            replayMiss = true;
            this.deps.onReplayMiss?.({
              taskId: req.taskId,
              agentId: req.agentId,
              toolName: req.toolName,
              callId: replay.call_id,
              artifactId,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        } else {
          replayMiss = true;
          this.deps.onReplayMiss?.({
            taskId: req.taskId,
            agentId: req.agentId,
            toolName: req.toolName,
            callId: replay.call_id,
            reason: "missing_result_artifact_id",
          });
        }
      } else {
        return {
          callId: replay.call_id,
          status: "completed",
          decision: "allow",
          artifactId,
          durationMs: Date.now() - started,
          taintLevel: replay.taint_level,
          replayed: true,
        };
      }
    }
    if (replay?.status === "pending_exec" || replay?.status === "unknown_outcome") {
      return {
        callId: replay.call_id,
        status: "failed",
        decision: "ask",
        denyReason: `previous attempt ${replay.status}; run 'capsa resume' to recover`,
        durationMs: Date.now() - started,
        taintLevel: replay.taint_level,
      };
    }
    // A non-completed cached row (failed/denied) must not be revived by
    // begin(): that left a row stuck in pending_exec under a different call id.
    const storedKey = computeIdempotencyKey({ ...req, callSeq });

    // 3. Approval gate with reusable session grants (spec §9.5).
    if (verdict.decision === "ask" && this.deps.autoAllowAsk?.() === true && !isDestructiveAsk(req, verdict)) {
      // Skip mode: the user opted out of ordinary confirmations. Destructive
      // operations still fall through to the approval card below.
    } else if (verdict.decision === "ask") {
      // The grant scope binds the tool name + SHA-256 of canonicalized full args
      // (so approving `git push` never authorizes `git push --force`), while
      // keeping a human-readable summary for UI display.
      const targetSummary = describeTarget(req.args);
      const argsHash = createHash("sha256").update(canonicalJson(req.args)).digest("hex").slice(0, 16);
      const scopeSummary = `${req.toolName}:${targetSummary}`;
      const scopePattern = `${req.toolName}:${targetSummary}#${argsHash}${verdict.matchedRule ? ` (${verdict.matchedRule})` : ""}`;
      const actionKind = grantActionKind(req.toolName);
      const activeGrant = this.deps.repos.grants.findActive(req.taskId, scopePattern, actionKind, req.agentId);
      const consumed = activeGrant?.decision === "allow_once" ? await this.deps.repos.grants.consumeOnce(activeGrant.grant_id) : false;
      if (activeGrant && (activeGrant.decision !== "allow_once" || consumed)) {
        // A one-shot grant is only honored by the call that actually consumed it.
      } else {
        // Inline diff preview for the approval card (best effort: a tool that
        // cannot preview simply shows no diff).
        let diff: string | undefined;
        if (tool.previewDiff) {
          try {
            diff = await tool.previewDiff(req.args, this.deps.workspaceRoot ?? "");
          } catch {
            diff = undefined;
          }
        }
        const approvalReq: ApprovalRequest = {
          requestId: shortcutId("apr"),
          taskId: req.taskId,
          agentId: req.agentId,
          toolName: req.toolName,
          args: req.args,
          policyReason: verdict.reason,
          ...(diff ? { diff } : {}),
          scopePattern,
          scopeSummary,
          allowTtl: !verdict.dangerous,
          taintLevel: "none",
          createdAt: this.deps.now?.() ?? new Date().toISOString(),
        };
        const decision = await this.deps.requestApproval(approvalReq, req.signal);
        if (decision.decision === "deny" || decision.decision === "deny_with_reason") {
          return this.deny(req, { reason: decision.reason ?? "denied by user" }, started);
        }
        if (decision.decision === "allow_ttl" && approvalReq.allowTtl) {
          const ttlMs = decision.ttlMs ?? 30 * 60 * 1000;
          const nowMs = Date.parse(approvalReq.createdAt);
          await this.deps.repos.grants.add({
            grantId: shortcutId("grant"),
            taskId: req.taskId,
            agentId: req.agentId,
            scopePattern,
            actionKind,
            decision: "allow_ttl",
            expiresAt: new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + ttlMs).toISOString(),
          });
        }
      }
    }

    // 4. Two-phase: pending_exec is durable BEFORE the checkpoint and the side effect.
    await this.deps.repos.toolCalls.begin({
      callId,
      taskId: req.taskId,
      agentId: req.agentId,
      callSeq,
      idempotencyKey: replay || replayMiss ? storedKey : idempotencyKey,
      idempotencyClass: tool.idempotencyClass,
      toolName: req.toolName,
      args: req.args,
    });

    // 5. Checkpoint before writes (after pending_exec so checkpoints.call_id FK is valid).
    if (tool.requiresWriteLock && this.deps.checkpoint) {
      await this.deps.checkpoint({ taskId: req.taskId, callId, toolName: req.toolName, args: req.args });
    }

    let output: unknown;
    try {
      output = await tool.execute(
        {
          taskId: req.taskId,
          agentId: req.agentId,
          callId,
          callSeq,
          workspaceRoot: this.deps.workspaceRoot ?? "",
          mode: req.mode,
          signal: req.signal,
        },
        req.args,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isAbort = req.signal.aborted;
      // A security refusal (pre_tool hook) is a DENIAL, not a tool failure:
      // record it as denied so the run reports the policy exit code.
      if (err instanceof ToolDeniedError) {
        await this.deps.repos.toolCalls.finish(callId, "denied", { denyReason: message.slice(0, 2000) });
        const denied: ToolCallOutcome = { callId, status: "denied", decision: "deny", denyReason: message.slice(0, 2000), durationMs: Date.now() - started, taintLevel: "none" };
        this.deps.emit?.(denied);
        return denied;
      }
      // The abort signal is only raised by an in-process cancellation (user
      // cancel or run timeout), so the outcome is known: record `failed` with a
      // cancelled reason. `unknown_outcome` stays reserved for crashes, where the
      // row is left pending_exec and classified on resume.
      await this.deps.repos.toolCalls.finish(callId, "failed", {
        denyReason: (isAbort ? `cancelled: ${message}` : message).slice(0, 2000),
      });
      return { callId, status: "failed", decision: "allow", denyReason: message.slice(0, 2000), durationMs: Date.now() - started, taintLevel: "none" };
    }

    // 6. Persist output (bounded) and finish the row.
    const text = typeof output === "string" ? output : JSON.stringify(output);
    // Byte-bounded, not UTF-16 code-unit bounded: multibyte text must not
    // exceed the cap or split a surrogate pair.
    const clipped = truncateUtf8(text, MAX_TOOL_OUTPUT_BYTES);
    const persisted = await this.deps.persistOutput({ callId, taskId: req.taskId, toolName: req.toolName, args: req.args, content: clipped });
    await this.deps.repos.toolCalls.finish(callId, "completed", { resultArtifactId: persisted.artifactId, taintLevel: persisted.taintLevel });

    const outcome: ToolCallOutcome = {
      callId,
      status: "completed",
      decision: "allow",
      output,
      outputText: persisted.contextText ?? clipped,
      artifactId: persisted.artifactId,
      durationMs: Date.now() - started,
      taintLevel: persisted.taintLevel,
    };
    this.deps.emit?.(outcome);
    return outcome;
  }

  /**
   * Crash recovery (spec §6.5): pending_exec rows are classified by the four
   * idempotency classes. non_idempotent is never auto-retried.
   */
  async recoverPendingExecutions(taskId: string): Promise<PendingRecoveryPlan[]> {
    const pending = this.deps.repos.toolCalls.pendingForTask(taskId);
    const plans: PendingRecoveryPlan[] = [];
    for (const row of pending) {
      const tool = this.deps.registry.get(row.tool_name);
      const action = recoveryAction(row.idempotency_class);
      if (action === "verify_local" && tool?.verifyLocalPostState) {
        const verified = await tool.verifyLocalPostState(JSON.parse(row.args_json) as Record<string, unknown>, "");
        if (verified) {
          await this.deps.repos.toolCalls.finish(row.call_id, "completed");
          continue;
        }
      }
      plans.push({ callId: row.call_id, toolName: row.tool_name, idempotencyClass: row.idempotency_class, action, args: JSON.parse(row.args_json) });
    }
    return plans;
  }

  private async deny(req: ToolInvokeRequest, verdict: Pick<PolicyVerdict, "reason" | "matchedRule">, started: number): Promise<ToolCallOutcome> {
    const callId = shortcutId("call");
    const callSeq = this.deps.repos.toolCalls.nextSeq(req.taskId, req.agentId);
    try {
      await this.deps.repos.toolCalls.begin({
        callId,
        taskId: req.taskId,
        agentId: req.agentId,
        callSeq,
        idempotencyKey: computeIdempotencyKey(req),
        idempotencyClass: "pure_read",
        toolName: req.toolName,
        args: req.args,
      });
      await this.deps.repos.toolCalls.finish(callId, "denied", { denyReason: verdict.reason });
    } catch {
      // If a row already exists for this key, the denial is still returned to the agent.
    }
    const outcome: ToolCallOutcome = { callId, status: "denied", decision: "deny", denyReason: verdict.reason, durationMs: Date.now() - started, taintLevel: "none" };
    this.deps.emit?.(outcome);
    return outcome;
  }
}

function describeTarget(args: Record<string, unknown>): string {
  const path = args.path ?? args.file_path ?? args.filePath;
  if (typeof path === "string") return path;
  const cmd = args.command ?? args.cmd;
  if (typeof cmd === "string") return cmd.split(/\s+/).slice(0, 2).join(" ");
  return "*";
}

/** Action kind stored with session grants (mirrors PolicyRequest.actionKind). */
function grantActionKind(toolName: string): string {
  if (toolName === "run_command" || toolName === "shell" || toolName === "exec") return "exec";
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "apply_patch") return "write";
  if (toolName === "delegate") return "delegate";
  if (toolName === "submit_handoff") return "handoff";
  return "read";
}

/** Tool outcome decisions in precedence order (deny > ask > allow). */
export function strictestDecision(decisions: PolicyDecision[]): PolicyDecision {
  if (decisions.includes("deny")) return "deny";
  if (decisions.includes("ask")) return "ask";
  return "allow";
}
