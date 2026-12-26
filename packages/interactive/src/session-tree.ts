import { canonicalJson, sha256Hex, shortId } from "@capsa/state-store";
import type { Repositories, SessionBranchStatus, TaskRow } from "@capsa/state-store";
import type { SessionService } from "./sessions.ts";

/**
 * Session Tree.
 *
 * A session is a task. `session_tree` records where each session was branched
 * from (parent + forkFromSeq), its branch name and its active/archived status.
 * Sessions without a row (everything created before migration 0008, and plain
 * new tasks) are implicit roots: parent none, status active.
 *
 * Branch histories are independent tasks: creating a branch copies the parent's
 * active history up to the branch point into a new task and never writes to the
 * parent. Shared binary content (image attachments) keeps pointing at the same
 * immutable CAS artifact. Nothing here deletes history; archiving only flips a
 * status flag and requires explicit confirmation.
 */

export interface SessionNode {
  id: string;
  taskId: string;
  parentSessionId?: string;
  forkFromSeq?: number;
  branchName?: string;
  createdAt: number;
  status: SessionBranchStatus;
}

export interface SessionTreeEntry extends SessionNode {
  title: string;
  depth: number;
  messageCount: number;
  isCurrent: boolean;
  children: SessionTreeEntry[];
}

export interface SessionTreeView {
  rootId: string;
  currentId: string;
  roots: SessionTreeEntry[];
  /** Depth-first flattened order (parents before children), for list UIs. */
  flat: SessionTreeEntry[];
}

export interface BranchOrigin {
  session: SessionNode;
  /** Ancestors from the direct parent up to the root. */
  ancestors: SessionNode[];
  rootId: string;
  depth: number;
}

export interface CreateBranchResult {
  sourceSessionId: string;
  newSessionId: string;
  branchName: string;
  forkFromSeq: number;
  copiedMessages: number;
  copiedLedgerItems: number;
}

export type SwitchBranchResult =
  | { ok: true; sessionId: string; restored: boolean; node: SessionNode }
  | { ok: false; reason: "not_found" | "archived_needs_confirmation" | "busy"; message: string; sessionId: string };

export type ArchiveBranchResult =
  | { ok: true; sessionId: string; alreadyArchived: boolean; isCurrent: boolean }
  | { ok: false; reason: "not_found" | "confirmation_required"; message: string; sessionId: string };

export class SessionTreeError extends Error {
  constructor(
    readonly code: "not_found" | "invalid_fork_point" | "invalid_name" | "source_archived",
    message: string,
  ) {
    super(message);
    this.name = "SessionTreeError";
  }
}

export class SessionTreeService {
  constructor(
    private readonly repos: Repositories,
    private readonly sessions: SessionService,
  ) {}

  /** Node for a session; sessions without a stored row are implicit active roots. */
  node(sessionId: string): SessionNode | undefined {
    const task = this.repos.tasks.get(sessionId);
    if (!task) return undefined;
    return this.nodeFromTask(task);
  }

  private nodeFromTask(task: TaskRow): SessionNode {
    const row = this.repos.sessionTree.get(task.task_id);
    const createdAt = row ? row.created_at : Date.parse(task.created_at) || 0;
    const node: SessionNode = {
      id: task.task_id,
      taskId: task.task_id,
      createdAt,
      status: row?.status ?? "active",
    };
    if (row?.parent_session_id && this.repos.tasks.get(row.parent_session_id)) node.parentSessionId = row.parent_session_id;
    if (row?.fork_from_seq !== null && row?.fork_from_seq !== undefined) node.forkFromSeq = row.fork_from_seq;
    const name = row?.branch_name ?? (task.title || undefined);
    if (name) node.branchName = name;
    return node;
  }

  private async appendTreeAudit(taskId: string, eventType: string, payload: Record<string, unknown>): Promise<void> {
    const createdAt = new Date().toISOString();
    const policySha256 = "0".repeat(64);
    const payloadJson = canonicalJson(payload);
    await this.repos.audit
      .appendChained(
        {
          task_id: taskId,
          agent_id: "user",
          event_type: eventType,
          policy_sha256: policySha256,
          payload_json: payloadJson,
          created_at: createdAt,
        },
        (prevHash) =>
          sha256Hex([prevHash, taskId, "user", eventType, policySha256, payloadJson, createdAt].join("\n")),
      )
      .catch(() => undefined);
  }

  private async ensureRow(sessionId: string): Promise<void> {
    const task = this.repos.tasks.get(sessionId);
    if (!task) throw new SessionTreeError("not_found", `session not found: ${sessionId}`);
    await this.repos.sessionTree.insertIfMissing({ sessionId, createdAt: Date.parse(task.created_at) || Date.now() });
  }

