import type { HarnessAdapter, HarnessCapabilities } from "@capsa/shared-types";
import { createFixtureAdapter } from "./runtime.js";
import type { ExternalAdapter } from "./types.js";

const NATIVE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  session_resume: true,
  native_fork: false,
  native_compaction: true,
  usage_reporting: "exact",
  prompt_cache: "explicit_breakpoints",
  permission_events: true,
  permission_enforcement: "enforced",
  external_sandbox: "supported",
  network_control: "none",
  file_change_events: true,
  cancel_guarantee: "graceful_then_kill",
  egress_class: "local",
};

const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  session_resume: true,
  native_fork: false,
  native_compaction: true,
  usage_reporting: "provider_reported",
  prompt_cache: "automatic",
  permission_events: true,
  permission_enforcement: "best_effort",
  external_sandbox: "supported",
  network_control: "external_only",
  file_change_events: true,
  cancel_guarantee: "graceful_then_kill",
  egress_class: "public_cloud",
};

const CODEX_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  session_resume: false,
  native_fork: false,
  native_compaction: false,
  usage_reporting: "estimated",
  prompt_cache: "none",
  permission_events: false,
  permission_enforcement: "best_effort",
  external_sandbox: "supported",
  network_control: "external_only",
  file_change_events: false,
  cancel_guarantee: "graceful_then_kill",
  egress_class: "public_cloud",
};

const CLAUDE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  session_resume: true,
  native_fork: false,
  native_compaction: true,
  usage_reporting: "provider_reported",
  prompt_cache: "explicit_breakpoints",
  permission_events: true,
  permission_enforcement: "best_effort",
  external_sandbox: "supported",
  network_control: "external_only",
  file_change_events: true,
  cancel_guarantee: "graceful_then_kill",
  egress_class: "public_cloud",
};

export function createNativeAdapter(): ExternalAdapter {
  return createFixtureAdapter({
    id: "native",
    lockedVersion: "capsa-native-0.3",
    launchArgv: ["capsa"],
    capabilities: NATIVE_CAPABILITIES,
  });
}

export function createOpenCodeAdapter(): ExternalAdapter {
  return createFixtureAdapter({
    id: "opencode",
    lockedVersion: "opencode-acp-contract",
    launchArgv: ["opencode", "acp"],
    capabilities: OPENCODE_CAPABILITIES,
  });
}

export function createCodexAdapter(): ExternalAdapter {
  return createFixtureAdapter({
    id: "codex",
    lockedVersion: "codex-exec-json-contract",
    launchArgv: ["codex", "exec", "--json"],
    capabilities: CODEX_CAPABILITIES,
  });
}

export function createClaudeCodeAdapter(): ExternalAdapter {
  return createFixtureAdapter({
    id: "claude-code",
    lockedVersion: "claude-code-cli-contract",
    launchArgv: ["claude", "--output-format", "stream-json"],
    capabilities: CLAUDE_CAPABILITIES,
  });
}

export function negotiateCapabilities(
  adapter: ExternalAdapter | (HarnessAdapter & { lockedVersion?: string }),
): HarnessCapabilities & {
  readonly adapterId: string;
  readonly lockedVersion: string;
} {
  return {
    ...adapter.capabilities,
    adapterId: adapter.id,
    lockedVersion:
      "lockedVersion" in adapter && adapter.lockedVersion ? adapter.lockedVersion : adapter.id,
  };
}
