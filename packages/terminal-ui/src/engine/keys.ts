import { Key, matchesKey } from "@earendil-works/pi-tui";

export type WorkspaceKey =
  "steer" | "cancel" | "plan" | "fold" | "palette" | "thinking" | "sidebar" | "other";

/** Keyboard routing stays in the engine adapter. Views only receive the resulting action. */
export function routeWorkspaceKey(data: string): WorkspaceKey {
  if (matchesKey(data, Key.escape) || matchesKey(data, "escape")) return "steer";
  if (matchesKey(data, Key.ctrl("c"))) return "cancel";
  if (matchesKey(data, Key.shift("tab"))) return "plan";
  if (matchesKey(data, Key.ctrl("o"))) return "fold";
  if (matchesKey(data, Key.ctrl("k"))) return "palette";
  if (matchesKey(data, Key.ctrl("t"))) return "thinking";
  if (matchesKey(data, Key.ctrl("b"))) return "sidebar";
  return "other";
}
