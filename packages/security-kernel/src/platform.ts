import type {
  Platform,
  SandboxBackend,
  SandboxCapabilities,
  SecurityBadge,
} from "@capsa/shared-types";
import { SandboxCapabilityError } from "@capsa/shared-types";
import { DegradedSandboxBackend } from "./degraded.js";
import { currentPlatform } from "./probe.js";
import { LinuxSandboxBackend, type LinuxSandboxOptions } from "./sandbox.js";
import type { IsolatedStdio, StdioOpenRequest } from "./stdio.js";

export interface SandboxFactoryOptions extends LinuxSandboxOptions {
  readonly platform?: Platform;
  /** When true, prepare/execute fail closed unless isolation is `strong`. */
  readonly requireStrong?: boolean;
}

export interface IsolatingSandboxBackend extends SandboxBackend {
  openStdio?(
    handle: Awaited<ReturnType<SandboxBackend["prepare"]>>,
    request: StdioOpenRequest,
  ): Promise<IsolatedStdio>;
}

/** Platform-aware backend. Linux keeps the Strong path. macOS and Windows stay honest. */
export function createSandboxBackend(options: SandboxFactoryOptions = {}): IsolatingSandboxBackend {
  const platform = options.platform ?? currentPlatform();
  if (platform === "linux") {
    return new LinuxSandboxBackend(options.fault === undefined ? {} : { fault: options.fault });
  }
  return new DegradedSandboxBackend(platform, {
    ...(options.requireStrong === undefined ? {} : { requireStrong: options.requireStrong }),
  });
}

export function assertStrongIsolation(caps: SandboxCapabilities): void {
  if (caps.level !== "strong") {
    throw new SandboxCapabilityError(
      `Strong isolation is required. Current level is ${caps.level}. Missing: ${caps.missing.join(", ")}.`,
      caps.missing,
    );
  }
}

export function nativeSessionBadge(caps: SandboxCapabilities): SecurityBadge {
  if (caps.level === "strong" && caps.badge === "Native Secure" && caps.platform === "linux") {
    return "Native Secure";
  }
  return "Limited";
}

export function canOpenStdio(
  backend: SandboxBackend,
): backend is IsolatingSandboxBackend & Required<Pick<IsolatingSandboxBackend, "openStdio">> {
  return typeof (backend as IsolatingSandboxBackend).openStdio === "function";
}