  /**
   * Create a branch from `sourceSessionId`. Copies the source's active history
   * up to `forkFromSeq` (inclusive; default: the whole active history) into a
   * new session. The source session is never modified.
   */
  async createBranch(
    sourceSessionId: string,
    opts: { branchName?: string; forkFromSeq?: number; newSessionId?: string } = {},
  ): Promise<CreateBranchResult> {
    const source = this.repos.tasks.get(sourceSessionId);
    if (!source) throw new SessionTreeError("not_found", `session not found: ${sourceSessionId}`);
    const sourceNode = this.nodeFromTask(source);
    if (sourceNode.status === "archived") {
      throw new SessionTreeError("source_archived", `session ${sourceSessionId} is archived; restore it before branching from it`);
    }
    let branchName: string | undefined;
    if (opts.branchName !== undefined) {
      branchName = opts.branchName.trim().slice(0, 80);
      if (!branchName) throw new SessionTreeError("invalid_name", "branch name must not be empty");
    }
    const active = this.repos.messages.listForAgent(sourceSessionId, "main", true);
    const lastSeq = active.length > 0 ? active[active.length - 1]!.seq : -1;
    let forkFromSeq = lastSeq;
    if (opts.forkFromSeq !== undefined) {
      if (!Number.isInteger(opts.forkFromSeq) || opts.forkFromSeq < -1) {
        throw new SessionTreeError("invalid_fork_point", "forkFromSeq must be an integer >= -1");
      }
      if (opts.forkFromSeq > lastSeq) {
        throw new SessionTreeError("invalid_fork_point", `forkFromSeq ${opts.forkFromSeq} is beyond the latest active message #${lastSeq}`);
      }
      forkFromSeq = opts.forkFromSeq;
    }
    const newSessionId = opts.newSessionId ?? shortId("task");
    if (this.repos.tasks.get(newSessionId)) {
      throw new SessionTreeError("invalid_name", `session id already exists: ${newSessionId}`);
    }
    await this.ensureRow(sourceSessionId);
    const name = branchName ?? `branch-${this.repos.sessionTree.children(sourceSessionId).length + 1}`;
    const forked = await this.sessions.fork(sourceSessionId, {
      newTaskId: newSessionId,
      upToSeq: forkFromSeq,
      title: name,
    });
    await this.repos.sessionTree.insertIfMissing({
      sessionId: newSessionId,
      parentSessionId: sourceSessionId,
      forkFromSeq,
      branchName: name,
      createdAt: Date.now(),
    });
    await this.appendTreeAudit(sourceSessionId, "session.fork", {
      sourceSessionId,
      newSessionId,
      branchName: name,
      forkFromSeq,
    });
    return {
      sourceSessionId,
      newSessionId,
      branchName: name,
      forkFromSeq,
      copiedMessages: forked.copiedMessages,
      copiedLedgerItems: forked.copiedLedgerItems,
    };
  }

  /**
   * Record lineage for a session produced by the legacy `/fork` / `/clone`
   * commands, which copy the whole active history. Never overwrites an
   * existing lineage record.
   */
  async recordFork(sourceSessionId: string, newSessionId: string, kind: "fork" | "clone" = "fork"): Promise<void> {
    if (!this.repos.tasks.get(sourceSessionId) || !this.repos.tasks.get(newSessionId)) return;
    await this.ensureRow(sourceSessionId);
    const active = this.repos.messages.listForAgent(newSessionId, "main", true);
    const forkFromSeq = active.length > 0 ? active[active.length - 1]!.seq : -1;
    const branchName = `${kind}-${this.repos.sessionTree.children(sourceSessionId).length + 1}`;
    await this.repos.sessionTree.insertIfMissing({
      sessionId: newSessionId,
      parentSessionId: sourceSessionId,
      forkFromSeq,
      branchName,
      createdAt: Date.now(),
    });
    await this.appendTreeAudit(sourceSessionId, "session.fork", {
      sourceSessionId,
      newSessionId,
      branchName,
      forkFromSeq,
      kind,
    });
  }

  /** Root of the tree containing `sessionId` (cycle-safe). */
  rootOf(sessionId: string): string {
    let current = sessionId;
    const seen = new Set<string>([current]);
    for (;;) {
      const parent = this.repos.sessionTree.get(current)?.parent_session_id;
      if (!parent || seen.has(parent) || !this.repos.tasks.get(parent)) return current;
      seen.add(parent);
      current = parent;
    }
  }

  /** Build the full tree that contains `sessionId`. */
  tree(sessionId: string, currentId: string = sessionId): SessionTreeView {
    if (!this.repos.tasks.get(sessionId)) throw new SessionTreeError("not_found", `session not found: ${sessionId}`);
    const rootId = this.rootOf(sessionId);
    const flat: SessionTreeEntry[] = [];
    const visited = new Set<string>();
    const build = (id: string, depth: number): SessionTreeEntry | undefined => {
      if (visited.has(id)) return undefined;
      visited.add(id);
      const task = this.repos.tasks.get(id);
      if (!task) return undefined;
      const node = this.nodeFromTask(task);
      const entry: SessionTreeEntry = {
        ...node,
        title: task.title,
        depth,
        messageCount: this.repos.messages.listForAgent(id, "main", true).length,
        isCurrent: id === currentId,
        children: [],
      };
      flat.push(entry);
      for (const child of this.repos.sessionTree.children(id)) {
        const c = build(child.session_id, depth + 1);
        if (c) entry.children.push(c);
      }
      return entry;
    };
    const root = build(rootId, 0);
    return { rootId, currentId, roots: root ? [root] : [], flat };
  }

