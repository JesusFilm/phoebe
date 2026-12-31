import { REVIEWS_FAILURE_HEADING } from "../config-schema.ts";
import { classifyGhError, ghFailureText, isRejectedRequestError } from "../gh-error.ts";
import { MAX_TOUR_STOPS, type TourStop } from "../review-tour.ts";
import { describeTarget, requireTarget, type UnitToolOutcome } from "./shared-tools.ts";
import type { UnitReviewThread, UnitToolGitHub } from "./unit-github.ts";
import {
  UNIT_TOOL_READ_TIMEOUT_MS,
  UNIT_TOOL_WRITE_TIMEOUT_MS,
  UnitToolRefusal,
  type ServedUnitTool,
  type UnitToolContext,
  type UnitToolTarget,
} from "./unit-tool.ts";

/** The label a wayfinder map wears, which `resolve_research` checks before it writes. */
export const WAYFINDER_MAP_LABEL = "wayfinder:map";

/** The heading on a wayfinder map that `resolve_research` appends its pointer under. */
export const DECISIONS_HEADING = "## Decisions so far";

/** How many times a compare-and-swap body edit re-reads and retries before giving up. */
export const COMPARE_AND_SWAP_ATTEMPTS = 3;

const TITLE_MAX = 256;
const BODY_MAX = 60_000;
const LABEL_MAX = 50;
const LABEL_PURPOSE =
  "for a policy check the repository's docs say a label satisfies (a skip-changeset label, say). Phoebe's own control labels are refused.";
const TOUR_PATH_MAX = 1_024;
const TOUR_NOTE_MAX = 500;
const CONTROL_LABEL_PREFIXES = ["phoebe:", "wayfinder:", "vouch:"] as const;
/** A hidden marker only the engine may write, in text an agent hands it. */
export const ENGINE_MARKER_RE = /<!--\s*phoebe[-:]/i;
const CLOSING_REFERENCE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/gi;

/** The labels and headings from the tenant's config that the kind tools guard and write. */
export type KindToolPolicy = {
  readyLabel: string;
  processingLabel: string;
  researchLabel: string;
  prOptOutLabel: string;
  mergedLabel: string;
  featureLabel: string;
  reviewsSuccessHeading: string;
  blockedByPattern: string;
};

type KindToolDeps = {
  github: UnitToolGitHub;
  outcome: UnitToolOutcome;
  policy: KindToolPolicy;
};

/**
 * True for a label Phoebe uses to steer work: the configured ready, processing,
 * research, opt-out, merged and feature labels, and anything under `phoebe:`,
 * `wayfinder:` or `vouch:`. No kind tool adds or removes one.
 */
