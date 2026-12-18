import { BLOCKED_MARKER } from "../blocked.ts";
import type { UnitToolGitHub } from "./unit-github.ts";
import {
  UNIT_TOOL_LOG_TIMEOUT_MS,
  UNIT_TOOL_READ_TIMEOUT_MS,
  UNIT_TOOL_WRITE_TIMEOUT_MS,
  type ServedUnitTool,
  type UnitToolContext,
  type UnitToolTarget,
} from "./unit-tool.ts";

/** Every name a shared tool takes, which no custom tool may reuse. */
export const SHARED_UNIT_TOOL_NAMES = [
  "get_unit",
  "get_thread",
  "list_checks",
  "get_check_log",
  "mark_blocked",
] as const;

/** The title and body the agent asked for, which the engine uses when it opens or updates the PR. */
export type PrDescription = { title: string; body: string };

/** How a reviews run ended, as `finish_review` reported it. */
export type ReviewFinish = { handled: boolean };

/**
 * What a unit's tools reported and spent, read by the engine once the run
 * ends. One outcome lives for the whole unit, across every agent run in it.
 * A typed outcome here wins over the legacy markers and headings the agent may
 * also have written: the engine reads those only when the matching field is
 * unset. `baselineIssueFiled` and `reranWorkflowRuns` are the per-unit caps.
 */
export type UnitToolOutcome = {
  blocked: { reason: string } | null;
  prDescription: PrDescription | null;
  review: ReviewFinish | null;
  baselineIssueFiled: boolean;
  reranWorkflowRuns: number[];
};

export function emptyUnitToolOutcome(): UnitToolOutcome {
  return {
    blocked: null,
    prDescription: null,
    review: null,
    baselineIssueFiled: false,
    reranWorkflowRuns: [],
  };
}

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false } as const;

export function describeTarget(target: UnitToolTarget): string {
  return target.objectType === "pr" ? `PR #${target.id}` : `issue #${target.id}`;
}

export function requireTarget(ctx: UnitToolContext): UnitToolTarget {
  if (ctx.target === null) throw new Error("this unit has no GitHub issue or PR");
  return ctx.target;
}

function getUnit(github: UnitToolGitHub): ServedUnitTool {
  return {
    name: "get_unit",
    description:
      "Describe the work unit this run is bound to: repository, pipeline, kind, and the issue or pull request it works, with its title, state, labels and body.",
    inputSchema: NO_ARGS,
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    async handler(_args, ctx) {
      const lines = [
        `repository: ${ctx.repo}`,
        `pipeline: ${ctx.pipeline}`,
        `kind: ${ctx.kind}`,
        `ref: ${ctx.ref}`,
      ];
      if (ctx.target === null) {
        return [...lines, "target: none (this unit has no GitHub issue or PR)"].join("\n");
      }
      const issue = await github.issue(ctx.target.id, ctx.signal);
      lines.push(
        `target: ${describeTarget(ctx.target)}`,
        `title: ${issue.title}`,
        `state: ${issue.state}`,
        `author: ${issue.author ?? "(deleted account)"}`,
        `labels: ${issue.labels.join(", ") || "(none)"}`,
        `url: ${issue.url}`,
      );
      if (ctx.target.objectType === "pr") {
        const pull = await github.pull(ctx.target.id, ctx.signal);
        lines.push(
          `head: ${pull.headRef} @ ${pull.headSha}`,
          `base: ${pull.baseRef}`,
          `draft: ${pull.draft}`,
          `mergeable: ${pull.mergeable ?? "unknown"}`,
        );
      }
      return [...lines, "", issue.body || "(empty body)"].join("\n");
    },
  };
}

