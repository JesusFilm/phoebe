import { isDeepStrictEqual } from "node:util";
import { BLOCKED_MARKER } from "../blocked.ts";
import {
  ASK_HUMAN_MAX_CHOICES,
  questionLimitComment,
  type AskedQuestion,
  type KindPause,
} from "../paused-unit.ts";
import type { TourStop } from "../review-tour.ts";
import type { PauseRecorder } from "./server.ts";
import type { UnitToolGitHub } from "./unit-github.ts";
import {
  UNIT_TOOL_LOG_TIMEOUT_MS,
  UNIT_TOOL_READ_TIMEOUT_MS,
  UNIT_TOOL_WRITE_TIMEOUT_MS,
  checkToolArguments,
  UnitToolRefusal,
  type ServedUnitTool,
  type UnitToolContext,
  type UnitToolInputSchema,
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

export const ASK_HUMAN_TOOL_NAME = "ask_human";

/**
 * The title, body, review tour and labels the agent asked for, which the engine
 * uses when it opens or updates the PR. The tour's stops are unchecked.
 */
export type PrDescription = {
  title: string;
  body: string;
  tour?: readonly TourStop[];
  labels?: readonly string[];
};

/** How a reviews run ended, as `finish_review` reported it. */
export type ReviewFinish = { handled: boolean };

/**
 * What a unit's tools reported and spent, read by the engine once the run
 * ends. One outcome lives for the whole unit, across every agent run in it.
 * A typed outcome here wins over the legacy markers and headings the agent may
 * also have written: the engine reads those only when the matching field is
 * unset. `baselineIssueFiled`, `reranWorkflowRuns` and
 * `unconfirmedReruns` hold the per-unit caps.
 */
export type UnitToolOutcome = {
  /** Why the run needs a person, and the comment that says so, when its page is known. */
  blocked: { reason: string; commentUrl?: string } | null;
  /** The question recorded by `ask_human` or a kind's own tool, which pauses the unit once the run ends. */
  paused: AskedQuestion | null;
  /** What the kind's tool kept with {@link UnitToolOutcome.paused}. `null` when `ask_human` asked. */
  kindPause: KindPause | null;
  prDescription: PrDescription | null;
  review: ReviewFinish | null;
  baselineIssueFiled: boolean;
  reranWorkflowRuns: number[];
  /** Workflow runs asked to rerun that GitHub has neither accepted nor rejected. */
  unconfirmedReruns: number[];
};

export function emptyUnitToolOutcome(): UnitToolOutcome {
  return {
    blocked: null,
    paused: null,
    kindPause: null,
    prDescription: null,
    review: null,
    baselineIssueFiled: false,
    reranWorkflowRuns: [],
    unconfirmedReruns: [],
  };
}

/** How many questions a pausable run's unit has asked, and how many it may. */
export type AskHumanAllowance = {
  readonly asked: number;
  readonly max: number;
  /** Why a pause would lose work in the run's workspace now, or `null` when it can save it all. */
  readonly unsavable?: () => Promise<string | null>;
};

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
      const commentUrl = await github.postComment(
        target.id,
        `${reason}\n\n${BLOCKED_MARKER}`,
        ctx.signal,
      );
      outcome.blocked = { reason, ...(commentUrl !== undefined ? { commentUrl } : {}) };
      return `Recorded: ${describeTarget(target)} is blocked on a person. The engine labels it once this run ends. End your turn now.`;
    },
  };
}

function askedQuestionOf(args: Record<string, unknown>): AskedQuestion {
  const question = String(args["question"]).trim();
  if (question === "") throw new Error("question must not be empty");
  const context = typeof args["context"] === "string" ? args["context"].trim() : "";
  const choices = ((args["choices"] as unknown[] | undefined) ?? [])
    .map((choice) => String(choice).trim())
    .filter((choice) => choice !== "");
  if (choices.length > ASK_HUMAN_MAX_CHOICES) {
    throw new Error(`at most ${ASK_HUMAN_MAX_CHOICES} choices (got ${choices.length})`);
  }
  const allowFreeform = args["allowFreeform"] !== false;
  if (!allowFreeform && choices.length === 0) {
    throw new Error("allowFreeform: false needs at least one choice");
  }
  return { question, context: context === "" ? null : context, choices, allowFreeform };
}

const ASK_HUMAN_INPUT: UnitToolInputSchema = {
  type: "object",
  properties: {
    question: { type: "string", description: "The question, written for a person." },
    context: {
      type: "string",
      description: "What the person needs to know to answer: what you found and why it matters.",
    },
    choices: {
      type: "array",
      items: { type: "string" },
      description: `Up to ${ASK_HUMAN_MAX_CHOICES} answers to pick from.`,
    },
    allowFreeform: {
      type: "boolean",
      description: "Whether an answer outside the choices is accepted. Defaults to true.",
    },
  },
  required: ["question"],
  additionalProperties: false,
};

