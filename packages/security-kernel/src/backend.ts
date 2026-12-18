import {
  CAPSA_PRODUCT,
  type ExecRequest,
  type ExecResult,
  PHASE0,
  type QuoteVerifyRequest,
  type QuoteVerifyResult,
  type SandboxBackend,
  type SandboxCapabilities,
  SandboxCapabilityError,
  type SandboxHandle,
  type SandboxSpec,
} from "@capsa/shared-types";
import { LINUX_STRONG_MATRIX } from "./matrix.js";
import {
  currentPlatform,
  type HostPrimitiveReport,
  probeHostPrimitives,
  SANDBOX_ENFORCEMENT_GAP,
  STRONG_PRIMITIVES,
} from "./probe.js";

export const SECURITY_KERNEL = {
  packageId: "@capsa/security-kernel",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
} as const;

/**
 * Host probe plus the enforcement gap.
 * `level` is the isolation this process will actually apply. Phase 0 applies none.
 * `hostPrimitives` is observational and is not a passing G1 result.
 */
export interface Phase0SandboxCapabilities {
  readonly level: "none";
  readonly badge: "Limited";
  readonly platform: ReturnType<typeof currentPlatform>;
  readonly missing: string[];
  readonly enforcement: "not_implemented";
  readonly hostPrimitives: HostPrimitiveReport;
}

export interface SandboxMatrixReport {
  readonly phase: "phase0-scaffold";
  readonly executed: false;
  readonly gate: "G1";
  readonly note: string;
  readonly capabilities: SandboxCapabilities;
  readonly dimensions: readonly {
    readonly id: (typeof LINUX_STRONG_MATRIX)[number]["id"];
    readonly title: string;
    readonly mechanism: string;
    readonly requiredCase: string;
    readonly status: "not_run";
  }[];
}

export class Phase0SandboxBackend implements SandboxBackend {
  async capabilities(): Promise<Phase0SandboxCapabilities> {
    const hostPrimitives = probeHostPrimitives();
    const missing = [SANDBOX_ENFORCEMENT_GAP];
    for (const primitive of STRONG_PRIMITIVES) {
      if (!hostPrimitives[primitive].present) missing.push(primitive);
    }
    return {
      level: "none",
      badge: "Limited",
      platform: currentPlatform(),
      missing,
      enforcement: "not_implemented",
      hostPrimitives,
    };
  }

  async prepare(spec: SandboxSpec): Promise<SandboxHandle> {
    throw await this.unavailable(`SandboxBackend.prepare (${spec.taskId})`);
  }

  async execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult> {
    throw await this.unavailable(
      `SandboxBackend.execute (${handle.handleId}, argv ${request.argv.length})`,
    );
  }

  async verifyFullLineQuote(req: QuoteVerifyRequest): Promise<QuoteVerifyResult[]> {
    throw await this.unavailable(`SandboxBackend.verifyFullLineQuote (${req.snapshotId})`);
  }

  async terminate(handle: SandboxHandle): Promise<void> {
    throw await this.unavailable(`SandboxBackend.terminate (${handle.handleId})`);
  }

  async cleanup(handle: SandboxHandle): Promise<void> {
    throw await this.unavailable(`SandboxBackend.cleanup (${handle.handleId})`);
  }

  private async unavailable(feature: string): Promise<SandboxCapabilityError> {
    const caps = await this.capabilities();
    return new SandboxCapabilityError(
      `${feature} is not available. Phase 0 does not enforce a sandbox. Missing: ${caps.missing.join(", ")}.`,
      caps.missing,
    );
  }
}

export async function runSandboxMatrixScaffold(
  backend: SandboxBackend = new Phase0SandboxBackend(),
): Promise<SandboxMatrixReport> {
  const capabilities = await backend.capabilities();
  return {
    phase: "phase0-scaffold",
    executed: false,
    gate: "G1",
    note: "Phase 0 freezes the six Linux Strong dimensions and records the host probe. It does not run the cases.",
    capabilities,
    dimensions: LINUX_STRONG_MATRIX.map((dimension) => ({
      id: dimension.id,
      title: dimension.title,
      mechanism: dimension.mechanism,
      requiredCase: dimension.requiredCase,
      status: "not_run" as const,
    })),
  };
}
