import type { Terminal } from "@earendil-works/pi-tui";

export interface TerminalModes {
  raw: boolean;
  cursorHidden: boolean;
  bracketedPaste: boolean;
  alternateScreen: boolean;
}

/**
 * In-memory terminal used by tests and by the engine when no real tty is attached.
 * It records mode changes so exit paths can prove the cursor and paste mode are restored.
 */
export class MemoryTerminal implements Terminal {
  modes: TerminalModes = {
    raw: false,
    cursorHidden: false,
    bracketedPaste: false,
    alternateScreen: false,
  };
  readonly writes: string[] = [];
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 80, rows = 24) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
    this.modes.raw = true;
    this.modes.bracketedPaste = true;
    this.writes.push("\u001b[?2004h");
  }

  stop(): void {
    this.restore();
  }

  restoreOnExit(): void {
    this.restore();
  }

  restore(): void {
    this.modes = {
      raw: false,
      cursorHidden: false,
      bracketedPaste: false,
      alternateScreen: false,
    };
    this.writes.push("\u001b[?25h\u001b[?2004l\u001b[0m");
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
  }

  push(data: string): void {
    this.onInput?.(data);
  }

  moveBy(_lines: number): void {}

  hideCursor(): void {
    this.modes.cursorHidden = true;
    this.writes.push("\u001b[?25l");
  }

  showCursor(): void {
    this.modes.cursorHidden = false;
    this.writes.push("\u001b[?25h");
  }

  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(): void {}
}
