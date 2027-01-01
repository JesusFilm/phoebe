import type { ContainerOutage, ContainerReason } from "./contracts/container-outage.ts";
import { RunnerError } from "./runner/connect.ts";

/** How many times a runner has to start again within {@link RESTART_WINDOW_MS} to count as restarting. */
export const RESTARTS_TO_REPORT = 3;
export const RESTART_WINDOW_MS = 10 * 60 * 1000;

/** The short name of each reason, as `phoebe doctor` and `phoebe status` print it. */
export const REASON_NAMES: Readonly<Record<ContainerReason, string>> = {
  "not-answering": "not answering",
  restarting: "keeps restarting",
  key: "key does not match",
  "too-old": "runner is too old",
  image: "image is missing something",
};

type Outage = Omit<ContainerOutage, "since">;

const NOT_ANSWERING: Outage = {
  reason: "not-answering",
  problem: "The runner in this tenant's container does not answer.",
  fix:
    "On the host, `phoebe status` says what Docker knows about the container, and " +
    "`phoebe start` starts it when it is down.",
};

const STOPPING: Outage = {
  reason: "not-answering",
  problem: "The runner in this tenant's container is stopping and takes no new units.",
  fix:
    "`phoebe start` on the host starts a new container once the units in this one are done. If " +
    "that command is no longer running, run it again.",
};

const RESTARTING: Outage = {
  reason: "restarting",
  problem: "This tenant's container keeps restarting.",
  fix:
    "On the host, `phoebe status` names the container, and `docker logs` with that name says " +
    "why it stops. Correct that, then run `phoebe stop` and `phoebe start`.",
};

const KEY_FIX =
  "On the host, run `phoebe stop` and then `phoebe start`, which gives both sides the same key.";

/** The engine was given no key to its tenant's container. */
export const NO_KEY: Outage = {
  reason: "key",
  problem: "The engine got no key to this tenant's container.",
  fix: `${KEY_FIX} If that changes nothing, upgrade the installed Phoebe first.`,
};

/** The outage behind an error from connecting to a runner, or from losing it. */
export function outageBehind(error: unknown): Outage {
  if (!(error instanceof RunnerError)) return NOT_ANSWERING;
  switch (error.problem) {
    case "key":
      return {
        reason: "key",
        problem: "The runner in this tenant's container does not have the engine's key.",
        fix: KEY_FIX,
      };
    case "too-old":
      return {
        reason: "too-old",
        problem: error.message,
        fix:
          "The runner comes from the Phoebe that is installed on the host. Upgrade that with " +
          "`npm install -g phoebe-agent@latest`, then run `phoebe stop` and `phoebe start`.",
      };
    case "image":
      return {
        reason: "image",
        problem: error.message,
        fix:
          "Add it in the Dockerfile or devcontainer.json that the image is built from. Once that " +
          "is on the default branch, run `phoebe stop` and then `phoebe start` on the host.",
      };
    case "stopping":
      return STOPPING;
    case "unreachable":
    case "lost":
      return NOT_ANSWERING;
  }
}

/** Follows one engine's connection to its tenant's container, and tells when it can be used. */
export type OutageWatch = {
  /** The engine connected to the runner that `start` names, which is null when it does not say. */
  up(start: string | null): void;
  /** Connecting failed, or the connection was lost. Returns what is wrong. */
  down(error: unknown): Outage;
  /** The engine cannot try, because it has no key. */
  noKey(): void;
};

/**
 * Report through `onChange` when a tenant's container goes down, when the
 * reason changes, and when it is back, which is null. Each connection names the
 * start of the runner behind it, so a runner that starts over and over is told
 * apart from one that is only down.
 */
export function watchForOutage(opts: {
  readonly onChange: (outage: ContainerOutage | null) => void;
  readonly now?: () => number;
}): OutageWatch {
  const { onChange, now = Date.now } = opts;
  let current: ContainerOutage | null | undefined;
  let lastStart: string | null = null;
  let restarts: number[] = [];

  const set = (outage: Outage): void => {
    if (current?.reason === outage.reason && current.problem === outage.problem) return;
    current = { ...outage, since: current?.since ?? new Date(now()).toISOString() };
    onChange(current);
  };

  return {
    up: (start) => {
      if (start !== null && lastStart !== null && start !== lastStart) restarts.push(now());
      lastStart = start ?? lastStart;
      if (current === null) return;
      current = null;
      onChange(null);
    },
    down: (error) => {
      restarts = restarts.filter((at) => now() - at < RESTART_WINDOW_MS);
      const seen = outageBehind(error);
      const outage =
        seen.reason === "not-answering" && restarts.length >= RESTARTS_TO_REPORT
          ? RESTARTING
          : seen;
      set(outage);
      return outage;
    },
    noKey: () => set(NO_KEY),
  };
}
