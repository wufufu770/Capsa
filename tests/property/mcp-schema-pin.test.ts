import {
  canonicalJson,
  diffMcpToolSets,
  hashMcpToolDefinition,
  hashMcpToolSet,
} from "@capsa/security-kernel";
import { describe, expect, it } from "vitest";

describe("MCP schema pin properties", () => {
  it("is stable under key reordering and detects description or schema drift", () => {
    const left = {
      name: "echo",
      description: "echo text",
      inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } },
    };
    const right = {
      name: "echo",
      description: "echo text",
      inputSchema: { properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" },
    };
    expect(hashMcpToolDefinition(left)).toBe(hashMcpToolDefinition(right));
    expect(hashMcpToolSet([left])).toBe(hashMcpToolSet([right]));
    expect(canonicalJson(left.inputSchema)).toBe(canonicalJson(right.inputSchema));
    expect(diffMcpToolSets([left], [{ ...left, description: "changed" }]).reasons).toContain(
      "mutated:echo",
    );
  });
});