export function isControlLabel(label: string, policy: KindToolPolicy): boolean {
  const name = label.trim().toLowerCase();
  const exact = [
    policy.readyLabel,
    policy.processingLabel,
    policy.researchLabel,
    policy.prOptOutLabel,
    policy.mergedLabel,
    policy.featureLabel,
  ].map((value) => value.trim().toLowerCase());
  return exact.includes(name) || CONTROL_LABEL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function text(args: Record<string, unknown>, key: string, max: number, name = key): string {
  const raw = args[key];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") throw new UnitToolRefusal(`${name} must not be empty`);
  if (value.length > max) throw new UnitToolRefusal(`${name} is over ${max} characters`);
  return value;
}

function refuseEngineMarker(value: string, name: string): void {
  if (ENGINE_MARKER_RE.test(value)) {
    throw new UnitToolRefusal(
      `${name} carries a <!-- phoebe… --> marker. Those are written by the engine; leave them out.`,
    );
  }
}

function line(args: Record<string, unknown>, key: string, max = TITLE_MAX, name = key): string {
  const value = text(args, key, max, name);
  if (/[\r\n]/.test(value)) throw new UnitToolRefusal(`${name} must be one line`);
  return value;
}

function exactLine(args: Record<string, unknown>, key: string, max: number, name: string): string {
  const value = typeof args[key] === "string" ? args[key] : "";
  if (value.trim() === "") throw new UnitToolRefusal(`${name} must not be empty`);
  if (value.length > max) throw new UnitToolRefusal(`${name} is over ${max} characters`);
  if (/[\r\n]/.test(value)) throw new UnitToolRefusal(`${name} must be one line`);
  return value;
}

function prose(args: Record<string, unknown>, key: string): string {
  const value = text(args, key, BODY_MAX);
  refuseEngineMarker(value, key);
  return value;
}

function count(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  return typeof value === "number" && value >= 0 ? value : 0;
}

function requireKind(ctx: UnitToolContext, objectType: UnitToolTarget["objectType"]) {
  const target = requireTarget(ctx);
  if (target.objectType !== objectType) {
    throw new UnitToolRefusal(`this tool works on ${objectType}s, not ${describeTarget(target)}`);
  }
  return target;
}

/**
 * Refuse a PR body that would close anything other than `issueNumber` in
 * `repo`: a closing keyword is a write to another ticket.
 */
export function checkClosingReferences(body: string, repo: string, issueNumber: number): void {
  for (const match of body.matchAll(CLOSING_REFERENCE_RE)) {
    const otherRepo = match[1] !== undefined && match[1].toLowerCase() !== repo.toLowerCase();
    if (otherRepo || Number(match[2]) !== issueNumber) {
      throw new UnitToolRefusal(
        `"${match[0]}" would close another ticket. A PR from this run closes #${issueNumber} only.`,
      );
    }
  }
}

/**
 * Edit an issue body without knowingly overwriting someone else's edit.
 * GitHub has no conditional write, so each try reads the body, builds the new
 * one, reads again and writes only when nothing moved, then reads once more to
 * confirm the edit stuck. `transform` returns `null` when the body already
 * holds the change. A try that loses a race starts over from a fresh read.
 */
export async function compareAndSwapIssueBody(opts: {
  github: UnitToolGitHub;
  issueNumber: number;
  transform: (body: string) => string | null;
  signal: AbortSignal;
  attempts?: number;
}): Promise<"written" | "unchanged"> {
  const { github, issueNumber, transform, signal } = opts;
  const attempts = opts.attempts ?? COMPARE_AND_SWAP_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = (await github.issue(issueNumber, signal)).body;
    const next = transform(before);
    if (next === null) return "unchanged";
    const current = (await github.issue(issueNumber, signal)).body;
    if (current !== before) continue;
    await github.editIssueBody(issueNumber, next, signal);
    const after = (await github.issue(issueNumber, signal)).body;
    if (transform(after) === null) return "written";
  }
  throw new Error(
    `#${issueNumber}'s body kept changing under the edit (${attempts} tries); ` +
      `it was left as the other writer had it`,
  );
}

/**
 * The map body with `pointer` added as the last line of its
 * `## Decisions so far` section, which is created at the end when missing.
 * `null` when a line already links `ticketUrl`.
 */
