import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * A reader for the value as of the last render. The reader keeps its identity
 * for the component's life, so an effect or callback that lists it as a
 * dependency is not re-run, or rebuilt, when the value moves; it sees the new
 * value the next time it reads.
 */
export function useLatest<T>(value: T): () => T {
  const held = useRef(value);
  useLayoutEffect(() => {
    held.current = value;
  });
  return useCallback(() => held.current, []);
}

/** Whether the request a ticket was taken for is still the newest. */
export type Ticket = () => boolean;

/** Requests where each new one supersedes every one before it. */
export type NewestRequest = {
  /** A new request: every ticket taken before this one stops being current. */
  start(): Ticket;
  /** A follow-up to the newest request: current until the next start. */
  follow(): Ticket;
};

/**
 * Tickets for requests whose answers arrive out of order, so a slow answer to
 * a superseded request is dropped rather than drawn over the newer one's. The
 * returned object keeps its identity for the component's life.
 */
export function useNewestRequest(): NewestRequest {
  const [requests] = useState(newestRequest);
  return requests;
}

function newestRequest(): NewestRequest {
  let newest = 0;
  const ticket =
    (taken: number): Ticket =>
    () =>
      taken === newest;
  return {
    start: () => ticket(++newest),
    follow: () => ticket(newest),
  };
}
