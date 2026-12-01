import { SLOT_ACQUIRE, SLOT_GRANTED, SLOT_RELEASE } from "../src/slot-client.ts";
import type { SlotBroker } from "./slot-broker.ts";

/** The subset of a child process this adapter needs — injectable for tests. */
export type BrokerChild = {
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (...args: unknown[]) => void): unknown;
  /**
   * Node's real `ChildProcess.send` accepts an optional error-first callback.
   * We always pass one (see `grant`): a child can exit while its slot grant is
   * still in flight, and on Node ≥ 24 a callback-less `send` over a closed
   * channel emits an unhandled `'error'` (`ERR_IPC_CHANNEL_CLOSED`) that would
   * crash the *shared* supervisor and take every co-tenant down with it.
   */
  send?(message: unknown, callback?: (error: Error | null) => void): void;
};

function messageType(message: unknown): unknown {
  return typeof message === "object" && message !== null
    ? (message as { type?: unknown }).type
    : undefined;
}

/**
 * Wire one child's slot requests to the broker under the tenant's `owner` id.
 * Idempotent per child (call once at spawn). The grant is sent only after the
 * broker actually hands out a slot, so a child blocked behind the cap simply
 * waits — no busy-poll.
 */
export function attachBroker(opts: {
  owner: string;
  broker: SlotBroker;
  child: BrokerChild;
}): void {
  const { owner, broker, child } = opts;

  const grant = (): void =>
    child.send?.({ type: SLOT_GRANTED }, (error) => {
      if (error) broker.reclaim(owner);
    });

  child.on("message", (message) => {
    switch (messageType(message)) {
      case SLOT_ACQUIRE:
        void broker.acquire(owner).then(grant);
        break;
      case SLOT_RELEASE:
        broker.release(owner);
        break;
    }
  });
  child.on("exit", () => broker.reclaim(owner));
}
