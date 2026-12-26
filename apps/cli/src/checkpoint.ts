import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { sha256Hex, shortId } from "@capsa/state-store";
import type { CheckpointRow, ContentAddressedStore, Repositories } from "@capsa/state-store";
import { appendAudit } from "@capsa/fork-join";

/**
 * Pre-write checkpoints + `capsa undo` (spec §7.9, §9.4).
 *
 * The original bytes of every file a write tool is about to touch are stored
 * in the CAS. `planUndo` compares the current file hash with the expected
 * post-write state (reconstructed from the recorded tool call args and the
 * pre-state) to detect external modification before restoring. `capsa undo`
 * never touches git HEAD, branches, or the staging area.
 */

export interface CheckpointFileEntry {
  path: string;
  existed: boolean;
  preSha256: string | null;
  artifactId: string | null;
}

export interface UndoPlan {
  taskId: string;
  checkpointId: string;
  callId: string | null;
  toolName: string | null;
  files: { path: string; action: "restore" | "delete" | "unchanged"; conflict: boolean; reason?: string }[];
  conflict: boolean;
  restoreCount: number;
}

export class CheckpointService {
  constructor(
    private readonly deps: {
      repos: Repositories;
      cas: ContentAddressedStore;
      workspaceRoot: string;
      idFactory?: (prefix: string) => string;
    },
  ) {}

  private get root(): string {
    return resolve(this.deps.workspaceRoot);
  }

  private resolveTarget(rel: string): string | null {
    if (typeof rel !== "string" || rel.length === 0 || rel.includes("\0")) return null;
    const abs = isAbsolute(rel) ? resolve(rel) : resolve(this.root, rel);
    const relCheck = relative(this.root, abs);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) return null;
    return abs;
  }

  /** Capture the pre-state of the files touched by a write tool. */
  async create(input: { taskId: string; callId: string; toolName: string; args: Record<string, unknown> }): Promise<string> {
    const checkpointId = this.deps.idFactory?.("ckpt") ?? shortId("ckpt");
    const entries: CheckpointFileEntry[] = [];
    for (const rel of extractTargetPaths(input.toolName, input.args)) {
      const abs = this.resolveTarget(rel);
      if (!abs) continue;
      if (existsSync(abs)) {
        const content = readFileSync(abs);
        const manifest = this.deps.cas.put(content, {
          kind: "checkpoint_file",
          origin: `checkpoint:${checkpointId}`,
          trustClass: "L3",
          taintLevel: "none",
        });
        entries.push({ path: rel, existed: true, preSha256: sha256Hex(content), artifactId: manifest.artifactId });
      } else {
        entries.push({ path: rel, existed: false, preSha256: null, artifactId: null });
      }
    }
    await this.deps.repos.checkpoints.add({
      checkpointId,
      taskId: input.taskId,
      callId: input.callId,
      filesManifest: entries.map((e) => JSON.stringify(e)),
    });
    return checkpointId;
  }

  /** Compute an undo plan for the latest checkpoint of a task without writing anything. */
  planUndo(taskId: string): UndoPlan | undefined {
    const row = this.deps.repos.checkpoints.latest(taskId);
    if (!row) return undefined;
    return this.planForRow(row);
  }

  private planForRow(row: CheckpointRow): UndoPlan {
    const entries = parseManifest(row);
    const call = row.call_id ? this.deps.repos.toolCalls.get(row.call_id) : undefined;
    const args = call ? (JSON.parse(call.args_json) as Record<string, unknown>) : {};
    const files: UndoPlan["files"] = [];
    let conflict = false;

    if (call && call.tool_name === "run_command" && entries.length === 0) {
      return {
        taskId: row.task_id,
        checkpointId: row.checkpoint_id,
        callId: row.call_id,
        toolName: call.tool_name,
        files: [],
        conflict: true,
        restoreCount: 0,
      };
    }

    for (const entry of entries) {
      const abs = this.resolveTarget(entry.path);
      if (!abs) {
        conflict = true;
        files.push({ path: entry.path, action: "unchanged", conflict: true, reason: "path escapes workspace" });
        continue;
      }
      const currentSha = existsSync(abs) ? sha256Hex(readFileSync(abs)) : null;
      const preContent = entry.existed && entry.artifactId ? this.deps.cas.getBytes(entry.artifactId) : null;
      const expectedPost = expectedPostSha(call?.tool_name, args, preContent);
      let conflictHere = false;
      let reason: string | undefined;
      if (expectedPost === "unknown") {
        conflictHere = true;
        reason = "post-write state cannot be reconstructed for this tool; confirm before restoring";
      } else if (expectedPost !== null && currentSha !== expectedPost && currentSha !== entry.preSha256) {
        conflictHere = true;
        reason = "file changed outside Capsa since the checkpoint";
      }
      if (conflictHere) conflict = true;
      // Conflicts keep the intended action but are only executed with --yes.
      let action: "restore" | "delete" | "unchanged";
      if (entry.existed) action = currentSha === entry.preSha256 ? "unchanged" : "restore";
      else action = currentSha === null ? "unchanged" : "delete";
      files.push({ path: entry.path, action, conflict: conflictHere, ...(reason ? { reason } : {}) });
    }
    return {
      taskId: row.task_id,
      checkpointId: row.checkpoint_id,
      callId: row.call_id,
      toolName: call?.tool_name ?? null,
      files,
      conflict,
      restoreCount: files.filter((f) => f.action !== "unchanged").length,
    };
  }

  /**
   * Apply an undo plan. When `force` is false, conflict plans are refused
   * (caller should ASK the user; `capsa undo --yes` is the confirmation).
   */
  async applyUndo(plan: UndoPlan, opts: { force?: boolean } = {}): Promise<{ restored: string[]; skipped: number; conflict: boolean }> {
    if (plan.conflict && !opts.force) {
      return { restored: [], skipped: plan.files.length, conflict: true };
    }
    if (plan.toolName === "run_command") {
      await appendAudit(this.deps.repos, {
        taskId: plan.taskId,
        agentId: "user",
        eventType: "checkpoint.undo_refused",
        payload: { checkpointId: plan.checkpointId, reason: "run_command side effects are not file-tracked" },
      });
      return { restored: [], skipped: 0, conflict: true };
    }
    const row = this.deps.repos.checkpoints.get(plan.checkpointId);
    if (!row) return { restored: [], skipped: 0, conflict: false };
    const entries = parseManifest(row);
    const restored: string[] = [];
    let skipped = 0;
    for (const file of plan.files) {
      const entry = entries.find((e) => e.path === file.path);
      if (!entry) continue;
      if (file.action === "unchanged") {
        skipped++;
        continue;
      }
      const abs = this.resolveTarget(entry.path);
      if (!abs) continue;
      if (file.action === "delete") {
        if (existsSync(abs)) unlinkSync(abs);
        restored.push(entry.path);
      } else if (entry.artifactId) {
        const content = this.deps.cas.getBytes(entry.artifactId);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
        restored.push(entry.path);
      }
    }
    await appendAudit(this.deps.repos, {
      taskId: plan.taskId,
      agentId: "user",
      eventType: "checkpoint.undo",
      payload: { checkpointId: plan.checkpointId, restored, skipped, forced: opts.force === true && plan.conflict },
    });
    return { restored, skipped, conflict: false };
  }
}

