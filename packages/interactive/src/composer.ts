const SHELL_LIMIT = 8 * 1024;
const IGNORED = new Set([".git", "node_modules"]);

export type ComposerInput =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "slash"; readonly line: string }
  | { readonly kind: "prompt"; readonly text: string };

export function parseComposer(input: string): ComposerInput {
  const trimmed = input.trim();
  if (trimmed.startsWith("!")) {
    return { kind: "shell", command: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("/")) return { kind: "slash", line: trimmed };
  return { kind: "prompt", text: input };
}

export interface FileReference {
  readonly path: string;
  readonly trustClass: "L3";
  readonly origin: "file_ref";
}

export function completeAt(query: string, files: readonly string[]): string[] {
  const needle = query.replace(/^@/, "").toLowerCase();
  return files
    .filter((path) => !path.split("/").some((part) => IGNORED.has(part)))
    .filter((path) => path.toLowerCase().includes(needle))
    .slice(0, 8);
}

export function expandAtFiles(
  input: string,
  files: readonly string[],
): { text: string; refs: FileReference[] } {
  const refs: FileReference[] = [];
  const text = input.replace(/(^|\s)@([^\s]+)/g, (match, lead: string, query: string) => {
    if (query === "image" || query.startsWith("image:")) {
      return match;
    }
    const found = completeAt(query, files)[0];
    if (found === undefined) return match;
    refs.push({ path: found, trustClass: "L3", origin: "file_ref" });
    return `${lead}[L3 file · ${found}]`;
  });
  return { text, refs };
}

export interface ImageReference {
  readonly path: string;
  readonly trustClass: "L3";
  readonly origin: "image";
}

export function expandAtImages(input: string): { text: string; refs: ImageReference[] } {
  const refs: ImageReference[] = [];
  const text = input.replace(
    /(^|\s)@image(?::|\s+)([^\s]+)/g,
    (_match, lead: string, path: string) => {
      refs.push({ path, trustClass: "L3", origin: "image" });
      return `${lead}[L3 image · ${path}]`;
    },
  );
  return { text, refs };
}

export function tagShellOutput(text: string): {
  trustClass: "L3";
  origin: "user_shell";
  text: string;
  truncated: boolean;
} {
  const truncated = text.length > SHELL_LIMIT;
  return {
    trustClass: "L3",
    origin: "user_shell",
    text: truncated ? text.slice(0, SHELL_LIMIT) : text,
    truncated,
  };
}
