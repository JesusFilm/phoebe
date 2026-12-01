import type { CompanionUpdate } from "phoebe-agent/contracts";
import { BridgeRefusal } from "./channels.ts";
import { feedFor, RELEASES_PAGE, type FeedChoice, type UpdateFeed } from "./update-feed.ts";

/**
 * How often a running companion asks again. Four hours: a release is a
 * merge a human makes a few times a week, and a check is one small GET.
 */
export const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

/** The slice of `electron-updater`'s `autoUpdater` this drives. */
export type UpdaterControls = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  setFeedURL: (feed: UpdateFeed) => void;
  checkForUpdates: () => Promise<unknown>;
  downloadUpdate: () => Promise<unknown>;
  quitAndInstall: () => void;
};

/**
 * The updates arm. The first four are the bridge's; the five below them are the
 * updater's events, which main forwards because only main can hear them.
 */
export type CompanionUpdates = {
  state: () => CompanionUpdate;
  /**
   * A check: read the feed, point the updater at it, ask. Fired at launch, on
   * the timer, and from the settings page. A no-op while a download is in
   * flight or a build is staged, because a fresh `checking` would throw away
   * the one state the operator is waiting on.
   */
  check: () => Promise<void>;
  download: () => Promise<void>;
  restart: () => void;
  available: (version: string) => void;
  notAvailable: () => void;
  progress: (percent: number) => void;
  downloaded: (version: string) => void;
  failed: (error: unknown) => void;
};

export type UpdatesDeps = {
  updater: UpdaterControls;
  /** `process.platform`. macOS does not update until the signing task lands. */
  platform: string;
  /** `app.isPackaged`. A checkout updates with git, not with this. */
  packaged: boolean;
  /** Which feed applies, asked again on every check (update-feed.ts). */
  feed: () => Promise<FeedChoice>;
  /** Told on every change, so a window that is already open follows along. */
  onChange: (update: CompanionUpdate) => void;
};

export function createCompanionUpdates(deps: UpdatesDeps): CompanionUpdates {
  const blocked = unsupportedReason(deps.platform, deps.packaged);

  if (blocked === null) {
    deps.updater.autoDownload = false;
    deps.updater.allowDowngrade = false;
    deps.updater.autoInstallOnAppQuit = true;
  }

  let state: CompanionUpdate =
    blocked === null
      ? { kind: "checking" }
      : { kind: "unsupported", reason: blocked, releases: RELEASES_PAGE };

  function settle(next: CompanionUpdate): void {
    if (state.kind === "unsupported") return;
    state = next;
    deps.onChange(state);
  }

  function notNow(what: string): BridgeRefusal {
    return new BridgeRefusal(
      state.kind === "unsupported"
        ? {
            code: "refused",
            message: state.reason,
            instruction: `Download it from ${RELEASES_PAGE}.`,
          }
        : { code: "refused", message: `there is no update to ${what}` },
    );
  }

  function busy(): boolean {
    return state.kind === "downloading" || state.kind === "ready";
  }

  return {
    state: () => state,

    check: async () => {
      if (blocked !== null) return;
      if (busy()) return;
      try {
        const choice = await deps.feed();
        if (busy()) return;
        const feed = feedFor(choice);
        if (feed === null) {
          settle({ kind: "unread", message: choice.kind === "unread" ? choice.message : "" });
          return;
        }
        settle({ kind: "checking" });
        deps.updater.setFeedURL(feed);
        await deps.updater.checkForUpdates();
      } catch (error) {
        if (busy()) return;
        settle({ kind: "unread", message: messageOf(error) });
      }
    },

    download: async () => {
      if (state.kind !== "available") throw notNow("download");
      const { version } = state;
      settle({ kind: "downloading", version, percent: 0 });
      try {
        await deps.updater.downloadUpdate();
      } catch (error) {
        settle({ kind: "unread", message: messageOf(error) });
      }
    },

    restart: () => {
      if (state.kind !== "ready") throw notNow("install");
      deps.updater.quitAndInstall();
    },

    available: (version) => settle({ kind: "available", version }),
    notAvailable: () => settle({ kind: "current" }),
    progress: (percent) => {
      if (state.kind !== "downloading") return;
      settle({ kind: "downloading", version: state.version, percent: Math.round(percent) });
    },
    downloaded: (version) => settle({ kind: "ready", version }),
    failed: (error) => settle({ kind: "unread", message: messageOf(error) }),
  };
}

function unsupportedReason(platform: string, packaged: boolean): string | null {
  if (!packaged) return "a companion run from a checkout updates with git, not from a release";
  if (platform === "darwin") {
    return "the macOS build is unsigned, so it cannot install an update — download the new one instead";
  }
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
