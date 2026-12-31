import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isGoneRead, isRateLimitedRead } from "../../src/gh-error.ts";
import type { WorkflowRun } from "../../src/github-client.ts";
import type { WorkKindCtx, WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import {
  failedJobsOf,
  mayHoldFailures,
  onPullRequestBranches,
  type FailedJob,
} from "./failed-jobs.ts";
import type { FlakyTestsStore, ReadRun } from "./state.ts";
import { MARKER_TEXT, parseMarker, type FiledTicket } from "./suspects.ts";
import { cleanLog, parseNamedTests, testsInLog } from "./test-names.ts";

const DAY_MS = 86_400_000;

const MISSING_LOG_MAY_APPEAR_MS = DAY_MS;

/** How many logs one agent run reads. */
export const LOGS_PER_RUN = 10;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Write `value` as JSON to one of the unit's files. */
export async function writeUnitJson(
  { execution }: WorkKindRunCtx,
  path: string,
  value: unknown,
): Promise<void> {
  await execution.files.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Every failed job of every run that started in the period, newest failure
 * first. Reads a day at a time and lets the engine's other work run between
 * calls. A run already read is read again only when it has a new attempt.
 */
export async function readFailedJobs(
  ctx: WorkKindRunCtx,
  store: FlakyTestsStore,
  period: { from: Date; to: Date },
): Promise<FailedJob[]> {
  const known = store.runs();
  const read: Record<string, ReadRun> = {};
  const failures = new Map<number, FailedJob>();
  const seen = new Set<number>();

  const readRun = (run: WorkflowRun): FailedJob[] => {
    const found = failedJobsOf(run, ctx.github.workflowJobs(run.id));
    if (run.status === "completed") read[run.id] = { attempt: run.attempt, failures: found };
    return found;
  };

  for (let from = period.from.getTime(); from < period.to.getTime(); from += DAY_MS) {
    ctx.signal.throwIfAborted();
    const to = Math.min(from + DAY_MS, period.to.getTime());
    const runs = ctx.github.workflowRuns({ from: new Date(from), to: new Date(to) });
    for (const run of runs) {
      if (seen.has(run.id) || !mayHoldFailures(run)) continue;
      seen.add(run.id);
      const before = known[run.id];
      if (before !== undefined) read[run.id] = before;
      let found = before?.failures ?? [];
      if (before?.attempt !== run.attempt) {
        await setImmediate();
        ctx.signal.throwIfAborted();
        try {
          found = readRun(run);
        } catch (error) {
          if (isRateLimitedRead(error)) throw error;
          ctx.log(`could not read the jobs of run ${run.id}. ${message(error)}`);
        }
      }
      for (const failure of found) failures.set(failure.jobId, failure);
    }
    store.saveRuns({ ...known, ...read });
  }
  store.saveRuns(read);

  return onPullRequestBranches(
    [...failures.values()],
    (numbers) =>
      new Map(ctx.github.observedPrs(numbers).map((pr) => [Number(pr.number), pr.headRefName])),
  ).sort((a, b) => Date.parse(b.failedAt) - Date.parse(a.failedAt));
}

/**
 * Read the logs no scan has read yet and keep what they name. What a batch
 * named is saved before the next one starts, so a scan cut short loses at most
 * one batch. Returns how many logs were read, and throws when there were logs and
 * no agent run answered for any: the engine does not throw for an agent that
 * exits with an error, and that scan has learned nothing.
 */
export async function readNewLogs(
  ctx: WorkKindRunCtx,
  store: FlakyTestsStore,
  jobs: readonly FailedJob[],
  promptFile: string,
): Promise<number> {
  const unread = jobs.filter((job) => store.tests(job.jobId) === null);
  let fetched = 0;
  let answered = 0;
  for (let at = 0; at < unread.length; at += LOGS_PER_RUN) {
    const batch = await readBatch(ctx, store, unread.slice(at, at + LOGS_PER_RUN), promptFile);
    fetched += batch.fetched;
    answered += batch.answered;
  }
  if (fetched > 0 && answered === 0) {
    throw new Error(`no agent run named the tests of any of the ${fetched} log(s) it was given.`);
  }
  return answered;
}

async function readBatch(
  ctx: WorkKindRunCtx,
  store: FlakyTestsStore,
  jobs: readonly FailedJob[],
  promptFile: string,
): Promise<{ fetched: number; answered: number }> {
  const { files } = ctx.execution;
  const dir = join(ctx.workspace.scratch, "logs");
  const jobsPath = join(dir, "jobs.json");
  const namesPath = join(dir, "names.json");
  await files.remove(dir);

  const logs = new Map<number, string>();
  const listed: Array<{ id: number; workflow: string; job: string; log: string }> = [];
  for (const job of jobs) {
    await setImmediate();
    ctx.signal.throwIfAborted();
    let log: string;
    try {
      log = cleanLog(ctx.github.jobLog(job.jobId));
    } catch (error) {
      if (isRateLimitedRead(error)) throw error;
      ctx.log(`could not read the log of ${job.url}, so it names no test. ${message(error)}`);
      const age = ctx.clock.now().getTime() - Date.parse(job.failedAt);
      if (isGoneRead(error) && age > MISSING_LOG_MAY_APPEAR_MS) store.saveTests(job.jobId, []);
      continue;
    }
    const path = join(dir, `${job.jobId}.log`);
    await files.write(path, log);
    logs.set(job.jobId, log);
    listed.push({ id: job.jobId, workflow: job.workflow, job: job.job, log: path });
  }
  if (logs.size === 0) return { fetched: 0, answered: 0 };
  await writeUnitJson(ctx, jobsPath, listed);

  await ctx.agent.run({
    promptFile,
    promptArgs: { JOBS_JSON: jobsPath, NAMES_JSON: namesPath, LOG_COUNT: String(logs.size) },
  });

  const names = await files.read(namesPath);
  const named = names === null ? null : parseNamedTests(names.toString("utf8"));
  let answered = 0;
  for (const [jobId, log] of logs) {
    const tests = named?.get(jobId);
    if (tests === undefined) continue;
    const kept = testsInLog(log, tests);
    if (kept.length < tests.length) {
      ctx.log(`job ${jobId}: dropped ${tests.length - kept.length} name(s) its log does not have.`);
    }
    store.saveTests(jobId, kept);
    answered += 1;
  }
  if (answered < logs.size) {
    ctx.log(`${logs.size - answered} log(s) got no usable answer; the next scan reads them again.`);
  }
  return { fetched: logs.size, answered };
}

/**
 * Every ticket filed before, by file. The issue list backs up the search, which
 * can lag a ticket that was only just filed.
 */
export function filedTickets(ctx: WorkKindCtx): Map<string, FiledTicket[]> {
  const byFile = new Map<string, FiledTicket[]>();
  const add = (body: string, ticket: () => FiledTicket): void => {
    const file = parseMarker(body);
    if (file !== null) byFile.set(file, [...(byFile.get(file) ?? []), ticket()]);
  };
  const found = ctx.github.listIssuesMentioning(MARKER_TEXT);
  for (const hit of found) {
    const { number, state, stateReason, closedAt } = hit;
    add(hit.body, () => ({ number, state, stateReason, closedAt }));
  }
  const searched = new Set(found.map((hit) => hit.number));
  for (const { number, body } of ctx.github.listNewestIssues()) {
    if (searched.has(number)) continue;
    add(body, () => ({ number, ...ctx.github.issueState(number) }));
  }
  return byFile;
}
