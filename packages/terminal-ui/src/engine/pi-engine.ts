import { Text, TuiMainScreen } from "@earendil-works/pi-tui";
import type { MemoryTerminal } from "./memory-terminal.js";
import type { TerminalEngine, TerminalEngineStartOptions } from "./types.js";

/** Bound engine. Every import of the rendering package stays in this directory. */
export class PiTerminalEngine implements TerminalEngine {
  readonly engineId = "pi-tui" as const;
  private screen: TuiMainScreen | undefined;
  private text: Text | undefined;

  constructor(readonly host: MemoryTerminal) {}

  async start(options: TerminalEngineStartOptions): Promise<void> {
    this.host.columns = options.columns;
    this.host.rows = options.rows;
    const screen = new TuiMainScreen(this.host);
    const text = new Text("");
    screen.addChild(text);
    this.screen = screen;
    this.text = text;
    screen.start();
  }

  setFrame(lines: readonly string[]): void {
    this.text?.setText(lines.join("\n"));
    this.screen?.renderNow(true);
  }

  requestRender(): void {
    this.screen?.requestRender();
  }

  async stop(): Promise<void> {
    this.screen?.stop();
    this.host.restore();
    this.screen = undefined;
    this.text = undefined;
  }
}
