import type { ToolDefinition } from "@capsa/shared-types";

/**
 * Static tool registry (spec §6.4, ADR-011).
 *
 * Tools are fixed at build time. There is no runtime plugin loading, no MCP
 * server that can inject tools mid-task, and no way for model output to
 * register a new tool. The registry is frozen after construction.
 */
export class StaticToolRegistry {
  private readonly tools: ReadonlyMap<string, ToolDefinition>;

  constructor(tools: readonly ToolDefinition[]) {
    const map = new Map<string, ToolDefinition>();
    for (const tool of tools) {
      if (map.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
      if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool.name)) throw new Error(`invalid tool name: ${tool.name}`);
      map.set(tool.name, tool);
    }
    this.tools = map;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }
}
