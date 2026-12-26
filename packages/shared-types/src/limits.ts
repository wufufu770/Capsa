/**
 * Hard safety limits shared by the policy engine, SlotManager, delegation gate
 * and runtime overrides (Capsa 2.0.1).
 *
 * Agent concurrency rule:
 *  - each Task runs at most 3 live agents, and Main counts toward the 3
 *    (Main + at most 2 Branches);
 *  - the default starts only Main; Branches are spawned only on delegation;
 *  - no configuration layer or runtime override may exceed the hard limit.
 */

/** Unit: count of live agents (Main included). */
export const MAX_LIVE_AGENTS_HARD_LIMIT = 3;
/** Unit: count of live agents (Main included). Default = hard limit, so Main + 2 Branches is possible by default. */
export const DEFAULT_MAX_LIVE_AGENTS = MAX_LIVE_AGENTS_HARD_LIMIT;
/** Unit: count of live agents. 1 = Main only (delegation effectively disabled). */
export const MIN_MAX_LIVE_AGENTS = 1;

export interface MaxLiveAgentsClamp {
  value: number;
  /** Present when the input was rejected/tightened. */
  warning?: string;
}

/**
 * Clamp a configured maxLiveAgents into [1, 3].
 *  - undefined            -> default (no warning)
 *  - > 3 (incl. Infinity) -> 3, warning
 *  - < 1                  -> 1, warning
 *  - NaN / non-number / non-integer / > MAX_SAFE_INTEGER -> default, warning
 */
export function clampMaxLiveAgents(raw: unknown, source: string): MaxLiveAgentsClamp {
  if (raw === undefined) return { value: DEFAULT_MAX_LIVE_AGENTS };
  const shown = typeof raw === "number" ? String(raw) : JSON.stringify(raw) ?? String(raw);
  if (typeof raw !== "number" || Number.isNaN(raw)) {
    return {
      value: DEFAULT_MAX_LIVE_AGENTS,
      warning: source + " maxLiveAgents " + shown + " is not a valid number; using default " + DEFAULT_MAX_LIVE_AGENTS,
    };
  }
  if (raw === Number.POSITIVE_INFINITY || raw > MAX_LIVE_AGENTS_HARD_LIMIT) {
    if (raw !== Number.POSITIVE_INFINITY && (!Number.isInteger(raw) || raw > Number.MAX_SAFE_INTEGER)) {
      return {
        value: DEFAULT_MAX_LIVE_AGENTS,
        warning: source + " maxLiveAgents " + shown + " is not a safe integer; using default " + DEFAULT_MAX_LIVE_AGENTS,
      };
    }
    return {
      value: MAX_LIVE_AGENTS_HARD_LIMIT,
      warning:
        source + " maxLiveAgents " + shown + " exceeds the hard safety limit " + MAX_LIVE_AGENTS_HARD_LIMIT + " (Main + 2 Branches); clamped to " + MAX_LIVE_AGENTS_HARD_LIMIT,
    };
  }
  if (raw === Number.NEGATIVE_INFINITY) {
    return {
      value: MIN_MAX_LIVE_AGENTS,
      warning: source + " maxLiveAgents -Infinity is below " + MIN_MAX_LIVE_AGENTS + "; clamped to " + MIN_MAX_LIVE_AGENTS + " (Main only)",
    };
  }
  if (!Number.isInteger(raw)) {
    return {
      value: DEFAULT_MAX_LIVE_AGENTS,
      warning: source + " maxLiveAgents " + shown + " is not an integer; using default " + DEFAULT_MAX_LIVE_AGENTS,
    };
  }
  if (raw < MIN_MAX_LIVE_AGENTS) {
    return {
      value: MIN_MAX_LIVE_AGENTS,
      warning: source + " maxLiveAgents " + shown + " is below " + MIN_MAX_LIVE_AGENTS + "; clamped to " + MIN_MAX_LIVE_AGENTS + " (Main only)",
    };
  }
  return { value: raw };
}
