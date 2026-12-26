/**
 * Dependency-free, ANSI-aware markdown renderer for assistant messages.
 *
 * A deliberately small subset is supported (headings, lists, blockquotes,
 * rules, fenced code, inline code/bold/italic/links). Every returned line is
 * guaranteed to fit the requested width, so the transcript can render it
 * without its own wrapping pass.
 */
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { codePointWidth, truncateToWidth, visibleWidth, wrapText } from "./width.ts";

export interface MarkdownRenderOptions {
  width: number;
  theme: ThemeTokens;
  noColor: boolean;
}

type InlineKind = "plain" | "bold" | "italic" | "code";

interface InlineToken {
  text: string;
  kind: InlineKind;
}

/** Split a line into inline tokens: `code`, **bold**, *italic*, [text](url). */
function parseInline(text: string): InlineToken[] {
  const runs: InlineToken[] = [];
  let plain = "";
  let i = 0;
  const flush = (): void => {
    if (plain.length > 0) {
      runs.push({ text: plain, kind: "plain" });
      plain = "";
    }
  };
  while (i < text.length) {
    const rest = text.slice(i);
    const match =
      /^`([^`]+)`/.exec(rest) ??
      /^\*\*([^*]+)\*\*/.exec(rest) ??
      /^\*([^*\s][^*]*)\*/.exec(rest) ??
      // Underscore emphasis (`_x_` / `__x__`) is intentionally not supported:
      // coding answers are full of snake_case and __dunder__ identifiers and
      // the old rules ate their underscores as markup. Use *x* / **x**.
      /^\[([^\]]+)\]\(([^)]+)\)/.exec(rest);
    if (!match) {
      plain += text[i];
      i += 1;
      continue;
    }
    flush();
    const isLink = match[2] !== undefined && rest.startsWith("[");
    const value = isLink ? `${match[1]} (${match[2]})` : match[1]!;
    const kind: InlineKind = rest.startsWith("`") ? "code" : rest.startsWith("[") ? "plain" : rest.startsWith("**") ? "bold" : "italic";
    runs.push({ text: value, kind });
    i += match[0].length;
  }
  flush();
  return runs;
}

/** Flatten runs into whitespace-separated tokens so they can be wrapped. */
function tokenize(runs: readonly InlineToken[]): InlineToken[] {
  const out: InlineToken[] = [];
  for (const run of runs) {
    for (const part of run.text.split(/(\s+)/)) {
      if (part.length > 0) out.push({ text: part, kind: run.kind });
    }
  }
  return out;
}

/** Word-wrap tokens to `width` columns (ANSI-unaware plain widths, CJK aware). */
function wrapTokens(tokens: readonly InlineToken[], width: number): InlineToken[][] {
  const lines: InlineToken[][] = [];
  let line: InlineToken[] = [];
  let lineWidth = 0;
  const pushLine = (): void => {
    while (line.length > 0 && /^\s+$/.test(line[line.length - 1]!.text)) line.pop();
    lines.push(line);
    line = [];
    lineWidth = 0;
  };
  for (const token of tokens) {
    const tokenWidth = visibleWidth(token.text);
    if (/^\s+$/.test(token.text)) {
      if (lineWidth === 0) continue;
      line.push(token);
      lineWidth += tokenWidth;
      continue;
    }
    if (lineWidth + tokenWidth <= width) {
      line.push(token);
      lineWidth += tokenWidth;
      continue;
    }
    if (lineWidth > 0) pushLine();
    // Hard-break tokens longer than the line.
    let rest = token.text;
    while (visibleWidth(rest) > width) {
      let cut = "";
      let cutWidth = 0;
      let index = 0;
      while (index < rest.length) {
        const cp = rest.codePointAt(index)!;
        const ch = String.fromCodePoint(cp);
        const cw = codePointWidth(cp);
        if (cutWidth + cw > width && cut.length > 0) break;
        cut += ch;
        cutWidth += cw;
        index += ch.length;
      }
      lines.push([{ text: cut, kind: token.kind }]);
      rest = rest.slice(index);
    }
    if (rest.length > 0) {
      line.push({ text: rest, kind: token.kind });
      lineWidth = visibleWidth(rest);
    }
  }
  if (line.length > 0 || lines.length === 0) pushLine();
  return lines;
}

