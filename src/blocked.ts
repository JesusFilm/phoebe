import type { PhoebeLabel } from "./labels.ts";
import { parseUnitTimeoutMarker } from "./quarantine.ts";

/** Phoebe-owned label on a ticket whose run said it needs a human. */
export const PHOEBE_BLOCKED_LABEL = "phoebe:blocked";

/** The label as {@link addLabelCreatingIfMissing} creates it in a repo that lacks it. */
export const PHOEBE_BLOCKED: PhoebeLabel = {
  name: PHOEBE_BLOCKED_LABEL,
  description: "Phoebe stopped on this ticket — a human needs to act, then remove this label",
};

/** The line an agent writes in its blocked comment, on a line of its own. */
export const BLOCKED_MARKER = "<!-- phoebe-blocked -->";

const BLOCKED_MARKER_RE = /^<!--\s*phoebe-blocked\s*-->/im;

/** Whether a comment is a blocked run's, with the marker on its own line. */
export function hasBlockedMarker(body: string): boolean {
  return BLOCKED_MARKER_RE.test(body);
}

const ACK_MARKER = "<!-- phoebe-blocked-ack -->";
const ACK_MARKER_RE = /^<!--\s*phoebe-blocked-ack\s*-->/im;

/**
 * The blocked comment the ticket's latest run left and the engine has not acted
 * on yet, or `null` when there is none. `comments` come oldest-first, as `gh`
 * returns them; the scan runs newest-first and stops at the first
 * acknowledgement or unproductive-run marker.
 * Only Phoebe's own comments count, so a passer-by on a public repo cannot
 * take a ticket out of the queue by pasting the marker.
 */
export function liveBlockedComment<T extends { body: string; authorLogin: string | null }>(
  comments: readonly T[],
  phoebeLogin: string,
): T | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i]!;
    if (comment.authorLogin !== phoebeLogin) continue;
    if (ACK_MARKER_RE.test(comment.body)) return null;
    if (parseUnitTimeoutMarker(comment.body) !== null) return null;
    if (BLOCKED_MARKER_RE.test(comment.body)) return comment;
  }
  return null;
}

/** The acknowledgement the sweep posts when it labels a ticket `phoebe:blocked`. */
export function buildBlockedComment(): string {
  return [
    `⏸️ Phoebe's last run on this ticket stopped because a person has to act, and ` +
      `its comment above says what it needs. Phoebe labelled the ticket ` +
      `\`${PHOEBE_BLOCKED_LABEL}\` and won't pick it up again while the label is on.`,
    "",
    `Once you have answered or fixed what the run asked about, remove the ` +
      `\`${PHOEBE_BLOCKED_LABEL}\` label and the ticket goes back in the queue.`,
    "",
    ACK_MARKER,
  ].join("\n");
}
