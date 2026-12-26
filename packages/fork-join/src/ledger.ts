import type { EvidencePin, LedgerItem, TaintLevel } from "@capsa/shared-types";
import type { Repositories } from "@capsa/state-store";
import { shortId } from "@capsa/state-store";

/**
 * Ledger service (spec §4.4, §5.7).
 *
 * Write paths are deliberately narrow:
 *  - constraints / user_goal : USER only
 *  - decisions               : user or Main (never Stage B)
 *  - observations            : Runtime rule engine (full-line verified) or user
 *  - assertions              : Stage B (reconcile) or user
 *
 * Every mutation bumps the task's monotonic ledger_version; constraint / goal
 * changes also bump constraints_version, which drives `hard_stale` for branches.
 */
export interface LedgerServiceDeps {
  repos: Repositories;
  now?: () => string;
  idFactory?: (prefix: string) => string;
}

export interface NewFactInput {
  textContent: string;
  evidencePins: EvidencePin[];
  dependsOn: string[];
  mergedBy: "runtime" | "stage_b" | "user";
  taintLevel?: TaintLevel;
  taintSources?: string[];
  acceptedFrom?: string;
  ruleId?: string;
}

/**
 * Read-only Task Anchor projection derived solely from tasks, ledger_items and todos.
 * Never persisted independently (single source of truth).
 */
export interface TaskAnchorView {
  taskId: string;
  goal: string;
  constraintsVersion: number;
  ledgerVersion: number;
  constraints: LedgerItem[];
  decisions: LedgerItem[];
  verifiedFacts: LedgerItem[];
  todos: { content: string; status: "pending" | "in_progress" | "completed" | "cancelled" }[];
}

export function formatTaskAnchor(
  anchor: TaskAnchorView,
  opts: { maxFacts?: number; maxFactChars?: number } = {},
): string {
  const maxFacts = opts.maxFacts ?? 15;
  const maxFactChars = opts.maxFactChars ?? 300;
  const lines: string[] = [
    `Task Anchor (constraints_v=${anchor.constraintsVersion}, ledger_v=${anchor.ledgerVersion})`,
  ];
  if (anchor.goal) lines.push(`Goal: ${anchor.goal}`);
  if (anchor.constraints.length > 0) {
    lines.push("Constraints:");
    for (const c of anchor.constraints) lines.push(`- (constraint) ${c.textContent}`);
  }
  if (anchor.decisions.length > 0) {
    lines.push("Decisions:");
    for (const d of anchor.decisions) lines.push(`- (decision) ${d.textContent}`);
  }
  if (anchor.verifiedFacts.length > 0) {
    lines.push("Verified facts:");
    for (const f of anchor.verifiedFacts.slice(0, maxFacts)) {
      const clipped = f.textContent.length > maxFactChars ? `${f.textContent.slice(0, maxFactChars - 3)}...` : f.textContent;
      lines.push(`- (${f.kind}) ${clipped}`);
    }
  }
  if (anchor.todos.length > 0) {
    lines.push("Todos:");
    for (const t of anchor.todos) lines.push(`- [${t.status}] ${t.content}`);
  }
  return lines.join("\n");
}

export interface LedgerSnapshotView {
  version: number;
  constraintsVersion: number;
  userGoal: string;
  constraints: LedgerItem[];
  decisions: LedgerItem[];
  facts: LedgerItem[];
}

export class LedgerService {
  private readonly idFactory: (prefix: string) => string;

  constructor(private readonly deps: LedgerServiceDeps) {
    this.idFactory = deps.idFactory ?? ((prefix) => shortId(prefix));
  }

  private get repo(): Repositories["ledger"] {
    return this.deps.repos.ledger;
  }

  /** User constraint (high-authority D). Bumps constraints_version and ledger_version. */
  async addConstraint(taskId: string, text: string, mergedBy: "user" | "main" = "user"): Promise<LedgerItem> {
    if (mergedBy !== "user") throw new Error("constraints can only be written by the user");
    const itemId = this.idFactory("con");
    await this.repo.insert({ itemId, taskId, trustClass: "D", kind: "constraint", textContent: text, dependsOn: [], mergedBy: "user" });
    await this.deps.repos.tasks.bumpConstraints(taskId);
    await this.deps.repos.tasks.bumpLedger(taskId);
    return this.repo.get(itemId)!;
  }