export function appendDecisionPointer(
  body: string,
  pointer: string,
  ticketUrl: string,
): string | null {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  if (lines.some((l) => l.includes(`](${ticketUrl})`))) return null;
  const heading = lines.findIndex(
    (l) => l.trim().toLowerCase() === DECISIONS_HEADING.toLowerCase(),
  );
  if (heading === -1) {
    const kept = body.replace(/\s+$/, "");
    return `${kept}${kept === "" ? "" : `${eol}${eol}`}${DECISIONS_HEADING}${eol}${eol}${pointer}${eol}`;
  }
  let end = lines.findIndex((l, i) => i > heading && /^#{1,2}\s/.test(l));
  if (end === -1) end = lines.length;
  let at = end;
  while (at > heading + 1 && lines[at - 1]!.trim() === "") at--;
  lines.splice(at, 0, ...(at === heading + 1 ? ["", pointer] : [pointer]));
  return lines.join(eol);
}

function blockedByLine(blockerNumber: number): string {
  return `Blocked by #${blockerNumber}`;
}

function readsBlocker(body: string, pattern: string, blockerNumber: number): boolean {
  return [...body.matchAll(new RegExp(pattern, "gi"))].some(
    (match) => Number(match[1]) === blockerNumber,
  );
}

function tourStops(tour: unknown, repo: string, issueNumber: number): TourStop[] {
  const stops = tour as readonly TourStop[];
  if (stops.length > MAX_TOUR_STOPS) {
    throw new UnitToolRefusal(
      `tour has ${stops.length} stops. The limit is ${MAX_TOUR_STOPS}: keep the ones a reviewer should read first.`,
    );
  }
  return stops.map((stop, i) => {
    const path = exactLine(stop, "path", TOUR_PATH_MAX, `tour[${i}].path`);
    const note = line(stop, "note", TOUR_NOTE_MAX, `tour[${i}].note`);
    refuseEngineMarker(note, `tour[${i}].note`);
    checkClosingReferences(note, repo, issueNumber);
    return { path, line: stop.line, note };
  });
}

function refuseControlLabel(label: string, policy: KindToolPolicy): void {
  if (isControlLabel(label, policy)) {
    throw new UnitToolRefusal(
      `"${label}" is one of Phoebe's control labels; only a person or the engine sets those`,
    );
  }
}

function setPrDescription({ outcome, policy }: KindToolDeps): ServedUnitTool {
  return {
    name: "set_pr_description",
    description:
      "Give the title and body for this issue's pull request. Do not push and do not open the PR yourself: once the run ends, the engine pushes your local commits and opens the PR (or updates the one already open) with this title and body, adds `Closes #<issue>` if the body lacks it, and links the PR from the issue. An optional tour becomes the body's Review tour section, with each stop linked at the commit the engine pushed. Optional labels go on the PR once it is open. A later call replaces an earlier one. With no commits, no PR is opened.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "One line saying what the PR does." },
        body: { type: "string", description: "Markdown: what changed and why." },
        tour: {
          type: "array",
          description: `Up to ${MAX_TOUR_STOPS} places a reviewer should read first, in reading order. A stop on a file the PR does not change, or on a line the file does not have, is left out.`,
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "A file the PR changes, relative to the repository root.",
              },
              line: {
                type: "integer",
                description: "The line to open, counted from 1 in the file as committed.",
              },
              note: {
                type: "string",
                description: `One line of Markdown, at most ${TOUR_NOTE_MAX} characters: what was decided there and why.`,
              },
            },
            required: ["path", "line", "note"],
            additionalProperties: false,
          },
        },
        labels: {
          type: "array",
          description: `Labels to add to the PR, ${LABEL_PURPOSE}`,
          items: { type: "string" },
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    handler(args, ctx) {
      const target = requireKind(ctx, "issue");
      const title = line(args, "title");
      const body = prose(args, "body");
      checkClosingReferences(body, ctx.repo, target.id);
      const tour =
        args["tour"] === undefined ? undefined : tourStops(args["tour"], ctx.repo, target.id);
      const labels = (args["labels"] as readonly string[] | undefined)?.map((given, i) => {
        const label = line({ given }, "given", LABEL_MAX, `labels[${i}]`);
        refuseControlLabel(label, policy);
        return label;
      });
      outcome.prDescription = {
        title,
        body,
        ...(tour !== undefined ? { tour } : {}),
        ...(labels !== undefined ? { labels } : {}),
      };
      return `Recorded the PR description for ${describeTarget(target)}. The engine pushes and opens or updates the PR once this run ends.`;
    },
  };
}

function markBlockedBy({ github, policy }: KindToolDeps): ServedUnitTool {
  return {
    name: "mark_blocked_by",
    description:
      "Record that this issue cannot go ahead until another issue in this repository is done. Adds a `Blocked by #<n>` line to this issue's body, which the engine reads to hold the issue back, and posts your reason as a comment. End your turn after calling it.",
    inputSchema: {
      type: "object",
      properties: {
        issue_number: { type: "integer", description: "The blocking issue's number." },
        reason: { type: "string", description: "Why this issue waits on that one." },
      },
      required: ["issue_number", "reason"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "issue");
      const blocker = args["issue_number"] as number;
      const reason = prose(args, "reason");
      if (blocker === target.id) throw new UnitToolRefusal("an issue cannot block itself");
      const blocking = await github.issue(blocker, ctx.signal);
      if (blocking.isPullRequest) {
        throw new UnitToolRefusal(`#${blocker} is a pull request; name the issue it closes`);
      }
      const written = await compareAndSwapIssueBody({
        github,
        issueNumber: target.id,
        signal: ctx.signal,
        transform: (body) => {
          if (readsBlocker(body, policy.blockedByPattern, blocker)) return null;
          const next = `${body.replace(/\s+$/, "")}\n\n${blockedByLine(blocker)}\n`;
          if (!readsBlocker(next, policy.blockedByPattern, blocker)) {
            throw new UnitToolRefusal(
              `this repository's blockedByPattern does not read "${blockedByLine(blocker)}"; a person has to record the blocker`,
            );
          }
          return next;
        },
      });
      await github.postComment(target.id, reason, ctx.signal);
      return written === "written"
        ? `Recorded: ${describeTarget(target)} is blocked by #${blocker}. End your turn now.`
        : `${describeTarget(target)} already named #${blocker} as a blocker; posted your reason. End your turn now.`;
    },
  };
}

