import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { TaintLevel, ToolDefinition, ToolExecContext } from "@capsa/shared-types";
import { unifiedDiff } from "./diff.ts";

/**
 * Built-in tools (spec §4.7, §9.10, §2.3).
 *
 * Tools never evaluate policy themselves: every call still passes through the
 * Tool Gateway (ALLOW/ASK/DENY, two-phase commit, checkpoint). File tools are
 * confined to `workspaceRoot` and never follow symlinks for reads/writes.
 * Read-only branches get the 4 controlled tools (read_file, list_dir,
 * search_text, artifact_read); process tools are forbidden there.
 */
export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 10 * 1024 * 1024;
export const MAX_SEARCH_MATCHES = 200;
export const SEARCH_TIMEOUT_MS = 2000;

export interface BuiltinToolDeps {
  workspaceRoot: string;
  /** Resolve a user-supplied relative path; throws on escape/symlink violations. */
  resolvePath: (relPath: string) => string;
  /** Redact secrets before content enters context; must preserve line count. */
  redact: (text: string) => { text: string; redactedLines: number[] };
  /** Optional sandbox command runner (required for run_command). */
  runCommand?: (input: { command: string; cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated?: boolean;
    timedOut?: boolean;
    aborted?: boolean;
  }>;
  /** Read an artifact by id (for artifact_read). */
  readArtifact?: (artifactId: string) => string | null;
  /** Taint classification for a workspace path. */
  fileTaint?: (relPath: string) => TaintLevel;
  /** Ledger decision writer (main only). */
  recordDecision?: (input: { text: string; rationale?: string; dependsOn?: string[] }) => Promise<{ itemId: string }>;
  /** Constraint proposal (user must confirm). */
  proposeConstraint?: (text: string) => Promise<{ proposalId: string }>;
  /** Skill loader (two-stage lazy loading). */
  loadSkill?: (name: string, ref?: string) => { content: string; trustClass: "L3" | "builtin" };
  /** Todo updater. */
  updateTodos?: (todos: { content: string; status: "pending" | "in_progress" | "completed" | "cancelled" }[]) => Promise<void>;
}

function toPosix(root: string, abs: string): string {
  return relative(root, abs).split(sep).join("/");
}

function isBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function assertNoSymlinkChain(root: string, abs: string): void {
  const rel = relative(root, abs);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) throw new Error("path escapes workspace");
  let cur = root;
  for (const part of rel.split(sep)) {
    if (!part) continue;
    cur = join(cur, part);
    if (!existsSync(cur)) break;
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) throw new Error("symlink not allowed in workspace path");
  }
}

/**
 * Compile a user regex with a guard against catastrophic backtracking.
 *
 * JavaScript regexes cannot be interrupted, so a pathological pattern would
 * freeze the process. Nested quantifiers (`(a+)+`, `(.*)*`) are the classic
 * shape and are rejected up front; the caller also caps the tested line
 * length and checks a deadline between lines.
 */
function safeRegex(pattern: string): RegExp {
  const nested = /\([^()]*(?:[*+?]|\{\d*,?\d*\})[^()]*\)(?:[*+]|\{\d*,?\d*\})/.exec(pattern);
  if (nested) throw new Error(`pattern may backtrack catastrophically: ${nested[0]}`);
  if (pattern.length > 512) throw new Error("pattern is too long (max 512 characters)");
  return new RegExp(pattern, "g");
}

/** Longest single line fed to a user regex (bounds worst-case backtracking). */
const MAX_REGEX_LINE = 4000;

function str(v: unknown, name: string, required = true): string | undefined {
  if (typeof v === "string") return v;
  if (!required && (v === undefined || v === null)) return undefined;
  throw new Error(`${name} must be a string`);
}

function num(v: unknown, name: string, fallback?: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v === undefined || v === null) {
    if (fallback !== undefined) return fallback;
    throw new Error(`${name} is required`);
  }
  throw new Error(`${name} must be a number`);
}

