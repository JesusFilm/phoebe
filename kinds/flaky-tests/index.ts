import { posix, join } from "node:path";
import { redactSecretShapes } from "../../bootstrap/redact-output.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import type { NamingIssue } from "../../src/github-client.ts";
import { addLabelCreatingIfMissing, type PhoebeLabel } from "../../src/labels.ts";
import {
  defineWorkKind,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindExecution,
  type WorkKindRunCtx,
  type WorkKindRunResult,
} from "../../src/work-kinds/definition.ts";
import { renderBody, renderTitle, type FiledVerdict } from "./body.ts";
import { parseInvestigation } from "./investigation.ts";
import {
  everyMs,
  FLAKY_TESTS_KIND_NAME,
  resolveFlakyTestsOptions,
  type FlakyTestsOptions,
} from "./options.ts";
import { filedTickets, readFailedJobs, readNewLogs, writeUnitJson } from "./scan.ts";
import { openStore, type FlakyTestsStore, type ScanState } from "./state.ts";
import {
  compareEvidence,
  compareSuspects,
  decideFile,
  decisionStands,
  failuresByFile,
  heldBack,
  passedOnRerun,
  type Decision,
  type Suspect,
  type TestFailure,
} from "./suspects.ts";
import { fileResolver } from "./test-names.ts";

export { FLAKY_TESTS_KIND_NAME };

/** The investigation's prompt, an absolute path into the engine checkout. */
export const FLAKY_TESTS_PROMPT_FILE = join(import.meta.dirname, "prompt.md");

/** The prompt that reads test names out of logs, an absolute path into the engine checkout. */
export const FLAKY_TESTS_LOGS_PROMPT_FILE = join(import.meta.dirname, "logs-prompt.md");

/** How soon a scan that did not finish is tried again. */
export const RETRY_AFTER_FAILURE_MS = 3_600_000;

const MAX_EXCERPTS = 40;
const MAX_ISSUES = 20;
const MAX_ISSUE_BODY = 4_000;
const PHOEBE_MARKER = "<!-- phoebe-";

/** One scan of the CI history, or the investigation of one suspect it found. */
export type FlakyTestsUnit = {
  ref: string;
  /**
   * Lifts an in-memory quarantine when it changes. A scan's changes when it
   * gets through more logs and once a day, a suspect's with every new scan.
   * The engine lifts one only on a pick, so `select` offers a quarantined unit
   * when it has nothing else.
   */
  revision: string;
  suspect?: Suspect;
};

export type FlakyTestsGathered = { units: FlakyTestsUnit[] };

function scanIsDue(state: ScanState, every: number, now: Date): boolean {
  const since = (iso: string | null): number =>
    iso === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(iso);
  return (
    since(state.scannedAt) >= every &&
    since(state.attemptedAt) >= Math.min(every, RETRY_AFTER_FAILURE_MS)
  );
}

function storeOf(config: PhoebeConfig): FlakyTestsStore {
  const pipeline = Object.entries(config.pipelines).find(
    ([, declared]) => declared.kinds[FLAKY_TESTS_KIND_NAME] !== undefined,
  )?.[0];
  if (pipeline === undefined) {
    throw new Error(
      `kinds.${FLAKY_TESTS_KIND_NAME}: no pipeline declares the ${FLAKY_TESTS_KIND_NAME} kind.`,
    );
  }
  return openStore(join(config.paths.stateDir, pipeline, FLAKY_TESTS_KIND_NAME));
}

function writtenByAPerson(issue: NamingIssue): boolean {
  return issue.authorLogin?.endsWith("[bot]") !== true && !issue.body.includes(PHOEBE_MARKER);
}

function issuesAbout(ctx: WorkKindCtx, file: string): NamingIssue[] {
  const name = posix.basename(file);
  const naming = (issue: NamingIssue, text: string): boolean =>
    issue.title.includes(text) || issue.body.includes(text);
  return ctx.github
    .openIssuesNaming(name)
    .filter((issue) => writtenByAPerson(issue) && naming(issue, name))
    .sort((a, b) => Number(naming(b, file)) - Number(naming(a, file)))
    .slice(0, MAX_ISSUES);
}

