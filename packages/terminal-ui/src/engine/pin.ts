/**
 * Exact engine pin from §10.6.
 * Phase 2 imports this exact build only from this directory.
 * `ink` 8 is the fallback and stays behind the same interface.
 * The published 1.10.0 build does not export VirtualTerminal (`@xterm/headless` is an
 * upstream test dependency). `captureVirtual` in this directory is that capture boundary.
 */
export const TERMINAL_ENGINE_PIN = {
  packageName: "@earendil-works/pi-tui",
  version: "1.10.0",
  license: "MIT",
  fallback: {
    packageName: "ink",
    major: 8,
  },
} as const;
