import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type LoopEvent,
  type ProjectGuidanceInput,
  type RuntimePaths,
  resumeTask,
  runTask,
  statusTask,
  type UntrustedContext,
  undoTask,
} from "@capsa/agent-core";
import { resetCircuitBreaker, revokeLedgerItem } from "@capsa/fork-join";
import {
  anthropicProvider,
  detectImage,
  MockModelProvider,
  type MockStep,
  type ModelProvider,
  openAiProvider,
} from "@capsa/gateway";
import { projectGuidanceText, resolveProjectInstruction } from "@capsa/interactive";
import { hashMcpCommand, loadMcpConfig, SecretBroker } from "@capsa/security-kernel";
import { CAPSA_PRODUCT, splitCliChannels } from "@capsa/shared-types";
import { openStateStore } from "@capsa/state-store";
import { runAttachedWorkspace, runTerminalWorkspace } from "@capsa/terminal";

const COMMANDS = ["run", "resume", "undo", "status", "connect", "breaker", "review"] as const;
type CommandName = (typeof COMMANDS)[number];

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export function readCliVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
    version?: string;
  };
  return manifest.version ?? "0.1.0-phase1";
}

export function formatVersion(version = readCliVersion()): string {
  return `${CAPSA_PRODUCT.cli} ${version}\n`;
}

export function helpText(): string {
  return [
    `${CAPSA_PRODUCT.cli} — ${CAPSA_PRODUCT.subtitle}`,
    "",
    "Usage:",
    `  ${CAPSA_PRODUCT.cli} run -p "<prompt>" [--context <data>] [--file <path>] [--image <path>] [--stdin] [--keep-instruction] [--output jsonl|text] [--workspace <path>] [--provider mock|openai|anthropic] [--model <id>]`,
    `  ${CAPSA_PRODUCT.cli} resume <task-id> [--confirm <call-id>=completed|skip|retry]`,
    `  ${CAPSA_PRODUCT.cli} undo <task-id> [--checkpoint <id>]`,
    `  ${CAPSA_PRODUCT.cli} status [<task-id>]`,
    `  ${CAPSA_PRODUCT.cli} breaker reset <task-id>`,
    `  ${CAPSA_PRODUCT.cli} review revoke <task-id> <item-id> [--reason <text>]`,
    `  ${CAPSA_PRODUCT.cli} connect --provider <id> --api-key-file <path> [--keychain off]`,
    `  ${CAPSA_PRODUCT.cli} connect --provider <id> --api-key-env <NAME> --non-interactive`,
    `  ${CAPSA_PRODUCT.cli} connect mcp list|health`,
    "",
    `Running ${CAPSA_PRODUCT.cli} with no subcommand opens the interactive terminal workspace.`,
    "run, resume, undo, and status stay headless and do not open the workspace.",
    "connect stores provider credentials in the OS keychain or an encrypted file. It never prints the secret.",
    "",
    `Config directory: ${CAPSA_PRODUCT.configDir}`,
    `Project policy: ${CAPSA_PRODUCT.projectPolicyPath}`,
    `Instruction file: ${CAPSA_PRODUCT.instructionFile} (compatible with ${CAPSA_PRODUCT.compatibleInstructionFile}).`,
    "",
  ].join("\n");
}