  /** Non-safety Main decision (D). Stage B is explicitly forbidden (spec §4.2 rule 2 / M15b). */
  async addDecision(
    taskId: string,
    text: string,
    opts: { mergedBy: "main" | "user"; dependsOn?: string[]; rationale?: string } = { mergedBy: "main" },
  ): Promise<LedgerItem> {
    if ((opts.mergedBy as string) === "stage_b") {
      throw new Error("stage_b cannot write decisions (D) - two-hop instruction laundering is blocked");
    }
    const itemId = this.idFactory("dec");
    const textContent = opts.rationale ? `${text}\n(rationale: ${opts.rationale})` : text;
    await this.repo.insert({
      itemId,
      taskId,
      trustClass: "D",
      kind: "decision",
      textContent,
      dependsOn: opts.dependsOn ?? [],
      mergedBy: opts.mergedBy,
    });
    await this.deps.repos.tasks.bumpLedger(taskId);
    return this.repo.get(itemId)!;
  }

  /** Verified observation (F:data-only). Text must be full-line evidence, never a statement. */
  async addObservation(taskId: string, input: Omit<NewFactInput, "mergedBy"> & { mergedBy?: "runtime" | "user" }): Promise<LedgerItem> {
    const mergedBy = input.mergedBy ?? "runtime";
    if ((mergedBy as string) === "stage_b") throw new Error("stage_b cannot write observations");
    if (mergedBy !== "user" && (!Array.isArray(input.evidencePins) || input.evidencePins.length === 0)) {
      throw new Error("cannot write unverified observation without evidence pins into Task Anchor");
    }
    const itemId = this.idFactory("obs");
    await this.repo.insert({
      itemId,
      taskId,
      trustClass: "F",
      kind: "observation",
      textContent: input.textContent,
      evidencePins: input.evidencePins,
      dependsOn: input.dependsOn,
      taintLevel: input.taintLevel ?? "none",
      taintSources: input.taintSources ?? [],
      mergedBy,
    });
    await this.deps.repos.tasks.bumpLedger(taskId);
    return this.repo.get(itemId)!;
  }

  /** Accepted assertion (F:data-only) - only Stage B or the user may write these. */
  async addAssertion(taskId: string, input: Omit<NewFactInput, "mergedBy"> & { mergedBy?: "stage_b" | "user" }): Promise<LedgerItem> {
    const mergedBy = input.mergedBy ?? "stage_b";
    if ((mergedBy as string) === "runtime" || (mergedBy as string) === "main") throw new Error("assertions require Stage B or user acceptance");
    const hasEvidence = Array.isArray(input.evidencePins) && input.evidencePins.length > 0;
    const hasVerifiedDeps = Array.isArray(input.dependsOn) && input.dependsOn.length > 0;
    if (mergedBy !== "user" && !hasEvidence && !hasVerifiedDeps) {
      throw new Error("cannot write unverified assertion without evidence pins into Task Anchor");
    }
    const itemId = this.idFactory("asrt");
    await this.repo.insert({
      itemId,
      taskId,
      trustClass: "F",
      kind: "assertion",
      textContent: input.textContent,
      evidencePins: input.evidencePins,
      dependsOn: input.dependsOn,
      taintLevel: input.taintLevel ?? "none",
      taintSources: input.taintSources ?? [],
      mergedBy,
    });
    await this.deps.repos.tasks.bumpLedger(taskId);
    return this.repo.get(itemId)!;
  }

  /**
   * Revoke an item and cascade `needs_reverify` to every transitive dependent
   * via in-memory BFS over the task's ledger items (spec §5.7).
   */
  async revoke(taskId: string, itemId: string, by: string, reason: string): Promise<{ revoked: string; reverified: string[] }> {
    const item = this.repo.get(itemId);
    if (!item || item.taskId !== taskId) throw new Error(`ledger item not found: ${itemId}`);
    const dependents = this.repo.dependentsOf(taskId, [itemId]).filter((d) => d.status === "active" || d.status === "needs_reverify");
    await this.repo.setStatus(itemId, "revoked", { revokedBy: by, revokeReason: reason });
    const reverified: string[] = [];
    for (const dep of dependents) {
      if (dep.status === "active") {
        await this.repo.setStatus(dep.itemId, "needs_reverify", { revokedBy: by, revokeReason: `upstream revoked: ${itemId}` });
        reverified.push(dep.itemId);
      }
    }
    await this.deps.repos.tasks.bumpLedger(taskId);
    return { revoked: itemId, reverified };
  }

