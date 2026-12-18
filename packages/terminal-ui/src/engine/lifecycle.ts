export type GuardSignal = "SIGINT" | "SIGTERM" | "uncaughtException";

export interface SignalSource {
  on(signal: GuardSignal, listener: () => void): void;
  off(signal: GuardSignal, listener: () => void): void;
}

export function guardTerminal(stop: () => Promise<void> | void, source: SignalSource): () => void {
  let closed = false;
  const handler = (): void => {
    if (closed) return;
    closed = true;
    void stop();
  };
  source.on("SIGINT", handler);
  source.on("SIGTERM", handler);
  source.on("uncaughtException", handler);
  return () => {
    closed = true;
    source.off("SIGINT", handler);
    source.off("SIGTERM", handler);
    source.off("uncaughtException", handler);
  };
}
