import type { SpendHold } from "./contracts/spend.ts";
import type { ParentChannel } from "./slot-client.ts";

/** A ceiling holds this pipeline. */
export const SPEND_HOLD = "phoebe:spend:hold";
/** The hold has let go. */
export const SPEND_RELEASE = "phoebe:spend:release";

const SCOPES: ReadonlySet<string> = new Set(["tenant", "pipeline"]);
const MEASURES: ReadonlySet<string> = new Set(["usd", "tokens"]);
const WINDOWS: ReadonlySet<string> = new Set(["24h", "7d"]);

/** What one message on the channel says about the hold, or null for anything else. */
export function parseSpendHoldMessage(
  message: unknown,
): { kind: "hold"; hold: SpendHold } | { kind: "release" } | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record["type"] === SPEND_RELEASE) return { kind: "release" };
  if (record["type"] !== SPEND_HOLD) return null;
  const hold = record["hold"];
  if (typeof hold !== "object" || hold === null) return null;
  const { scope, measure, window, limit, spent, since, releaseAt } = hold as Record<
    string,
    unknown
  >;
  if (typeof scope !== "string" || !SCOPES.has(scope)) return null;
  if (typeof measure !== "string" || !MEASURES.has(measure)) return null;
  if (typeof window !== "string" || !WINDOWS.has(window)) return null;
  if (typeof limit !== "number" || typeof spent !== "number") return null;
  if (typeof since !== "string" || typeof releaseAt !== "string") return null;
  return { kind: "hold", hold: hold as SpendHold };
}

export type SpendHoldState = {
  /** The hold in force, or null when admission is free. */
  current: () => SpendHold | null;
  /** Called when a hold lets go. Returns the unsubscribe. */
  onRelease: (listener: () => void) => () => void;
  /** Stop listening on the channel, so it no longer keeps the process alive. */
  dispose: () => void;
};

/**
 * The hold as this process last heard it, or null with no channel: an engine
 * nobody supervises has nobody to weigh its spend.
 */
export function createSpendHoldState(
  parent: ParentChannel,
  opts: { log: (line: string) => void },
): SpendHoldState | null {
  if (typeof parent.on !== "function") return null;
  let hold: SpendHold | null = null;
  const listeners = new Set<() => void>();
  const onMessage = (message: unknown): void => {
    const parsed = parseSpendHoldMessage(message);
    if (parsed === null) return;
    if (parsed.kind === "hold") {
      hold = parsed.hold;
      return;
    }
    if (hold === null) return;
    hold = null;
    opts.log("Spend hold released — admitting units again.");
    for (const listener of listeners) listener();
  };
  parent.on("message", onMessage);
  return {
    current: () => hold,
    onRelease(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
      parent.off?.("message", onMessage);
    },
  };
}
