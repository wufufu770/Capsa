export type { AuditLink } from "./audit.js";
export { AUDIT_GENESIS, appendChainHead, auditRowHash, verifyAuditChain } from "./audit.js";
export type { Phase0SandboxCapabilities, SandboxMatrixReport } from "./backend.js";
export { Phase0SandboxBackend, runSandboxMatrixScaffold, SECURITY_KERNEL } from "./backend.js";
export type { DegradedSandboxCapabilities } from "./degraded.js";
export { DegradedSandboxBackend, probeDegraded } from "./degraded.js";
export {
  assertSafeGitArgs,
  buildHardenedGitArgv,
  GitHygieneError,
  HARDENED_GIT_CONFIG,
  HARDENED_GIT_ENV,
} from "./git.js";
export type { ApprovalChoice, GrantEffect, GrantView } from "./grants.js";
export { evaluateGrants, storedGrantDecision } from "./grants.js";
export type { LoadedHooks, UserHook } from "./hooks.js";
export {
  HOOK_POINTS,
  HookTrustError,
  loadUserHooks,
  runUserHook,
  tightenWithHook,
} from "./hooks.js";
export type { SandboxMatrixId } from "./matrix.js";
export { LINUX_STRONG_MATRIX } from "./matrix.js";
export type { MatrixDimensionResult, MatrixRunReport } from "./matrix-run.js";
export { runLinuxStrongMatrix } from "./matrix-run.js";
export type {
  LoadedMcpConfig,
  McpServerConfig,
  McpToolDefinition,
  McpToolOutput,
} from "./mcp.js";
export {
  assertExecutablePin,
  assertMcpToolPin,
  canonicalJson,
  diffMcpToolSets,
  hashMcpCommand,
  hashMcpToolDefinition,
  hashMcpToolSet,
  loadMcpConfig,
  McpBridge,
  McpTrustError,
  mcpToolsFromDiscovery,
} from "./mcp.js";
export { toWorkspaceRelative } from "./paths.js";
export type { IsolatingSandboxBackend, SandboxFactoryOptions } from "./platform.js";
export {
  assertStrongIsolation,
  canOpenStdio,
  createSandboxBackend,
  nativeSessionBadge,
} from "./platform.js";
export type { EffectivePolicy, PolicyEvaluation, PolicyVars, PolicyWarning } from "./policy.js";
export {
  builtinPolicy,
  evaluateFilesystem,
  evaluateNetwork,
  evaluateProcess,
  globMatch,
  isDestructiveCommand,
  loadLayeredPolicy,
  PolicyError,
  parsePolicyYaml,
  policySha256,
  tightenPolicy,
} from "./policy.js";
export type { HostPrimitiveReport, PrimitiveProbe, StrongPrimitive } from "./probe.js";
export {
  currentPlatform,
  probeHostPrimitives,
  SANDBOX_ENFORCEMENT_GAP,
  STRONG_PRIMITIVES,
} from "./probe.js";
export type { LinuxSandboxCapabilities, LinuxSandboxOptions } from "./sandbox.js";
export { LinuxSandboxBackend } from "./sandbox.js";
export type { KeychainPort, SecretBackend, SecretBrokerOptions } from "./secrets.js";
export { credentialFileMode, SecretBroker, SecretToolKeychain } from "./secrets.js";
export type { IsolatedStdio, StdioOpenRequest } from "./stdio.js";
