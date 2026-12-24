import { posix } from "node:path";
import { formatTokens, formatUsd, median, NONE, unstableLine } from "../../src/bench-report.ts";
import { BENCH_VERDICTS, type BenchFixture, type BenchTrial } from "../../src/contracts/bench.ts";
import type { BenchReport, BenchReportRow } from "../../src/contracts/bench-report.ts";
import type { AgentRunRecord } from "../../src/contracts/unit-record.ts";
import type { IssuesSettings, Sides } from "./sides.ts";

/** The names the two contenders run under, in the report and the comment. */
export const MAIN_CONTENDER = "main";
export const PR_CONTENDER = "pr";

/** The hidden line every bench comment opens with. */
export function benchMarker(runId: string, headSha: string): string {
  return `<!-- phoebe-bench run=${runId} head=${headSha} -->`;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** The command a deployment with no suite at `suite` is told to run. */
export function selectCommand(suite: string): string {
  const dir = posix.dirname(suite);
  const target = shellQuote(suite);
  return dir === "."
    ? `phoebe bench select > ${target}`
    : `mkdir -p ${shellQuote(dir)} && phoebe bench select > ${target}`;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

type Cost = { api: number | null; estimate: number | null };

function addRun(cost: Cost, run: AgentRunRecord): Cost {
  if (run.costUsd === null) return cost;
  if (run.costBasis === "api") return { ...cost, api: (cost.api ?? 0) + run.costUsd };
  if (run.costBasis === "subscription-estimate") {
    return { ...cost, estimate: (cost.estimate ?? 0) + run.costUsd };
  }
  return cost;
}

const NO_COST: Cost = { api: null, estimate: null };

function formatCost(cost: Cost): string {
  if (cost.api === null && cost.estimate === null) return NONE;
  if (cost.estimate === null) return formatUsd(cost.api);
  if (cost.api === null) return `${formatUsd(cost.estimate)} est.`;
  return `${formatUsd(cost.api)} + ${formatUsd(cost.estimate)} est.`;
}

/**
 * The median cost of one trial for a contender. A trial costs what its agent
 * runs reported, API and subscription estimate together, since one provider
 * reports one of the two; `est.` marks a median that includes an estimate.
 */
export function medianTrialCost(trials: readonly BenchTrial[]): string {
  const costs = trials.map((trial) => trial.agentRuns.reduce(addRun, NO_COST));
  const totals = costs.flatMap((cost) =>
    cost.api === null && cost.estimate === null ? [] : [(cost.api ?? 0) + (cost.estimate ?? 0)],
  );
  const value = median(totals);
  if (value === null) return NONE;
  return costs.some((cost) => cost.estimate !== null)
    ? `${formatUsd(value)} est.`
    : formatUsd(value);
}

/** What the bench spent: every trial's agent runs and every judge run. */
export function totalCost(trials: readonly BenchTrial[]): string {
  let cost = NO_COST;
  for (const trial of trials) {
    for (const run of trial.agentRuns) cost = addRun(cost, run);
    if (trial.judgement?.run) cost = addRun(cost, trial.judgement.run);
  }
  return formatCost(cost);
}

function rate(row: BenchReportRow): string {
  const test = row.test;
  if (test === null || test.rate === null) return NONE;
  return `${Math.round(test.rate * 100)}% (${test.passed}/${test.of})`;
}

function verdicts(row: BenchReportRow): string {
  if (row.verdicts === null) return NONE;
  const counts = row.verdicts;
  const parts = BENCH_VERDICTS.map((verdict) => `${counts[verdict]} ${verdict}`);
  if (counts.unjudged > 0) parts.push(`${counts.unjudged} unjudged`);
  return parts.join(", ");
}

/** A contender's provider, model and effort, from the settings read for it or its own row. */
export function settingsCell(
  settings: IssuesSettings | null,
  row: BenchReportRow | undefined,
): string {
  const contender = row?.contender;
  const provider = settings?.provider ?? contender?.provider;
  const model = settings?.model ?? contender?.model;
  const effort = settings === null ? (contender?.effort ?? null) : settings.effort;
  if (provider === undefined || model === undefined) return NONE;
  return `${provider} \`${model}\`${effort === null ? "" : ` (${effort})`}`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/** One row of the comparison: its label, then a cell per contender. */
export type ComparisonRow = [label: string, left: string, right: string];

/** The report's row for the contender of that name. */
export function reportRow(report: BenchReport, name: string): BenchReportRow | undefined {
  return report.contenders.find((candidate) => candidate.contender.name === name);
}

/** A contender's test pass rate as a whole percentage. */
export function passRate(report: BenchReport, name: string): string {
  const rated = reportRow(report, name)?.test?.rate ?? null;
  return rated === null ? NONE : `${Math.round(rated * 100)}%`;
}

/** The two contenders' figures, a row each, from `Trials` down. */
export function figureRows(
  report: BenchReport,
  trials: readonly BenchTrial[],
  names: readonly [string, string],
): ComparisonRow[] {
  const [left, right] = names;
  const both = (label: string, render: (r: BenchReportRow) => string): ComparisonRow => {
    const cellOf = (name: string): string => {
      const found = reportRow(report, name);
      return found === undefined ? NONE : render(found);
    };
    return [label, cellOf(left), cellOf(right)];
  };
  const costOf = (name: string): string =>
    medianTrialCost(trials.filter((trial) => trial.contender === name));
  return [
    both("Trials", (r) => String(r.trials)),
    both("Test pass rate", rate),
    both("No change", (r) => String(r.noChange)),
    both("Median tokens", (r) => formatTokens(r.medianTokens)),
    ["Median cost", costOf(left), costOf(right)],
    ...(report.judge === null ? [] : [both("Judge verdicts", verdicts)]),
  ];
}

/** The comparison as a Markdown table, one column per contender. */
export function comparisonTable(
  names: readonly [string, string],
  rows: readonly ComparisonRow[],
): string[] {
  return [
    `| | \`${names[0]}\` | \`${names[1]}\` |`,
    "| --- | --- | --- |",
    ...rows.map(([label, left, right]) => `| ${label} | ${cell(left)} | ${cell(right)} |`),
  ];
}

/** `10 fixture(s) (the newest 10 of 24), 1 repeat(s) each`, where `available` is before `maxFixtures`. */
export function scopeText(report: BenchReport, available: number): string {
  const fixtures = report.suite.fixtures.length;
  return (
    `${fixtures} fixture(s)` +
    `${fixtures < available ? ` (the newest ${fixtures} of ${available})` : ""}` +
    `, ${report.repeat} repeat(s) each`
  );
}

/** The unstable fixtures, when there are any, and what the bench cost. */
export function closingLines(report: BenchReport, trials: readonly BenchTrial[]): string[] {
  return [
    ...(report.unstable.length > 0 ? [`${unstableLine(report.unstable)}.`, ""] : []),
    `Total cost: ${totalCost(trials)}` +
      `${report.judge === null ? "" : `, the judge's ${report.judge.runs} run(s) included`}.`,
    "",
  ];
}

/** The caution every comparison ends on. */
export const SMALL_SUITE_NOTE =
  "On a suite this small, a gap of one or two fixtures can be chance.";

export type BenchCommentInput = {
  pr: { number: number; headSha: string };
  runId: string;
  report: BenchReport;
  trials: readonly BenchTrial[];
  sides: Sides;
  /** How many fixtures the bench could replay, before `maxFixtures` trimmed them. */
  replayable: number;
  /** Fixtures left out because their merged PR changed guidance. */
  notReplayed: readonly BenchFixture[];
};

const GUIDANCE_FILES = "`AGENTS.md` files, skills or `skills-lock.json`";
const LISTED_PATHS = 200;

function pathList(paths: readonly string[]): string {
  const listed = paths.slice(0, LISTED_PATHS).map((path) => `\`${path}\``);
  if (paths.length > LISTED_PATHS) listed.push(`and ${paths.length - LISTED_PATHS} more`);
  return listed.join(", ");
}

function notReplayedLine(fixtures: readonly BenchFixture[]): string {
  return (
    `${fixtures.length} fixture(s) in the suite not replayed, because their merged PRs changed ` +
    `${GUIDANCE_FILES}, which a trial gets from this bench: ` +
    `${fixtures.map((fixture) => `#${fixture.issue.number} (PR #${fixture.pr.number})`).join(", ")}.`
  );
}

/** The comment one bench posts. */
export function renderBenchComment(input: BenchCommentInput): string {
  const { report, sides } = input;
  const names = [MAIN_CONTENDER, PR_CONTENDER] as const;
  const main = reportRow(report, MAIN_CONTENDER);
  const pr = reportRow(report, PR_CONTENDER);

  const rows: ComparisonRow[] = [
    ["Settings", settingsCell(sides.main.settings, main), settingsCell(sides.pr.settings, pr)],
    [
      "Prompt",
      `\`${sides.main.prompt.path}\``,
      sides.pr.prompt.text === sides.main.prompt.text
        ? "same as main"
        : `\`${sides.pr.prompt.path}\`, changed`,
    ],
    [
      "Guidance",
      `at \`${short(sides.main.sha)}\``,
      sides.guidance.differs.length === 0
        ? "same as main"
        : `at \`${short(sides.pr.sha)}\`, ${sides.guidance.differs.length} path(s) differ`,
    ],
    ...figureRows(report, input.trials, names),
  ];

  const lines: string[] = [
    benchMarker(input.runId, input.pr.headSha),
    `### Bench: \`${MAIN_CONTENDER}\` against this PR`,
    "",
    `Head \`${short(input.pr.headSha)}\`, run \`${input.runId}\`, against \`${MAIN_CONTENDER}\` at ` +
      `\`${short(sides.main.sha)}\`. ${scopeText(report, input.replayable)}.`,
    "",
    ...comparisonTable(names, rows),
    "",
  ];
  const { differs, behind } = sides.guidance;
  if (differs.length > 0) {
    lines.push(
      `Guidance (${GUIDANCE_FILES}) that differs between the two sides: ${pathList(differs)}.`,
      "",
    );
  }
  if (behind.length > 0) {
    lines.push(
      `> This PR is behind the default branch, which changed ${pathList(behind)} after the PR ` +
        "branched. The PR's head lacks that change, so the `pr` trials ran without it. " +
        "Merge the default branch into the PR to measure the PR's own change alone.",
      "",
    );
  }
  if (input.notReplayed.length > 0) lines.push(notReplayedLine(input.notReplayed), "");
  lines.push(
    ...closingLines(report, input.trials),
    `${SMALL_SUITE_NOTE} This comment sets no check status. ` +
      "Add the `phoebe:bench` label again to run another bench.",
  );
  return `${lines.join("\n")}\n`;
}

/** The comment a deployment with no suite posts, running nothing. */
export function renderNoSuiteComment(suite: string): string {
  return [
    "<!-- phoebe-bench no-suite -->",
    `Bench did not run. This deployment has no suite at \`${suite}\`. Pin one in the ` +
      "deployment directory, then add the `phoebe:bench` label again:",
    "",
    "```sh",
    selectCommand(suite),
    "```",
    "",
  ].join("\n");
}

/** The comment a suite that will not read posts, running nothing. */
export function renderBadSuiteComment(suite: string, error: string): string {
  return [
    "<!-- phoebe-bench bad-suite -->",
    `Bench did not run. The suite at \`${suite}\` could not be read. Fix it or pin a new one ` +
      `with \`${selectCommand(suite)}\`, then add the \`phoebe:bench\` label again.`,
    "",
    "```text",
    error,
    "```",
    "",
  ].join("\n");
}

/** The comment a suite with no fixture left to replay posts, running nothing. */
export function renderNoFixturesComment(suite: string, fixtures: readonly BenchFixture[]): string {
  return [
    "<!-- phoebe-bench no-fixtures -->",
    `Bench did not run. The suite at \`${suite}\` has no fixture to replay.`,
    "",
    notReplayedLine(fixtures),
    "",
    `Pin more with \`${selectCommand(suite)}\`, then add the \`phoebe:bench\` label again.`,
    "",
  ].join("\n");
}

/** The comment a PR that changes nothing bench measures posts, running nothing. */
export function renderNothingToMeasureComment(headSha: string): string {
  return [
    `<!-- phoebe-bench nothing-to-measure head=${headSha} -->`,
    `Bench did not run on \`${short(headSha)}\`. This PR's \`issues\` prompt, provider, model ` +
      `and effort are the same as \`${MAIN_CONTENDER}\`'s, and no ${GUIDANCE_FILES} differ, so ` +
      "there is nothing to measure.",
    "",
  ].join("\n");
}