  /** Every tree in a workspace (or all workspaces), roots ordered by creation. */
  forest(workspaceRealpath?: string): SessionTreeEntry[] {
    const tasks = workspaceRealpath ? this.repos.tasks.listByWorkspace(workspaceRealpath, 10000) : this.repos.tasks.list(10000);
    const roots: SessionTreeEntry[] = [];
    const seenRoots = new Set<string>();
    for (const task of tasks) {
      const rootId = this.rootOf(task.task_id);
      if (seenRoots.has(rootId)) continue;
      seenRoots.add(rootId);
      roots.push(...this.tree(rootId, "").roots);
    }
    return roots.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Trace a branch back to its root: direct parent first. */
  origin(sessionId: string): BranchOrigin {
    const node = this.node(sessionId);
    if (!node) throw new SessionTreeError("not_found", `session not found: ${sessionId}`);
    const ancestors: SessionNode[] = [];
    const seen = new Set<string>([sessionId]);
    let parent = node.parentSessionId;
    while (parent && !seen.has(parent)) {
      const p = this.node(parent);
      if (!p) break;
      seen.add(parent);
      ancestors.push(p);
      parent = p.parentSessionId;
    }
    return { session: node, ancestors, rootId: ancestors.length > 0 ? ancestors[ancestors.length - 1]!.id : sessionId, depth: ancestors.length };
  }

  /**
   * Switch the active session to `targetSessionId`. Read-only with respect to
   * history unless an archived target is restored with explicit confirmation.
   */
  async switchBranch(
    targetSessionId: string,
    opts: { busy?: boolean; confirmRestore?: boolean } = {},
  ): Promise<SwitchBranchResult> {
    const node = this.node(targetSessionId);
    if (!node) return { ok: false, reason: "not_found", sessionId: targetSessionId, message: `session not found: ${targetSessionId}` };
    if (opts.busy) {
      return { ok: false, reason: "busy", sessionId: targetSessionId, message: "A turn is still running; cancel it (Ctrl+C) before switching branches." };
    }
    if (node.status === "archived") {
      if (!opts.confirmRestore) {
        return {
          ok: false,
          reason: "archived_needs_confirmation",
          sessionId: targetSessionId,
          message: `branch ${targetSessionId} is archived; confirm to restore it and switch`,
        };
      }
      await this.restoreBranch(targetSessionId);
      return { ok: true, sessionId: targetSessionId, restored: true, node: this.node(targetSessionId)! };
    }
    return { ok: true, sessionId: targetSessionId, restored: false, node };
  }

  /** Restore an archived branch to active. History is untouched. */
  async restoreBranch(sessionId: string): Promise<{ sessionId: string; changed: boolean; node: SessionNode }> {
    await this.ensureRow(sessionId);
    const before = this.repos.sessionTree.get(sessionId)!;
    if (before.status === "active") return { sessionId, changed: false, node: this.node(sessionId)! };
    await this.repos.sessionTree.setStatus(sessionId, "active", null);
    await this.appendTreeAudit(sessionId, "session.restore", { sessionId });
    return { sessionId, changed: true, node: this.node(sessionId)! };
  }

  /**
   * Archive a branch: marks it archived, keeps every message. Requires
   * `confirm: true`; without it nothing changes.
   */
  async archiveBranch(
    sessionId: string,
    opts: { confirm?: boolean; currentSessionId?: string } = {},
  ): Promise<ArchiveBranchResult> {
    const node = this.node(sessionId);
    if (!node) return { ok: false, reason: "not_found", sessionId, message: `session not found: ${sessionId}` };
    const isCurrent = opts.currentSessionId === sessionId;
    if (opts.confirm !== true) {
      return {
        ok: false,
        reason: "confirmation_required",
        sessionId,
        message: isCurrent
          ? `archiving the current branch ${sessionId} requires explicit confirmation`
          : `archiving branch ${sessionId} requires explicit confirmation`,
      };
    }
    if (node.status === "archived") return { ok: true, sessionId, alreadyArchived: true, isCurrent };
    await this.ensureRow(sessionId);
    await this.repos.sessionTree.setStatus(sessionId, "archived", Date.now());
    await this.appendTreeAudit(sessionId, "session.archive", { sessionId, isCurrent });
    return { ok: true, sessionId, alreadyArchived: false, isCurrent };
  }

  async renameBranch(sessionId: string, name: string): Promise<void> {
    const clean = name.trim().slice(0, 80);
    if (!clean) throw new SessionTreeError("invalid_name", "branch name must not be empty");
    await this.ensureRow(sessionId);
    await this.repos.sessionTree.setBranchName(sessionId, clean);
  }
}
