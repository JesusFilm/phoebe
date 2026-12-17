import type { ParentChannel } from "./slot-client.ts";

/** The message type on the supervisor-to-child channel. It carries nothing else. */
export const WAKE = "wake";

/** Whether one message on the channel is a wake. */
export function isWakeMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as Record<string, unknown>)["type"] === WAKE
  );
}

export type WakeListener = {
  /** Called on every wake. Returns the unsubscribe. */
  onWake: (listener: () => void) => () => void;
  /** Stop listening on the channel, so it no longer keeps the process alive. */
  dispose: () => void;
};

/**
 * The wakes on this process's IPC channel, or null with no channel. A wake
 * names no work: it only ends the idle wait, and the next pass reads GitHub
 * for what there is to do.
 */
export function createWakeListener(parent: ParentChannel): WakeListener | null {
  if (typeof parent.on !== "function") return null;
  const listeners = new Set<() => void>();
  const onMessage = (message: unknown): void => {
    if (!isWakeMessage(message)) return;
    for (const listener of listeners) listener();
  };
  parent.on("message", onMessage);
  return {
    onWake(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
      parent.off?.("message", onMessage);
    },
  };
}
