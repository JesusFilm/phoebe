/**
 * Where an update stands, as the companion's main process knows it.
 *
 *  - `unsupported` — this build does not update itself. macOS until the signing
 *    task lands (Squirrel.Mac refuses an unsigned bundle), and any companion run
 *    from a checkout. `reason` is the sentence to show and `releases` the page to
 *    send the operator to, because "nothing happens" is not an answer a window
 *    can render (#527's note on #525).
 *  - `checking` — a check is in flight. Where every supported companion
 *    starts, since the first one is fired as soon as the window is up.
 *  - `current` — the feed offers nothing newer. Includes the case where the feed
 *    is pinned to a relay older than this companion: `allowDowngrade` is false,
 *    so a build behind this one is not an offer to go back (#525 §5).
 *  - `available` — there is a newer build. Nothing is downloaded yet; that takes
 *    a call to `download`.
 *  - `downloading` — with the percentage, so a window can show progress rather
 *    than a spinner over a 120 MB transfer.
 *  - `ready` — downloaded and staged. It installs when the app quits, or sooner
 *    if the operator asks for a restart.
 *  - `unread` — nobody could ask, or the feed did not answer. Not a verdict: a
 *    companion signed in to a relay it cannot reach lands here rather than
 *    silently falling back to the newest build there is, which could be one the
 *    relay does not serve.
 */
export type CompanionUpdate =
  | { kind: "unsupported"; reason: string; releases: string }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent: number }
  | { kind: "ready"; version: string }
  | { kind: "unread"; message: string };
