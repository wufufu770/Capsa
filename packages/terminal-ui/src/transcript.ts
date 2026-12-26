/**
 * Conversation transcript model for the interactive workbench.
 *
 * Turns runtime events into the calm single-column stream from spec §10.4:
 * ` you` / ` assistant` labels, one blank line between blocks, collapsed
 * thinking/tool capsules, L3 labels and notices. Purely presentational.
 */
import { renderL3Label, renderReadGroup, renderThinkingCapsule, renderToolCapsule, groupConsecutiveReadTools, type L3Label, type ToolCapsule } from "./message-stream.ts";
import { renderMarkdown } from "./markdown.ts";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { truncateToWidth, wrapText } from "./width.ts";

export type TranscriptNoticeLevel = "info" | "warn" | "error";

export type TranscriptBlock =
  | { kind: "user"; text: string; refs?: string[]; ts?: number }
  | {
      kind: "assistant";
      text: string;
      thinking?: { text: string; durationMs: number; tokens: number };
      tools: ToolCapsule[];
      ts?: number;
    }
  | { kind: "notice"; level: TranscriptNoticeLevel; text: string; ts?: number }
  | { kind: "l3"; label: L3Label; ts?: number }
  | { kind: "system"; text: string; ts?: number };

export interface TranscriptRenderOptions {
  theme: ThemeTokens;
  noColor: boolean;
  width: number;
  /** Ctrl+O expanded: thinking and tool capsules show their full detail. */
  foldExpanded?: boolean;
  /** Prefix each block with its arrival time (`ui.yaml show_timestamps`). */
  showTimestamps?: boolean;
}

function indentLines(lines: readonly string[], prefix: string, color: string, noColor: boolean, width: number): string[] {
  return lines.map((line) => truncateToWidth(`${paint(color, prefix, noColor)}${paint(color, line, noColor)}`, width));
}

