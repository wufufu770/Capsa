import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuiltinTools, unifiedDiff } from "../src/index.ts";

test("unifiedDiff: identical texts produce no diff; changed lines are hunks", () => {
  assert.equal(unifiedDiff("a\nb\n", "a\nb\n"), "");
  const diff = unifiedDiff("alpha\nbravo\ncharlie\n", "alpha\nBRAVO\ncharlie\n");
  assert.match(diff, /^--- a\/file\n\+\+\+ b\/file\n/m);
  assert.match(diff, /@@ -\d+,\d+ \+\d+,\d+ @@/);
  assert.match(diff, /-bravo/);
  assert.match(diff, /\+BRAVO/);
  assert.match(diff, / alpha/);
  assert.match(diff, / charlie/);
});

test("unifiedDiff: distant changes split into separate hunks with context", () => {
  const before = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  const after = before.replace("line 2", "LINE 2").replace("line 35", "LINE 35");
  const diff = unifiedDiff(before, after, { context: 1 });
  assert.equal((diff.match(/^@@ /gm) ?? []).length, 2, diff);
});

test("unifiedDiff: insertion at the start and at the end", () => {
  const start = unifiedDiff("b\nc\n", "a\nb\nc\n");
  assert.match(start, /\+a/);
  const end = unifiedDiff("a\nb\n", "a\nb\nc\n");
  assert.match(end, /\+c/);
});

test("unifiedDiff: output is bounded and honestly marked when truncated", () => {
  const before = Array.from({ length: 400 }, (_, i) => `old ${i}`).join("\n");
  const after = Array.from({ length: 400 }, (_, i) => `new ${i}`).join("\n");
  const diff = unifiedDiff(before, after, { maxLines: 50 });
  assert.equal(diff.split("\n").length, 50);
  assert.match(diff, /diff truncated/);
});

test("write_file/edit_file previewDiff: redacted, path-labeled and empty for no-ops", async () => {
  const root = mkdtempSync(join(tmpdir(), "capsa-diff-"));
  try {
    const tools = createBuiltinTools({
      workspaceRoot: root,
      resolvePath: (rel) => join(root, rel),
      redact: (text) => ({ text: text.replace(/sk-[a-z0-9]+/g, "[REDACTED]"), redactedLines: [] }),
    });
    const write = tools.find((t) => t.name === "write_file")!;
    const edit = tools.find((t) => t.name === "edit_file")!;
    assert.ok(write.previewDiff && edit.previewDiff);

    writeFileSync(join(root, "p.txt"), "one\ntwo sk-secret\n");
    const createDiff = await write.previewDiff!({ path: "p.txt", content: "one\ntwo sk-secret\nthree\n" }, root);
    assert.match(createDiff ?? "", /\+three/);
    assert.match(createDiff ?? "", /p\.txt/);

    const redactedDiff = await edit.previewDiff!({ path: "p.txt", old_text: "two", new_text: "two sk-another" }, root);
    assert.match(redactedDiff ?? "", /\[REDACTED\]/);
    assert.doesNotMatch(redactedDiff ?? "", /sk-another/);

    // No-op edit: nothing changed, so no preview.
    const noop = await edit.previewDiff!({ path: "p.txt", old_text: "one", new_text: "one" }, root);
    assert.equal(noop, undefined);

    // Missing file: no preview, no throw.
    const missing = await edit.previewDiff!({ path: "nope.txt", old_text: "a", new_text: "b" }, root);
    assert.equal(missing, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
