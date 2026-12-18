import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_GENESIS,
  appendChainHead,
  auditRowHash,
  verifyAuditChain,
} from "@capsa/security-kernel";
import { insertAudit, insertTask, listAudit, openStateStore } from "@capsa/state-store";
import { describe, expect, it } from "vitest";

describe("hash-chained audit", () => {
  it("links rows to the previous hash and notices tampering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-audit-"));
    const chain = join(dir, "outside", "chain.log");
    const opened = openStateStore(join(dir, "state.sqlite"));
    try {
      const now = "2026-12-18T00:00:00.000Z";
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_audit",
          title: "audit",
          workspaceRealpath: "/work",
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "audit",
          mode: "exec",
          securityBadge: "Native Secure",
          now,
        });
        let prev = AUDIT_GENESIS;
        for (let seq = 1; seq <= 3; seq += 1) {
          const payloadJson = JSON.stringify({ seq });
          const rowHash = auditRowHash({
            auditSeq: seq,
            taskId: "task_audit",
            agentId: "agent_main",
            eventType: "test",
            policySha256: "a".repeat(64),
            payloadJson,
            prevHash: prev,
            createdAt: now,
          });
          insertAudit(db, {
            taskId: "task_audit",
            agentId: "agent_main",
            eventType: "test",
            policySha256: "a".repeat(64),
            payloadJson,
            prevHash: prev,
            rowHash,
            now,
          });
          appendChainHead(chain, seq, rowHash, now);
          prev = rowHash;
        }
      });
      const rows = await opened.store.immediate((db) => listAudit(db));
      const links = rows.map((row) => ({
        auditSeq: row.audit_seq,
        taskId: row.task_id,
        agentId: row.agent_id,
        eventType: row.event_type,
        policySha256: row.policy_sha256,
        payloadJson: row.payload_json,
        prevHash: row.prev_hash,
        rowHash: row.row_hash,
        createdAt: row.created_at,
      }));
      expect(verifyAuditChain(links)).toEqual({ ok: true });
      expect(readFileSync(chain, "utf8").trim().split("\n")).toHaveLength(3);
      const tampered = links.map((row, index) =>
        index === 1 ? { ...row, payloadJson: '{"seq":99}' } : row,
      );
      expect(verifyAuditChain(tampered).ok).toBe(false);
      const brokenLink = links.map((row, index) =>
        index === 2 ? { ...row, prevHash: "b".repeat(64) } : row,
      );
      expect(verifyAuditChain(brokenLink).ok).toBe(false);
    } finally {
      opened.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