export function createBuiltinTools(deps: BuiltinToolDeps): ToolDefinition[] {
  const root = deps.workspaceRoot;

  const resolveInside = (rel: string): string => {
    const abs = deps.resolvePath(rel);
    assertNoSymlinkChain(root, abs);
    return abs;
  };

  const readFileTool: ToolDefinition = {
    name: "read_file",
    cancellable: false,
    description: "Read a text file inside the workspace (optionally a 1-based inclusive line range). Secrets are redacted.",
    jsonSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "workspace-relative path" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    async execute(_ctx: ToolExecContext, args) {
      const path = str(args.path, "path")!;
      const abs = resolveInside(path);
      if (!existsSync(abs)) throw new Error(`file not found: ${path}`);
      const st = lstatSync(abs);
      if (!st.isFile()) throw new Error(`not a regular file: ${path}`);
      if (st.size > MAX_READ_BYTES) throw new Error(`file exceeds ${MAX_READ_BYTES} byte read limit: ${path}`);
      const buf = readFileSync(abs);
      if (isBinary(buf)) throw new Error(`binary file not readable as text: ${path}`);
      const raw = buf.toString("utf8");
      const redacted = deps.redact(raw);
      const lines = redacted.text.split("\n");
      const start = Math.max(1, num(args.start_line, "start_line", 1));
      const requestedEnd = num(args.end_line, "end_line", lines.length);
      const end = Math.min(lines.length, requestedEnd, start + MAX_READ_LINES - 1);
      if (start > lines.length) throw new Error(`start_line ${start} beyond end of file (${lines.length} lines)`);
      const slice = lines.slice(start - 1, end);
      const offsetNote = start > 1 || end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}]` : "";
      return `${slice.map((l, i) => `L${start + i}: ${l}`).join("\n")}${offsetNote}`;
    },
  };

  const listDirTool: ToolDefinition = {
    name: "list_dir",
    cancellable: false,
    description: "List entries of a directory inside the workspace (names, types, sizes). Does not read file contents.",
    jsonSchema: {
      type: "object",
      properties: { path: { type: "string", description: "workspace-relative directory (default '.')" } },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    async execute(_ctx: ToolExecContext, args) {
      const rel = str(args.path, "path", false) ?? ".";
      const abs = resolveInside(rel);
      if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`directory not found: ${rel}`);
      const entries = readdirSync(abs, { withFileTypes: true })
        .filter((e) => e.name !== ".git" && e.name !== "node_modules")
        .map((e) => {
          const full = join(abs, e.name);
          const symlink = e.isSymbolicLink();
          let size = 0;
          let isDir = e.isDirectory();
          try {
            const st = lstatSync(full);
            size = st.size;
            isDir = st.isDirectory();
          } catch {
            // ignore unreadable entries
          }
          return { name: e.name, type: symlink ? "symlink" : isDir ? "dir" : "file", size };
        })
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1))
        .slice(0, 500);
      return entries.map((e) => `${e.type === "dir" ? "d" : e.type === "symlink" ? "l" : "-"} ${e.name}${e.type === "file" ? ` (${e.size} B)` : ""}`).join("\n");
    },
  };

  const searchTool: ToolDefinition = {
    name: "search_text",
    cancellable: false,
    description: "Search text files in the workspace with a linear-time regex, optionally filtered by a glob. No symlinks, no PCRE2.",
    jsonSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string" },
        glob: { type: "string", description: "optional path suffix/glob filter, e.g. '*.ts' or 'src/**'" },
        path: { type: "string", description: "optional subdirectory" },
      },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    async execute(_ctx: ToolExecContext, args) {
      const pattern = str(args.pattern, "pattern")!;
      const globFilter = str(args.glob, "glob", false);
      const baseRel = str(args.path, "path", false) ?? ".";
      const baseAbs = resolveInside(baseRel);
      let regex: RegExp;
      try {
        regex = safeRegex(pattern);
      } catch (err) {
        throw new Error(`invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      }
      const deadline = Date.now() + SEARCH_TIMEOUT_MS;
      const globRegex = globFilter ? globToRegex(globFilter) : null;
      const matches: string[] = [];
      const stack: string[] = [baseAbs];
      let timedOut = false;
      while (stack.length > 0 && matches.length < MAX_SEARCH_MATCHES) {
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        const dir = stack.pop()!;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = toPosix(root, full);
          if (globRegex && !globRegex.test(rel)) continue;
          let st;
          try {
            st = lstatSync(full);
          } catch {
            continue;
          }
          if (st.size > MAX_READ_BYTES) continue;
          let buf: Buffer;
          try {
            buf = readFileSync(full);
          } catch {
            continue;
          }
          if (isBinary(buf)) continue;
          const lines = buf.toString("utf8").split("\n");
          for (let i = 0; i < lines.length && matches.length < MAX_SEARCH_MATCHES; i++) {
            if (Date.now() > deadline) {
              timedOut = true;
              break;
            }
            const line = lines[i]!.length > MAX_REGEX_LINE ? lines[i]!.slice(0, MAX_REGEX_LINE) : lines[i]!;
            regex.lastIndex = 0;
            if (regex.test(line)) {
              const redacted = deps.redact(line).text;
              matches.push(`${rel}:${i + 1}: ${redacted.slice(0, 300)}`);
            }
          }
        }
      }
      return `${matches.join("\n")}${matches.length === 0 ? "no matches" : ""}${timedOut ? "\n[search timed out after 2s]" : ""}${matches.length >= MAX_SEARCH_MATCHES ? "\n[truncated at 200 matches]" : ""}`;
    },
  };

  const writeFileTool: ToolDefinition = {
    name: "write_file",
    cancellable: false,
    description: "Create or overwrite a UTF-8 text file inside the workspace (atomic write).",
    jsonSchema: {
      type: "object",
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } },
    },
    idempotencyClass: "locally_idempotent",
    requiresWriteLock: true,
    allowedInPlanMode: false,
    allowedInReadonlyBranch: false,
    async verifyLocalPostState(args) {
      try {
        const abs = deps.resolvePath(String(args.path));
        return existsSync(abs) && readFileSync(abs, "utf8") === String(args.content);
      } catch {
        return false;
      }
    },
    async previewDiff(args) {
      try {
        const path = String(args.path);
        const abs = deps.resolvePath(path);
        const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
        // File content can hold secrets: the preview is redacted like any other
        // text that reaches the screen/context.
        const preview = unifiedDiff(deps.redact(before).text, deps.redact(String(args.content)).text, {
          oldLabel: path,
          newLabel: path,
        });
        return preview || undefined;
      } catch {
        return undefined;
      }
    },
    async execute(_ctx: ToolExecContext, args) {
      const path = str(args.path, "path")!;
      const content = str(args.content, "content")!;
      const abs = resolveInside(path);
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.capsa-tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, content, "utf8");
      renameSync(tmp, abs);
      return `wrote ${Buffer.byteLength(content)} bytes to ${path}`;
    },
  };

  const editFileTool: ToolDefinition = {
    name: "edit_file",
    cancellable: false,
    description: "Replace an exact substring in a workspace file (fails if the text is missing or ambiguous unless replace_all).",
    jsonSchema: {
      type: "object",
      required: ["path", "old_text", "new_text"],
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: { type: "boolean" },
      },
    },
    idempotencyClass: "locally_idempotent",
    requiresWriteLock: true,
    allowedInPlanMode: false,
    allowedInReadonlyBranch: false,
    async verifyLocalPostState(args) {
      try {
        const abs = deps.resolvePath(String(args.path));
        if (!existsSync(abs)) return false;
        const text = readFileSync(abs, "utf8");
        return text.includes(String(args.new_text));
      } catch {
        return false;
      }
    },
    async previewDiff(args) {
      try {
        const path = String(args.path);
        const abs = deps.resolvePath(path);
        if (!existsSync(abs)) return undefined;
        const before = readFileSync(abs, "utf8");
        const oldText = String(args.old_text);
        const after =
          args.replace_all === true
            ? before.split(oldText).join(String(args.new_text))
            : before.replace(oldText, String(args.new_text));
        const preview = unifiedDiff(deps.redact(before).text, deps.redact(after).text, { oldLabel: path, newLabel: path });
        return preview || undefined;
      } catch {
        return undefined;
      }
    },
    async execute(_ctx: ToolExecContext, args) {
      const path = str(args.path, "path")!;
      const oldText = str(args.old_text, "old_text")!;
      const newText = str(args.new_text, "new_text")!;
      if (oldText.length === 0) throw new Error("old_text must not be empty");
      const abs = resolveInside(path);
      if (!existsSync(abs)) throw new Error(`file not found: ${path}`);
      const text = readFileSync(abs, "utf8");
      const count = text.split(oldText).length - 1;
      if (count === 0) throw new Error("old_text not found in file");
      const replaceAll = args.replace_all === true;
      if (count > 1 && !replaceAll) throw new Error(`old_text is ambiguous (${count} matches); pass replace_all or provide more context`);
      const next = replaceAll ? text.split(oldText).join(newText) : text.replace(oldText, newText);
      writeFileSync(abs, next, "utf8");
      return `edited ${path} (${replaceAll ? count : 1} replacement${replaceAll && count !== 1 ? "s" : ""})`;
    },
  };

  const runCommandTool: ToolDefinition = {
    name: "run_command",
    cancellable: true,
    description: "Run a shell command inside the OS sandbox (non-idempotent; requires write lock and approval when policy says ASK).",
    jsonSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string" },
        cwd: { type: "string", description: "workspace-relative working directory" },
        timeout_ms: { type: "integer", minimum: 100, maximum: 600000 },
      },
    },
    idempotencyClass: "non_idempotent",
    requiresWriteLock: true,
    allowedInPlanMode: false,
    allowedInReadonlyBranch: false,
    async execute(ctx: ToolExecContext, args) {
      if (!deps.runCommand) throw new Error("sandbox_unavailable: command execution is disabled");
      const command = str(args.command, "command")!;
      const cwdRel = str(args.cwd, "cwd", false) ?? ".";
      const cwd = resolveInside(cwdRel);
      const timeoutMs = Math.min(600_000, Math.max(100, num(args.timeout_ms, "timeout_ms", 120_000)));
      const res = await deps.runCommand({ command, cwd, timeoutMs, signal: ctx.signal });
      if (res.aborted) {
        // Killed by cancellation: surface it as an error so the gateway does not
        // record a killed process as a normally completed command.
        throw new Error(`cancelled: command was stopped by cancellation${res.stdout ? `
${res.stdout.slice(0, 2000)}` : ""}`);
      }
      const out = [
        res.stdout ? res.stdout.slice(0, 100_000) : "",
        res.stderr ? `[stderr]\n${res.stderr.slice(0, 20_000)}` : "",
        `[exit ${res.exitCode}${res.timedOut ? " timed out" : ""}${res.truncated ? " truncated" : ""}]`,
      ]
        .filter(Boolean)
        .join("\n");
      return out;
    },
  };

  const artifactReadTool: ToolDefinition = {
    name: "artifact_read",
    cancellable: false,
    description: "Read a stored artifact by id (optionally a line range). Restricted artifacts cannot be read by branches.",
    jsonSchema: {
      type: "object",
      required: ["artifact_id"],
      properties: {
        artifact_id: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    async execute(_ctx: ToolExecContext, args) {
      if (!deps.readArtifact) throw new Error("artifact store unavailable");
      const id = str(args.artifact_id, "artifact_id")!;
      const text = deps.readArtifact(id);
      if (text === null) throw new Error(`artifact not found: ${id}`);
      const redacted = deps.redact(text);
      const lines = redacted.text.split("\n");
      const start = Math.max(1, num(args.start_line, "start_line", 1));
      const end = Math.min(lines.length, num(args.end_line, "end_line", lines.length), start + MAX_READ_LINES - 1);
      return lines.slice(start - 1, end).map((l, i) => `L${start + i}: ${l}`).join("\n");
    },
  };

  const todoUpdateTool: ToolDefinition = {
    name: "todo_update",
    cancellable: false,
    description: "Replace the task's lightweight 3-7 step todo checklist.",
    jsonSchema: {
      type: "object",
      required: ["todos"],
      properties: {
        todos: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            required: ["content", "status"],
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
            },
          },
        },
      },
    },
    idempotencyClass: "locally_idempotent",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: false,
    async execute(_ctx: ToolExecContext, args) {
      if (!deps.updateTodos) throw new Error("todo store unavailable");
      const raw = Array.isArray(args.todos) ? args.todos : [];
      type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
      const todos: { content: string; status: TodoStatus }[] = raw.slice(0, 10).map((t) => {
        const rec = (t ?? {}) as Record<string, unknown>;
        const content = typeof rec.content === "string" ? rec.content : "";
        const status: TodoStatus = rec.status === "in_progress" || rec.status === "completed" || rec.status === "cancelled" ? rec.status : "pending";
        return { content, status };
      });
      await deps.updateTodos(todos);
      return `updated ${todos.length} todo items`;
    },
  };

  const recordDecisionTool: ToolDefinition = {
    name: "record_decision",
    cancellable: false,
    description: "Record a non-safety working memo (D:decision) for this task. Never authorizes new commands or relaxes boundaries.",
    jsonSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string" },
        rationale: { type: "string" },
        depends_on: { type: "array", items: { type: "string" } },
      },
    },
    idempotencyClass: "locally_idempotent",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: false,
    async execute(_ctx: ToolExecContext, args) {
      if (!deps.recordDecision) throw new Error("ledger unavailable");
      const text = str(args.text, "text")!;
      const rationale = str(args.rationale, "rationale", false);
      const dependsOn = Array.isArray(args.depends_on) ? args.depends_on.map(String) : [];
      const res = await deps.recordDecision({ text, ...(rationale ? { rationale } : {}), dependsOn });
      return `recorded decision ${res.itemId}`;
    },
  };

  const proposeConstraintTool: ToolDefinition = {
    name: "propose_constraint",
    cancellable: false,
    description: "Propose a high-authority constraint. It only takes effect after the user confirms it via CLI.",
    jsonSchema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" } },
    },
    idempotencyClass: "locally_idempotent",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: false,
    async execute(_ctx: ToolExecContext, args) {
      if (!deps.proposeConstraint) throw new Error("constraint approval unavailable");
      const text = str(args.text, "text")!;
      const res = await deps.proposeConstraint(text);
      return `constraint proposal ${res.proposalId} recorded; awaiting user confirmation (capsa constraint confirm ${res.proposalId})`;
    },
  };

  const loadSkillTool: ToolDefinition = {
    name: "load_skill",
    cancellable: false,
    description: "Load the full body of a skill listed in the system prompt's skills index, or a specific reference file listed by that skill. Does not modify the prompt prefix.",
    jsonSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Skill name from the skills index" },
        ref: { type: "string", description: "Optional reference filename listed in the skill's references manifest" },
      },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: true,
    async execute(_ctx: ToolExecContext, args) {
      if (!deps.loadSkill) throw new Error("skills unavailable");
      const name = str(args.name, "name")!;
      const ref = str(args.ref, "ref", false);
      return deps.loadSkill(name, ref).content;
    },
  };

  return [
    readFileTool,
    listDirTool,
    searchTool,
    writeFileTool,
    editFileTool,
    runCommandTool,
    artifactReadTool,
    todoUpdateTool,
    recordDecisionTool,
    proposeConstraintTool,
    loadSkillTool,
  ];
}

function globToRegex(glob: string): RegExp {
  // Bounded `*`/`?`/`**` matching for the optional search filter. `**` becomes
  // a single `.*` (not one per star), so a pathological glob cannot build an
  // exponential regex.
  let re = "";
  const g = glob.replace(/^\.\//, "").replace(/\*\*/g, "\u0000");
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === "\u0000") re += ".*";
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if ("\\^$+?.()|{}[]".includes(ch)) re += `\\${ch}`;
    else re += ch;
  }
  if (!g.includes("/")) re = `(?:.*/)?${re}`;
  return new RegExp(`^${re}$`);
}
