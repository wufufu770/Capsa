import {
  buildHardenedGitArgv,
  GitHygieneError,
  HARDENED_GIT_ENV,
  toWorkspaceRelative,
} from "@capsa/security-kernel";
import {
  CapsaError,
  type ExecResult,
  type SandboxBackend,
  type SandboxHandle,
  type ToolDefinition,
} from "@capsa/shared-types";

export interface WorkspaceIo {
  readonly root: string;
  read(relativePath: string, signal: AbortSignal): Promise<string>;
  write(relativePath: string, content: string, signal: AbortSignal): Promise<void>;
  list(relativePath: string, signal: AbortSignal): Promise<string>;
  search(relativePath: string, needle: string, signal: AbortSignal): Promise<string>;
  exec(
    argv: readonly string[],
    signal: AbortSignal,
    env?: Readonly<Record<string, string>>,
  ): Promise<ExecResult>;
}

export function createBuiltinTools(io: WorkspaceIo): Map<string, ToolDefinition> {
  const tools: ToolDefinition[] = [
    {
      name: "read_file",
      description: "Read a workspace file.",
      jsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      idempotencyClass: "pure_read",
      requiresWriteLock: false,
      allowedInPlanMode: true,
      allowedInReadonlyBranch: true,
      async execute(_ctx, args) {
        return io.read(relative(io.root, args.path), _ctx.signal);
      },
    },
    {
      name: "write_file",
      description: "Write a workspace file.",
      jsonSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      idempotencyClass: "locally_idempotent",
      requiresWriteLock: true,
      allowedInPlanMode: false,
      allowedInReadonlyBranch: false,
      async verifyLocalPostState(args, workspaceRoot) {
        try {
          const text = await io.read(
            relative(workspaceRoot, args.path),
            AbortSignal.timeout(10_000),
          );
          return text === String(args.content ?? "");
        } catch {
          return false;
        }
      },
      async execute(_ctx, args) {
        await io.write(relative(io.root, args.path), String(args.content ?? ""), _ctx.signal);
        return `wrote ${String(args.path)}`;
      },
    },
    {
      name: "edit_file",
      description: "Replace one exact occurrence in a workspace file.",
      jsonSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["path", "oldText", "newText"],
      },
      idempotencyClass: "locally_idempotent",
      requiresWriteLock: true,
      allowedInPlanMode: false,
      allowedInReadonlyBranch: false,
      async verifyLocalPostState(args) {
        try {
          const text = await io.read(relative(io.root, args.path), AbortSignal.timeout(10_000));
          const oldText = String(args.oldText ?? "");
          const newText = String(args.newText ?? "");
          return !text.includes(oldText) && text.includes(newText);
        } catch {
          return false;
        }
      },
      async execute(_ctx, args) {
        const path = relative(io.root, args.path);
        const oldText = String(args.oldText ?? "");
        const newText = String(args.newText ?? "");
        const current = await io.read(path, _ctx.signal);
        const index = current.indexOf(oldText);
        if (
          oldText.length === 0 ||
          index < 0 ||
          current.indexOf(oldText, index + oldText.length) >= 0
        ) {
          throw new CapsaError("EDIT", "oldText must occur exactly once.");
        }
        const next = `${current.slice(0, index)}${newText}${current.slice(index + oldText.length)}`;
        await io.write(path, next, _ctx.signal);
        return `edited ${String(args.path)}`;
      },
    },
    {
      name: "list_dir",
      description: "List a workspace directory.",
      jsonSchema: { type: "object", properties: { path: { type: "string" } } },
      idempotencyClass: "pure_read",
      requiresWriteLock: false,
      allowedInPlanMode: true,
      allowedInReadonlyBranch: true,
      async execute(_ctx, args) {
        return io.list(relative(io.root, args.path ?? "."), _ctx.signal);
      },
    },
    {
      name: "search_files",
      description: "Search workspace files for a substring.",
      jsonSchema: {
        type: "object",
        properties: { path: { type: "string" }, query: { type: "string" } },
        required: ["query"],
      },
      idempotencyClass: "pure_read",
      requiresWriteLock: false,
      allowedInPlanMode: true,
      allowedInReadonlyBranch: true,
      async execute(_ctx, args) {
        return io.search(
          relative(io.root, args.path ?? "."),
          String(args.query ?? ""),
          _ctx.signal,
        );
      },
    },
    {
      name: "run_command",
      description: "Run a command inside the workspace sandbox.",
      jsonSchema: {
        type: "object",
        properties: { argv: { type: "array", items: { type: "string" } } },
        required: ["argv"],
      },
      idempotencyClass: "non_idempotent",
      requiresWriteLock: true,
      allowedInPlanMode: false,
      allowedInReadonlyBranch: false,
      async execute(ctx, args) {
        const argv = Array.isArray(args.argv) ? args.argv.map((part) => String(part)) : [];
        if (argv.length === 0) throw new CapsaError("COMMAND", "argv is required.");
        const command = argv[0]?.split("/").pop();
        const hardened =
          command === "git" ? buildHardenedGitArgv(argv[1] ?? "", argv.slice(2)) : argv;
        if (command === "git" && argv.includes("-c"))
          throw new GitHygieneError("git -c is not allowed.");
        const result = await io.exec(
          hardened,
          ctx.signal,
          command === "git" ? HARDENED_GIT_ENV : undefined,
        );
        const text = `${Buffer.from(result.stdout).toString("utf8")}${Buffer.from(result.stderr).toString("utf8")}`;
        return {
          text: result.truncated ? `${text}\n[truncated]` : text,
          truncated: result.truncated,
        };
      },
    },
  ];
  return new Map(tools.map((tool) => [tool.name, tool]));
}

