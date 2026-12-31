import { Socket } from "node:net";
import type { Duplex } from "node:stream";

/** End one side of a call at once, so that whoever reads it sees an error and not an end. */
export function cut(side: Duplex): void {
  if (side instanceof Socket) side.resetAndDestroy();
  else side.destroy(new Error("The call was cut."));
}

/**
 * Carry bytes both ways until each side has ended. A side that goes away
 * before both directions are done takes the other with it, so that a reply cut
 * short never looks like a whole one.
 */
export function join(near: Duplex, far: Duplex): void {
  for (const [from, to] of [
    [near, far],
    [far, near],
  ] as const) {
    from.on("error", () => {});
    from.on("close", () => {
      const isDone = from.readableEnded && from.writableFinished;
      if (!isDone && !to.destroyed) cut(to);
    });
    from.pipe(to);
  }
}
