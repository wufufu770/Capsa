import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { redactPreservingLines } from "@capsa/gateway";
import { estimateTokens, fileLines, sha256Text } from "@capsa/shared-types";
import { insideRoot, pathInSet } from "./paths.js";
import type { SnapshotFile, SnapshotManifest } from "./types.js";

const BINARY_SNIFF = 8192;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface ExpandResult {
  readonly ok: true;
  readonly files: readonly SnapshotFile[];
  readonly explorationTokens: number;
  readonly skippedSymlinks: readonly string[];
}

export interface ExpandDeny {
  readonly ok: false;
  readonly reason: "read_set_empty" | "read_set_escape" | "read_set_denied";
  readonly message: string;
}

export function loadIgnorePatterns(root: string): string[] {
  let text = "";
  try {
    text = readFileSync(join(root, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function ignoredPath(path: string, patterns: readonly string[]): boolean {
  const base = path.split("/").pop() ?? path;
  return patterns.some((pattern) => {
    if (pattern.endsWith("/")) {
      const prefix = pattern.slice(0, -1);
      return path === prefix || path.startsWith(`${prefix}/`) || path.split("/").includes(prefix);
    }
    if (pattern.includes("*")) return pathInSet(path, [pattern]) || pathInSet(base, [pattern]);
    return path === pattern || path.endsWith(`/${pattern}`) || path.startsWith(`${pattern}/`);
  });
}

export function expandReadSet(input: {
  readonly workspaceRoot: string;
  readonly readSet: readonly string[];
  readonly denyPaths?: readonly string[];
  readonly restrictedPaths?: readonly string[];
  readonly egressClass?: "local" | "private_enterprise" | "public_cloud";
  readonly window: number;
}): ExpandResult | ExpandDeny {
  if (input.readSet.length === 0) {
    return { ok: false, reason: "read_set_empty", message: "read_set expanded to nothing." };
  }
  const rootReal = realpathSync(input.workspaceRoot);
  const ignore = loadIgnorePatterns(rootReal);
  const files: SnapshotFile[] = [];
  const skippedSymlinks: string[] = [];
  const deny = walk(rootReal, rootReal, "", {
    readSet: input.readSet,
    denyPaths: input.denyPaths ?? [],
    restrictedPaths: input.restrictedPaths ?? [],
    egress: input.egressClass ?? "local",
    ignore,
    files,
    skippedSymlinks,
  });
  if (deny) return deny;
  if (files.length === 0) {
    return { ok: false, reason: "read_set_empty", message: "read_set expanded to nothing." };
  }
  const raw = files.reduce((sum, file) => sum + estimateTokens(file.text), 0);
  const explorationTokens = Math.min(raw, 2 * input.window);
  return { ok: true, files, explorationTokens, skippedSymlinks };
}

function walk(
  rootReal: string,
  directory: string,
  relative: string,
  bag: {
    readonly readSet: readonly string[];
    readonly denyPaths: readonly string[];
    readonly restrictedPaths: readonly string[];
    readonly egress: string;
    readonly ignore: readonly string[];
    readonly files: SnapshotFile[];
    readonly skippedSymlinks: string[];
  },
): ExpandDeny | null {
  let names: string[] = [];
  try {
    names = readdirSync(directory);
  } catch {
    return null;
  }
  for (const name of names) {
    if (name === ".git") continue;
    const rel = relative.length === 0 ? name : `${relative}/${name}`;
    if (ignoredPath(rel, bag.ignore)) continue;
    const absolute = join(directory, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(absolute);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (!pathInSet(rel, bag.readSet)) continue;
      let real = "";
      try {
        real = realpathSync(absolute);
      } catch {
        return {
          ok: false,
          reason: "read_set_escape",
          message: "A symlink in the read set leaves the workspace.",
        };
      }
      if (!insideRoot(rootReal, real)) {
        return {
          ok: false,
          reason: "read_set_escape",
          message: "A symlink in the read set leaves the workspace.",
        };
      }
      bag.skippedSymlinks.push(rel);
      continue;
    }
    if (stat.isDirectory()) {
      const nested = walk(rootReal, absolute, rel, bag);
      if (nested) return nested;
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    if (!pathInSet(rel, bag.readSet)) continue;
    if (pathInSet(rel, bag.denyPaths)) {
      return {
        ok: false,
        reason: "read_set_denied",
        message: "read_set hits a denied path.",
      };
    }
    if (bag.egress !== "local" && pathInSet(rel, bag.restrictedPaths)) {
      return {
        ok: false,
        reason: "read_set_denied",
        message: "read_set hits a restricted path.",
      };
    }
    const sniffed = readFileSync(absolute).subarray(0, BINARY_SNIFF);
    if (sniffed.includes(0)) continue;
    const raw = readFileSync(absolute, "utf8");
    const redacted = redactPreservingLines(raw);
    bag.files.push({
      relativePath: rel,
      text: redacted.text,
      sha256: sha256Text(redacted.text),
      lineCount: fileLines(redacted.text).length,
      redactedLines: redacted.redactedLines,
    });
  }
  return null;
}

export function materializeSubset(
  destination: string,
  snapshotId: string,
  files: readonly SnapshotFile[],
): SnapshotManifest {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const target = join(destination, file.relativePath);
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(target, file.text, { mode: 0o644 });
  }
  return { snapshotId, root: realpathSync(destination), files };
}

export function redactedMap(files: readonly SnapshotFile[]): Record<string, readonly number[]> {
  const map: Record<string, readonly number[]> = {};
  for (const file of files) {
    if (file.redactedLines.length > 0) map[file.relativePath] = file.redactedLines;
  }
  return map;
}
