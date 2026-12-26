/**
 * Tiny shared styling helpers: map a theme hex color to a 256-color ANSI
 * foreground sequence, or pass text through untouched when color is off.
 */

/** xterm-256 foreground escape for a hex color (nearest 6×6×6 cube). */
export function ansi256Fg(hex: string): string {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const toCube = (v: number): number => Math.round((v / 255) * 5);
  return `\x1b[38;5;${16 + 36 * toCube(r) + 6 * toCube(g) + toCube(b)}m`;
}

/** Truecolor foreground escape for a hex color. */
export function truecolorFg(hex: string): string {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

/** Paint `text` with a hex color, or return it plain when `noColor`. */
export function paint(hex: string, text: string, noColor: boolean): string {
  return noColor ? text : `${ansi256Fg(hex)}${text}\x1b[0m`;
}
