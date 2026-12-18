import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CasIntegrityError, CasStore } from "@capsa/state-store";
import { afterEach, describe, expect, it } from "vitest";

describe("CasStore", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  function store(): CasStore {
    const directory = mkdtempSync(join(tmpdir(), "capsa-cas-"));
    directories.push(directory);
    return new CasStore(directory);
  }

  it("puts, gets, and verifies content by sha256", () => {
    const cas = store();
    const bytes = new TextEncoder().encode("capsa snapshot\n");
    const stored = cas.put(bytes);
    expect(stored.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.byteSize).toBe(bytes.byteLength);
    expect(stored.relativePath).toBe(
      `sha256/${stored.sha256.slice(0, 2)}/${stored.sha256.slice(2)}`,
    );
    expect(cas.get(stored.sha256)).toEqual(bytes);
    expect(cas.verify(stored.sha256)).toBe(true);
    expect(cas.put(bytes)).toEqual(stored);
  });

  it("rejects a tampered object", () => {
    const directory = mkdtempSync(join(tmpdir(), "capsa-cas-"));
    directories.push(directory);
    const cas = new CasStore(directory);
    const stored = cas.put(new TextEncoder().encode("original"));
    const [prefix, shard, name] = stored.relativePath.split("/");
    if (prefix === undefined || shard === undefined || name === undefined) {
      throw new Error("unexpected CAS path");
    }
    writeFileSync(join(directory, prefix, shard, name), "tampered");
    expect(cas.verify(stored.sha256)).toBe(false);
    expect(() => cas.get(stored.sha256)).toThrow(CasIntegrityError);
  });
});
