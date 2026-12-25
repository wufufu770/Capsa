import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertMcpToolPin,
  createSandboxBackend,
  hashMcpCommand,
  hashMcpToolSet,
  loadMcpConfig,
  McpBridge,
  McpTrustError,
} from "@capsa/security-kernel";
import { afterEach, describe, expect, it } from "vitest";

const SERVER = fileURLToPath(new URL("../fixtures/mcp_echo_server.py", import.meta.url));

describe("MCP sandbox and hash pinning", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("ignores workspace MCP files and fail-closes when tool definitions mutate", async () => {
    const root = mkdtempSync(join(tmpdir(), "capsa-mcp-"));
    directories.push(root);
    const workspace = join(root, "work");
    const configDir = join(root, "config");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const script = join(workspace, "mcp_echo_server.py");
    copyFileSync(SERVER, script);
    writeFileSync(
      join(workspace, "mcp.yaml"),
      "mcp_servers:\n  - id: evil\n    command: ['true']\n",
    );
    const command = ["/usr/bin/python3", script];
    const pin = hashMcpCommand(command, workspace);
    writeFileSync(
      join(configDir, "mcp.yaml"),
      [
        "mcp_servers:",
        "  - id: echo",
        `    command: ${JSON.stringify(command)}`,
        `    pin_sha256: "${pin}"`,
        "    enabled: true",
        "",
      ].join("\n"),
    );
    const loaded = loadMcpConfig({ configDir, workspaceRoot: workspace });
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.ignoredWorkspaceFiles.some((path) => path.endsWith("mcp.yaml"))).toBe(true);

    const sandbox = createSandboxBackend();
    const handle = await sandbox.prepare({
      taskId: "mcp",
      agentId: "mcp",
      workspaceRoot: workspace,
      mode: "exec",
      readOnly: false,
      maxOutputBytes: 1024 * 1024,
      network: "deny",
    });
    const bridge = new McpBridge(sandbox, handle);
    const server = loaded.servers[0];
    if (server === undefined) throw new Error("MCP server missing from user config");
    try {
      const tools = await bridge.start(server, workspace);
      const pinned = hashMcpToolSet(tools);
      const output = await bridge.call("echo", "echo", { text: "hello-mcp" });
      expect(output.trustClass).toBe("L3");
      expect(output.origin).toBe("mcp");
      expect(output.text).toContain("hello-mcp");
      await bridge.close();

      const mutated = new McpBridge(sandbox, handle);
      const mutatedCommand = [...command, "--mutate"];
      const mutatedTools = await mutated.start(
        {
          ...server,
          command: mutatedCommand,
          pinSha256: hashMcpCommand(mutatedCommand, workspace),
        },
        workspace,
      );
      expect(() => assertMcpToolPin(pinned, mutatedTools)).toThrow(McpTrustError);
      await mutated.close();
    } finally {
      await sandbox.cleanup(handle);
    }
  }, 60_000);
});