export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  const parsed = parseArgv(argv);
  if (parsed.help || parsed.command === "help") {
    io.stdout(helpText());
    return 0;
  }
  if (parsed.version && parsed.command === undefined) {
    io.stdout(formatVersion());
    return 0;
  }
  if (parsed.command === undefined) {
    if (io === defaultIo && process.stdin.isTTY === true && process.stdout.isTTY === true) {
      return runAttachedWorkspace();
    }
    return runTerminalWorkspace({
      log: (line) => {
        io.stdout(`${line}\n`);
      },
    });
  }
  if (parsed.command === undefined || !isCommand(parsed.command)) {
    io.stderr(`Unknown command: ${parsed.command ?? "(none)"}\n`);
    io.stderr(`Run ${CAPSA_PRODUCT.cli} --help to see commands.\n`);
    return 1;
  }
  if (parsed.version) {
    io.stdout(formatVersion());
    return 0;
  }
  if (parsed.command === "connect") {
    if (parsed.positionals[1] === "mcp") return connectMcpCommand(parsed, io);
    return connectCommand(parsed, io);
  }
  if (parsed.command === "breaker" || parsed.command === "review") {
    return forkCommand(parsed, io);
  }
  try {
    const paths = runtimePaths(parsed);
    if (parsed.command === "run") {
      const prompt = parsed.options.p ?? parsed.options.prompt;
      if (!prompt) {
        io.stderr("run requires -p <prompt>.\n");
        return 1;
      }
      const prepared = await prepareRunInput(parsed, paths, prompt, io);
      const result = await runTask({
        paths,
        prompt: prepared.prompt,
        provider: buildProvider(parsed),
        model: parsed.options.model ?? "mock",
        signal: AbortSignal.timeout(120_000),
        ...(prepared.untrusted.length > 0 ? { untrusted: prepared.untrusted } : {}),
        ...(prepared.projectGuidance ? { projectGuidance: prepared.projectGuidance } : {}),
        ...(prepared.images.length > 0 ? { images: prepared.images } : {}),
      });
      emit(io, result.events, parsed.options.output ?? "text");
      return result.code;
    }
    if (parsed.command === "resume") {
      const taskId = parsed.positionals[1];
      if (!taskId) {
        io.stderr("resume requires a task id.\n");
        return 1;
      }
      const result = await resumeTask({
        paths,
        taskId,
        confirm: parseConfirm(parsed.options.confirm),
        provider: buildProvider(parsed),
        model: parsed.options.model ?? "mock",
      });
      emit(io, result.events, parsed.options.output ?? "text");
      return result.code;
    }
    if (parsed.command === "undo") {
      const taskId = parsed.positionals[1];
      if (!taskId) {
        io.stderr("undo requires a task id.\n");
        return 1;
      }
      const result = await undoTask({
        paths,
        taskId,
        ...(parsed.options.checkpoint === undefined
          ? {}
          : { checkpointId: parsed.options.checkpoint }),
      });
      emit(io, result.events, parsed.options.output ?? "text");
      return result.code;
    }
    const result = await statusTask({
      paths,
      ...(parsed.positionals[1] === undefined ? {} : { taskId: parsed.positionals[1] }),
    });
    emit(io, result.events, parsed.options.output ?? "text");
    return result.code;
  } catch (error) {
    const message = error instanceof Error ? error.message : "command failed";
    io.stderr(`${message}\n`);
    return 1;
  }
}

async function prepareRunInput(
  parsed: Parsed,
  paths: RuntimePaths,
  prompt: string,
  io: CliIo,
): Promise<{
  prompt: string;
  untrusted: UntrustedContext[];
  projectGuidance?: ProjectGuidanceInput;
  images: { bytes: Uint8Array; mime?: string }[];
}> {
  const images = parsed.options.image ? [readImageAttachment(parsed.options.image)] : [];
  const fileText = parsed.options.file ? readUntrustedFile(parsed.options.file) : undefined;
  const stdin = parsed.options.stdin === "1" ? await readStdinText() : undefined;
  const split = splitCliChannels({
    positional: prompt,
    ...(parsed.options.context === undefined ? {} : { context: parsed.options.context }),
    ...(fileText === undefined ? {} : { fileText }),
    ...(stdin === undefined || stdin.length === 0 ? {} : { stdin }),
    keepInstruction: parsed.options["keep-instruction"] === "1",
  });
  if (split.notice) io.stderr(`${split.notice}\n`);
  const instruction = split.channels.find((channel) => channel.trustClass === "L0");
  const untrusted = split.channels
    .filter((channel) => channel.trustClass === "L3")
    .map((channel) => ({ origin: channel.origin, text: channel.text }));
  const guidance = resolveProjectInstruction(paths.workspace, paths.configDir);
  if (guidance.confirmBar.length > 0 && guidance.needsConfirm)
    io.stderr(`${guidance.confirmBar}\n`);
  let projectGuidance: ProjectGuidanceInput | undefined;
  if (guidance.status === "ready" && guidance.file) {
    projectGuidance = {
      trustClass: guidance.trustClass === "D" ? "D" : "L3",
      origin: "project_doc",
      text: projectGuidanceText(guidance.file, guidance.trustClass),
    };
  }
  const l0 = instruction?.text ?? "";
  const fallback = untrusted.length > 0 ? "See the attached untrusted data." : prompt;
  return {
    prompt: l0.length > 0 ? l0 : fallback,
    untrusted,
    images,
    ...(projectGuidance ? { projectGuidance } : {}),
  };
}

