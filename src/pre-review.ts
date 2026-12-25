import type { ProviderName } from "./config-schema.ts";
import type { PreReviewResult } from "./contracts/unit-record.ts";
import { moduleDirOf, resolvePackageResource } from "./package-resource.ts";
import { AGENT_STOP_MAX_MS } from "./providers/cli-runner.ts";

const RESTORE_MS = 60_000;

/**
 * How long a unit whose budget ran out during its pre-review may take to stop the
 * pass's agent, put the implementer's commits back and open the pull request.
 */
export const PRE_REVIEW_OVERTIME_MS = AGENT_STOP_MAX_MS + RESTORE_MS;

const PR_BODY_MAX_CHARS = 65_000;
const SECTION_START = "<!-- phoebe-pre-review -->";
const SECTION_END = "<!-- /phoebe-pre-review -->";
const CUT_NOTE = "_The rest does not fit in a pull request body._";

/** One defect a pre-review reports against a unit's commits. */
export type Objection = { file: string; line: number; description: string };

/** What the implementer did about one {@link Objection}. */
export type ObjectionAnswer =
  | { disposition: "fixed" }
  | { disposition: "fixed-another-way" | "rejected"; reason: string };

/** An objection and its answer, `null` when the implementer gave none. */
export type AnsweredObjection = Objection & { answer: ObjectionAnswer | null };

/** How one pre-review went. `objections` is `null` when the reviewer never reported. */
export type PreReviewReport = {
  provider: ProviderName;
  model: string;
  objections: readonly AnsweredObjection[] | null;
};

/** The prompt a pre-review runs unless `preReview.promptFile` names another, as an absolute path. */
export function shippedPreReviewPrompt(): string {
  return resolvePackageResource("prompts/pre-review-prompt.md", moduleDirOf(import.meta.url));
}

/** The objections with the answer the implementer gave each, by position. */
export function answered(
  objections: readonly Objection[],
  answers: readonly ObjectionAnswer[] | null,
): AnsweredObjection[] {
  return objections.map((objection, i) => ({ ...objection, answer: answers?.[i] ?? null }));
}

/** The report as the unit record carries it. */
export function preReviewResult({ objections }: PreReviewReport): PreReviewResult {
  const count = (disposition: ObjectionAnswer["disposition"] | undefined): number =>
    (objections ?? []).filter(({ answer }) => answer?.disposition === disposition).length;
  return {
    state: objections === null ? "unfinished" : objections.length === 0 ? "clean" : "objected",
    fixed: count("fixed"),
    fixedAnotherWay: count("fixed-another-way"),
    rejected: count("rejected"),
    unanswered: count(undefined),
  };
}

function inert(text: string): string {
  return text.trim().replaceAll("<!--", "&lt;!--");
}

function oneLine(text: string): string {
  return inert(text).replace(/\s+/g, " ");
}

function nested(text: string): string {
  return inert(text).replace(/\r?\n/g, "\n  ");
}

function placeOf({ file, line }: Objection): string {
  return `\`${file.replaceAll("`", "'")}:${line}\``;
}

function objectionLines(objection: AnsweredObjection): string[] {
  const { answer } = objection;
  const place = placeOf(objection);
  if (answer?.disposition === "fixed") {
    return [`- **Fixed:** ${place}: ${oneLine(objection.description)}`];
  }
  if (answer?.disposition === "fixed-another-way") {
    return [
      `- **Fixed another way:** ${place}: ${oneLine(objection.description)} ` +
        `_Implementer:_ ${oneLine(answer.reason)}`,
    ];
  }
  return [
    `- **${answer === null ? "Unanswered" : "Rejected"}:** ${place}: ${nested(objection.description)}`,
    ...(answer !== null ? ["", `  _Implementer:_ ${nested(answer.reason)}`] : []),
  ];
}

function summaryLine(report: PreReviewReport): string {
  const reviewer = `\`${report.provider}\` (\`${report.model}\`)`;
  const { state, fixed, fixedAnotherWay, rejected, unanswered } = preReviewResult(report);
  if (state === "unfinished") {
    return `The pre-review by ${reviewer} did not finish, so it checked nothing here.`;
  }
  if (state === "clean") return `The pre-review by ${reviewer} was clean and raised no objections.`;
  const total = report.objections!.length;
  return (
    `The pre-review by ${reviewer} raised ${total} objection${total === 1 ? "" : "s"}: ` +
    `${fixed} fixed, ${fixedAnotherWay} fixed another way, ${rejected} rejected, ` +
    `${unanswered} unanswered.`
  );
}

const OPEN_FIRST = [undefined, "rejected", "fixed-another-way", "fixed"] as const;

/** The pull request body's `Pre-review` section, between the markers the engine finds it by. */
export function preReviewSection(report: PreReviewReport): string {
  const listed = OPEN_FIRST.flatMap((disposition) =>
    (report.objections ?? []).filter(({ answer }) => answer?.disposition === disposition),
  );
  return [
    SECTION_START,
    "",
    "## Pre-review",
    "",
    summaryLine(report),
    ...(listed.length > 0 ? ["", ...listed.flatMap(objectionLines)] : []),
    "",
    SECTION_END,
  ].join("\n");
}

