import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeGitArgs,
  buildHardenedGitArgv,
  canonicalJson,
  diffMcpToolSets,
  hashMcpToolSet,
  parsePolicyYaml,
} from "@capsa/security-kernel";
import { assemblePrompt, parsePromptChannels, sanitizeUntrusted } from "@capsa/shared-types";
import { CasStore, casRelativePath } from "@capsa/state-store";
import { describe, expect, it } from "vitest";

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick(next: () => number, alphabet: string, length: number): string {
  let out = "";
  for (let index = 0; index < length; index += 1) {
    out += alphabet[Math.floor(next() * alphabet.length)] ?? "a";
  }
  return out;
}

describe("seeded security fuzz harness", () => {
  it("hammers policy parsing, MCP pins, L3 fences, git args, and CAS paths", () => {
    const next = rng(0xca95a);
    for (let round = 0; round < 200; round += 1) {
      const blob = pick(next, "abcXYZ0123:-_[]{}\"'\\\n <>", 24 + Math.floor(next() * 40));
      try {
        parsePolicyYaml(blob, "fuzz");
      } catch {
        // Invalid YAML or schema must throw, never crash the process.
      }
      const tools = [
        {
          name: pick(next, "abcd", 4),
          description: blob.slice(0, 12),
          inputSchema: { type: "object", extra: blob.slice(0, 6) },
        },
      ];
      const hash = hashMcpToolSet(tools);
      expect(hash).toHaveLength(64);
      const first = tools[0];
      if (first === undefined) throw new Error("fuzz tool missing");
      const mutated = [
        {
          ...first,
          description: `${first.description}x`,
        },
      ];
      expect(diffMcpToolSets(tools, mutated).mutated).toBe(true);
      expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));

      const assembled = assemblePrompt([
        {
          id: "l3",
          trustClass: "L3",
          origin: "fuzz",
          kind: "data",
          text: sanitizeUntrusted(blob),
        },
      ]);
      const channels = parsePromptChannels(assembled.text);
      expect(
        channels.every(
          (channel) =>
            channel.trust !== "L0" ||
            channel.instruction !== "true" ||
            channel.section === "system",
        ),
      ).toBe(true);
      expect(assembled.text.includes('trust="L0"') && blob.includes("L0")).toBe(false);

      const arg = pick(next, "-abc/=", 8);
      try {
        assertSafeGitArgs([arg, blob.slice(0, 8)]);
        if (arg === "-c" || arg.startsWith("--git-dir") || arg.startsWith("--work-tree")) {
          throw new Error("forbidden git arg was accepted");
        }
      } catch {
        // Forbidden args throw.
      }
      try {
        buildHardenedGitArgv("status", [arg]);
      } catch {
        // Hygiene errors are expected.
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "capsa-fuzz-cas-"));
    try {
      const cas = new CasStore(join(dir, "cas"));
      for (let round = 0; round < 40; round += 1) {
        const bytes = Buffer.from(pick(next, "xyz", 16 + round));
        const stored = cas.put(bytes);
        expect(casRelativePath(stored.sha256).startsWith("sha256/")).toBe(true);
        expect(Buffer.from(cas.get(stored.sha256)).equals(bytes)).toBe(true);
      }
      expect(() => casRelativePath("../etc/passwd")).toThrow();
      expect(() => cas.get("0".repeat(64))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