  /** Mark items and all transitive dependents as `needs_reverify` (file changed / freshness failure). */
  async markStale(taskId: string, itemIds: string[], reason: string): Promise<string[]> {
    const seed = itemIds.filter((id) => {
      const item = this.repo.get(id);
      return item && item.taskId === taskId && item.status !== "revoked";
    });
    if (seed.length === 0) return [];
    const all = this.repo.dependentsOf(taskId, seed);
    const targets = [...new Set([...seed, ...all.map((d) => d.itemId)])];
    const changed: string[] = [];
    for (const id of targets) {
      const item = this.repo.get(id);
      if (!item) continue;
      if (item.kind === "constraint") continue;
      if (item.status !== "needs_reverify") {
        await this.repo.setStatus(id, "needs_reverify", { revokeReason: reason });
        changed.push(id);
      }
    }
    if (changed.length > 0) await this.deps.repos.tasks.bumpLedger(taskId);
    return changed;
  }

  /**
   * Current snapshot of active constraints / decisions / facts.
   * `version` is the task's monotonic ledger_version.
   */
  snapshot(taskId: string): LedgerSnapshotView {
    const task = this.deps.repos.tasks.get(taskId);
    const active = this.repo.listActive(taskId).filter((i) => i.status === "active");
    return {
      version: task?.ledger_version ?? 0,
      constraintsVersion: task?.constraints_version ?? 1,
      userGoal: task?.user_goal ?? "",
      constraints: active.filter((i) => i.kind === "constraint"),
      decisions: active.filter((i) => i.kind === "decision"),
      facts: active.filter((i) => i.kind === "observation" || i.kind === "assertion"),
    };
  }

  /**
   * Read-only Task Anchor view projected from tasks + ledger_items + todos.
   * No separate storage; versions mirror tasks.constraints_version and tasks.ledger_version.
   */
  anchor(taskId: string): TaskAnchorView {
    const snap = this.snapshot(taskId);
    const todos = this.deps.repos.todos.list(taskId).map((t) => ({ content: t.content, status: t.status }));
    return {
      taskId,
      goal: snap.userGoal,
      constraintsVersion: snap.constraintsVersion,
      ledgerVersion: snap.version,
      constraints: snap.constraints,
      decisions: snap.decisions,
      verifiedFacts: snap.facts,
      todos,
    };
  }

  /**
   * Bounded list of active verified observations and assertions for Main's system prompt.
   * Revoked or needs_reverify items are excluded automatically.
   */
  activeFactsForPrompt(
    taskId: string,
    opts: { maxItems?: number; maxItemChars?: number; maxTotalChars?: number } = {},
  ): { ledgerVersion: number; items: { itemId: string; kind: "observation" | "assertion"; text: string }[] } {
    const maxItems = opts.maxItems ?? 20;
    const maxItemChars = opts.maxItemChars ?? 400;
    const maxTotalChars = opts.maxTotalChars ?? 4000;
    const snap = this.snapshot(taskId);
    const items: { itemId: string; kind: "observation" | "assertion"; text: string }[] = [];
    let total = 0;
    for (const fact of snap.facts) {
      if (items.length >= maxItems) break;
      if (fact.kind !== "observation" && fact.kind !== "assertion") continue;
      const clipped = fact.textContent.length > maxItemChars ? `${fact.textContent.slice(0, maxItemChars - 3)}...` : fact.textContent;
      if (total + clipped.length > maxTotalChars && items.length > 0) break;
      total += clipped.length;
      items.push({ itemId: fact.itemId, kind: fact.kind, text: clipped });
    }
    return { ledgerVersion: snap.version, items };
  }

  revokeDependents(taskId: string, itemIds: string[]): LedgerItem[] {
    return this.repo.dependentsOf(taskId, itemIds);
  }
}
