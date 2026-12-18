import type { DesignToken, ResolvedTheme } from "./theme.js";

export function paint(text: string, theme: ResolvedTheme, token?: DesignToken): string {
  if (theme.mode === "no_color" || token === undefined) return text;
  const color = theme.mode === "light" ? token.light : token.dark;
  if (theme.truecolor) {
    const [red, green, blue] = hex(color.hex);
    return `\u001b[38;2;${red};${green};${blue}m${text}\u001b[0m`;
  }
  return `\u001b[38;5;${color.ansi256}m${text}\u001b[0m`;
}

export function containsAnsi(text: string): boolean {
  return text.includes("\u001b");
}

function hex(value: string): [number, number, number] {
  const match = /^#([0-9a-fA-F]{6})$/.exec(value);
  if (!match?.[1]) return [0, 0, 0];
  return [
    Number.parseInt(match[1].slice(0, 2), 16),
    Number.parseInt(match[1].slice(2, 4), 16),
    Number.parseInt(match[1].slice(4, 6), 16),
  ];
}
