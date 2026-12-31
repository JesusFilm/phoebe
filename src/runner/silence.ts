import type { Http2Session } from "node:http2";

const CHECKS = 10;

/**
 * Ping the other side, and call `onSilent` once nothing at all has arrived from
 * it for `silenceMs`. Silence is counted in checks, not on the clock, so a
 * process that was held up itself does not take that for the other side's.
 * `readElsewhere` counts bytes that arrived from the same side in another way.
 */
export function watchForSilence(
  session: Http2Session,
  silenceMs: number,
  onSilent: () => void,
  readElsewhere: () => number = () => 0,
): void {
  let bytesRead = 0;
  let silentChecks = 0;
  const timer = setInterval(() => {
    if (session.destroyed) return;
    const now = session.socket.bytesRead + readElsewhere();
    silentChecks = now === bytesRead ? silentChecks + 1 : 0;
    bytesRead = now;
    if (silentChecks >= CHECKS) return onSilent();
    session.ping(() => {});
  }, silenceMs / CHECKS);
  session.on("close", () => clearInterval(timer));
}
