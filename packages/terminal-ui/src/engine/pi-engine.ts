import { ProcessTerminal, type Terminal, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import type { TerminalEngine, TerminalEngineStartOptions } from "./types.js";

interface EngineHost extends Terminal {
  columns: number;
  rows: number;
  restore?: () => void;
}

/** Bound engine. Every import of the rendering package stays in this directory. */
export class PiTerminalEngine implements TerminalEngine {
  readonly engineId = "pi-tui" as const;
  private screen: TuiMainScreen | undefined;
  private text: Text | undefined;

  constructor(readonly host: EngineHost) {}

  async start(options: TerminalEngineStartOptions): Promise<void> {
    try {
      this.host.columns = options.columns;
      this.host.rows = options.rows;
    } catch {
      // A process terminal reports its own size.
    }
    const screen = new TuiMainScreen(this.host);
    const text = new Text("");
    screen.addChild(text);
    this.screen = screen;
    this.text = text;
    screen.start();
  }

  listen(onInput: (data: string) => void): () => void {
    if (!this.screen) return () => undefined;
    return this.screen.addInputListener((data) => {
      onInput(data);
      return undefined;
    });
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
    this.host.restore?.();
    this.screen = undefined;
    this.text = undefined;
  }
}

export function openProcessEngine(): PiTerminalEngine {
  return new PiTerminalEngine(new ProcessTerminal());
}
