import { createHash } from "node:crypto";
import { planRecovery } from "@capsa/gateway";
import { IDEMPOTENCY_CLASSES, idempotencyKey, recoveryActionFor } from "@capsa/shared-types";
import { describe, expect, it } from "vitest";

describe("idempotency contract", () => {
  it("hashes task, agent, and call sequence", () => {
    const key = idempotencyKey("task_1", "agent_main", 3);
    const expected = createHash("sha256").update("task_1:agent_main:3", "utf8").digest("hex");
    expect(key).toBe(expected);
    expect(key).toHaveLength(64);
    expect(idempotencyKey("task_1", "agent_main", 3)).toBe(key);
    expect(() => idempotencyKey("task_1", "agent_main", -1)).toThrow(/callSeq/);
    expect(() => idempotencyKey("task_1", "agent_main", 1.5)).toThrow(/callSeq/);
  });

  it("assigns the four recovery actions and never auto-retries a non-idempotent call", () => {
    expect(recoveryActionFor("pure_read")).toBe("auto_retry");
    expect(recoveryActionFor("locally_idempotent")).toBe("verify_local_post_state");
    expect(recoveryActionFor("externally_idempotent")).toBe("retry_with_remote_idempotency_key");
    expect(recoveryActionFor("non_idempotent")).toBe("require_human_decision");
    expect(IDEMPOTENCY_CLASSES).toHaveLength(4);

    const plan = planRecovery({
      callId: "call_1",
      idempotencyKey: idempotencyKey("task_1", "agent_main", 1),
      idempotencyClass: "non_idempotent",
    });
    expect(plan.requiresHuman).toBe(true);
    expect(plan.action).toBe("require_human_decision");
    expect(
      planRecovery({
        callId: "call_2",
        idempotencyKey: "abc",
        idempotencyClass: "pure_read",
      }).requiresHuman,
    ).toBe(false);
  });
});
