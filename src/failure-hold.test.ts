import { describe, expect, test } from "vite-plus/test";
import type { UnitRecordOutcome } from "./contracts/unit-record.ts";
import {
  createFailureStreak,
  failureHoldMs,
  MAX_FAILURE_HOLD_MS,
  type FailureStreak,
} from "./failure-hold.ts";

const MINUTE = 60_000;
const START = new Date("2026-12-01T00:18:00Z");

function settled(target: string, outcome: UnitRecordOutcome = "failed") {
  return { name: `issues ${target}`, target, outcome };
}

function failAll(streak: FailureStreak, targets: readonly string[], at = START) {
  return targets.map((target) => streak.settle(settled(target), at));
}

describe("failureHoldMs", () => {
  test("starts at 5 minutes, doubles, and stops growing at 60 minutes", () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(failureHoldMs)).toEqual([
      5 * MINUTE,
      10 * MINUTE,
      20 * MINUTE,
      40 * MINUTE,
      60 * MINUTE,
      60 * MINUTE,
      MAX_FAILURE_HOLD_MS,
    ]);
  });
});

describe("a failure streak", () => {
  test("the 2026-12-01 order, #1014, #1015, #1014, holds the pipeline", () => {
    const streak = createFailureStreak();
    const [first, second, third] = failAll(streak, ["#1014", "#1015", "#1014"]);
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(third).toEqual({
      units: ["issues #1014", "issues #1015", "issues #1014"],
      lengthMs: 5 * MINUTE,
      until: new Date(START.getTime() + 5 * MINUTE),
    });
  });

  test("three failures on one target start no hold, so quarantine handles that ticket", () => {
    const streak = createFailureStreak();
    expect(failAll(streak, ["#7", "#7", "#7", "#7"])).toEqual([null, null, null, null]);
    expect(streak.current(START)).toBeNull();
  });

  test("unproductive and timed-out units count as failures", () => {
    const streak = createFailureStreak();
    streak.settle(settled("#1", "unproductive"), START);
    streak.settle(settled("#2", "timed-out"), START);
    expect(streak.settle(settled("#3", "failed"), START)).not.toBeNull();
  });

  test("a new hold never ends before the hold already in force", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#1", "#2", "#3"]);
    streak.settle(settled("#9", "completed"), START);
    const later = new Date(START.getTime() + 4 * MINUTE);
    failAll(streak, ["#4", "#5", "#6"], later);
    expect(streak.current(new Date(START.getTime() + 8 * MINUTE))).not.toBeNull();
    expect(streak.current(new Date(START.getTime() + 9 * MINUTE))).toBeNull();
  });

  test("a completed unit breaks the run of failures", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#1", "#2"]);
    streak.settle(settled("#3", "completed"), START);
    expect(failAll(streak, ["#4", "#5"])).toEqual([null, null]);
  });

  test("the last three units decide, so a fourth target after a single-target run holds", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#7", "#7", "#7"]);
    expect(streak.settle(settled("#8"), START)?.units).toEqual([
      "issues #7",
      "issues #7",
      "issues #8",
    ]);
  });

  test("the hold is in force until its end, and not at it", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#1", "#2", "#3"]);
    expect(streak.current(new Date(START.getTime() + 5 * MINUTE - 1))).not.toBeNull();
    expect(streak.current(new Date(START.getTime() + 5 * MINUTE))).toBeNull();
  });

  test("a hold clears the streak, so the next one takes three more failures", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#1", "#2", "#3"]);
    expect(failAll(streak, ["#4", "#5"])).toEqual([null, null]);
    expect(streak.settle(settled("#6"), START)?.lengthMs).toBe(10 * MINUTE);
  });

  test("each hold with no success between doubles, up to 60 minutes", () => {
    const streak = createFailureStreak();
    const lengths = Array.from(
      { length: 6 },
      () => failAll(streak, ["#1", "#2", "#3"])[2]?.lengthMs,
    );
    expect(lengths).toEqual([5, 10, 20, 40, 60, 60].map((minutes) => minutes * MINUTE));
  });

  test("a completed unit resets the hold length", () => {
    const streak = createFailureStreak();
    failAll(streak, ["#1", "#2", "#3"]);
    failAll(streak, ["#1", "#2", "#3"]);
    streak.settle(settled("#4", "completed"), START);
    expect(failAll(streak, ["#1", "#2", "#3"])[2]?.lengthMs).toBe(5 * MINUTE);
  });

  test.each(["abandoned", "lost"] as const)(
    "a unit that is %s neither counts nor resets",
    (how) => {
      const streak = createFailureStreak();
      failAll(streak, ["#1", "#2"]);
      expect(streak.settle(settled("#3", how), START)).toBeNull();
      expect(streak.settle(settled("#4"), START)).not.toBeNull();
    },
  );
});
