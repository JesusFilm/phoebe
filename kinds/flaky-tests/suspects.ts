import type { IssueStateInfo } from "../../src/github-client.ts";
import type { FailedJob } from "./failed-jobs.ts";
import type { FileResolver, NamedTest } from "./test-names.ts";

/** One test failing in one job. */
export type TestFailure = FailedJob & {
  test: string;
  /** The test file's path as the job's log prints it. */
  printedFile: string;
  /** How many of the repository's test files failed in the job, this one included. */
  filesFailedInJob: number;
};

/** A test file whose failures look like a flake. */
export type Suspect = {
  /** The file's path in the repository. */
  file: string;
  failures: TestFailure[];
  /** The completed ticket this one is a regression of, when there is one. */
  regressionOf: number | null;
};

/** A ticket filed for a test file. */
export type FiledTicket = IssueStateInfo & { number: number };

/** A decision that filed nothing, kept so the file is left alone for a while. */
export type Decision = {
  verdict: "not-a-flake" | "already-reported";
  reason: string;
  /** ISO. */
  at: string;
};

export type FilingDecision =
  | { action: "investigate"; suspect: Suspect }
  | { action: "skip"; reason: string };

/** The word one GitHub search finds every ticket by. */
export const MARKER_TEXT = "phoebe-flaky-test";

const MARKER = /<!--\s*phoebe-flaky-test\s+file=(\S+)\s*-->/;

/** How long a decision that filed nothing stands. */
export const DECISION_STANDS_MS = 7 * 86_400_000;

/** The hidden marker a file's ticket carries. */
export function renderMarker(file: string): string {
  return `<!-- ${MARKER_TEXT} file=${encodeURI(file)} -->`;
}

/** The file an issue's marker names, or null when it carries none that reads. */
export function parseMarker(body: string): string | null {
  const encoded = MARKER.exec(body)?.[1];
  if (encoded === undefined) return null;
  try {
    return decodeURI(encoded);
  } catch {
    return null;
  }
}

/** Every named failure whose file is in the checkout, by that file. */
export function failuresByFile(
  jobs: readonly FailedJob[],
  testsOf: (jobId: number) => readonly NamedTest[],
  resolve: FileResolver,
): Map<string, TestFailure[]> {
  const byFile = new Map<string, TestFailure[]>();
  for (const job of jobs) {
    const testsByFile = new Map<string, Map<string, string>>();
    for (const { test, file } of testsOf(job.jobId)) {
      const path = resolve(file);
      if (path === null) continue;
      testsByFile.set(path, (testsByFile.get(path) ?? new Map()).set(test, file));
    }
    for (const [path, tests] of testsByFile) {
      const failures = byFile.get(path) ?? [];
      for (const [test, printedFile] of tests) {
        failures.push({ ...job, test, printedFile, filesFailedInJob: testsByFile.size });
      }
      byFile.set(path, failures);
    }
  }
  return byFile;
}

export function branchesOf(failures: readonly TestFailure[]): Set<string> {
  return new Set(failures.map((failure) => failure.branch));
}

/** Whether a job that failed with one of these tests passed when it was re-run. */
export function passedOnRerun(failures: readonly TestFailure[]): boolean {
  return failures.some((failure) => failure.passedLater !== null);
}

function isSuspect(failures: readonly TestFailure[], minBranches: number): boolean {
  return passedOnRerun(failures) || branchesOf(failures).size >= minBranches;
}

/**
 * What to do about a file, given the tickets already filed for it. An open one
 * covers it, and one closed as not planned or as a duplicate is a person's
 * decision that holds until they reopen it. One closed as completed is a fix:
 * only runs first started after the newest such close can show it did not hold.
 */
export function decideFile(
  file: string,
  failures: readonly TestFailure[],
  tickets: readonly FiledTicket[],
  minBranches: number,
): FilingDecision {
  if (!isSuspect(failures, minBranches)) return { action: "skip", reason: "not a suspect" };
  const standing = tickets.find(
    (ticket) =>
      ticket.state === "open" ||
      ticket.stateReason === "not_planned" ||
      ticket.stateReason === "duplicate",
  );
  if (standing !== undefined) {
    const how =
      standing.state === "open" ? "open" : `closed as ${standing.stateReason!.replace("_", " ")}`;
    return { action: "skip", reason: `#${standing.number} is ${how}` };
  }
  const closedAt = (ticket: FiledTicket): number => Date.parse(ticket.closedAt ?? "") || 0;
  const [newest] = [...tickets].sort((a, b) => closedAt(b) - closedAt(a));
  if (newest === undefined) {
    return {
      action: "investigate",
      suspect: { file, failures: [...failures], regressionOf: null },
    };
  }
  const since = failures.filter((failure) => Date.parse(failure.runStartedAt) > closedAt(newest));
  if (!isSuspect(since, minBranches)) {
    return { action: "skip", reason: `not a suspect since #${newest.number} was completed` };
  }
  return {
    action: "investigate",
    suspect: { file, failures: since, regressionOf: newest.number },
  };
}

export function decisionStands(decision: Decision, now: Date): boolean {
  return now.getTime() - Date.parse(decision.at) < DECISION_STANDS_MS;
}

/**
 * Whether an earlier decision still keeps a suspect from being looked at. "Not
 * a flake" is only ever decided without a passing re-run, so one that shows up
 * since overturns it.
 */
export function heldBack(suspect: Suspect, decision: Decision | undefined, now: Date): boolean {
  if (decision === undefined || !decisionStands(decision, now)) return false;
  return !(decision.verdict === "not-a-flake" && passedOnRerun(suspect.failures));
}

/** How many failed jobs the failures come from. */
export function failedJobCount(failures: readonly TestFailure[]): number {
  return new Set(failures.map((failure) => failure.jobId)).size;
}

export function latestFailureAt(failures: readonly TestFailure[]): number {
  return Math.max(...failures.map((failure) => Date.parse(failure.failedAt)));
}

/** The order to show failures in: the ones a re-run passed, then the most recent. */
export function compareEvidence(a: TestFailure, b: TestFailure): number {
  return (
    Number(b.passedLater !== null) - Number(a.passedLater !== null) ||
    Date.parse(b.failedAt) - Date.parse(a.failedAt)
  );
}

/** Most failures first, then the most recent failure, then by path. */
export function compareSuspects(a: Suspect, b: Suspect): number {
  return (
    failedJobCount(b.failures) - failedJobCount(a.failures) ||
    latestFailureAt(b.failures) - latestFailureAt(a.failures) ||
    (a.file < b.file ? -1 : 1)
  );
}