function readImageAttachment(path: string): { bytes: Uint8Array; mime?: string } {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Refusing to follow symlink ${path}.`);
  if (!stat.isFile()) throw new Error(`Not a file: ${path}.`);
  const bytes = new Uint8Array(readFileSync(path));
  detectImage(bytes);
  return { bytes };
}

function readUntrustedFile(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Refusing to follow symlink ${path}.`);
  if (!stat.isFile()) throw new Error(`Not a file: ${path}.`);
  if (stat.size > 1_048_576) throw new Error(`File exceeds 1MB: ${path}.`);
  return readFileSync(path, "utf8");
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY === true) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > 1_048_576) break;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function emit(io: CliIo, events: readonly LoopEvent[], output: string): void {
  if (output === "jsonl") {
    for (const event of events) io.stdout(`${JSON.stringify(event)}\n`);
    return;
  }
  for (const event of events) io.stdout(`${formatEvent(event)}\n`);
}

function formatEvent(event: LoopEvent): string {
  if (event.type === "message") return `${String(event.role)}: ${String(event.text ?? "")}`;
  if (event.type === "tool")
    return `tool ${String(event.name)} ${String(event.status)} ${String(event.text ?? "")}`;
  if (event.type === "error") return `error: ${String(event.message ?? "")}`;
  if (event.type === "warning") return `warning: ${String(event.message ?? "")}`;
  if (event.type === "done") return `done ${String(event.taskId)} ${String(event.status)}`;
  if (event.type === "task")
    return `task ${String(event.taskId)} ${String(event.status)} ${String(event.badge)}`;
  if (event.type === "status")
    return `status ${String(event.task_id)} ${String(event.status)} ${String(event.security_badge)}`;
  return JSON.stringify(event);
}

function runtimePaths(parsed: Parsed): RuntimePaths {
  const home = homedir();
  return {
    stateDir: process.env.CAPSA_STATE_DIR ?? join(home, ".local", "share", "capsa"),
    configDir: process.env.CAPSA_CONFIG_DIR ?? join(home, ".config", "capsa"),
    auditChainPath:
      process.env.CAPSA_AUDIT_CHAIN ?? join(home, ".local", "state", "capsa-audit-chain.log"),
    workspace: resolve(parsed.options.workspace ?? process.cwd()),
  };
}

