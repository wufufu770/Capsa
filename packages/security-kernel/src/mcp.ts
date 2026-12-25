import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { CapsaError, type SandboxBackend, type SandboxHandle } from "@capsa/shared-types";
import { parse as parseYaml } from "yaml";
import { canOpenStdio } from "./platform.js";
import type { IsolatedStdio } from "./stdio.js";

export class McpTrustError extends CapsaError {
  constructor(message: string) {
    super("MCP_TRUST", message);
  }
}

export interface McpServerConfig {
  readonly id: string;
  readonly command: readonly string[];
  readonly pinSha256: string;
  readonly enabled: boolean;
  readonly healthCheckTimeoutMs: number;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpToolOutput {
  readonly trustClass: "L3";
  readonly origin: "mcp";
  readonly serverId: string;
  readonly toolName: string;
  readonly text: string;
  readonly taintLevel: "none";
}

export interface LoadedMcpConfig {
  readonly servers: readonly McpServerConfig[];
  readonly ignoredWorkspaceFiles: readonly string[];
}

const WORKSPACE_MCP_CANDIDATES = [
  ".capsa/mcp.yaml",
  ".capsa/mcp.yml",
  "mcp.yaml",
  ".mcp.yaml",
] as const;

export function hashMcpToolDefinition(tool: McpToolDefinition): string {
  return createHash("sha256").update(canonicalTool(tool)).digest("hex");
}

export function hashMcpToolSet(tools: readonly McpToolDefinition[]): string {
  const ordered = [...tools].sort((left, right) => left.name.localeCompare(right.name));
  return createHash("sha256")
    .update(ordered.map((tool) => canonicalTool(tool)).join("\n"))
    .digest("hex");
}

export function diffMcpToolSets(
  pinned: readonly McpToolDefinition[],
  discovered: readonly McpToolDefinition[],
): { readonly mutated: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  const pinnedMap = new Map(pinned.map((tool) => [tool.name, hashMcpToolDefinition(tool)]));
  const discoveredMap = new Map(discovered.map((tool) => [tool.name, hashMcpToolDefinition(tool)]));
  for (const [name, hash] of pinnedMap) {
    const next = discoveredMap.get(name);
    if (next === undefined) reasons.push(`removed:${name}`);
    else if (next !== hash) reasons.push(`mutated:${name}`);
  }
  for (const name of discoveredMap.keys()) {
    if (!pinnedMap.has(name)) reasons.push(`added:${name}`);
  }
  return { mutated: reasons.length > 0, reasons };
}

export function assertMcpToolPin(
  pinnedHash: string,
  discovered: readonly McpToolDefinition[],
): void {
  const actual = hashMcpToolSet(discovered);
  if (actual !== pinnedHash) {
    throw new McpTrustError(
      `MCP tool definitions changed after pinning (expected ${pinnedHash}, got ${actual}). Refusing to run.`,
    );
  }
}

export function loadMcpConfig(input: {
  readonly configDir: string;
  readonly workspaceRoot: string;
}): LoadedMcpConfig {
  const ignoredWorkspaceFiles: string[] = [];
  for (const relative of WORKSPACE_MCP_CANDIDATES) {
    const candidate = join(input.workspaceRoot, relative);
    if (existsSync(candidate)) ignoredWorkspaceFiles.push(candidate);
  }
  const authority = join(input.configDir, "mcp.yaml");
  if (!existsSync(authority)) {
    return { servers: [], ignoredWorkspaceFiles };
  }
  const parsed = parseYaml(readFileSync(authority, "utf8")) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.mcp_servers)) {
    throw new McpTrustError(`${authority} must contain mcp_servers.`);
  }
  const servers: McpServerConfig[] = [];
  for (const entry of parsed.mcp_servers) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !Array.isArray(entry.command)) {
      throw new McpTrustError("Each MCP server needs id and command.");
    }
    const command = entry.command.map((part) => String(part));
    servers.push({
      id: entry.id,
      command,
      pinSha256: typeof entry.pin_sha256 === "string" ? entry.pin_sha256 : "",
      enabled: entry.enabled === true,
      healthCheckTimeoutMs:
        typeof entry.health_check_timeout_ms === "number" ? entry.health_check_timeout_ms : 3000,
    });
  }
  return { servers, ignoredWorkspaceFiles };
}

export function hashMcpCommand(command: readonly string[], workspaceRoot: string): string {
  const hash = createHash("sha256");
  for (const part of command) {
    hash.update(part);
    hash.update("\0");
    const resolved = resolveCommandPart(part, workspaceRoot);
    if (resolved !== undefined && existsSync(resolved) && lstatSync(resolved).isFile()) {
      hash.update(readFileSync(resolved));
    }
  }
  return hash.digest("hex");
}