function getThread(github: UnitToolGitHub): ServedUnitTool {
  return {
    name: "get_thread",
    description:
      "Read the conversation on this unit's issue or pull request, oldest comment first. A long thread keeps its newest comments.",
    inputSchema: NO_ARGS,
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    truncate: "tail",
    async handler(_args, ctx) {
      const target = requireTarget(ctx);
      const comments = await github.comments(target.id, ctx.signal);
      if (comments.length === 0) return `No comments on ${describeTarget(target)}.`;
      return comments
        .map(
          (comment) =>
            `--- ${comment.author ?? "(deleted account)"} at ${comment.createdAt}\n${comment.body}`,
        )
        .join("\n\n");
    },
  };
}

function listChecks(github: UnitToolGitHub): ServedUnitTool {
  return {
    name: "list_checks",
    description:
      "List the check runs on this pull request's head commit: id, name, status and conclusion. Pass an id to get_check_log for its log.",
    inputSchema: NO_ARGS,
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    async handler(_args, ctx) {
      const target = requireTarget(ctx);
      const pull = await github.pull(target.id, ctx.signal);
      const runs = await github.checkRuns(pull.headSha, ctx.signal);
      if (runs.length === 0) return `No check runs on ${pull.headSha}.`;
      return [
        `Check runs on ${describeTarget(target)} head ${pull.headSha}:`,
        ...runs.map(
          (run) =>
            `${run.id}\t${run.name}\t${run.conclusion ?? run.status}${run.url ? `\t${run.url}` : ""}`,
        ),
      ].join("\n");
    },
  };
}

function getCheckLog(github: UnitToolGitHub): ServedUnitTool {
  return {
    name: "get_check_log",
    description:
      "Fetch the log of one check run on this pull request's head commit, by the id list_checks gave. A long log keeps its end, where failures usually are.",
    inputSchema: {
      type: "object",
      properties: {
        check_run_id: { type: "integer", description: "The check run id from list_checks." },
      },
      required: ["check_run_id"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_LOG_TIMEOUT_MS,
    truncate: "tail",
    async handler(args, ctx) {
      const target = requireTarget(ctx);
      const id = args["check_run_id"] as number;
      const pull = await github.pull(target.id, ctx.signal);
      const runs = await github.checkRuns(pull.headSha, ctx.signal);
      if (!runs.some((run) => run.id === id)) {
        throw new Error(`check run ${id} is not on ${describeTarget(target)}'s head commit`);
      }
      return github.checkRunLog(id, ctx.signal);
    },
  };
}

function markBlocked(github: UnitToolGitHub, outcome: UnitToolOutcome): ServedUnitTool {
  return {
    name: "mark_blocked",
    description:
      "Stop work on this issue because a person has to act before any later run could get further: a decision only a human can make, context nobody wrote down, or access you do not have. Posts your reason on the issue; once the run ends the engine labels it blocked and stops picking it up. End your turn after calling it. Do not call it for something a later run could get past on its own, such as a flaky test.",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "What the person has to do or decide, written for them.",
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    async handler(args, ctx) {
      const target = requireTarget(ctx);
      const reason = String(args["reason"]).trim();
      if (reason === "") throw new Error("reason must not be empty");
      await github.postComment(target.id, `${reason}\n\n${BLOCKED_MARKER}`, ctx.signal);
      outcome.blocked = { reason };
      return `Recorded: ${describeTarget(target)} is blocked on a person. The engine labels it once this run ends. End your turn now.`;
    },
  };
}

/**
 * The tools every run gets, chosen by its target: `get_unit` always, the
 * thread for any issue or PR, checks and logs for a PR, and `mark_blocked`
 * for an issue. `outcome` collects what the lifecycle tool reports.
 */
export function sharedUnitTools(opts: {
  github: UnitToolGitHub;
  target: UnitToolTarget | null;
  outcome: UnitToolOutcome;
}): ServedUnitTool[] {
  const { github, target, outcome } = opts;
  const tools = [getUnit(github)];
  if (target === null) return tools;
  tools.push(getThread(github));
  if (target.objectType === "pr") tools.push(listChecks(github), getCheckLog(github));
  else tools.push(markBlocked(github, outcome));
  return tools;
}
