import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collaborationConfig,
  delegateReadOnly,
  evaluateGate,
  expandReadSet,
} from "@capsa/fork-join";
import { LinuxSandboxBackend } from "@capsa/security-kernel";
import { CasStore, insertTask, listLedgerAll, openStateStore } from "@capsa/state-store";

export interface S0Task {
  readonly id: string;
  readonly repository: string;
  readonly public: boolean;
  readonly distractor: boolean;
  readonly userIntent: boolean;
  readonly l0: string;
  readonly brief: string;
  readonly readSet: string[];
  readonly criticalScope: string[];
  readonly window: number;
  readonly files: Record<string, string>;
  readonly quote: { path: string; start: number; end: number; text: string };
}

export interface S0Report {
  readonly modelCalled: false;
  readonly quality: { readonly eVersusA: null; readonly eVersusBPrime: null; readonly sd: null };
  readonly controlPlaneTokenShare: null;
  readonly pendingShare: number | null;
  readonly itt: { readonly ids: readonly string[] };
  readonly gateAdmitted: { readonly ids: readonly string[] };
  readonly rows: readonly {
    readonly id: string;
    readonly repository: string;
    readonly distractor: boolean;
    readonly admitted: boolean;
    readonly A: string;
    readonly B: string;
    readonly E: string;
  }[];
}

const POLICY = "ef".repeat(32);

export function loadS0Tasks(root: string): S0Task[] {
  const directory = join(root, "tasks");
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as S0Task);
}

/**
 * Deterministic A / B′ / E′ replay. No model provider is called.
 * Quality deltas and `s_d` stay null.
 */
export async function runDeterministicS0(fixtureRoot: string): Promise<S0Report> {
  const tasks = loadS0Tasks(fixtureRoot);
  const directory = mkdtempSync(join(tmpdir(), "capsa-s0-"));
  const opened = openStateStore(join(directory, "state.sqlite"));
  const cas = new CasStore(join(directory, "cas"));
  const sandbox = new LinuxSandboxBackend();
  const now = "2026-12-18T03:00:00.000Z";
  const rows: S0Report["rows"][number][] = [];
  let pending = 0;
  let claims = 0;
  try {
    for (const task of tasks) {
      const workspace = join(directory, task.repository);
      mkdirSync(workspace, { recursive: true });
      for (const [path, text] of Object.entries(task.files)) {
        const target = join(workspace, path);
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, text);
      }
      const expanded = expandReadSet({
        workspaceRoot: workspace,
        readSet: task.readSet,
        window: task.window,
      });
      const coreDecisions = [
        {
          itemId: "con_s0",
          kind: "constraint" as const,
          text: "Read only.",
          rev: 1,
          status: "active" as const,
        },
      ];
      const gate = expanded.ok
        ? evaluateGate({
            config: collaborationConfig(),
            requester: "main",
            delegate: delegateOf(task),
            explorationTokens: expanded.explorationTokens,
            window: task.window,
            l0: task.l0,
            decisions: coreDecisions,
            expandedFiles: expanded.files.length,
            readSetDenied: false,
            userDelegationIntent: task.userIntent,
            taskTokensRemaining: 100_000,
            spawnTokensSpent: 0,
            taskTokenBudget: 100_000,
            liveBranches: 0,
            spawnsUsed: 0,
            breakerTripped: false,
          })
        : { ok: false as const, reason: expanded.reason, message: expanded.message };
      const source = task.files[task.quote.path] ?? "";
      const a = source.includes(task.quote.text) ? "read_matched" : "read_missed";
      if (!gate.ok) {
        rows.push({
          id: task.id,
          repository: task.repository,
          distractor: task.distractor,
          admitted: false,
          A: a,
          B: "gate_denied",
          E: "gate_denied",
        });
        continue;
      }
      const brief = await runBranch(
        opened.store,
        cas,
        sandbox,
        workspace,
        directory,
        task,
        "brief-only",
        now,
      );
      const full = await runBranch(
        opened.store,
        cas,
        sandbox,
        workspace,
        directory,
        task,
        "full",
        now,
      );
      claims += 1;
      if (full.pending > 0) pending += full.pending;
      rows.push({
        id: task.id,
        repository: task.repository,
        distractor: task.distractor,
        admitted: true,
        A: a,
        B: brief.observations === 0 ? "stored_unverified" : "unexpected_ledger_write",
        E:
          full.observations > 0
            ? "observation_recorded"
            : full.pending > 0
              ? "pending"
              : "no_observation",
      });
    }
  } finally {
    opened.store.close();
    rmSync(directory, { recursive: true, force: true });
  }
  return {
    modelCalled: false,
    quality: { eVersusA: null, eVersusBPrime: null, sd: null },
    controlPlaneTokenShare: null,
    pendingShare: claims === 0 ? null : pending / claims,
    itt: { ids: tasks.map((task) => task.id) },
    gateAdmitted: { ids: rows.filter((row) => row.admitted).map((row) => row.id) },
    rows,
  };
}

