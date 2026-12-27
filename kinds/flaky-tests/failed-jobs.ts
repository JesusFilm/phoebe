import type { WorkflowJob, WorkflowRun } from "../../src/github-client.ts";

/** One failed job of one attempt of a run. */
export type FailedJob = {
  jobId: number;
  job: string;
  workflow: string;
  url: string;
  runId: number;
  attempt: number;
  /** When the run's first attempt started. */
  runStartedAt: string;
  failedAt: string;
  branch: string;
  sha: string;
  /** The first later attempt of the same run in which the job passed. */
  passedLater: { attempt: number; url: string } | null;
};

const FAILED: ReadonlySet<string | null> = new Set(["failure", "timed_out"]);
const NOTHING_FAILED: ReadonlySet<string | null> = new Set(["success", "skipped", "neutral"]);
const MERGE_QUEUE_BRANCH = /^gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/;

/** Whether any attempt of the run can hold a failed job a scan may read. */
export function mayHoldFailures(run: WorkflowRun): boolean {
  if (run.fromFork) return false;
  return !(run.attempt === 1 && NOTHING_FAILED.has(run.conclusion));
}

/**
 * The failed jobs of a run, over every attempt. Re-running part of a run lists
 * its other jobs again under the new attempt, with the times they first ran at,
 * so a job is known by its name and start and counted once.
 */
export function failedJobsOf(run: WorkflowRun, jobs: readonly WorkflowJob[]): FailedJob[] {
  const byAttempt = [...jobs].sort((a, b) => a.attempt - b.attempt);
  const failed = new Map<string, WorkflowJob>();
  for (const job of byAttempt) {
    if (!FAILED.has(job.conclusion)) continue;
    const key = `${job.name}\n${job.startedAt ?? job.id}`;
    if (!failed.has(key)) failed.set(key, job);
  }
  return [...failed.values()].map((job) => ({
    jobId: job.id,
    job: job.name,
    workflow: run.name,
    url: job.url,
    runId: run.id,
    attempt: job.attempt,
    runStartedAt: run.createdAt,
    failedAt: job.completedAt ?? job.startedAt ?? run.createdAt,
    branch: run.headBranch ?? run.headSha,
    sha: run.headSha,
    passedLater: laterPass(job, byAttempt),
  }));
}

function laterPass(
  failed: WorkflowJob,
  byAttempt: readonly WorkflowJob[],
): FailedJob["passedLater"] {
  const later = byAttempt.filter((job) => job.name === failed.name && job.attempt > failed.attempt);
  const pass = later.find((job) =>
    later.every((other) => other.attempt !== job.attempt || other.conclusion === "success"),
  );
  return pass === undefined ? null : { attempt: pass.attempt, url: pass.url };
}

/** The pull request a merge queue branch was made for, or null for any other branch. */
export function mergeQueuePr(branch: string): number | null {
  const match = MERGE_QUEUE_BRANCH.exec(branch);
  return match === null ? null : Number(match[1]);
}

/**
 * The failed jobs with each merge queue run put on its pull request's own
 * branch, so the two count as one. A pull request `headOf` does not know keeps
 * all its queue runs on one branch of their own.
 */
export function onPullRequestBranches(
  failures: readonly FailedJob[],
  headOf: (numbers: readonly number[]) => ReadonlyMap<number, string>,
): FailedJob[] {
  const numbers = new Set(failures.flatMap((failure) => mergeQueuePr(failure.branch) ?? []));
  if (numbers.size === 0) return [...failures];
  const heads = headOf([...numbers]);
  return failures.map((failure) => {
    const pr = mergeQueuePr(failure.branch);
    return pr === null ? failure : { ...failure, branch: heads.get(pr) ?? `pull request #${pr}` };
  });
}
