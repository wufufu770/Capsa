import type { SecurityBadge } from "@capsa/shared-types";

export type ControlEvent =
  | { readonly type: "mode"; readonly mode: "plan" | "exec" }
  | { readonly type: "badge"; readonly badge: SecurityBadge }
  | { readonly type: "message"; readonly role: string; readonly text: string }
  | { readonly type: "approval"; readonly tool: string; readonly path: string }
  | { readonly type: "todo" }
  | { readonly type: "steer" }
  | { readonly type: "cancel"; readonly hard: boolean }
  | { readonly type: "model"; readonly modelId: string }
  | { readonly type: "thinking"; readonly level: string };

export class ControlPlane {
  private readonly listeners = new Set<(event: ControlEvent) => void>();

  subscribe(listener: (event: ControlEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: ControlEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
