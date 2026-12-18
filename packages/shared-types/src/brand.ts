/** Frozen product identifiers from §1.4. Paths are conventions, not live directories. */
export const CAPSA_PRODUCT = {
  name: "Capsa",
  subtitle: "Context-First Secure Agent Harness",
  cli: "capsa",
  mark: "◤",
  accentDark: "#4FB3A9",
  accentLight: "#1F7A72",
  configDir: "~/.config/capsa/",
  projectPolicyPath: ".capsa/policy.yaml",
  instructionFile: "CAPSA.md",
  compatibleInstructionFile: "AGENTS.md",
  gitRefPrefix: "refs/capsa/",
  envPrefix: "CAPSA_",
  keychainService: "capsa",
  specVersion: "v1.1-spec",
} as const;

/** Marker for packages that only freeze a boundary in this build. */
export const PHASE0 = "phase0-skeleton" as const;