function parseManifest(row: CheckpointRow): CheckpointFileEntry[] {
  try {
    const raw = JSON.parse(row.files_manifest_json) as unknown[];
    return raw.map((entry) => (typeof entry === "string" ? (JSON.parse(entry) as CheckpointFileEntry) : (entry as CheckpointFileEntry)));
  } catch {
    return [];
  }
}

export function extractTargetPaths(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName !== "write_file" && toolName !== "edit_file") return [];
  const p = args.path ?? args.file_path ?? args.filePath;
  return typeof p === "string" ? [p] : [];
}

/**
 * Expected post-write hash:
 *  - write_file: hash(content)
 *  - edit_file : pre-state with the edit applied
 *  - anything else with manifest entries: "unknown" (requires confirmation)
 *  - no manifest entries: null
 */
function expectedPostSha(toolName: string | undefined, args: Record<string, unknown>, preContent: Buffer | null): string | null | "unknown" {
  if (toolName === "write_file" && typeof args.content === "string") {
    return sha256Hex(Buffer.from(args.content, "utf8"));
  }
  if (toolName === "edit_file" && preContent && typeof args.old_text === "string" && typeof args.new_text === "string") {
    const text = preContent.toString("utf8");
    const replaceAll = args.replace_all === true;
    const next = replaceAll ? text.split(args.old_text).join(args.new_text) : text.replace(args.old_text, args.new_text);
    return sha256Hex(Buffer.from(next, "utf8"));
  }
  if (toolName === "edit_file") return "unknown";
  if (toolName === "run_command") return "unknown";
  return "unknown";
}
