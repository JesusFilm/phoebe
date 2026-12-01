/** The releases, for a feed to hang off and for macOS to be sent to by hand. */
export const RELEASES_PAGE = "https://github.com/JesusFilm/phoebe/releases";

/** What `electron-updater` is pointed at. A `GenericServerOptions`, structurally. */
export type UpdateFeed = { provider: "generic"; url: string };

/**
 * Which feed applies, before it is a URL.
 *
 * `unread` is the third case and the reason this is not a nullable string: a
 * feed nobody could work out checks nothing at all, rather than quietly falling
 * back to `latest`.
 */
export type FeedChoice =
  | { kind: "latest" }
  | { kind: "pinned"; version: string }
  | { kind: "unread"; message: string };

/** The feed for a choice, or null when there is nothing to read. */
export function feedFor(choice: FeedChoice): UpdateFeed | null {
  switch (choice.kind) {
    case "latest":
      return { provider: "generic", url: `${RELEASES_PAGE}/latest/download` };
    case "pinned":
      return {
        provider: "generic",
        url: `${RELEASES_PAGE}/download/phoebe-agent@${choice.version}`,
      };
    case "unread":
      return null;
  }
}