function buildProvider(parsed: Parsed): ModelProvider {
  const name = parsed.options.provider ?? "mock";
  if (name === "openai" || name === "anthropic") {
    const apiKey =
      storedCredential(runtimePaths(parsed).configDir, name) ?? process.env.CAPSA_API_KEY ?? "";
    const baseUrl =
      parsed.options["base-url"] ??
      (name === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com");
    const options = { id: name, baseUrl, apiKey, egressClass: "public_cloud" as const };
    return name === "openai" ? openAiProvider(options) : anthropicProvider(options);
  }
  const script = process.env.CAPSA_MOCK_SCRIPT;
  const steps: MockStep[] = script ? (JSON.parse(readFileSync(script, "utf8")) as MockStep[]) : [];
  return new MockModelProvider(steps, "local", "mock");
}

function storedCredential(configDir: string, provider: string): string | null {
  try {
    return new SecretBroker({
      configDir,
      allowKeychain: process.env.CAPSA_KEYCHAIN !== "off",
    }).get(provider);
  } catch {
    return null;
  }
}

async function forkCommand(parsed: Parsed, io: CliIo): Promise<number> {
  const taskId = parsed.positionals[2];
  const action = parsed.positionals[1];
  if (parsed.command === "breaker") {
    if (action !== "reset" || !taskId) {
      io.stderr("breaker reset requires a task id.\n");
      return 1;
    }
  } else if (action !== "revoke" || !taskId || !parsed.positionals[3]) {
    io.stderr("review revoke requires a task id and an item id.\n");
    return 1;
  }
  const paths = runtimePaths(parsed);
  const opened = openStateStore(join(paths.stateDir, "state.sqlite"));
  const now = new Date().toISOString();
  const policySha256 = createHash("sha256")
    .update(parsed.command === "breaker" ? "capsa breaker reset" : "capsa review revoke")
    .digest("hex");
  try {
    if (parsed.command === "breaker") {
      await resetCircuitBreaker(opened.store, { taskId, policySha256, now });
      io.stdout(`breaker reset ${taskId}\n`);
      return 0;
    }
    const changed = await revokeLedgerItem(opened.store, {
      taskId,
      itemId: parsed.positionals[3] ?? "",
      reason: parsed.options.reason ?? "review",
      revokedBy: "user",
      policySha256,
      now,
    });
    io.stdout(`revoked ${changed.join(" ")}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "fork command failed";
    io.stderr(`${message}\n`);
    return 1;
  } finally {
    opened.store.close();
  }
}

function connectMcpCommand(parsed: Parsed, io: CliIo): number {
  const action = parsed.positionals[2] ?? "list";
  const paths = runtimePaths(parsed);
  const loaded = loadMcpConfig({ configDir: paths.configDir, workspaceRoot: paths.workspace });
  for (const ignored of loaded.ignoredWorkspaceFiles) {
    io.stderr(`ignored workspace MCP file ${ignored}\n`);
  }
  if (action === "list" || action === "health") {
    for (const server of loaded.servers) {
      let pin = "unpinned";
      try {
        pin =
          hashMcpCommand(server.command, paths.workspace) === server.pinSha256
            ? "pinned"
            : "mismatch";
      } catch {
        pin = "unreadable";
      }
      io.stdout(`${server.id} enabled=${server.enabled} ${pin}\n`);
    }
    return 0;
  }
  io.stderr("connect mcp supports list or health.\n");
  return 1;
}

function connectCommand(parsed: Parsed, io: CliIo): number {
  const provider = parsed.options.provider ?? parsed.positionals[1];
  if (!provider) {
    io.stderr("connect requires --provider <id>.\n");
    return 1;
  }
  const secret = readConnectSecret(parsed);
  if (secret === undefined) {
    io.stderr("connect needs --api-key-file or --api-key-env. The value is not echoed.\n");
    return 1;
  }
  if (secret.length === 0) {
    io.stderr("connect refused an empty credential.\n");
    return 1;
  }
  try {
    const paths = runtimePaths(parsed);
    const stored = new SecretBroker({
      configDir: paths.configDir,
      allowKeychain: parsed.options.keychain !== "off",
    }).put(provider, secret);
    io.stdout(`stored ${provider} via ${stored.backend}\n`);
    io.stdout("probe: format-only\n");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "connect failed";
    io.stderr(`${message}\n`);
    return 1;
  }
}

function readConnectSecret(parsed: Parsed): string | undefined {
  const file = parsed.options["api-key-file"];
  if (file !== undefined) return readFileSync(file, "utf8").replace(/\s+$/u, "");
  const envName = parsed.options["api-key-env"];
  if (envName !== undefined) return process.env[envName] ?? "";
  return undefined;
}

function parseConfirm(
  value: string | undefined,
): { callId: string; choice: "completed" | "skip" | "retry" }[] {
  if (!value) return [];
  return value.split(",").map((part) => {
    const [callId, choice] = part.split("=");
    if (!callId || (choice !== "completed" && choice !== "skip" && choice !== "retry")) {
      throw new Error(`Invalid --confirm ${part}. Use call-id=completed|skip|retry.`);
    }
    return { callId, choice };
  });
}

interface Parsed {
  readonly command: string | undefined;
  readonly positionals: string[];
  readonly options: Record<string, string>;
  readonly help: boolean;
  readonly version: boolean;
}

function parseArgv(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  const options: Record<string, string> = {};
  let help = false;
  let version = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--help" || token === "-h") help = true;
    else if (token === "--version" || token === "-V") version = true;
    else if (token === "--keep-instruction") options["keep-instruction"] = "1";
    else if (token === "--stdin") options.stdin = "1";
    else if (token === "-p" || token === "--prompt") options.p = argv[++index] ?? "";
    else if (token.startsWith("--")) {
      const key = token.slice(2);
      const eq = key.indexOf("=");
      if (eq >= 0) options[key.slice(0, eq)] = key.slice(eq + 1);
      else options[key] = argv[++index] ?? "";
    } else positionals.push(token);
  }
  return { command: positionals[0], positionals, options, help, version };
}

function isCommand(value: string): value is CommandName {
  return (COMMANDS as readonly string[]).includes(value);
}
