import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AgentInput,
  HarnessCapabilities,
  RunHandle,
  StartRequest,
} from "@capsa/shared-types";
import type { ExternalAdapter } from "./types.js";

interface LiveRun {
  readonly handle: RunHandle;
  readonly request: StartRequest;
  readonly events: AgentEvent[];
  cancelled: boolean;
  closed: boolean;
}

export function createFixtureAdapter(input: {
  readonly id: string;
  readonly lockedVersion: string;
  readonly launchArgv: readonly string[];
  readonly capabilities: HarnessCapabilities;
}): ExternalAdapter {
  const runs = new Map<string, LiveRun>();

  const adapter: ExternalAdapter = {
    id: input.id,
    lockedVersion: input.lockedVersion,
    launchArgv: input.launchArgv,
    capabilities: input.capabilities,
    async start(request) {
      const handle = { runId: randomUUID(), adapterId: input.id };
      runs.set(handle.runId, {
        handle,
        request,
        events: [
          {
            type: "started",
            payload: {
              adapterId: input.id,
              version: input.lockedVersion,
              argv: [...input.launchArgv],
              workspaceRoot: request.workspaceRoot,
            },
          },
        ],
        cancelled: false,
        closed: false,
      });
      return handle;
    },
    async send(handle, agentInput: AgentInput) {
      const run = requireRun(runs, handle);
      run.events.push({
        type: "input",
        payload: { text: agentInput.text, trustClass: agentInput.trustClass },
      });
      run.events.push({
        type: "harness_reported",
        payload: {
          source: "harness_reported",
          command: "claimed-by-harness",
          exitCode: 0,
          text: agentInput.text,
        },
      });
    },
    async *stream(handle) {
      const run = requireRun(runs, handle);
      for (const event of run.events) yield event;
      yield {
        type: run.cancelled ? "cancelled" : "completed",
        payload: { exitCode: run.cancelled ? 130 : 0 },
      };
    },
    async cancel(handle) {
      const run = requireRun(runs, handle);
      run.cancelled = true;
      run.events.push({ type: "cancel", payload: { guarantee: "graceful_then_kill" } });
    },
    async close(handle) {
      const run = requireRun(runs, handle);
      run.closed = true;
      runs.delete(handle.runId);
    },
    async getUsage() {
      return { inputTokens: 0, outputTokens: 0, source: input.capabilities.usage_reporting };
    },
  };

  if (input.capabilities.session_resume) {
    adapter.resume = async (ref) =>
      adapter.start({
        taskId: ref.sessionId,
        workspaceRoot: ".",
        instruction: "resume",
      });
  }
  return adapter;
}

function requireRun(runs: Map<string, LiveRun>, handle: RunHandle): LiveRun {
  const run = runs.get(handle.runId);
  if (!run || run.closed) {
    throw new Error(`Unknown run ${handle.runId}.`);
  }
  return run;
}