function commentOnUnit({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "comment_on_unit",
    description:
      "Post a comment on the issue or pull request this run works. For a person to read: what you found, what you tried, or why you made no change.",
    inputSchema: {
      type: "object",
      properties: { body: { type: "string", description: "Markdown comment." } },
      required: ["body"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireTarget(ctx);
      await github.postComment(target.id, prose(args, "body"), ctx.signal);
      return `Commented on ${describeTarget(target)}.`;
    },
  };
}

function resolveResearch({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "resolve_research",
    description:
      "Resolve this research ticket by the wayfinder protocol, in order: post your answer as a comment on the ticket, append a one-line pointer under the map's `## Decisions so far`, then close the ticket. The map must carry the wayfinder:map label. The map edit re-reads before it writes and checks after, so a concurrent edit is never overwritten. Pass committed_doc: true when you committed a document for the engine to open as a PR: the ticket then stays open and the PR closes it on merge.",
    inputSchema: {
      type: "object",
      properties: {
        map_issue_number: { type: "integer", description: "The parent wayfinder:map issue." },
        answer: {
          type: "string",
          description:
            "The resolution comment: the answer and its sources, or a summary linking the committed doc.",
        },
        gist: {
          type: "string",
          description: "One line for the map, enough for a later session to judge relevance.",
        },
        committed_doc: {
          type: "boolean",
          description: "True when you committed a doc; the ticket stays open for its PR.",
        },
      },
      required: ["map_issue_number", "answer", "gist"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "issue");
      const mapNumber = args["map_issue_number"] as number;
      const answer = prose(args, "answer");
      const gist = line(args, "gist", 500);
      const committedDoc = args["committed_doc"] === true;
      if (mapNumber === target.id) throw new UnitToolRefusal("the ticket is not its own map");
      const map = await github.issue(mapNumber, ctx.signal);
      if (map.isPullRequest || !map.labels.includes(WAYFINDER_MAP_LABEL)) {
        throw new UnitToolRefusal(
          `#${mapNumber} does not carry the ${WAYFINDER_MAP_LABEL} label; name the ticket's parent map`,
        );
      }
      const ticket = await github.issue(target.id, ctx.signal);
      const pointer = `- [${ticket.title.replace(/([[\]])/g, "\\$1")}](${ticket.url}) — ${gist}`;
      await github.postComment(target.id, answer, ctx.signal);
      try {
        await compareAndSwapIssueBody({
          github,
          issueNumber: mapNumber,
          signal: ctx.signal,
          transform: (body) => appendDecisionPointer(body, pointer, ticket.url),
        });
      } catch (error) {
        throw new Error(
          `posted the answer on ${describeTarget(target)} but could not add the pointer to map #${mapNumber}: ` +
            `${error instanceof Error ? error.message : String(error)}. The ticket is still open.`,
        );
      }
      if (committedDoc) {
        return `Answered ${describeTarget(target)} and indexed it on map #${mapNumber}. The ticket stays open; the PR the engine opens closes it on merge.`;
      }
      await github.closeIssue(target.id, ctx.signal);
      return `Answered ${describeTarget(target)}, indexed it on map #${mapNumber}, and closed it.`;
    },
  };
}

function formatThread(thread: UnitReviewThread): string {
  const where =
    thread.line !== null
      ? `${thread.path}:${thread.line}`
      : `${thread.path} (was line ${thread.originalLine ?? "?"})`;
  const flags = [thread.isOutdated ? "outdated" : null, thread.isResolved ? "resolved" : null]
    .filter((flag) => flag !== null)
    .join(", ");
  return [
    `=== thread ${thread.id} — ${where}${flags === "" ? "" : ` [${flags}]`}`,
    ...thread.comments.map(
      (comment) =>
        `--- ${comment.author ?? "(deleted account)"} at ${comment.createdAt}\n${comment.body}`,
    ),
  ].join("\n");
}

async function threadOnPull(
  github: UnitToolGitHub,
  target: UnitToolTarget,
  threadId: string,
  signal: AbortSignal,
): Promise<UnitReviewThread> {
  const thread = (await github.reviewThreads(target.id, signal)).find((t) => t.id === threadId);
  if (thread === undefined) {
    throw new UnitToolRefusal(`review thread ${threadId} is not on ${describeTarget(target)}`);
  }
  return thread;
}

function listReviewThreads({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "list_review_threads",
    description:
      "List the review threads on this pull request, every page of them: thread id, file and line, whether GitHub marks it outdated, and each comment. Unresolved threads only unless include_resolved is true. An outdated thread is not an addressed one: find where its code went and read it.",
    inputSchema: {
      type: "object",
      properties: {
        include_resolved: { type: "boolean", description: "Also list resolved threads." },
      },
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const all = await github.reviewThreads(target.id, ctx.signal);
      const threads =
        args["include_resolved"] === true ? all : all.filter((thread) => !thread.isResolved);
      if (threads.length === 0) {
        return `No ${args["include_resolved"] === true ? "" : "unresolved "}review threads on ${describeTarget(target)}.`;
      }
      return [
        `${threads.length} review thread(s) on ${describeTarget(target)}:`,
        "",
        ...threads.map(formatThread),
      ].join("\n\n");
    },
  };
}

function replyToReviewThread({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "reply_to_review_thread",
    description:
      "Reply inside one review thread on this pull request, by the id list_review_threads gave. Use it to challenge feedback or explain a different fix.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "The thread id from list_review_threads." },
        body: { type: "string", description: "Markdown reply." },
      },
      required: ["thread_id", "body"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const threadId = line(args, "thread_id");
      const body = prose(args, "body");
      await threadOnPull(github, target, threadId, ctx.signal);
      await github.replyToReviewThread(threadId, body, ctx.signal);
      return `Replied in thread ${threadId}.`;
    },
  };
}

