import { Terminal } from "@xterm/headless";

/**
 * `@earendil-works/pi-tui` 1.10.0 uses `@xterm/headless` in its own tests but does not
 * export that helper. The adapter owns the capture so layout tests stay outside the engine.
 */
export async function captureVirtual(
  lines: readonly string[],
  columns: number,
  rows: number,
): Promise<string[]> {
  const term = new Terminal({
    cols: columns,
    rows,
    allowProposedApi: true,
    convertEol: true,
  });
  await new Promise<void>((resolve) => {
    term.write(`${lines.join("\r\n")}\r\n`, () => resolve());
  });
  const screen: string[] = [];
  const buffer = term.buffer.active;
  for (let row = 0; row < rows; row += 1) {
    screen.push(buffer.getLine(row)?.translateToString(true) ?? "");
  }
  term.dispose();
  return screen;
}
