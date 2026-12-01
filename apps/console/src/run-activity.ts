export type RunActivity = {
  /** Run id → the install it runs on. */
  runs: ReadonlyMap<string, string>;
  /** Installs whose start has been asked for and not yet answered. */
  pending: ReadonlySet<string>;
};

export const NO_ACTIVITY: RunActivity = { runs: new Map(), pending: new Set() };

/** The rail asked main for a run on `dir`; the id is on its way. */
export function runAsked(activity: RunActivity, dir: string): RunActivity {
  return { ...activity, pending: new Set([...activity.pending, dir]) };
}

/** Main answered with a run id — or refused, in which case `runId` is null. */
export function runAnswered(activity: RunActivity, dir: string, runId: string | null): RunActivity {
  const pending = new Set(activity.pending);
  pending.delete(dir);
  const runs = new Map(activity.runs);
  if (runId !== null) runs.set(runId, dir);
  return { runs, pending };
}

/** A run learned from its lines: one the install page started, most likely. */
export function runSeen(activity: RunActivity, runId: string, dir: string): RunActivity {
  if (activity.runs.get(runId) === dir) return activity;
  return { ...activity, runs: new Map([...activity.runs, [runId, dir]]) };
}

/** The run ended, whoever started it. */
export function runEnded(activity: RunActivity, runId: string): RunActivity {
  if (!activity.runs.has(runId)) return activity;
  const runs = new Map(activity.runs);
  runs.delete(runId);
  return { ...activity, runs };
}

/** The installs with something in flight: the rail's spinner set. */
export function busyInstalls(activity: RunActivity): ReadonlySet<string> {
  return new Set([...activity.pending, ...activity.runs.values()]);
}