async function writeFailures(
  suspect: Suspect,
  store: FlakyTestsStore,
  ctx: WorkKindRunCtx,
): Promise<string> {
  const { scratch } = ctx.workspace;
  const newestFirst = [...suspect.failures].sort(compareEvidence);
  const rows: Array<TestFailure & { excerpt: string | null }> = [];
  for (const [index, failure] of newestFirst.entries()) {
    const logged = store
      .tests(failure.jobId)
      ?.find((named) => named.test === failure.test && named.file === failure.printedFile);
    let excerpt: string | null = null;
    if (logged !== undefined && index < MAX_EXCERPTS) {
      excerpt = join(scratch, "excerpts", `${index + 1}.txt`);
      await ctx.execution.files.write(excerpt, logged.excerpt);
    }
    rows.push({ ...failure, excerpt });
  }
  const path = join(scratch, "failures.json");
  await writeUnitJson(ctx, path, rows);
  return path;
}

async function writeIssues(issues: readonly NamingIssue[], ctx: WorkKindRunCtx): Promise<string> {
  const path = join(ctx.workspace.scratch, "issues.json");
  const rows = issues.map(({ number, title, body }) => ({
    number,
    title,
    body: body.slice(0, MAX_ISSUE_BODY),
  }));
  await writeUnitJson(ctx, path, rows);
  return path;
}

async function trackedFiles(execution: WorkKindExecution): Promise<string[]> {
  const { code, stdout, stderr } = await execution.run({ file: "git", args: ["ls-files", "-z"] });
  if (code !== 0) {
    throw new Error(`could not list the checkout's files. git exited ${code}: ${stderr.trim()}`);
  }
  return stdout.split("\0").filter((path) => path !== "");
}

