import type { UnitRecordOutcome } from "./contracts/unit-record.ts";

const FAILURE_STREAK_LENGTH = 3;

const FAILURE_STREAK_TARGETS = 2;

const FIRST_FAILURE_HOLD_MS = 5 * 60 * 1000;

/** The length no hold grows past. */
export const MAX_FAILURE_HOLD_MS = 60 * 60 * 1000;

const FAILING_OUTCOMES: ReadonlySet<UnitRecordOutcome> = new Set([
  "failed",
  "unproductive",
  "timed-out",
]);

/** One settled unit as the streak sees it. */
export type SettledUnit = {
  /** How the hold's log line names the unit. */
  name: string;
  /** The object the unit worked on; two units on one target count as one target. */
  target: string;
  outcome: UnitRecordOutcome;
};

/** A pause on admissions that a streak of failures started. */
export type FailureHold = {
  /** The names of the units whose failures started the hold, oldest first. */
  units: readonly string[];
  lengthMs: number;
  until: Date;
};

/** A pipeline's run of failing units, and the hold it puts on admissions. */
export type FailureStreak = {
  /** Count a settled unit, and return the hold it starts, if it starts one. */
  settle(unit: SettledUnit, at: Date): FailureHold | null;
  /** The hold in force at `now`, or `null` when the pipeline may admit. */
  current(now: Date): FailureHold | null;
};

/** The length of a hold that follows `holdsBefore` holds with no success between. */
export function failureHoldMs(holdsBefore: number): number {
  return Math.min(FIRST_FAILURE_HOLD_MS * 2 ** holdsBefore, MAX_FAILURE_HOLD_MS);
}

/** A fresh streak: no failures counted and no hold in force. */
export function createFailureStreak(): FailureStreak {
  let streak: SettledUnit[] = [];
  let holdsSinceSuccess = 0;
  let hold: FailureHold | null = null;
  return {
    settle(unit, at) {
      if (unit.outcome === "completed") {
        streak = [];
        holdsSinceSuccess = 0;
        return null;
      }
      if (!FAILING_OUTCOMES.has(unit.outcome)) return null;
      streak = [...streak, unit].slice(-FAILURE_STREAK_LENGTH);
      if (streak.length < FAILURE_STREAK_LENGTH) return null;
      if (new Set(streak.map((settled) => settled.target)).size < FAILURE_STREAK_TARGETS) {
        return null;
      }
      const lengthMs = failureHoldMs(holdsSinceSuccess);
      holdsSinceSuccess += 1;
      const until = new Date(at.getTime() + lengthMs);
      hold = {
        units: streak.map((settled) => settled.name),
        lengthMs,
        until: hold !== null && hold.until > until ? hold.until : until,
      };
      streak = [];
      return hold;
    },
    current(now) {
      return hold !== null && now.getTime() < hold.until.getTime() ? hold : null;
    },
  };
}
