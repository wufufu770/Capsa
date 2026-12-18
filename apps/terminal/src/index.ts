import { CAPSA_PRODUCT, PHASE0 } from "@capsa/shared-types";
import { MARK } from "@capsa/terminal-ui";

export const TERMINAL_APP = {
  packageId: "@capsa/terminal",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
} as const;

export interface TerminalIo {
  log: (line: string) => void;
}

/**
 * Interactive terminal workspace entry.
 * Phase 2 draws the workspace. This build prints one line and exits
 * without changing terminal modes.
 */
export function runTerminalWorkspace(io: TerminalIo = console): number {
  io.log(`${MARK} ${CAPSA_PRODUCT.cli}`);
  io.log("Interactive terminal workspace is not available in this build.");
  io.log("Phase 2 implements the workspace. This process does not change terminal modes.");
  return 0;
}
