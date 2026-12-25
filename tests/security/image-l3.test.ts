import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectImage,
  ImageInputError,
  MockModelProvider,
  SqliteModelGateway,
  storeImageArtifact,
} from "@capsa/gateway";
import { expandAtImages } from "@capsa/interactive";
import { builtinPolicy, policySha256 } from "@capsa/security-kernel";
import { CasStore, insertTask, openStateStore } from "@capsa/state-store";
import { describe, expect, it } from "vitest";

const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

describe("multimodal image inputs", () => {
  it("validates magic bytes, stores L3 CAS artifacts, and fences @image", () => {
    const image = detectImage(PNG_1X1);
    expect(image.mime).toBe("image/png");
    expect(image.width).toBe(1);
    expect(image.height).toBe(1);
    expect(() => detectImage(Uint8Array.from([0x00, 0x01, 0x02, 0x03]))).toThrow(ImageInputError);
    const dir = mkdtempSync(join(tmpdir(), "capsa-image-"));
    try {
      const cas = new CasStore(join(dir, "cas"));
      const stored = storeImageArtifact(cas, PNG_1X1, "image/png");
      expect(stored.trustClass).toBe("L3");
      expect(stored.label).toContain("[L3 image");
      expect(cas.get(stored.sha256).byteLength).toBe(PNG_1X1.byteLength);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const expanded = expandAtImages("look @image:shot.png please");
    expect(expanded.refs[0]?.trustClass).toBe("L3");
    expect(expanded.text).toContain("[L3 image · shot.png]");
  });

  it("refuses to drop images when the provider has no vision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capsa-vision-"));
    const opened = openStateStore(join(dir, "state.sqlite"));
    try {
      await opened.store.immediate((db) => {
        insertTask(db, {
          taskId: "task_image",
          title: "image",
          workspaceRealpath: "/work",
          workspaceDev: 1,
          workspaceIno: 1,
          userGoal: "image",
          mode: "exec",
          securityBadge: "Native Secure",
          now: new Date().toISOString(),
        });
      });
      const gateway = new SqliteModelGateway({
        store: opened.store,
        provider: new MockModelProvider([{ kind: "final", text: "nope" }], "local", "mock"),
        policySha256: policySha256(builtinPolicy()),
        auditChainPath: join(dir, "chain.log"),
        limits: { dailyUsd: 20, projectUsd: 100, taskUsd: 20 },
      });
      await expect(
        gateway.complete({
          taskId: "task_image",
          agentId: "main",
          role: "main",
          providerId: "mock",
          modelId: "mock",
          egressClass: "local",
          messages: [
            {
              messageId: "img1",
              role: "user",
              trustClass: "L3",
              channelKind: "image",
              contentText: "[L3 image · 1×1 · art_deadbeef]",
              taintLevel: "none",
              taintSources: ["img1"],
            },
          ],
          maxTaintInContext: "none",
          taintSources: [],
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toThrow(/does not accept image inputs/);
    } finally {
      opened.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