function resolveReviewThread({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "resolve_review_thread",
    description:
      "Mark one review thread on this pull request resolved, by the id list_review_threads gave. Only for a thread your committed change addresses.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "The thread id from list_review_threads." },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const threadId = line(args, "thread_id");
      const thread = await threadOnPull(github, target, threadId, ctx.signal);
      if (thread.isResolved) return `Thread ${threadId} was already resolved.`;
      await github.resolveReviewThread(threadId, ctx.signal);
      return `Resolved thread ${threadId}.`;
    },
  };
}

function finishReview({ github, outcome, policy }: KindToolDeps): ServedUnitTool {
  return {
    name: "finish_review",
    description:
      'Report how this review run ended and post the summary on the pull request. Call it once, last. status "handled" means you read every unresolved thread, triaged each one, and the gate is green on what you committed. status "not_handled" means you could not finish: say in notes what stopped you and what you did before it.',
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["handled", "not_handled"] },
        fixed: { type: "integer", description: "Threads fixed, as asked or adjusted." },
        challenged: { type: "integer", description: "Threads you replied to and left open." },
        skipped: { type: "integer", description: "Threads already addressed or not actionable." },
        notes: { type: "string", description: "Anything else the reviewer should read." },
      },
      required: ["status"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      if (outcome.review !== null) {
        throw new UnitToolRefusal("this run already called finish_review");
      }
      const handled = args["status"] === "handled";
      const notes = typeof args["notes"] === "string" ? args["notes"].trim() : "";
      if (ENGINE_MARKER_RE.test(notes)) {
        throw new UnitToolRefusal("notes carry a <!-- phoebe… --> marker; leave it out");
      }
      if (!handled && notes === "") {
        throw new UnitToolRefusal("say in notes what stopped you");
      }
      const body = handled
        ? [
            policy.reviewsSuccessHeading,
            "",
            `**Fixed:** ${count(args, "fixed")} thread(s)`,
            `**Challenged:** ${count(args, "challenged")} thread(s) — see inline replies`,
            `**Skipped:** ${count(args, "skipped")} thread(s) (already addressed / not actionable)`,
            ...(notes === "" ? [] : ["", notes]),
          ].join("\n")
        : `${REVIEWS_FAILURE_HEADING}\n\n${notes}`;
      await github.postComment(target.id, body, ctx.signal);
      outcome.review = { handled };
      return `Posted the review summary on ${describeTarget(target)}. End your turn now; the engine pushes your commits.`;
    },
  };
}

