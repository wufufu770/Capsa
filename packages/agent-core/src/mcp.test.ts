import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "./mcp.ts";

const FAKE_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
    ] } });
  } else if (msg.method === "tools/call") {
    if (msg.params.name === "fail") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "tool exploded" }], isError: true } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo:" + (msg.params.arguments?.text ?? "") }] } });
    }
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;

test("MCP stdio client: initialize, listTools, callTool and error propagation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capsa-mcp-test-"));
  const script = join(dir, "server.mjs");
  writeFileSync(script, FAKE_SERVER, "utf8");
  const client = new McpClient({
    id: "fake",
    command: [process.execPath, script],
    cwd: dir,
    timeoutMs: 5000,
  });
  try {
    await client.start();
    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["echo", "fail"]);
    assert.equal(tools[0]!.description, "Echo text");
    assert.deepEqual(tools[0]!.inputSchema.required, ["text"]);

    assert.equal(await client.callTool("echo", { text: "hello" }), "echo:hello");
    await assert.rejects(() => client.callTool("fail", {}), /tool exploded/);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP stdio client: spawn failure and closed client reject requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capsa-mcp-test-"));
  try {
    const missing = new McpClient({ id: "missing", command: [join(dir, "does-not-exist")], cwd: dir, timeoutMs: 2000 });
    await assert.rejects(() => missing.start(), /exited|ENOENT|process error/);
    missing.close();
    await assert.rejects(() => missing.listTools(), /not running|closed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
