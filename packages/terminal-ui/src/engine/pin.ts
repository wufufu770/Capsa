/**
 * Exact engine pin from §10.6.
 * Phase 0 does not import the package. Phase 2 binds it inside this directory.
 * `ink` 8 is the fallback and stays behind the same interface.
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
