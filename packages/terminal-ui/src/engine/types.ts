import { Phase0BoundaryError } from "@capsa/shared-types";
import type { ResolvedTheme } from "../theme.js";
import { TERMINAL_ENGINE_PIN } from "./pin.js";

export interface TerminalEngineStartOptions {
  readonly theme: ResolvedTheme;
  readonly columns: number;
  readonly rows: number;
}

/**
 * The only rendering surface business components may depend on.
 * Implementations live in this directory so the engine can be replaced without
 * moving policy or session code.
 */
export interface TerminalEngine {
  readonly engineId: "pi-tui" | "ink";
  start(options: TerminalEngineStartOptions): Promise<void>;
  /** Must be safe to call from `finally` even when start did not change the terminal. */
  stop(): Promise<void>;
  requestRender(): void;
}

export class UnboundTerminalEngine implements TerminalEngine {
  readonly engineId = "pi-tui" as const;
  readonly pinnedVersion = TERMINAL_ENGINE_PIN.version;

  async start(options: TerminalEngineStartOptions): Promise<void> {
    throw new Phase0BoundaryError(
      `terminal rendering engine (${options.columns}x${options.rows}, ${options.theme.mode})`,
    );
  }

  async stop(): Promise<void> {
    // Phase 0 never enables alternate screen, bracketed paste, or raw mode.
  }

  requestRender(): void {
    throw new Phase0BoundaryError("terminal rendering engine");
  }
}