function renderInline(tokens: readonly InlineToken[], theme: ThemeTokens, noColor: boolean): string {
  return tokens
    .map((token) => {
      if (noColor) return token.text;
      switch (token.kind) {
        case "bold":
          return `\x1b[1m${paint(theme.accent.brand, token.text, false)}`;
        case "italic":
          return `\x1b[3m${paint(theme.fg.secondary, token.text, false)}`;
        case "code":
          return paint(theme.accent.plan, token.text, false);
        default:
          return paint(theme.fg.primary, token.text, false);
      }
    })
    .join("");
}

function plainOf(tokens: readonly InlineToken[]): string {
  return tokens.map((token) => token.text).join("");
}

const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const BULLET_RE = /^(\s*)([-*+])\s+(.*)$/;
const NUMBERED_RE = /^(\s*)(\d{1,3})[.)]\s+(.*)$/;
const QUOTE_RE = /^(\s*)>\s?(.*)$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

export function renderMarkdown(text: string, opts: MarkdownRenderOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(1, opts.width);
  const out: string[] = [];
  let inFence = false;

  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.replace(/\t/g, "  ");
    const fence = FENCE_RE.exec(line);
    if (inFence) {
      if (fence) {
        inFence = false;
        continue;
      }
      const gutter = paint(theme.fg.muted, "│ ", noColor);
      const inner = Math.max(1, width - 2);
      for (const wrapped of wrapText(line, inner)) {
        out.push(truncateToWidth(`${gutter}${paint(theme.fg.secondary, wrapped, noColor)}`, width));
      }
      continue;
    }
    if (fence) {
      inFence = true;
      continue;
    }
    if (line.trim().length === 0) {
      out.push("");
      continue;
    }
    if (RULE_RE.test(line)) {
      out.push(truncateToWidth(paint(theme.fg.muted, "─".repeat(width), noColor), width));
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const prefix = level <= 1 ? "" : "  ".repeat(level - 1);
      const inner = Math.max(1, width - visibleWidth(prefix));
      const wrapped = wrapText(plainOf(parseInline(heading[2]!.trim())), inner);
      wrapped.forEach((chunk, index) => {
        const lead = index === 0 ? prefix : " ".repeat(visibleWidth(prefix));
        const painted = paint(theme.accent.brand, `${lead}${chunk}`, noColor);
        out.push(truncateToWidth(noColor ? painted : `\x1b[1m${painted}`, width));
      });
      continue;
    }
    const quote = QUOTE_RE.exec(line);
    if (quote) {
      const indent = " ".repeat(quote[1]!.length);
      const bar = paint(theme.fg.muted, "│ ", noColor);
      const inner = Math.max(1, width - visibleWidth(indent) - 2);
      for (const wrapped of wrapText(plainOf(parseInline(quote[2]!)), inner)) {
        out.push(truncateToWidth(`${indent}${bar}${paint(theme.fg.muted, wrapped, noColor)}`, width));
      }
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      const indent = " ".repeat(bullet[1]!.length);
      const marker = paint(theme.accent.brand, "• ", noColor);
      const inner = Math.max(1, width - visibleWidth(indent) - 2);
      wrapTokens(tokenize(parseInline(bullet[3]!)), inner).forEach((tokens, index) => {
        const lead = index === 0 ? `${indent}${marker}` : `${indent}  `;
        out.push(truncateToWidth(`${lead}${renderInline(tokens, theme, noColor)}`, width));
      });
      continue;
    }
    const numbered = NUMBERED_RE.exec(line);
    if (numbered) {
      const indent = " ".repeat(numbered[1]!.length);
      const marker = `${numbered[2]}. `;
      const lead = `${indent}${paint(theme.fg.secondary, marker, noColor)}`;
      const inner = Math.max(1, width - visibleWidth(indent) - marker.length);
      wrapTokens(tokenize(parseInline(numbered[3]!)), inner).forEach((tokens, index) => {
        const prefix = index === 0 ? lead : `${indent}${" ".repeat(marker.length)}`;
        out.push(truncateToWidth(`${prefix}${renderInline(tokens, theme, noColor)}`, width));
      });
      continue;
    }
    wrapTokens(tokenize(parseInline(line.trimEnd())), width).forEach((tokens) => {
      out.push(truncateToWidth(renderInline(tokens, theme, noColor), width));
    });
  }

  return out.map((line) => truncateToWidth(line, width));
}
