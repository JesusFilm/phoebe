import { describe, expect, test } from "vite-plus/test";
import { asSha } from "../../src/branded.ts";
import type { WorkflowJob, WorkflowRun } from "../../src/github-client.ts";
import {
  failedJobsOf,
  mayHoldFailures,
  mergeQueuePr,
  onPullRequestBranches,
} from "./failed-jobs.ts";

const RUN: WorkflowRun = {
  id: 1,
  name: "CI",
  headBranch: "feature",
  headSha: asSha("a".repeat(40)),
  fromFork: false,
  status: "completed",
  conclusion: "failure",
  attempt: 1,
  createdAt: "2026-12-01T00:00:00Z",
};

let nextId = 1;
const job = (over: Partial<WorkflowJob>): WorkflowJob => {
  const id = nextId++;
  return {
    id,
    name: "test",
    attempt: 1,
    conclusion: "failure",
    startedAt: `2026-12-01T00:00:${String(id % 60).padStart(2, "0")}Z`,
    completedAt: "2026-12-01T00:05:00Z",
    url: `https://ci/${id}`,
    ...over,
  };
};

describe("mayHoldFailures", () => {
  test("a fork's run never does, whatever its conclusion", () => {
    expect(mayHoldFailures({ ...RUN, fromFork: true })).toBe(false);
  });

  test("a run that passed first time does not, and one that passed on a re-run does", () => {
    expect(mayHoldFailures({ ...RUN, conclusion: "success" })).toBe(false);
    expect(mayHoldFailures({ ...RUN, conclusion: "success", attempt: 2 })).toBe(true);
    expect(mayHoldFailures({ ...RUN, conclusion: "cancelled" })).toBe(true);
  });
});

describe("failedJobsOf", () => {
  test("a job that failed and then passed names the first attempt it passed in", () => {
    const jobs = [
      job({ attempt: 3, conclusion: "success", url: "third" }),
      job({ attempt: 1 }),
      job({ attempt: 2, conclusion: "success", url: "second" }),
      job({ attempt: 1, name: "lint", conclusion: "success" }),
    ];
    const failed = failedJobsOf({ ...RUN, attempt: 3 }, jobs);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.passedLater).toEqual({ attempt: 2, url: "second" });
  });

  test("another job's pass, and an earlier pass, are no evidence", () => {
    const failed = failedJobsOf({ ...RUN, attempt: 2 }, [
      job({ attempt: 1, conclusion: "success" }),
      job({ attempt: 2 }),
      job({ attempt: 2, name: "lint", conclusion: "success" }),
    ]);
    expect(failed.map((failure) => failure.passedLater)).toEqual([null]);
  });

  test("two jobs of one name pass only when both do", () => {
    const failed = failedJobsOf({ ...RUN, attempt: 2 }, [
      job({ attempt: 1 }),
      job({ attempt: 1 }),
      job({ attempt: 2, conclusion: "success" }),
      job({ attempt: 2 }),
    ]);
    expect(failed.every((failure) => failure.passedLater === null)).toBe(true);
  });

  test("a failure listed again under a later attempt it did not run in counts once", () => {
    const first = job({ attempt: 1, id: 90 });
    const failed = failedJobsOf({ ...RUN, attempt: 2 }, [{ ...first, id: 91, attempt: 2 }, first]);
    expect(failed.map((failure) => failure.jobId)).toEqual([90]);
  });
});

describe("branches", () => {
  test("only a merge queue branch names a pull request", () => {
    expect(mergeQueuePr(`gh-readonly-queue/main/pr-41-${"a".repeat(40)}`)).toBe(41);
    expect(mergeQueuePr(`gh-readonly-queue/release/2.x/pr-7-${"0".repeat(40)}`)).toBe(7);
    expect(mergeQueuePr("fix/pr-41-abc")).toBeNull();
  });

  test("a queue run goes on its pull request's branch, and an unknown one on a branch of its own", () => {
    const on = (branch: string) => failedJobsOf({ ...RUN, headBranch: branch }, [job({})]);
    const failures = [
      ...on("feature"),
      ...on(`gh-readonly-queue/main/pr-41-${"a".repeat(40)}`),
      ...on(`gh-readonly-queue/main/pr-42-${"b".repeat(40)}`),
    ];
    const asked: number[][] = [];
    const placed = onPullRequestBranches(failures, (numbers) => {
      asked.push([...numbers]);
      return new Map([[41, "feature"]]);
    });
    expect(placed.map((failure) => failure.branch)).toEqual([
      "feature",
      "feature",
      "pull request #42",
    ]);
    expect(asked).toEqual([[41, 42]]);
  });
});