export function workspaceIo(input: {
  root: string;
  sandbox: SandboxBackend;
  handle: SandboxHandle;
}): WorkspaceIo {
  const run = (
    argv: readonly string[],
    signal: AbortSignal,
    env?: Readonly<Record<string, string>>,
  ) =>
    input.sandbox.execute(input.handle, {
      argv,
      cwd: input.root,
      timeoutMs: 30_000,
      maxOutputBytes: 10 * 1024 * 1024,
      signal,
      ...(env === undefined ? {} : { env }),
    });
  return {
    root: input.root,
    async read(relativePath, signal) {
      const result = await run(["--read", relativePath], signal);
      if (result.exitCode !== 0) {
        throw new CapsaError(
          "READ",
          Buffer.from(result.stderr).toString("utf8") || `Cannot read ${relativePath}.`,
        );
      }
      return Buffer.from(result.stdout).toString("utf8");
    },
    async write(relativePath, content, signal) {
      const result = await input.sandbox.execute(input.handle, {
        argv: ["--write", relativePath],
        cwd: input.root,
        timeoutMs: 30_000,
        maxOutputBytes: 10 * 1024 * 1024,
        signal,
        stdin: Buffer.from(content),
      });
      if (result.exitCode !== 0) {
        throw new CapsaError(
          "WRITE",
          Buffer.from(result.stderr).toString("utf8") || `Cannot write ${relativePath}.`,
        );
      }
    },
    async list(relativePath, signal) {
      const result = await run(["--list", relativePath], signal);
      if (result.exitCode !== 0) throw new CapsaError("LIST", `Cannot list ${relativePath}.`);
      return Buffer.from(result.stdout).toString("utf8");
    },
    async search(relativePath, needle, signal) {
      const result = await run(["--search", relativePath, needle], signal);
      if (result.exitCode !== 0) throw new CapsaError("SEARCH", `Cannot search ${relativePath}.`);
      return Buffer.from(result.stdout).toString("utf8");
    },
    exec: run,
  };
}

function relative(root: string, value: unknown): string {
  return toWorkspaceRelative(root, String(value ?? "."));
}