function retitlePr({ github }: KindToolDeps): ServedUnitTool {
  return {
    name: "retitle_pr",
    description:
      "Change this pull request's title, for a check that fails on the title. Keep what the old title said.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string", description: "The new one-line title." } },
      required: ["title"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const title = line(args, "title");
      await github.retitlePull(target.id, title, ctx.signal);
      return `Retitled ${describeTarget(target)} to "${title}".`;
    },
  };
}

function addPrLabel({ github, policy }: KindToolDeps): ServedUnitTool {
  return {
    name: "add_pr_label",
    description: `Add one label to this pull request, ${LABEL_PURPOSE}`,
    inputSchema: {
      type: "object",
      properties: { label: { type: "string", description: "The label name." } },
      required: ["label"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const label = line(args, "label", LABEL_MAX);
      refuseControlLabel(label, policy);
      await github.addLabels(target.id, [label], ctx.signal);
      return `Labelled ${describeTarget(target)} "${label}".`;
    },
  };
}

function rerunFailedCheck({ github, outcome }: KindToolDeps): ServedUnitTool {
  return {
    name: "rerun_failed_check",
    description:
      "Rerun the failed jobs of the workflow run behind one check on this pull request's head, by the check run id list_checks gave. For a failure that looks flaky and does not reproduce locally. GitHub can refuse, so comment only after you have the answer. Each workflow run can be rerun once per unit.",
    inputSchema: {
      type: "object",
      properties: {
        check_run_id: { type: "integer", description: "The check run id from list_checks." },
      },
      required: ["check_run_id"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireKind(ctx, "pr");
      const checkRunId = args["check_run_id"] as number;
      const [job, pull] = await Promise.all([
        github.checkJob(checkRunId, ctx.signal),
        github.pull(target.id, ctx.signal),
      ]);
      if (job.headSha !== pull.headSha) {
        throw new UnitToolRefusal(
          `check run ${checkRunId} is not on ${describeTarget(target)}'s head commit`,
        );
      }
      if (outcome.reranWorkflowRuns.includes(job.runId)) {
        throw new UnitToolRefusal(
          `workflow run ${job.runId} was already rerun in this unit; comment on the PR instead`,
        );
      }
      const runUrl = `https://github.com/${ctx.repo}/actions/runs/${job.runId}`;
      if (outcome.unconfirmedReruns.includes(job.runId)) {
        throw new UnitToolRefusal(
          `a rerun of workflow run ${job.runId} was already asked for and GitHub has not confirmed it, ` +
            `so it may have started; do not call again. The workflow run is ${runUrl}`,
        );
      }
      const release = () => {
        outcome.unconfirmedReruns.splice(outcome.unconfirmedReruns.indexOf(job.runId), 1);
      };
      outcome.unconfirmedReruns.push(job.runId);
      try {
        await github.rerunFailedJobs(job.runId, ctx.signal);
      } catch (error) {
        if (!isRejectedRequestError(error)) {
          throw new UnitToolRefusal(
            `GitHub did not confirm the rerun of workflow run ${job.runId}, so it may have started; ` +
              `do not call again. The workflow run is ${runUrl}. The failure was: ${ghFailureText(error)}`,
          );
        }
        release();
        if (classifyGhError(error)?.kind !== "permission") throw error;
        throw new UnitToolRefusal(
          `this token cannot rerun jobs: GitHub refused it for lack of the Actions write permission. ` +
            `Nothing was rerun, and trying again will not help. ` +
            `The workflow run is ${runUrl}`,
        );
      }
      release();
      outcome.reranWorkflowRuns.push(job.runId);
      return `Rerunning the failed jobs of workflow run ${job.runId}.`;
    },
  };
}

function fileBaselineFailureIssue({ github, outcome }: KindToolDeps): ServedUnitTool {
  return {
    name: "file_baseline_failure_issue",
    description:
      "Open one issue in this repository for a failure that is already red on the base branch, so it is tracked outside this PR. Check first that no open issue covers it. One per unit; the issue gets no labels.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "One line naming the failure." },
        body: {
          type: "string",
          description: "What fails on the base branch, and where you saw it.",
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireTarget(ctx);
      const title = line(args, "title");
      const body = prose(args, "body");
      if (outcome.baselineIssueFiled) {
        throw new UnitToolRefusal("this unit already filed its one baseline-failure issue");
      }
      outcome.baselineIssueFiled = true;
      const created = await github.createIssue(
        { title, body: `${body}\n\nFound by Phoebe while working ${describeTarget(target)}.` },
        ctx.signal,
      );
      return `Opened #${created.number}: ${created.url}`;
    },
  };
}

const KIND_TOOL_FACTORIES = {
  set_pr_description: setPrDescription,
  mark_blocked_by: markBlockedBy,
  comment_on_unit: commentOnUnit,
  resolve_research: resolveResearch,
  list_review_threads: listReviewThreads,
  reply_to_review_thread: replyToReviewThread,
  resolve_review_thread: resolveReviewThread,
  finish_review: finishReview,
  retitle_pr: retitlePr,
  add_pr_label: addPrLabel,
  rerun_failed_check: rerunFailedCheck,
  file_baseline_failure_issue: fileBaselineFailureIssue,
} as const satisfies Record<string, (deps: KindToolDeps) => ServedUnitTool>;

type KindToolName = keyof typeof KIND_TOOL_FACTORIES;

const KIND_TOOLS: Readonly<
  Record<string, { target: UnitToolTarget["objectType"]; tools: readonly KindToolName[] }>
> = {
  issues: { target: "issue", tools: ["set_pr_description", "mark_blocked_by", "comment_on_unit"] },
  dependencies: { target: "issue", tools: ["set_pr_description", "comment_on_unit"] },
  research: { target: "issue", tools: ["resolve_research", "mark_blocked_by", "comment_on_unit"] },
  reviews: {
    target: "pr",
    tools: [
      "list_review_threads",
      "reply_to_review_thread",
      "resolve_review_thread",
      "finish_review",
    ],
  },
  checks: {
    target: "pr",
    tools: [
      "retitle_pr",
      "add_pr_label",
      "rerun_failed_check",
      "file_baseline_failure_issue",
      "comment_on_unit",
    ],
  },
  conflicts: { target: "pr", tools: ["comment_on_unit", "file_baseline_failure_issue"] },
};

/** The kind tools a built-in or catalog kind's runs get, which no custom tool on that kind may reuse. */
export function kindUnitToolNames(kind: string): readonly string[] {
  return Object.hasOwn(KIND_TOOLS, kind) ? KIND_TOOLS[kind]!.tools : [];
}

/**
 * The write tools a built-in or catalog kind's run gets beside the shared ones,
 * bound to the unit's target: none for a kind without any, or for a unit whose target
 * is not the kind's object type.
 */
export function kindUnitTools(opts: {
  kind: string;
  target: UnitToolTarget | null;
  github: UnitToolGitHub;
  outcome: UnitToolOutcome;
  policy: KindToolPolicy;
}): ServedUnitTool[] {
  if (!Object.hasOwn(KIND_TOOLS, opts.kind)) return [];
  const entry = KIND_TOOLS[opts.kind]!;
  if (opts.target?.objectType !== entry.target) return [];
  const deps: KindToolDeps = { github: opts.github, outcome: opts.outcome, policy: opts.policy };
  return entry.tools.map((name) => KIND_TOOL_FACTORIES[name](deps));
}
