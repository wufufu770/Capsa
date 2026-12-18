import { InvalidStateTransitionError } from "./errors.js";
import { isTaskActor, isTaskStatus, type TaskActor, type TaskStatus } from "./unions.js";

/**
 * Phase 0 transition table.
 * Terminal states can still enter `quarantined` when a later integrity check fails.
 * Leaving `quarantined` requires the user. The runtime cannot resume it.
 */
export const TASK_TRANSITIONS: Readonly<
  Record<TaskStatus, Readonly<Partial<Record<TaskStatus, readonly TaskActor[]>>>>
> = {
  created: {
    running: ["runtime"],
    cancelled: ["user", "runtime"],
  },
  running: {
    awaiting_approval: ["runtime", "policy"],
    paused: ["user", "runtime"],
    completed: ["runtime"],
    cancelled: ["user", "runtime"],
    failed: ["runtime"],
    quarantined: ["runtime"],
  },
  awaiting_approval: {
    running: ["user", "runtime", "policy"],
    paused: ["user"],
    cancelled: ["user", "runtime"],
    failed: ["runtime"],
    quarantined: ["runtime"],
  },
  paused: {
    running: ["user", "runtime"],
    cancelled: ["user", "runtime"],
    failed: ["runtime"],
    quarantined: ["runtime"],
  },
  completed: {
    quarantined: ["runtime"],
  },
  cancelled: {
    quarantined: ["runtime"],
  },
  failed: {
    quarantined: ["runtime"],
  },
  quarantined: {
    running: ["user"],
    cancelled: ["user"],
    failed: ["user"],
  },
};

export function isLegalTransition(from: TaskStatus, to: TaskStatus, actor: TaskActor): boolean {
  const allowed = TASK_TRANSITIONS[from][to];
  return allowed?.includes(actor) ?? false;
}

export interface TaskStateMachine {
  readonly taskId: string;
  readonly status: TaskStatus;
  transition(next: TaskStatus, reason: string, actor: TaskActor): Promise<void>;
}

export function createTaskStateMachine(
  taskId: string,
  status: TaskStatus = "created",
): TaskStateMachine {
  if (taskId.trim().length === 0) {
    throw new InvalidStateTransitionError(status, status, "runtime", "taskId must be non-empty.");
  }
  let current: TaskStatus = status;
  return {
    taskId,
    get status() {
      return current;
    },
    async transition(next: TaskStatus, reason: string, actor: TaskActor): Promise<void> {
      if (reason.trim().length === 0) {
        throw new InvalidStateTransitionError(
          current,
          String(next),
          String(actor),
          "A transition reason must be non-empty.",
        );
      }
      if (!isTaskStatus(next) || !isTaskActor(actor) || !isLegalTransition(current, next, actor)) {
        throw new InvalidStateTransitionError(current, String(next), String(actor));
      }
      current = next;
    },
  };
}
