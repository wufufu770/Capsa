import { appendAudit } from "@capsa/fork-join";
import { normalizeScopeEntry } from "@capsa/security-kernel";
import type { CliRuntime } from "../runtime.ts";

export class TaskService {
  constructor(private readonly runtime: CliRuntime) {}

  resolve(taskId?: string) {
    return taskId ? this.runtime.repos.tasks.get(taskId) : this.runtime.repos.tasks.listByWorkspace(this.runtime.workspaceReal, 1)[0];
  }

  async setMode(taskId: string, mode: "plan" | "exec"): Promise<void> {
    const task = this.requireTask(taskId);
    await this.runtime.repos.tasks.setMode(task.task_id, mode);
    await appendAudit(this.runtime.repos, {
      taskId: task.task_id,
      agentId: "user",
      eventType: "task.mode",
      payload: { mode },
      policySha256: this.runtime.policyEngine.sha256,
    });
  }

  async setGoal(taskId: string, goal: string): Promise<number> {
    const task = this.requireTask(taskId);
    const clean = goal.trim();
    if (!clean) throw new Error("goal must not be empty");
    const constraintsVersion = await this.runtime.repos.tasks.setGoal(task.task_id, clean);
    await appendAudit(this.runtime.repos, {
      taskId: task.task_id,
      agentId: "user",
      eventType: "goal.set",
      payload: { goal: clean, constraints_version: constraintsVersion },
      policySha256: this.runtime.policyEngine.sha256,
    });
    return constraintsVersion;
  }

  async updateScope(taskId: string, operation: "add" | "rm", rawTarget: string): Promise<{ entry: string; scope: string[]; constraintsVersion: number }> {
    const task = this.requireTask(taskId);
    const entry = normalizeScopeEntry(rawTarget);
    if (!entry) throw new Error(`invalid scope target '${rawTarget}'; expected a domain, IP or CIDR`);
    const current = this.runtime.repos.tasks.getScope(task.task_id);
    const next = operation === "add" ? [...new Set([...current, entry])] : current.filter((item) => item !== entry);
    if (operation === "rm" && next.length === current.length) throw new Error(`${entry} is not in the authorized scope`);
    const constraintsVersion = await this.runtime.repos.tasks.setScope(task.task_id, next);
    await appendAudit(this.runtime.repos, {
      taskId: task.task_id,
      agentId: "user",
      eventType: operation === "add" ? "scope.add" : "scope.rm",
      payload: { target: entry, scope: next, constraints_version: constraintsVersion },
      policySha256: this.runtime.policyEngine.sha256,
    });
    return { entry, scope: next, constraintsVersion };
  }

  private requireTask(taskId: string) {
    const task = this.runtime.repos.tasks.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    return task;
  }
}
