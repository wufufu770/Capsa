import { StdinBuffer } from "@earendil-works/pi-tui";

export interface PasteRead {
  readonly pastes: readonly string[];
  readonly keys: readonly string[];
}

/** Bracketed paste is classified inside the engine adapter, then tagged L3. */
export function readPaste(chunks: readonly string[]): PasteRead {
  const buffer = new StdinBuffer({ timeout: 5, escapeTimeout: 5 });
  const pastes: string[] = [];
  const keys: string[] = [];
  buffer.on("paste", (text) => {
    pastes.push(text);
  });
  buffer.on("data", (text) => {
    keys.push(text);
  });
  for (const chunk of chunks) buffer.process(chunk);
  buffer.flush();
  buffer.destroy();
  return { pastes, keys };
}

export function l3PasteTag(text: string, artifactId: string): string {
  const lines = text.length === 0 ? 0 : text.split("\n").length;
  return `[L3 paste · ${lines} lines · ${artifactId}]`;
}

export interface TaggedPaste {
  readonly trustClass: "L3";
  readonly origin: "user_paste";
  readonly artifactId: string;
  readonly text: string;
  readonly label: string;
}

export function tagPaste(text: string, artifactId: string): TaggedPaste {
  return {
    trustClass: "L3",
    origin: "user_paste",
    artifactId,
    text,
    label: l3PasteTag(text, artifactId),
  };
}
