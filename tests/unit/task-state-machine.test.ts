import {
  createTaskStateMachine,
  InvalidStateTransitionError,
  isLegalTransition,
  TASK_ACTORS,
  TASK_STATUSES,
} from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("TaskStateMachine", () => {
  it("accepts every legal edge and rejects every illegal edge", async () => {
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        for (const actor of TASK_ACTORS) {
          const legal = isLegalTransition(from, to, actor);
          const machine = createTaskStateMachine(`task-${from}`, from);
          if (legal) {
            await machine.transition(to, `move ${from} to ${to}`, actor);
            expect(machine.status).toBe(to);
          } else {
            await expect(machine.transition(to, "denied", actor)).rejects.toBeInstanceOf(
              InvalidStateTransitionError,
            );
            expect(machine.status).toBe(from);
          }
        }
      }
    }
  });

  it("walks the normal path and keeps quarantine behind a user", async () => {
    const machine = createTaskStateMachine("task_1");
    expect(machine.status).toBe("created");
    await machine.transition("running", "start", "runtime");
    await machine.transition("awaiting_approval", "ask", "policy");
    await machine.transition("running", "approved", "user");
    await machine.transition("paused", "pause", "user");
    await machine.transition("running", "resume", "runtime");
    await machine.transition("quarantined", "integrity mismatch", "runtime");
    await expect(machine.transition("running", "auto", "runtime")).rejects.toBeInstanceOf(
      InvalidStateTransitionError,
    );
    await machine.transition("running", "user confirmed", "user");
    await machine.transition("completed", "done", "runtime");
    expect(machine.status).toBe("completed");
  });

  it("requires a reason and does not change status when the reason is blank", async () => {
    const machine = createTaskStateMachine("task_1");
    await expect(machine.transition("running", "   ", "runtime")).rejects.toBeInstanceOf(
      InvalidStateTransitionError,
    );
    expect(machine.status).toBe("created");
  });

  it("rejects a runtime value that is not a status", async () => {
    const machine = createTaskStateMachine("task_1", "running");
    await expect(
      machine.transition("not-a-status" as "running", "bad", "runtime"),
    ).rejects.toBeInstanceOf(InvalidStateTransitionError);
    expect(machine.status).toBe("running");
  });
});
