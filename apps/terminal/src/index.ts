import type { ControlEvent, ControlPlane } from "@capsa/interactive";
import { CAPSA_PRODUCT } from "@capsa/shared-types";
import {
  MARK,
  renderWorkspace,
  resolveTheme,
  type SecurityBadge,
  type WorkspaceModel,
} from "@capsa/terminal-ui";

export const TERMINAL_APP = {
  packageId: "@capsa/terminal",
  phase: "phase2",
  product: CAPSA_PRODUCT.name,
} as const;

export interface TerminalIo {
  log: (line: string) => void;
}

export interface WorkspaceLaunch {
  readonly columns?: number;
  readonly badge?: SecurityBadge;
  readonly model?: WorkspaceModel;
}

/**
 * Prints one workspace frame and returns.
 * A real tty session is started by the command entry when stdout is a terminal.
 * This function does not enable raw mode.
 */
export function runTerminalWorkspace(
  io: TerminalIo = console,
  options: WorkspaceLaunch = {},
): number {
  const model = options.model ?? previewModel(options.columns ?? 100, options.badge ?? "Limited");
  io.log(`${MARK} ${CAPSA_PRODUCT.cli}`);
  for (const line of renderWorkspace(model)) io.log(line);
  return 0;
}

/** Subscribe the workspace to Control Plane events. The view does not decide policy. */
export function followControlPlane(
  plane: ControlPlane,
  sink: (event: ControlEvent) => void,
): () => void {
  return plane.subscribe((event) => {
    sink(event);
  });
}

function previewModel(columns: number, badge: SecurityBadge): WorkspaceModel {
  return {
    columns,
    theme: resolveTheme({ requested: "dark" }),
    project: "workspace",
    branch: "main",
    badge,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinking: "med",
    mode: "plan",
    spentUsd: 0.14,
    budgetUsd: 20,
    headroomUsed: 0.38,
    transcript: [
      {
        role: "you",
        text: "Inspect the pool timeout. Read only.",
        paste: { lines: 62, artifactId: "art_01J" },
      },
      {
        role: "assistant",
        text: "Two bottlenecks: the acquire path leaks a slot, and max_connections is 10.",
        thought: "▸ Thought for 2.8s · 386 tok",
        tools: ["✓ read src/db/pool.ts (11ms)"],
      },
    ],
    todos: [{ mark: "▸", text: "Check pool release" }],
    input: "",
  };
}
