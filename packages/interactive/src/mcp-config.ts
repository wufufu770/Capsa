import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { sha256Hex } from "@capsa/state-store";

/**
 * MCP server configuration (`~/.config/capsa/mcp.yaml`).
 *
 * Servers are disabled until explicitly enabled after pinning both the argv
 * array and (when resolvable) the executable hash. Any drift refuses to start.
 */
export interface McpServerEntry {
  id: string;
  command: string[];
  pin_sha256: string;
  exe_sha256?: string;
  /** Pinned hashes of script files referenced by the command argv (absolute path -> sha256). */
  files_sha256?: Record<string, string>;
  enabled: boolean;
  /** Extra environment variables passed to the server process (never CAPSA_HOME). */
  env?: Record<string, string>;
  /** Optional workspace-relative working directory. */
  cwd?: string;
  /** Per-request timeout in milliseconds. */
  timeout_ms?: number;
  /** Explicit opt-in to allow network access inside the MCP sandbox (default false). */
  network?: boolean;
  /** Additional read-only mount paths for the MCP server inside the sandbox. */
  read_only_paths?: string[];
}

export interface McpConfigFile {
  mcp_servers: McpServerEntry[];
}

export interface McpConfigLoadResult {
  config: McpConfigFile;
  warnings: string[];
}

export function mcpConfigPath(configDir: string): string {
  return join(configDir, "mcp.yaml");
}

export function loadMcpConfig(path: string): McpConfigLoadResult {
  const warnings: string[] = [];
  if (!existsSync(path)) return { config: { mcp_servers: [] }, warnings };
  try {
    const parsed = parseYaml(readFileSync(path, "utf8")) as { mcp_servers?: unknown } | null;
    const rawList = Array.isArray(parsed?.mcp_servers) ? (parsed!.mcp_servers as unknown[]) : [];
    const servers: McpServerEntry[] = [];
    for (const raw of rawList) {
      if (typeof raw !== "object" || raw === null) continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== "string" || !Array.isArray(r.command) || r.command.some((c) => typeof c !== "string")) {
        warnings.push("mcp.yaml: invalid server entry skipped");
        continue;
      }
      servers.push({
        id: r.id,
        command: r.command as string[],
        pin_sha256: typeof r.pin_sha256 === "string" ? r.pin_sha256 : "",
        ...(typeof r.exe_sha256 === "string" ? { exe_sha256: r.exe_sha256 } : {}),
        ...(typeof r.files_sha256 === "object" && r.files_sha256 !== null && !Array.isArray(r.files_sha256)
          ? {
              files_sha256: Object.fromEntries(
                Object.entries(r.files_sha256 as Record<string, unknown>).filter(([, v]) => typeof v === "string"),
              ) as Record<string, string>,
            }
          : {}),
        enabled: r.enabled === true,
        ...(typeof r.env === "object" && r.env !== null && !Array.isArray(r.env)
          ? { env: Object.fromEntries(Object.entries(r.env as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v)])) }
          : {}),
        ...(typeof r.cwd === "string" ? { cwd: r.cwd } : {}),
        ...(typeof r.timeout_ms === "number" && r.timeout_ms > 0 ? { timeout_ms: r.timeout_ms } : {}),
        ...(typeof r.network === "boolean" ? { network: r.network } : {}),
        ...(Array.isArray(r.read_only_paths)
          ? { read_only_paths: r.read_only_paths.filter((p): p is string => typeof p === "string" && p.length > 0) }
          : {}),
      });
    }
    return { config: { mcp_servers: servers }, warnings };
  } catch (err) {
    warnings.push(`mcp.yaml: ${err instanceof Error ? err.message : String(err)}`);
    return { config: { mcp_servers: [] }, warnings };
  }
}

export function saveMcpConfig(path: string, data: McpConfigFile): void {
  writeFileSync(path, stringifyYaml(data), "utf8");
}

/** Resolve a command's executable without a shell (PATH lookup for bare names). */
export function resolveExecutable(exe: string, pathEnv: string = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"): string | null {
  if (exe.includes("/") || exe.startsWith(".")) return existsSync(exe) ? exe : null;
  for (const dir of pathEnv.split(":")) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function executableSha256(exe: string): string | undefined {
  const resolved = resolveExecutable(exe);
  if (!resolved) return undefined;
  try {
    return sha256Hex(readFileSync(resolved));
  } catch {
    return undefined;
  }
}

export interface McpPinResult {
  pin_sha256: string;
  exe_sha256?: string;
  files_sha256?: Record<string, string>;
}

/** Pin an MCP server command (argv, executable and any referenced script files) after user review. */
export function pinMcpServer(command: readonly string[], cwd: string = process.cwd()): McpPinResult {
  const pin = sha256Hex(JSON.stringify(command));
  const exe = executableSha256(command[0] ?? "");
  const files: Record<string, string> = {};
  for (const arg of command.slice(1)) {
    if (!arg || arg.startsWith("-")) continue;
    const abs = isAbsolute(arg) ? arg : resolve(cwd, arg);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) files[abs] = sha256Hex(readFileSync(abs));
    } catch {
      // unreadable args are not pinned as files
    }
  }
  return {
    pin_sha256: pin,
    ...(exe ? { exe_sha256: exe } : {}),
    ...(Object.keys(files).length > 0 ? { files_sha256: files } : {}),
  };
}

export function verifyMcpPin(
  entry: Pick<McpServerEntry, "command" | "pin_sha256" | "exe_sha256" | "files_sha256">,
): { ok: boolean; reason?: string } {
  const expected = sha256Hex(JSON.stringify(entry.command));
  if (expected !== entry.pin_sha256) return { ok: false, reason: "command changed since pin" };
  if (entry.exe_sha256) {
    const current = executableSha256(entry.command[0] ?? "");
    if (!current) return { ok: false, reason: "executable missing" };
    if (current !== entry.exe_sha256) return { ok: false, reason: "executable hash changed since pin" };
  }
  if (entry.files_sha256) {
    for (const [file, sha] of Object.entries(entry.files_sha256)) {
      try {
        if (!existsSync(file) || !statSync(file).isFile()) return { ok: false, reason: `pinned file missing: ${file}` };
        if (sha256Hex(readFileSync(file)) !== sha) return { ok: false, reason: `pinned file changed since pin: ${file}` };
      } catch {
        return { ok: false, reason: `pinned file unreadable: ${file}` };
      }
    }
  }
  return { ok: true };
}