export function assertExecutablePin(server: McpServerConfig, workspaceRoot: string): void {
  if (server.pinSha256.length === 0) {
    throw new McpTrustError(`MCP server ${server.id} has no pin_sha256.`);
  }
  const actual = hashMcpCommand(server.command, workspaceRoot);
  if (actual !== server.pinSha256) {
    throw new McpTrustError(
      `MCP server ${server.id} executable hash changed. Reconfirm the pin before starting it.`,
    );
  }
}

export class McpBridge {
  private stdio: IsolatedStdio | undefined;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private reader: Promise<void> | undefined;

  constructor(
    private readonly sandbox: SandboxBackend,
    private readonly handle: SandboxHandle,
  ) {}

  async start(
    server: McpServerConfig,
    workspaceRoot: string,
  ): Promise<readonly McpToolDefinition[]> {
    if (!server.enabled) {
      throw new McpTrustError(`MCP server ${server.id} is disabled.`);
    }
    assertExecutablePin(server, workspaceRoot);
    if (!canOpenStdio(this.sandbox)) {
      throw new McpTrustError("SandboxBackend cannot isolate a stdio MCP server.");
    }
    const caps = await this.sandbox.capabilities();
    if (caps.level === "none") {
      throw new McpTrustError(
        `MCP server ${server.id} refused because sandbox isolation is none (${caps.missing.join(", ")}).`,
      );
    }
    this.stdio = await this.sandbox.openStdio(this.handle, {
      argv: server.command,
      cwd: workspaceRoot,
      timeoutMs: server.healthCheckTimeoutMs,
    });
    this.reader = this.pump();
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "capsa", version: "0.3.0" },
    });
    await this.notify("notifications/initialized", {});
    const listed = (await this.rpc("tools/list", {})) as { tools?: unknown };
    return parseTools(listed.tools);
  }

  async call(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolOutput> {
    const result = (await this.rpc("tools/call", { name: toolName, arguments: args })) as {
      content?: unknown;
    };
    return {
      trustClass: "L3",
      origin: "mcp",
      serverId,
      toolName,
      text: renderMcpContent(result.content),
      taintLevel: "none",
    };
  }

  async close(): Promise<void> {
    await this.stdio?.close();
    this.stdio = undefined;
    await this.reader;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    const waiter = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    await this.stdio?.write(Buffer.from(payload));
    return waiter;
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    await this.stdio?.write(Buffer.from(payload));
  }

  private async pump(): Promise<void> {
    if (!this.stdio) return;
    for await (const chunk of this.stdio.read()) {
      this.buffer += Buffer.from(chunk).toString("utf8");
      let newline = this.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line.length > 0) this.dispatch(line);
        newline = this.buffer.indexOf("\n");
      }
    }
    for (const waiter of this.pending.values()) {
      waiter.reject(new McpTrustError("MCP server closed the stdio channel."));
    }
    this.pending.clear();
  }

  private dispatch(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "number") return;
    const waiter = this.pending.get(parsed.id);
    if (!waiter) return;
    this.pending.delete(parsed.id);
    if (parsed.error !== undefined) {
      waiter.reject(new McpTrustError(`MCP error: ${JSON.stringify(parsed.error)}`));
      return;
    }
    waiter.resolve(parsed.result);
  }
}

export function mcpToolsFromDiscovery(
  serverId: string,
  tools: readonly McpToolDefinition[],
  invoke: (name: string, args: Record<string, unknown>) => Promise<McpToolOutput>,
): {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<McpToolOutput>;
}[] {
  return tools.map((tool) => ({
    name: `mcp__${serverId}__${tool.name}`,
    description: tool.description,
    jsonSchema: tool.inputSchema,
    execute: (args) => invoke(tool.name, args),
  }));
}

function parseTools(value: unknown): McpToolDefinition[] {
  if (!Array.isArray(value)) throw new McpTrustError("MCP tools/list did not return tools.");
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new McpTrustError("MCP tool is missing a name.");
    }
    const schema = isRecord(entry.inputSchema)
      ? entry.inputSchema
      : isRecord(entry.input_schema)
        ? entry.input_schema
        : { type: "object" };
    return {
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      inputSchema: schema,
    };
  });
}

function renderMcpContent(content: unknown): string {
  if (!Array.isArray(content))
    return typeof content === "string" ? content : JSON.stringify(content);
  return content
    .map((item) => {
      if (isRecord(item) && typeof item.text === "string") return item.text;
      return JSON.stringify(item);
    })
    .join("\n");
}

function canonicalTool(tool: McpToolDefinition): string {
  return canonicalJson({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  });
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function resolveCommandPart(part: string, workspaceRoot: string): string | undefined {
  if (part.startsWith("-")) return undefined;
  const candidate = isAbsolute(part) ? part : resolve(workspaceRoot, part);
  try {
    return realpathSync(candidate);
  } catch {
    return existsSync(candidate) ? candidate : undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
