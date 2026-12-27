import type { PausedVerbResponse, PausedWinner } from "./contracts/remote-protocol.ts";
import type { ParentChannel } from "./slot-client.ts";

/** The bootstrapper's ask on the supervisor-to-child channel. */
export const PAUSED_VERB = "phoebe:paused-verb";

/** The engine's answer to a {@link PAUSED_VERB}, carrying the ask's `requestId`. */
export const PAUSED_VERB_REPLY = "phoebe:paused-verb-reply";

/**
 * Answer or cancel one paused unit, named by its question. `by` is who asked,
 * and `agentSession` the label of the agent session they asked through.
 */
export type PausedVerbAsk = { questionId: string; by: string; agentSession?: string } & (
  | { verb: "answer"; text: string }
  | { verb: "cancel" }
);

/** What the engine answers: the outcome, without the routing the bootstrapper adds. */
export type PausedVerbResult = {
  outcome: PausedVerbResponse["outcome"];
  detail: string;
  winner?: PausedWinner;
};

export type PausedVerbRequestMessage = {
  type: typeof PAUSED_VERB;
  requestId: string;
  ask: PausedVerbAsk;
};

export type PausedVerbReplyMessage = {
  type: typeof PAUSED_VERB_REPLY;
  requestId: string;
  result: PausedVerbResult;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The ask a message carries, or null for anything else on the channel. */
export function parsePausedVerbRequest(
  message: unknown,
): { requestId: string; ask: PausedVerbAsk } | null {
  if (!isRecord(message) || message["type"] !== PAUSED_VERB) return null;
  const requestId = message["requestId"];
  const ask = message["ask"];
  if (!nonEmpty(requestId) || !isRecord(ask)) return null;
  const { verb, questionId, by, text, agentSession } = ask;
  if (!nonEmpty(questionId) || typeof by !== "string") return null;
  const who = { questionId, by, ...(nonEmpty(agentSession) ? { agentSession } : {}) };
  if (verb === "cancel") return { requestId, ask: { verb, ...who } };
  if (verb === "answer" && typeof text === "string") {
    return { requestId, ask: { verb, text, ...who } };
  }
  return null;
}

const OUTCOMES: ReadonlySet<string> = new Set([
  "answered",
  "cancelled",
  "conflict",
  "not-found",
  "refused",
  "unavailable",
]);

/** The reply a message carries, or null for anything else on the channel. */
export function parsePausedVerbReply(
  message: unknown,
): { requestId: string; result: PausedVerbResult } | null {
  if (!isRecord(message) || message["type"] !== PAUSED_VERB_REPLY) return null;
  const requestId = message["requestId"];
  const result = message["result"];
  if (!nonEmpty(requestId) || !isRecord(result)) return null;
  if (typeof result["outcome"] !== "string" || !OUTCOMES.has(result["outcome"])) return null;
  if (typeof result["detail"] !== "string") return null;
  return { requestId, result: result as PausedVerbResult };
}

export type PausedVerbServer = {
  /**
   * Hand every ask to `handle` and send back what it returns. Until a handler
   * is set, asks are answered `unavailable`. Returns the unset.
   */
  serve: (handle: (ask: PausedVerbAsk) => PausedVerbResult) => () => void;
  /** Stop listening on the channel, so it no longer keeps the process alive. */
  dispose: () => void;
};

/**
 * The paused-unit asks on this process's IPC channel, or null with no channel.
 * Each ask is answered on the same channel, so the bootstrapper can tell the
 * person who asked what happened.
 */
export function createPausedVerbServer(
  parent: ParentChannel,
  opts: { log: (line: string) => void },
): PausedVerbServer | null {
  if (typeof parent.on !== "function" || parent.send === undefined) return null;
  const send = parent.send;
  let handler: ((ask: PausedVerbAsk) => PausedVerbResult) | null = null;
  const reply = (requestId: string, result: PausedVerbResult): void => {
    const message: PausedVerbReplyMessage = { type: PAUSED_VERB_REPLY, requestId, result };
    try {
      send(message, (error) => {
        if (error) opts.log(`Could not answer a paused-unit ask — ${error.message}`);
      });
    } catch (error) {
      opts.log(
        `Could not answer a paused-unit ask — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const onMessage = (message: unknown): void => {
    const parsed = parsePausedVerbRequest(message);
    if (parsed === null) return;
    let result: PausedVerbResult;
    if (handler === null) {
      result = { outcome: "unavailable", detail: "the pipeline is still starting" };
    } else {
      try {
        result = handler(parsed.ask);
      } catch (error) {
        result = {
          outcome: "unavailable",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    reply(parsed.requestId, result);
  };
  parent.on("message", onMessage);
  return {
    serve(handle) {
      handler = handle;
      return () => {
        if (handler === handle) handler = null;
      };
    },
    dispose() {
      handler = null;
      parent.off?.("message", onMessage);
    },
  };
}