export class Transcript {
  private readonly blocks: TranscriptBlock[] = [];
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => Date.now());
  }

  get length(): number {
    return this.blocks.length;
  }

  get isEmpty(): boolean {
    return this.blocks.length === 0;
  }

  clear(): void {
    this.blocks.length = 0;
  }

  pushUser(text: string, refs?: string[]): void {
    this.blocks.push({ kind: "user", text, ...(refs && refs.length > 0 ? { refs } : {}), ts: this.now() });
  }

  beginAssistant(): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last && last.kind === "assistant" && last.text.length === 0 && !last.thinking && last.tools.length === 0) return;
    this.blocks.push({ kind: "assistant", text: "", tools: [], ts: this.now() });
  }

  appendAssistantText(delta: string): void {
    if (!delta) return;
    let last = this.blocks[this.blocks.length - 1];
    if (!last || last.kind !== "assistant") {
      this.beginAssistant();
      last = this.blocks[this.blocks.length - 1]!;
    }
    (last as Extract<TranscriptBlock, { kind: "assistant" }>).text += delta;
  }

  setAssistantThinking(text: string, durationMs: number, tokens: number): void {
    let last = this.blocks[this.blocks.length - 1];
    if (!last || last.kind !== "assistant") {
      this.beginAssistant();
      last = this.blocks[this.blocks.length - 1]!;
    }
    (last as Extract<TranscriptBlock, { kind: "assistant" }>).thinking = { text, durationMs, tokens };
  }

  addToolCapsule(capsule: ToolCapsule): void {
    let last = this.blocks[this.blocks.length - 1];
    if (!last || last.kind !== "assistant") {
      this.beginAssistant();
      last = this.blocks[this.blocks.length - 1]!;
    }
    (last as Extract<TranscriptBlock, { kind: "assistant" }>).tools.push(capsule);
  }

  addNotice(level: TranscriptNoticeLevel, text: string): void {
    this.blocks.push({ kind: "notice", level, text, ts: this.now() });
  }

  addSystem(text: string): void {
    this.blocks.push({ kind: "system", text, ts: this.now() });
  }

  addL3(label: L3Label): void {
    this.blocks.push({ kind: "l3", label, ts: this.now() });
  }

  /** Render the whole transcript as width-bounded lines. */
  render(opts: TranscriptRenderOptions): string[] {
    const { theme, noColor, width } = opts;
    const expanded = opts.foldExpanded === true;
    const showTimestamps = opts.showTimestamps === true;
    const contentWidth = Math.max(8, width - 2);
    const out: string[] = [];
    const pushBlock = (lines: string[], ts?: number): void => {
      if (lines.length === 0) return;
      if (out.length > 0) out.push("");
      if (showTimestamps && ts !== undefined && lines[0] !== undefined) {
        const time = new Date(ts).toTimeString().slice(0, 8);
        lines = [`${paint(theme.fg.muted, `${time} `, noColor)}${lines[0]!.replace(/^ /, "")}`, ...lines.slice(1)];
      }
      out.push(...lines);
    };

    for (const block of this.blocks) {
      switch (block.kind) {
        case "user": {
          const lines: string[] = [paint(theme.fg.secondary, " you", noColor)];
          for (const raw of wrapText(block.text, contentWidth)) {
            lines.push(`${paint(theme.fg.secondary, " ", noColor)}${paint(theme.fg.primary, raw, noColor)}`);
          }
          if (block.refs && block.refs.length > 0) {
            for (const ref of block.refs) {
              lines.push(` ${paint(theme.fg.muted, `[L3 file_ref · ${ref}]`, noColor)}`);
            }
          }
          pushBlock(lines.map((l) => truncateToWidth(l, width)), block.ts);
          break;
        }
        case "assistant": {
          const lines: string[] = [paint(theme.fg.secondary, " assistant", noColor)];
          if (block.thinking) {
            lines.push(
              ...indentLines(
                renderThinkingCapsule(
                  {
                    durationMs: block.thinking.durationMs,
                    tokens: block.thinking.tokens,
                    expanded,
                    text: block.thinking.text,
                  },
                  { theme, noColor, width: contentWidth },
                ),
                " ",
                theme.fg.muted,
                noColor,
                width,
              ),
            );
          }
          if (block.tools.length > 0) {
            if (expanded) {
              for (const tool of block.tools) {
                lines.push(
                  ...indentLines(
                    renderToolCapsule({ ...tool, expanded: true }, { theme, noColor, width: contentWidth }),
                    " ",
                    theme.fg.secondary,
                    noColor,
                    width,
                  ),
                );
              }
            } else {
              for (const group of groupConsecutiveReadTools(block.tools)) {
                lines.push(
                  ...indentLines(
                    renderReadGroup(group, { theme, noColor, width: contentWidth }),
                    " ",
                    theme.fg.secondary,
                    noColor,
                    width,
                  ),
                );
              }
            }
          }
          if (block.text.trim().length > 0) {
            // Assistant text is rendered as Markdown (headings, lists, inline code,
            // fenced blocks) so streamed answers stay readable; each line is
            // prefixed with one column of breathing room.
            const mdLines = renderMarkdown(block.text.trimEnd(), { width: contentWidth, theme, noColor });
            for (const raw of mdLines) {
              lines.push(`${paint(theme.fg.secondary, " ", noColor)}${raw}`);
            }
          }
          pushBlock(lines.map((l) => truncateToWidth(l, width)), block.ts);
          break;
        }
        case "notice": {
          const color = block.level === "error" ? theme.sem.danger : block.level === "warn" ? theme.sem.warn : theme.fg.secondary;
          const symbol = block.level === "error" ? "✕" : block.level === "warn" ? "◆" : "▸";
          const lines = wrapText(block.text, contentWidth).map(
            (line, i) => `${i === 0 ? paint(color, ` ${symbol} `, noColor) : "   "}${paint(color, line, noColor)}`,
          );
          pushBlock(lines.map((l) => truncateToWidth(l, width)), block.ts);
          break;
        }
        case "l3": {
          pushBlock([truncateToWidth(` ${renderL3Label(block.label, { theme, noColor })}`, width)], block.ts);
          break;
        }
        case "system": {
          const lines = wrapText(block.text, contentWidth).map((line) => paint(theme.fg.muted, ` · ${line}`, noColor));
          pushBlock(lines.map((l) => truncateToWidth(l, width)), block.ts);
          break;
        }
      }
    }
    return out;
  }
}