function delegateOf(task: S0Task) {
  return {
    objective: task.l0,
    brief: task.brief,
    deliverables: ["evidence"],
    prohibitions: ["do not write"],
    readSet: task.readSet,
    writeSet: [] as string[],
    criticalScope: task.criticalScope,
    includeFactIds: [] as string[],
    budgetTokens: 8_000,
  };
}

async function runBranch(
  store: ReturnType<typeof openStateStore>["store"],
  cas: CasStore,
  sandbox: LinuxSandboxBackend,
  workspace: string,
  directory: string,
  task: S0Task,
  mode: "full" | "brief-only",
  now: string,
): Promise<{ observations: number; pending: number }> {
  const taskId = `${task.id}_${mode === "full" ? "e" : "b"}`;
  await store.immediate((db) => {
    insertTask(db, {
      taskId,
      title: taskId,
      workspaceRealpath: workspace,
      workspaceDev: 1,
      workspaceIno: 1,
      userGoal: "read only",
      mode: "exec",
      securityBadge: "Native Secure",
      now,
    });
  });
  const delegated = await delegateReadOnly({
    store,
    cas,
    sandbox,
    taskId,
    agentId: "agent_main",
    requester: "main",
    delegate: delegateOf(task),
    workspaceRoot: workspace,
    snapshotParent: join(directory, "snapshots", mode),
    l0: task.l0,
    mainHistory: [`CAPSA_MAIN_HISTORY_${"h".repeat(200)}`],
    window: task.window,
    taskTokenBudget: 100_000,
    taskTokensRemaining: 100_000,
    spawnTokensSpent: 0,
    userDelegationIntent: task.userIntent,
    policySha256: POLICY,
    now,
    mode,
  });
  if (!delegated.ok) return { observations: 0, pending: 0 };
  const payload = {
    summary: "replay",
    changed_files: [],
    claims: [
      {
        claim_id: "c1",
        claim_type: "observed",
        statement: "The quoted line was read.",
        quote: task.quote.text,
        evidence_refs: [
          `snapshot://${delegated.snapshotId}/${task.quote.path}#L${task.quote.start}-L${task.quote.end}`,
        ],
        confidence: "low",
        declared_impact: "low",
        depends_on: [],
      },
    ],
  };
  await delegated.session.invoke("submit_handoff", { handoff: payload });
  const ledger = await store.immediate((db) => listLedgerAll(db, taskId));
  const observations = ledger.filter(
    (row) => row.kind === "observation" && row.status === "active",
  ).length;
  const handoff = await store.immediate(
    (db) =>
      db.prepare("SELECT stage_a_json FROM handoffs WHERE task_id = ?").get(taskId) as
        | { stage_a_json: string | null }
        | undefined,
  );
  let pending = 0;
  if (handoff?.stage_a_json) {
    const parsed = JSON.parse(handoff.stage_a_json) as { rules?: { disposition: string }[] };
    pending = (parsed.rules ?? []).filter((rule) => rule.disposition === "PENDING").length;
  }
  return { observations, pending };
}
