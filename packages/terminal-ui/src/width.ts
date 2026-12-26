/**
 * ANSI-aware display width helpers for the terminal workbench.
 *
 * pi-tui also ships `visibleWidth` / `truncateToWidth`, but pi-tui imports are
 * confined to `src/engine/`, so this module provides the small subset the
 * presentational renderers need (including East Asian wide characters).
 */

const CSI = /^\x1b\[[0-?]*[ -/]*[@-~]/;
const OSC = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;
const APC = /^\x1b_[^\x07]*\x07/;
const OTHER_ESC = /^\x1b[@-_]/;

/** Length in characters of the ANSI/OSC/APC control sequence starting at `pos`, or 0. */
function ansiLengthAt(text: string, pos: number): number {
  if (text.charCodeAt(pos) !== 0x1b) return 0;
  const rest = text.slice(pos);
  const match = CSI.exec(rest) ?? OSC.exec(rest) ?? APC.exec(rest) ?? OTHER_ESC.exec(rest);
  return match ? match[0].length : 0;
}

/** Remove ANSI, OSC and APC control sequences while keeping visible text. */
export function stripAnsi(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const len = ansiLengthAt(text, i);
    if (len > 0) {
      i += len;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\u200B-\u200F\uFE00-\uFE0F\uFEFF]$/u;
const WIDE =
  /^(?:[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]|[\u{1F300}-\u{1F64F}]|[\u{1F900}-\u{1F9FF}]|[\u{20000}-\u{2FFFD}]|[\u{30000}-\u{3FFFD}])$/u;

/** Terminal cell width of a single code point (0 for combining, 2 for wide). */
export function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  const ch = String.fromCodePoint(cp);
  if (ZERO_WIDTH.test(ch)) return 0;
  if (WIDE.test(ch)) return 2;
  return 1;
}

/** Visible width in terminal columns (ANSI sequences are zero width). */
export function visibleWidth(text: string): number {
  let width = 0;
  let i = 0;
  while (i < text.length) {
    const len = ansiLengthAt(text, i);
    if (len > 0) {
      i += len;
      continue;
    }
    const cp = text.codePointAt(i)!;
    width += codePointWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return width;
}

/**
 * Truncate to `maxWidth` visible columns, preserving ANSI sequences.
 * Appends an ellipsis when content was cut; closes an open style with a reset.
 */
export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const budget = Math.max(0, maxWidth - visibleWidth(ellipsis));
  let out = "";
  let width = 0;
  let sawAnsi = false;
  let i = 0;
  while (i < text.length) {
    const len = ansiLengthAt(text, i);
    if (len > 0) {
      out += text.slice(i, i + len);
      sawAnsi = true;
      i += len;
      continue;
    }
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const w = codePointWidth(cp);
    if (width + w > budget) break;
    out += ch;
    width += w;
    i += ch.length;
  }
  return `${out}${sawAnsi ? "\x1b[0m" : ""}${ellipsis}`;
}

/** Pad with spaces up to `width` visible columns (never truncates). */
export function padToWidth(text: string, width: number): string {
  const w = visibleWidth(text);
  return w >= width ? text : text + " ".repeat(width - w);
}

/** Truncate then pad so the line is exactly `width` visible columns. */
export function fitToWidth(text: string, width: number): string {
  return padToWidth(truncateToWidth(text, width), width);
}

/** Word-wrap plain (non-ANSI) text to `width` columns; falls back to hard breaks. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (visibleWidth(rawLine) <= width) {
      out.push(rawLine);
      continue;
    }
    let current = "";
    let currentWidth = 0;
    const words = rawLine.split(/(\s+)/);
    for (const word of words) {
      const wordWidth = visibleWidth(word);
      if (/^\s+$/.test(word)) {
        if (currentWidth > 0 && currentWidth + wordWidth <= width) {
          current += word;
          currentWidth += wordWidth;
        }
        continue;
      }
      if (currentWidth + wordWidth <= width) {
        current += word;
        currentWidth += wordWidth;
        continue;
      }
      if (current.trim().length > 0) out.push(current.replace(/\s+$/, ""));
      current = "";
      currentWidth = 0;
      // Hard-break words longer than the line.
      let rest = word;
      while (visibleWidth(rest) > width) {
        let cut = "";
        let cutWidth = 0;
        let i = 0;
        while (i < rest.length) {
          const cp = rest.codePointAt(i)!;
          const ch = String.fromCodePoint(cp);
          const w = codePointWidth(cp);
          if (cutWidth + w > width) break;
          cut += ch;
          cutWidth += w;
          i += ch.length;
        }
        // A single glyph wider than the line: take it whole so the loop
        // always makes progress (otherwise it never terminates).
        if (cut.length === 0) {
          const cp = rest.codePointAt(0)!;
          cut = String.fromCodePoint(cp);
          i = cut.length;
        }
        out.push(cut);
        rest = rest.slice(i);
      }
      if (rest.length > 0) {
        current = rest;
        currentWidth = visibleWidth(rest);
      }
    }
    if (current.trim().length > 0) out.push(current.replace(/\s+$/, ""));
  }
  return out;
}