function sectionSpan(body: string): { start: number; end: number } | null {
  const start = body.indexOf(SECTION_START);
  if (start === -1) return null;
  const end = body.indexOf(SECTION_END, start);
  return end === -1 ? null : { start, end: end + SECTION_END.length };
}

/** The `Pre-review` section `body` holds, or `null` when it holds none. */
export function preReviewSectionOf(body: string): string | null {
  const span = sectionSpan(body);
  return span === null ? null : body.slice(span.start, span.end);
}

const UNREADABLE: PreReviewResult = {
  state: "unfinished",
  fixed: 0,
  fixedAnotherWay: 0,
  rejected: 0,
  unanswered: 0,
};

const COUNTS_RE =
  /^The pre-review by .+ raised \d+ objections?: (\d+) fixed, (\d+) fixed another way, (\d+) rejected, (\d+) unanswered\.$/m;
const CLEAN_RE = /^The pre-review by .+ was clean and raised no objections\.$/m;

/**
 * The result `body`'s `Pre-review` section shows, or `null` when it holds no
 * section. One that no longer reads as the engine wrote it counts as unfinished.
 */
export function preReviewResultOf(body: string): PreReviewResult | null {
  const section = preReviewSectionOf(body);
  if (section === null) return null;
  const summary = section.replaceAll("\r\n", "\n").split("\n- ", 1)[0]!;
  if (CLEAN_RE.test(summary)) return { ...UNREADABLE, state: "clean" };
  const counts = COUNTS_RE.exec(summary);
  if (counts === null) return UNREADABLE;
  const [fixed, fixedAnotherWay, rejected, unanswered] = counts.slice(1).map(Number);
  return {
    state: "objected",
    fixed: fixed!,
    fixedAnotherWay: fixedAnotherWay!,
    rejected: rejected!,
    unanswered: unanswered!,
  };
}

function fitted(section: string, room: number): string {
  if (section.length <= room) return section;
  const tail = `\n\n${CUT_NOTE}\n\n${SECTION_END}`;
  const lines = section.slice(0, -SECTION_END.length).trimEnd().split("\n");
  while (lines.length > 1 && lines.join("\n").length + tail.length > room) lines.pop();
  return `${lines.join("\n").trimEnd()}${tail}`;
}

/**
 * `body` with its `Pre-review` section written. A section already there is
 * replaced where it stands. A new one goes last, or right before `trailer`.
 * `preReview` is a pass's result, or the section another version of the body
 * held. A section too long for GitHub's limit on a body loses its last lines.
 */
export function withPreReviewSection(
  body: string,
  preReview: PreReviewReport | string,
  trailer?: string,
): string {
  const section = typeof preReview === "string" ? preReview : preReviewSection(preReview);
  const span = sectionSpan(body);
  const trailerAt = trailer === undefined ? -1 : body.lastIndexOf(trailer);
  const cut = span ?? (trailerAt === -1 ? null : { start: trailerAt, end: trailerAt });
  const before = (cut === null ? body : body.slice(0, cut.start)).trimEnd();
  const after = cut === null ? "" : body.slice(cut.end).trimStart();
  const room = PR_BODY_MAX_CHARS - before.length - after.length;
  return [before, fitted(section, room), after].filter((part) => part !== "").join("\n\n");
}

/**
 * What the fix run is told: the numbered objections and how to answer them. A
 * resumed session is sent this alone. A fresh run gets it after the kind's prompt.
 */
export function objectionsPrompt(opts: {
  objections: readonly Objection[];
  readyCommand: string;
}): string {
  return [
    "## Pre-review objections",
    "",
    "The work on this task is done and committed on this branch. Before the pull request opens, " +
      "a second agent read the commits and raised the objections below. Do not start the task " +
      "over. Answer these objections and stop.",
    "",
    ...opts.objections.map(
      (objection, i) =>
        `${i + 1}. ${placeOf(objection)}: ${objection.description.trim().replace(/\r?\n/g, "\n   ")}`,
    ),
    "",
    "Check each one against the code, then do one of these:",
    "",
    "- Fix it, when it is right.",
    "- Fix it another way, when the defect is real and a different change suits it better.",
    "- Reject it, when it is wrong, or when settling it needs a person. You cannot ask a person " +
      "a question in this run.",
    "",
    `Run \`${opts.readyCommand}\` and fix what fails. Commit your changes as a new commit, and ` +
      "leave the earlier commits as they are. Do not push, and do not open or edit a pull request.",
    "",
    "Then call `answer_objections` once, with an answer for every number above. It takes the " +
      "disposition `fixed`, `fixed-another-way` or `rejected`, and a reason for the last two. " +
      "The pull request shows the reasons to its reviewer. End your turn after the call.",
  ].join("\n");
}
