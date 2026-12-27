import { redactSecretShapes } from "../../bootstrap/redact-output.ts";
import { cell, code as codeSpan } from "../dependencies/issue-body.ts";
import { defang } from "../observer/body.ts";
import type { Investigation } from "./investigation.ts";
import {
  branchesOf,
  compareEvidence,
  failedJobCount,
  renderMarker,
  type Suspect,
  type TestFailure,
} from "./suspects.ts";

/** The outcomes that file a ticket. */
export type FiledVerdict = Extract<Investigation, { verdict: "cause-found" | "cause-not-found" }>;

const MAX_TESTS = 30;
const MAX_JOBS = 20;
const MAX_NAME = 200;
const MAX_TITLE = 250;
const MAX_SECTION = 8_000;

/** The rule every ticket carries on what its fix may do. */
export const FIX_RULE = [
  "The cause has to be fixed. Adding retries, skipping the test or deleting it is not a fix.",
  "A longer timeout is allowed only when this ticket explains why the test needs the time.",
].join(" ");

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function code(text: string): string {
  return codeSpan(clip(text, MAX_NAME));
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function minute(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function agentText(text: string): string {
  return defang(clip(text, MAX_SECTION));
}

function grouped<K>(
  failures: readonly TestFailure[],
  keyOf: (failure: TestFailure) => K,
): TestFailure[][] {
  const groups = new Map<K, TestFailure[]>();
  for (const failure of failures) {
    const key = keyOf(failure);
    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }
  return [...groups.values()];
}

function testTable(failures: readonly TestFailure[]): string {
  const tests = grouped(failures, (failure) => failure.test).sort((a, b) => b.length - a.length);
  const rows = tests.slice(0, MAX_TESTS).map((group) => {
    const times = group.map((failure) => failure.failedAt).sort();
    return (
      `| ${cell(code(group[0]!.test))} | ${group.length} | ${branchesOf(group).size} ` +
      `| ${minute(times[0]!)} | ${minute(times.at(-1)!)} |`
    );
  });
  const more = tests.length - rows.length;
  return [
    "| Test | Failed | Branches | First failure | Last failure |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    ...(more > 0 ? ["", `${counted(more, "more test", "more tests")} failed.`] : []),
  ].join("\n");
}

function jobList(failures: readonly TestFailure[]): string {
  const jobs = grouped(failures, (failure) => failure.jobId)
    .map((group) => group[0]!)
    .sort(compareEvidence);
  const lines = jobs.slice(0, MAX_JOBS).map((job) => {
    const pass =
      job.passedLater === null
        ? ""
        : `. The same job [passed in attempt ${job.passedLater.attempt}](${job.passedLater.url})`;
    return (
      `- [Run ${job.runId}, attempt ${job.attempt}](${job.url}), job ${code(job.job)} of ` +
      `${code(job.workflow)} on ${code(job.branch)}, ${minute(job.failedAt)}${pass}`
    );
  });
  const more = jobs.length - lines.length;
  if (more > 0) lines.push(`- ${counted(more, "more failed job", "more failed jobs")}`);
  return lines.join("\n");
}

export function renderTitle(suspect: Suspect): string {
  return clip(`Flaky test: ${suspect.file}`, MAX_TITLE);
}

/**
 * The whole ticket. Code writes the evidence from CI data, the agent's sections
 * follow, and the marker is last, added after redaction so nothing alters it.
 */
export function renderBody(suspect: Suspect, result: FiledVerdict, lookback: string): string {
  const { file, failures, regressionOf } = suspect;
  const sections = [
    ...(regressionOf === null
      ? []
      : [
          `Regression of #${regressionOf}. That ticket was completed, and the runs below first ` +
            `started after it closed.`,
        ]),
    `Tests in ${code(file)} fail in CI on and off. In the last ${lookback} they failed in ` +
      `${counted(failedJobCount(failures), "job", "jobs")} on ` +
      `${counted(branchesOf(failures).size, "branch", "branches")}.`,
    "## Evidence",
    testTable(failures),
    "### Failed runs",
    jobList(failures),
    ...(result.verdict === "cause-found"
      ? [
          "## Cause",
          agentText(result.cause),
          "## Change",
          agentText(result.change),
          "## How to tell it worked",
          agentText(result.check),
        ]
      : [
          "## What the investigation found",
          agentText(result.learned),
          "## Still open",
          agentText(result.open),
        ]),
    "## What a fix may do",
    FIX_RULE,
  ];
  return `${redactSecretShapes(sections.join("\n\n"))}\n\n${renderMarker(file)}\n`;
}
