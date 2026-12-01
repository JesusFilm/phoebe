import type { HarnessReport, LocalInstall } from "phoebe-agent/contracts";

/** Long enough after launch that the first reads of each install have landed. */
export const UPDATE_CHECK_DELAY_MS = 20_000;
/** Vendors ship daily at most; a few hours is soon enough to hear about it. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** As much of an install as the watch reads: where it is, and whether it has a container. */
export type WatchedInstall = Pick<LocalInstall, "dir" | "state">;

export type UpdateWatchDeps<Install extends WatchedInstall = LocalInstall> = {
  /** The preference, read at the moment a check would start. */
  enabled: () => boolean;
  installs: () => Promise<Install[]>;
  check: (install: Install, lookUp: boolean) => Promise<HarnessReport>;
  emit: (install: string, report: HarnessReport) => void;
  delayMs?: number;
  intervalMs?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export type UpdateWatch = {
  /** Start or stop according to the preference. Called at launch and whenever it is saved. */
  refresh: () => void;
  /** One round, now. Resolves when every install has been read. */
  runOnce: () => Promise<void>;
  stop: () => void;
};

export function createUpdateWatch<Install extends WatchedInstall = LocalInstall>(
  deps: UpdateWatchDeps<Install>,
): UpdateWatch {
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer =
    deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const delayMs = deps.delayMs ?? UPDATE_CHECK_DELAY_MS;
  const intervalMs = deps.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  let timer: unknown = null;
  let running = false;

  async function runOnce(): Promise<void> {
    if (running || !deps.enabled()) return;
    running = true;
    try {
      let lookUp = true;
      for (const install of await deps.installs()) {
        if (install.state === "not-initialised") continue;
        try {
          deps.emit(install.dir, await deps.check(install, lookUp));
          lookUp = false;
        } catch {}
      }
    } catch {
    } finally {
      running = false;
    }
  }

  function schedule(ms: number): void {
    timer = setTimer(() => {
      void runOnce().finally(() => {
        if (timer !== null) schedule(intervalMs);
      });
    }, ms);
  }

  function stop(): void {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return {
    refresh: () => {
      if (!deps.enabled()) {
        stop();
        return;
      }
      if (timer === null) schedule(delayMs);
    },
    runOnce,
    stop,
  };
}
