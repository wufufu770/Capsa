export type TurnPhase = "idle" | "streaming" | "tool";

export interface TurnState {
  readonly phase: TurnPhase;
  readonly input: string;
  readonly queued: readonly string[];
  readonly strikes: number;
  readonly taskStatus: string;
  readonly branchesCancelled: boolean;
}

export interface InterruptResult {
  readonly state: TurnState;
  readonly effect: "steer" | "queue" | "clear-input" | "cancel-turn" | "cancel-task" | "none";
}

/**
 * Esc steers the current turn. Ctrl+C cancels the turn, and a second Ctrl+C cancels the task.
 * Neither path is a rendering concern.
 */
export function applyInterrupt(state: TurnState, key: "escape" | "ctrl-c"): InterruptResult {
  if (key === "escape") {
    if (state.phase === "tool") {
      return {
        state: { ...state, strikes: 0 },
        effect: "queue",
      };
    }
    if (state.phase === "streaming") {
      return {
        state: { ...state, phase: "idle", strikes: 0 },
        effect: "steer",
      };
    }
    return { state: { ...state, strikes: 0 }, effect: "steer" };
  }
  if (state.input.length > 0) {
    return { state: { ...state, input: "", strikes: 0 }, effect: "clear-input" };
  }
  if (state.strikes >= 1 || state.phase === "idle") {
    const hard = state.strikes >= 1 && state.phase !== "idle";
    if (!hard && state.phase === "idle") {
      return { state: { ...state, strikes: 1 }, effect: "cancel-turn" };
    }
    return {
      state: {
        ...state,
        phase: "idle",
        strikes: state.strikes + 1,
        taskStatus: "cancelled",
        branchesCancelled: true,
      },
      effect: "cancel-task",
    };
  }
  return {
    state: { ...state, phase: "idle", strikes: 1 },
    effect: "cancel-turn",
  };
}

export function queueMessage(state: TurnState, text: string): TurnState {
  if (state.phase !== "tool") return state;
  return { ...state, queued: [...state.queued, text], input: "" };
}
