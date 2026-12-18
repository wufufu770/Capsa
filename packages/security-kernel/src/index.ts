export type { Phase0SandboxCapabilities, SandboxMatrixReport } from "./backend.js";
export { Phase0SandboxBackend, runSandboxMatrixScaffold, SECURITY_KERNEL } from "./backend.js";
export type { SandboxMatrixId } from "./matrix.js";
export { LINUX_STRONG_MATRIX } from "./matrix.js";
export type { HostPrimitiveReport, PrimitiveProbe, StrongPrimitive } from "./probe.js";
export {
  currentPlatform,
  probeHostPrimitives,
  SANDBOX_ENFORCEMENT_GAP,
  STRONG_PRIMITIVES,
} from "./probe.js";
