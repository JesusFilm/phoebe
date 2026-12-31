import { setTimeout as sleep } from "node:timers/promises";
import type { RunnerConnection, RunnerError } from "./connect.ts";

/**
 * How long to wait before the next try once a connection is lost or refused.
 * With the time one try may take, that is well under 30 seconds between tries.
 */
export const RECONNECT_MS = 5_000;

/** How an engine reaches the runner in its tenant's own container. */
export type RunnerSource = {
  /** Try once to connect. */
  readonly connect: () => Promise<RunnerConnection>;
  /** Defaults to {@link RECONNECT_MS}. */
  readonly reconnectMs?: number;
};

/** What happens to the connection that {@link keepConnected} holds. */
export type ConnectionEvents = {
  onConnected(connection: RunnerConnection): void;
  onLost(why: RunnerError): void;
  /** One try failed. The next one follows. */
  onRefused(why: unknown): void;
};

/** A connection that is made again whenever it is gone. */
export type KeptConnection = {
  /** Resolves once the first try has succeeded or failed. */
  readonly tried: Promise<void>;
  /** Drop the connection and stop trying. */
  close(): Promise<void>;
};

/** Connect to a runner, and connect again each time that fails or the connection is lost. */
export function keepConnected(
  { connect, reconnectMs = RECONNECT_MS }: RunnerSource,
  { onConnected, onLost, onRefused }: ConnectionEvents,
): KeptConnection {
  const stopped = new AbortController();
  const { signal } = stopped;
  let current: RunnerConnection | null = null;

  const holdOne = async (sayTried: () => void): Promise<void> => {
    let connection: RunnerConnection;
    try {
      connection = await connect();
    } catch (error) {
      if (!signal.aborted) onRefused(error);
      return sayTried();
    }
    if (signal.aborted) return await connection.close();
    current = connection;
    onConnected(connection);
    sayTried();
    const why = await connection.lost;
    current = null;
    if (!signal.aborted) onLost(why);
  };

  const tried = new Promise<void>((sayTried) => {
    void (async () => {
      while (!signal.aborted) {
        await holdOne(sayTried);
        await sleep(reconnectMs, undefined, { signal }).catch(() => {});
      }
      sayTried();
    })();
  });

  return {
    tried,
    close: async () => {
      stopped.abort();
      await current?.close();
    },
  };
}
