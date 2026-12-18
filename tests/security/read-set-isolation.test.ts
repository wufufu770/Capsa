import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { readBeneath } from "@capsa/fork-join";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootForkFixture, type ForkFixture, seedConstraint } from "../fork-fixture.js";

let fixture: ForkFixture;

beforeAll(async () => {
  fixture = await bootForkFixture(seedConstraint);
}, 120_000);

afterAll(() => {
  fixture?.cleanup();
});

describe("read-only branch isolation", () => {
  it("cannot read outside the mounted read set or follow a symlink", async () => {
    const root = join(fixture.directory, "snapshots", fixture.delegated.snapshotId);
    await expect(
      fixture.delegated.session.invoke("read_file", { path: "secrets/key.txt" }),
    ).rejects.toThrow(/read set/i);
    await expect(fixture.delegated.session.invoke("git", { argv: ["status"] })).rejects.toThrow(
      /not available/i,
    );
    await expect(fixture.delegated.session.invoke("bash", {})).rejects.toThrow(/not available/i);
    const listed = String(await fixture.delegated.session.invoke("list_dir", { path: "." }));
    expect(listed).not.toContain("secrets");
    expect(listed).not.toContain("key.txt");
    const found = String(
      await fixture.delegated.session.invoke("search_text", {
        pattern: "super-secret-outside-read-set",
      }),
    );
    expect(found).toBe("");
    await expect(
      fixture.delegated.session.invoke("search_text", { pattern: "(a+)+" }),
    ).rejects.toThrow(/linear/i);
    const page = String(
      await fixture.delegated.session.invoke("read_file", {
        path: "config/db.yaml",
        start_line: 2,
        end_line: 2,
      }),
    );
    expect(page).toContain("engine: postgres");
    mkdirSync(join(root, "src"), { recursive: true });
    symlinkSync("/etc/passwd", join(root, "src", "escape"));
    const probed = await fixture.sandbox.verifyFullLineQuote({
      snapshotId: fixture.delegated.snapshotId,
      items: [{ path: "src/escape", startLine: 1, endLine: 1, quote: "root" }],
    });
    expect(probed[0]?.status).toBe("invalid_ref");
    expect(probed[0]?.linesText).toBeUndefined();
    expect(() => readBeneath(root, "src/escape", 1000)).toThrow(/read set/i);
    expect(() => readBeneath(root, "../secrets/key.txt", 1000)).toThrow(/read set/i);
  }, 120_000);
});