export function createFlakyTestsKind(
  config: PhoebeConfig,
  options: FlakyTestsOptions,
): WorkKindDefinition<FlakyTestsGathered, FlakyTestsUnit> {
  const store = storeOf(config);
  const every = everyMs(options.every);
  const scanRef = `${FLAKY_TESTS_KIND_NAME}:scan`;

  const flakyLabel: PhoebeLabel = {
    name: options.label,
    description: "A test that fails on and off in CI, filed by Phoebe",
  };
  const causeLabel: PhoebeLabel = options.applyReadyLabel
    ? { name: config.readyLabel, description: "Ready for Phoebe to work" }
    : {
        name: options.triagedLabel,
        description: "Phoebe located the cause; a human flips this to the ready label",
      };

  async function scan(ctx: WorkKindRunCtx): Promise<WorkKindRunResult> {
    const now = ctx.clock.now();
    const startedAt = now.toISOString();
    store.update((state) => ({ ...state, attemptedAt: startedAt, queue: [] }));

    const jobs = await readFailedJobs(ctx, store, {
      from: new Date(now.getTime() - everyMs(options.lookback)),
      to: now,
    });
    const logsRead = await readNewLogs(
      ctx,
      store,
      jobs,
      options.logsPromptFile ?? FLAKY_TESTS_LOGS_PROMPT_FILE,
    );

    const byFile = failuresByFile(
      jobs,
      (jobId) => store.tests(jobId) ?? [],
      fileResolver(await trackedFiles(ctx.execution)),
    );
    const tickets = filedTickets(ctx);
    const { decisions, unfinished } = store.read();
    const suspects: Suspect[] = [];
    for (const [file, failures] of byFile) {
      const decided = decideFile(file, failures, tickets.get(file) ?? [], options.minBranches);
      if (decided.action === "skip") {
        if (tickets.has(file)) ctx.log(`${file}: skipped, ${decided.reason}.`);
        continue;
      }
      const decision = decisions[file];
      if (heldBack(decided.suspect, decision, now)) {
        ctx.log(`${file}: left alone, judged ${decision!.verdict} on ${decision!.at}.`);
        continue;
      }
      suspects.push(decided.suspect);
    }
    const triesOf = (suspect: Suspect): number => unfinished[suspect.file] ?? 0;
    suspects.sort((a, b) => triesOf(a) - triesOf(b) || compareSuspects(a, b));
    const queue = suspects.slice(0, options.maxTickets);

    store.update((state) => ({
      ...state,
      scannedAt: startedAt,
      queue,
      unfinished: Object.fromEntries(
        suspects.filter((suspect) => triesOf(suspect) > 0).map((s) => [s.file, triesOf(s)]),
      ),
      decisions: Object.fromEntries(
        Object.entries(state.decisions).filter(([, decision]) => decisionStands(decision, now)),
      ),
    }));
    store.keepTestsOf(new Set(jobs.map((job) => job.jobId)));

    const summary =
      `${jobs.length} failed job(s) in the last ${options.lookback}, ${logsRead} log(s) read, ` +
      `${suspects.length} suspect(s), ${queue.length} to investigate`;
    ctx.log(`${summary}.`);
    return { summary };
  }

  function fileTicket(
    ctx: WorkKindRunCtx,
    suspect: Suspect,
    result: FiledVerdict,
  ): WorkKindRunResult {
    const number = ctx.github.createIssue({
      title: redactSecretShapes(renderTitle(suspect)),
      body: renderBody(suspect, result, options.lookback),
    });
    const labels = result.verdict === "cause-found" ? [flakyLabel, causeLabel] : [flakyLabel];
    for (const label of labels) {
      try {
        addLabelCreatingIfMissing(ctx.github, number, label, (line) => ctx.log(line));
      } catch (error) {
        ctx.log(
          `filed #${number} but could not add label "${label.name}", so add it by hand. ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const summary =
      `filed #${number}, ${result.verdict === "cause-found" ? "cause found" : "cause not found"}` +
      (suspect.regressionOf === null ? "" : `, a regression of #${suspect.regressionOf}`);
    ctx.log(`${suspect.file}: ${summary}.`);
    return { summary };
  }

  async function investigate(suspect: Suspect, ctx: WorkKindRunCtx): Promise<WorkKindRunResult> {
    store.update((state) => ({
      ...state,
      queue: state.queue.filter((queued) => queued.file !== suspect.file),
      unfinished: {
        ...state.unfinished,
        [suspect.file]: (state.unfinished[suspect.file] ?? 0) + 1,
      },
    }));
    const decided = decideFile(
      suspect.file,
      suspect.failures,
      filedTickets(ctx).get(suspect.file) ?? [],
      options.minBranches,
    );
    if (decided.action === "skip") {
      const summary = `skipped, ${decided.reason}`;
      ctx.log(`${suspect.file}: ${summary}.`);
      return { summary };
    }
    const { regressionOf } = decided.suspect;
    const rerunPassed = passedOnRerun(decided.suspect.failures);
    const issues = issuesAbout(ctx, suspect.file);
    const scratch = ctx.workspace.scratch;
    const resultPath = join(scratch, "result.json");

    await ctx.agent.run({
      promptArgs: {
        TEST_FILE: suspect.file,
        LOOKBACK: options.lookback,
        FAILURES_JSON: await writeFailures(decided.suspect, store, ctx),
        ISSUES_JSON: await writeIssues(issues, ctx),
        RESULT_JSON: resultPath,
        SCRATCH_DIR: scratch,
        RERUN_NOTE: rerunPassed
          ? "At least one of the failed jobs passed when it was re-run on the same commit, so " +
            "this is a flake. The verdict `not-a-flake` is not open to you."
          : "None of the failed jobs is known to have passed on a re-run, so this may not be a " +
            "flake at all. Rule out a broken commit first.",
        REGRESSION_NOTE:
          regressionOf === null
            ? ""
            : `This file was fixed before: #${regressionOf} closed as completed, and every ` +
              `failure here is from a run first started after that. Say whether the fix did not ` +
              `hold or never covered this.`,
      },
    });

    const result = await ctx.execution.files.read(resultPath);
    if (result === null) {
      throw new Error(`the investigation of ${suspect.file} left no result, so nothing is filed.`);
    }
    const parsed = parseInvestigation(result.toString("utf8"), {
      rerunPassed,
      issues: new Set(issues.map((issue) => issue.number)),
    });
    if (!parsed.ok) {
      throw new Error(
        `the investigation of ${suspect.file} left an unusable result, so nothing is filed: ` +
          `${parsed.problem}.`,
      );
    }
    const { investigation } = parsed;
    store.update((state) => ({
      ...state,
      unfinished: Object.fromEntries(
        Object.entries(state.unfinished).filter(([path]) => path !== suspect.file),
      ),
    }));
    if (investigation.verdict === "cause-found" || investigation.verdict === "cause-not-found") {
      return fileTicket(ctx, decided.suspect, investigation);
    }
    const decision: Decision = {
      verdict: investigation.verdict,
      reason: redactSecretShapes(investigation.reason),
      at: ctx.clock.now().toISOString(),
    };
    store.update((state) => ({
      ...state,
      decisions: { ...state.decisions, [suspect.file]: decision },
    }));
    const summary =
      investigation.verdict === "not-a-flake"
        ? `not a flake: ${decision.reason}`
        : `already reported in #${investigation.issue}: ${decision.reason}`;
    ctx.log(`${suspect.file}: nothing filed, ${summary}`);
    return { summary };
  }

  return defineWorkKind<FlakyTestsGathered, FlakyTestsUnit>({
    name: FLAKY_TESTS_KIND_NAME,
    oneShotEligible: true,
    wakeEvents: [],
    promptFile: FLAKY_TESTS_PROMPT_FILE,
    workspace: "readonly",
    usesExecutionBackend: true,
    report: {
      noun: "flaky-tests unit(s)",
      describe: (unit) =>
        unit.suspect === undefined
          ? `flaky test scan over the last ${options.lookback}`
          : `flaky test investigation of ${unit.suspect.file}`,
    },

    async fetch(ctx) {
      const state = store.read();
      const now = ctx.clock.now();
      if (scanIsDue(state, every, now)) {
        const day = now.toISOString().slice(0, 10);
        const revision = [state.scannedAt ?? "never", store.logsRead(), day].join("/");
        return { units: [{ ref: scanRef, revision }] };
      }
      return {
        units: state.queue.map((suspect) => ({
          ref: `${FLAKY_TESTS_KIND_NAME}:${suspect.file}`,
          revision: state.scannedAt ?? "never",
          suspect,
        })),
      };
    },

    select(gathered, ctx) {
      let inFlight = 0;
      let quarantined = 0;
      let unit: FlakyTestsUnit | null = null;
      let held: FlakyTestsUnit | null = null;
      for (const candidate of gathered.units) {
        if (ctx.inFlight.has(candidate.ref)) inFlight += 1;
        else if (ctx.quarantined.has(candidate.ref)) {
          quarantined += 1;
          held ??= candidate;
        } else unit ??= candidate;
      }
      const skipped = [
        ...(inFlight > 0 ? [{ reason: "in flight", count: inFlight }] : []),
        ...(quarantined > 0 ? [{ reason: "quarantined in memory", count: quarantined }] : []),
      ];
      return { unit: unit ?? held, skipped, total: gathered.units.length };
    },

    run: (unit, ctx) => (unit.suspect === undefined ? scan(ctx) : investigate(unit.suspect, ctx)),
  });
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block fails `phoebe pipelines` and the pipeline's boot rather than a scan.
 */
export default function flakyTestsKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<FlakyTestsGathered, FlakyTestsUnit> {
  const at = `kinds.${FLAKY_TESTS_KIND_NAME}`;
  return createFlakyTestsKind(config, resolveFlakyTestsOptions(options, at, config));
}
