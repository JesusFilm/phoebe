import type {
  InstallDirectoryFacts,
  InstallState,
  LocalInstall,
  LocalReportEvent,
} from "phoebe-agent/contracts";
import { BridgeRefusal } from "./channels.ts";
import type { ContainerRead } from "./container-read.ts";

/** How often a running install is re-read (#527 §5). */
export const LOCAL_READ_INTERVAL_MS = 15_000;

export type LocalReadDeps = {
  /** This install's facts right now, or null when it is no longer one. */
  facts: (dir: string) => Promise<LocalInstall | null>;
  /** May take a moment: it asks the host about the files as well as reading them. */
  directory: (install: LocalInstall) => InstallDirectoryFacts | Promise<InstallDirectoryFacts>;
  /** One exec of `phoebe status --json` in the install's container. */
  read: (install: LocalInstall) => Promise<ContainerRead>;
  /** Subscribe to the container's lifecycle. Returns the unsubscribe. */
  watch: (install: LocalInstall, onChange: () => void) => () => void;
  /** Where a finished read goes. Main broadcasts it to every window. */
  emit: (event: LocalReportEvent) => void;
  now?: () => Date;
  intervalMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type LocalReads = {
  /**
   * Bring the loop in line with the install list: watch the new ones, drop the
   * forgotten ones. Called with every list main derives, so adding a folder
   * starts reading it without a second code path.
   */
  sync: (installs: readonly LocalInstall[]) => void;
  /** Read one install now and answer with the event that went out (#527 §6). */
  refresh: (dir: string) => Promise<LocalReportEvent>;
  /** Drop every watcher and timer. The app is quitting. */
  stop: () => void;
};

type Watched = {
  unwatch: () => void;
  timer: unknown;
  state: InstallState;
  chain: Promise<unknown>;
};

export function createLocalReads(deps: LocalReadDeps): LocalReads {
  const now = deps.now ?? (() => new Date());
  const intervalMs = deps.intervalMs ?? LOCAL_READ_INTERVAL_MS;
  const setTimer =
    deps.setTimer ??
    ((fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    });
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));

  const watched = new Map<string, Watched>();

  function disarm(entry: Watched): void {
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
  }

  function rearm(dir: string, running: boolean): void {
    const entry = watched.get(dir);
    if (entry === undefined) return;
    disarm(entry);
    if (running) entry.timer = setTimer(() => void read(dir), intervalMs);
  }

  async function readOnce(dir: string): Promise<LocalReportEvent> {
    const facts = await deps.facts(dir);
    if (facts === null) {
      throw new BridgeRefusal({
        code: "refused",
        message: `${dir} is not a local install the companion knows`,
        instruction: "Add the folder on the rail, then read it again.",
      });
    }
    const directory = await deps.directory(facts);
    const at = now().toISOString();
    const base = { type: "report", install: dir, at, facts, directory } as const;

    if (facts.state !== "running") {
      rearm(dir, false);
      const event: LocalReportEvent = {
        ...base,
        report: null,
        reason: facts.detail ?? notRunningReason(facts),
      };
      deps.emit(event);
      return event;
    }

    const result = await deps.read(facts);
    rearm(dir, true);
    const event: LocalReportEvent = result.ok
      ? {
          ...base,
          report: { schema: result.schema, receivedAt: at, report: result.report },
        }
      : { ...base, report: null, reason: result.reason };
    deps.emit(event);
    return event;
  }

  function read(dir: string): Promise<LocalReportEvent> {
    const entry = watched.get(dir);
    if (entry === undefined) return readOnce(dir);
    const next = entry.chain.then(
      () => readOnce(dir),
      () => readOnce(dir),
    );
    entry.chain = next.catch(() => undefined);
    return next;
  }

  function begin(install: LocalInstall, entry: Watched): void {
    entry.state = install.state;
    entry.unwatch = deps.watch(install, () => void read(install.dir));
    void read(install.dir);
  }

  return {
    sync(installs) {
      const listed = new Set(installs.map((install) => install.dir));

      for (const [dir, entry] of watched) {
        if (listed.has(dir)) continue;
        disarm(entry);
        entry.unwatch();
        watched.delete(dir);
      }

      for (const install of installs) {
        const existing = watched.get(install.dir);
        if (existing !== undefined) {
          if (existing.state === "not-initialised" && install.state !== "not-initialised") {
            existing.unwatch();
            begin(install, existing);
          }
          existing.state = install.state;
          continue;
        }
        const entry: Watched = {
          unwatch: () => undefined,
          timer: null,
          state: install.state,
          chain: Promise.resolve(),
        };
        watched.set(install.dir, entry);
        begin(install, entry);
      }
    },

    refresh(dir) {
      return read(dir);
    },

    stop() {
      for (const entry of watched.values()) {
        disarm(entry);
        entry.unwatch();
      }
      watched.clear();
    },
  };
}

function notRunningReason(install: LocalInstall): string {
  return install.state === "not-initialised"
    ? "this folder has no Phoebe install in it yet"
    : "the container is not running, so there is nothing to report";
}
