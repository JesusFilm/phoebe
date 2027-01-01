export type UnitRef = { kind: string; id: string };

/** One unit this pipeline is running right now. */
export type CurrentUnit = {
  unit: UnitRef;
  /** When the loop admitted it — the `started` event's timestamp. */
  startedAt: string;
  /** Its whole-run budget, resolved per kind at boot; `null` if unstated. */
  runBudgetMs: number | null;
  /**
   * The provider, model and effort the unit was admitted to run on, from its
   * `started` event (#928). An abandoned unit's history record reads them from
   * here, since the process that knew them is gone. `null` in a snapshot an
   * older engine wrote.
   */
  provider: string | null;
  model: string | null;
  effort: string | null;
  /** The number of the step-up entry those settings came from. Absent on a first run. */
  stepUp?: number;
};

/**
 * The fixed-size current-state snapshot `phoebe list` reads. Deliberately a
 * bounded set of last-event fields — never a rolling log (#73 Decision 4), which
 * would reintroduce the on-disk growth Decision 1 avoids. `currentUnits` is
 * bounded by the pipeline's `concurrency` (#422), so it stays fixed-size in the sense
 * that matters: an operator's screen, not an ever-growing file.
 */
export type StatusSnapshot = {
  tenant: string;
  /** Which pipeline wrote this file. Its directory already says so; the field is what
   *  makes a snapshot read on its own — `cat`'d, or shipped somewhere else. */
  pipeline: string;
  /** What this pipeline is running, oldest admission first (#422). */
  currentUnits: CurrentUnit[];
  /** A pass selected a unit and is parked on the broker's slot grant (#422). */
  waitingForSlot: boolean;
  /**
   * Why the last unit failed or was quarantined, until a later unit completes
   * (#1053). A claim about the pipeline now, not history: the unit log and
   * `phoebe history` keep every failure.
   */
  lastError: string | null;
  /** When `lastError` was recorded; `null` with it, and in a snapshot an older engine wrote. */
  lastErrorAt: string | null;
  lastTimeoutAt: string | null;
  /**
   * Why the tenant's own container is out of date while units keep using it,
   * and what to do. Absent when nothing says that it is.
   */
  containerOutOfDate?: string;
  updatedAt: string;
};