type PauseDeps = {
  github: UnitToolGitHub;
  outcome: UnitToolOutcome;
  allowance: AskHumanAllowance;
};

async function recordPause(
  { github, outcome, allowance }: PauseDeps,
  asked: AskedQuestion,
  kindPause: KindPause | null,
  ctx: UnitToolContext,
): Promise<string> {
  if (allowance.asked >= allowance.max) {
    const reason = questionLimitComment({
      question: asked,
      maxQuestions: allowance.max,
      marker: BLOCKED_MARKER,
    });
    const commentUrl =
      ctx.target !== null ? await github.postComment(ctx.target.id, reason, ctx.signal) : undefined;
    outcome.blocked = { reason, ...(commentUrl !== undefined ? { commentUrl } : {}) };
    return `This unit has already asked ${allowance.max} question${allowance.max === 1 ? "" : "s"}, the most it may. The engine parks it as blocked once this run ends. End your turn now.`;
  }
  const unsavable = (await allowance.unsavable?.()) ?? null;
  ctx.signal.throwIfAborted();
  if (unsavable !== null) {
    throw new UnitToolRefusal(
      `${unsavable}. Finish without asking, or undo that work and ask again.`,
    );
  }
  outcome.paused = asked;
  outcome.kindPause = kindPause;
  return "Question recorded; stopping run to wait for human answer.";
}

function plainJson(value: unknown): unknown {
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(value));
  } catch {
    copy = undefined;
  }
  if (!isDeepStrictEqual(copy, value)) {
    throw new Error("the pause's `data` must be plain JSON, so it survives a restart unchanged");
  }
  return copy;
}

/**
 * Records the pauses a kind's own tools ask for, as `ask_human` records its
 * own. `allowance` is `ask_human`'s, or the reason this run is not offered it.
 */
export function kindPauseRecorder(opts: {
  github: UnitToolGitHub;
  outcome: UnitToolOutcome;
  allowance: AskHumanAllowance | { readonly notOffered: string };
}): PauseRecorder {
  const { github, outcome, allowance } = opts;
  return async ({ data, ...question }, tool, ctx) => {
    if ("notOffered" in allowance) {
      throw new UnitToolRefusal(`the unit cannot pause: ${allowance.notOffered}`);
    }
    const given = Object.fromEntries(
      Object.entries(question).filter(([, value]) => value !== undefined),
    );
    const problems = checkToolArguments(given, ASK_HUMAN_INPUT, "pause");
    if (problems.length > 0) throw new Error(problems.join("; "));
    const kindPause: KindPause = {
      tool,
      ...(data !== undefined ? { data: plainJson(data) } : {}),
    };
    return recordPause({ github, outcome, allowance }, askedQuestionOf(given), kindPause, ctx);
  };
}

function askHuman(
  github: UnitToolGitHub,
  outcome: UnitToolOutcome,
  allowance: AskHumanAllowance,
): ServedUnitTool {
  return {
    name: "ask_human",
    description:
      "Ask a person one question you cannot answer yourself and must not guess at: a product decision, an ambiguous requirement, a choice between designs with real trade-offs. The engine saves your work and session, stops this run, and resumes it with the answer once a person replies, which may take hours. End your turn as soon as it returns. Ask only what blocks you, and offer choices when the answer is one of a few.",
    inputSchema: ASK_HUMAN_INPUT,
    timeoutMs: UNIT_TOOL_WRITE_TIMEOUT_MS,
    endsRun: true,
    handler: (args, ctx) =>
      recordPause({ github, outcome, allowance }, askedQuestionOf(args), null, ctx),
  };
}

/**
 * The read tools every run gets, chosen by its target: `get_unit` always, the
 * thread for any issue or PR, and checks and logs for a PR.
 */
export function readUnitTools(opts: {
  github: UnitToolGitHub;
  target: UnitToolTarget | null;
}): ServedUnitTool[] {
  const { github, target } = opts;
  if (target === null) return [getUnit(github)];
  return [
    getUnit(github),
    getThread(github),
    ...(target.objectType === "pr" ? [listChecks(github), getCheckLog(github)] : []),
  ];
}

/**
 * The tools every run gets, chosen by its target: `get_unit` always, the
 * thread for any issue or PR, checks and logs for a PR, and `mark_blocked`
 * for an issue. A pausable run also gets `ask_human`, whatever its target.
 * `outcome` collects what the lifecycle tools report.
 */
export function sharedUnitTools(opts: {
  github: UnitToolGitHub;
  target: UnitToolTarget | null;
  outcome: UnitToolOutcome;
  askHuman?: AskHumanAllowance | null;
}): ServedUnitTool[] {
  const { github, target, outcome } = opts;
  const tools = readUnitTools({ github, target });
  if (target?.objectType === "issue") tools.push(markBlocked(github, outcome));
  if (opts.askHuman != null) tools.push(askHuman(github, outcome, opts.askHuman));
  return tools;
}
