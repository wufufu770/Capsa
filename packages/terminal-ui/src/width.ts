/** Display columns. ANSI sequences are zero-width. Ambiguous marks such as ◤ count as one column. */
export function visibleWidth(text: string): number {
  let width = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\u001b") {
      if (text[index + 1] === "[") {
        index += 2;
        while (index < text.length) {
          const code = text.charCodeAt(index);
          if (code >= 0x40 && code <= 0x7e) break;
          index += 1;
        }
      }
      continue;
    }
    const point = text.codePointAt(index) ?? 0;
    if (point > 0xffff) index += 1;
    width += isWide(point) ? 2 : 1;
  }
  return width;
}

export function clip(text: string, columns: number): string {
  if (columns <= 0) return "";
  let width = 0;
  let end = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\u001b") {
      if (text[index + 1] === "[") {
        index += 2;
        while (index < text.length) {
          const code = text.charCodeAt(index);
          if (code >= 0x40 && code <= 0x7e) break;
          index += 1;
        }
      }
      end = index + 1;
      continue;
    }
    const point = text.codePointAt(index) ?? 0;
    const size = isWide(point) ? 2 : 1;
    if (width + size > columns) return text.slice(0, end);
    width += size;
    if (point > 0xffff) index += 1;
    end = index + 1;
  }
  return text;
}

export function fit(text: string, columns: number): string {
  const clipped = clip(text, columns);
  const gap = columns - visibleWidth(clipped);
  return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

function isWide(point: number): boolean {
  return (
    (point >= 0x1100 && point <= 0x115f) ||
    (point >= 0x2e80 && point <= 0x303e) ||
    (point >= 0x3040 && point <= 0x3247) ||
    (point >= 0x4e00 && point <= 0x9fff) ||
    (point >= 0xac00 && point <= 0xd7a3) ||
    (point >= 0xf900 && point <= 0xfaff) ||
    (point >= 0xff01 && point <= 0xff60) ||
    (point >= 0xffe0 && point <= 0xffe6)
  );
}
