import { randomBytes } from "node:crypto";
import { ENGINE_MARKER_RE } from "../../src/mcp/kind-tools.ts";
import {
  UnitToolRefusal,
  type UnitToolContext,
  type UnitToolDefinition,
  type UnitToolInputSchema,
  type UnitToolPause,
} from "../../src/mcp/unit-tool.ts";
import { pausedQuestionComment } from "../../src/paused-github.ts";

export const PROPOSE_PLAN_TOOL = "propose_plan";

/** The choice that approves a plan. Any other reply sends it back to the agent. */
export const APPROVE = "Approve";

const REVISE = "Revise";

/** The longest comment or issue body GitHub accepts, in characters. */
export const GITHUB_BODY_MAX = 65_536;

const TITLE_MAX = 256;

/** One ticket of a plan. A plan's tickets are in blocking order, so every blocker comes first. */
export type PlannedTicket = {
  title: string;
  whatToBuild: string;
  acceptanceCriteria: string[];
  outOfScope: string[];
  /** Positions in the plan's `tickets` of the tickets that block this one. */
  blockedByTickets: number[];
  /** Issues already in the repository that block this one. */
  blockedByIssues: number[];
};

/** A validated plan, as the paused unit keeps it until a person answers. */
export type Plan = {
  /** Random, and written into every ticket the plan creates. */
  id: string;
  pipeline: string;
  tickets: PlannedTicket[];
};

type ProposedTicket = {
  id: string;
  title: string;
  what_to_build: string;
  acceptance_criteria: string[];
  out_of_scope: string[];
  blocked_by_tickets: string[];
  blocked_by_issues: number[];
};

const STRINGS = { type: "array", items: { type: "string" } } as const;

const INPUT_SCHEMA: UnitToolInputSchema = {
  type: "object",
  properties: {
    tickets: {
      type: "array",
      description: "Every ticket of the plan, in any order.",
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description:
              "A short name for this ticket within the proposal, for other tickets' blocked_by_tickets.",
          },
          title: { type: "string", description: "One line naming what the ticket delivers." },
          what_to_build: {
            type: "string",
            description:
              "Markdown: the behaviour this ticket adds, end to end. Name no file paths.",
          },
          acceptance_criteria: {
            ...STRINGS,
            description: "Statements a person or a test can check, one per item.",
          },
          out_of_scope: {
            ...STRINGS,
            description: "What a reader might expect here that this ticket leaves out.",
          },
          blocked_by_tickets: {
            ...STRINGS,
            description: "Ids of the proposed tickets that must be done first. Empty when none.",
          },
          blocked_by_issues: {
            type: "array",
            items: { type: "integer" },
            description:
              "Numbers of issues already in this repository that must be done first. Empty when none.",
          },
        },
        required: [
          "id",
          "title",
          "what_to_build",
          "acceptance_criteria",
          "out_of_scope",
          "blocked_by_tickets",
          "blocked_by_issues",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["tickets"],
  additionalProperties: false,
};

function refuse(problem: string): never {
  throw new UnitToolRefusal(problem);
}

function prose(at: string, value: string): string {
  const text = value.trim();
  if (text === "") refuse(`${at} must not be empty`);
  if (ENGINE_MARKER_RE.test(text)) {
    refuse(`${at} carries a <!-- phoebe… --> marker. Only the engine writes those; leave it out`);
  }
  return text;
}

function line(at: string, value: string): string {
  const text = prose(at, value);
  if (/[\r\n]/.test(text)) refuse(`${at} must be one line`);
  return text;
}

function statements(at: string, values: readonly string[]): string[] {
  if (values.length === 0) refuse(`${at} needs at least one item`);
  return values.map((value, i) => prose(`${at}[${i}]`, value));
}

function cycleAmong(waiting: ReadonlyMap<string, ProposedTicket>): string {
  const path: string[] = [];
  let id = [...waiting.keys()][0]!;
  while (!path.includes(id)) {
    path.push(id);
    id = waiting.get(id)!.blocked_by_tickets.find((blocker) => waiting.has(blocker))!;
  }
  return [...path.slice(path.indexOf(id)), id].join(" is blocked by ");
}

function inBlockingOrder(tickets: readonly ProposedTicket[]): ProposedTicket[] {
  const waiting = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const ordered: ProposedTicket[] = [];
  while (waiting.size > 0) {
    const next = [...waiting.values()].find(
      (ticket) => !ticket.blocked_by_tickets.some((blocker) => waiting.has(blocker)),
    );
    if (next === undefined) {
      refuse(`the blockers form a cycle: ${cycleAmong(waiting)}. Break it and propose again`);
    }
    waiting.delete(next.id);
    ordered.push(next);
  }
  return ordered;
}

function checkIds(tickets: readonly ProposedTicket[]): void {
  const ids = new Set<string>();
  for (const { id } of tickets) {
    if (id.trim() === "") refuse("every ticket needs a non-empty id");
    if (ids.has(id)) refuse(`two tickets have the id "${id}"`);
    ids.add(id);
  }
  for (const ticket of tickets) {
    for (const blocker of ticket.blocked_by_tickets) {
      if (!ids.has(blocker)) {
        refuse(
          `ticket "${ticket.id}" is blocked by "${blocker}", which is no ticket in this proposal`,
        );
      }
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkBlockingIssues(
  tickets: readonly ProposedTicket[],
  specNumber: number,
  github: Pick<UnitToolContext["github"], "issueGraphNode">,
): void {
  for (const number of new Set(tickets.flatMap((ticket) => ticket.blocked_by_issues))) {
    if (number === specNumber) {
      refuse(`#${number} is the spec itself, which stays open; it cannot block its own tickets`);
    }
    let isPullRequest: boolean;
    try {
      isPullRequest = github.issueGraphNode(number).isPullRequest === true;
    } catch (error) {
      if (!/HTTP 4(?:04|10)\b|Not Found/i.test(errorText(error))) throw error;
      refuse(`blocked_by_issues names #${number}, which is no issue in this repository`);
    }
    if (isPullRequest) {
      refuse(`blocked_by_issues names #${number}, a pull request; name the issue it closes`);
    }
  }
}

/**
 * Check a proposal and put its tickets in blocking order. Throws a
 * {@link UnitToolRefusal} the agent can act on for one a person should never
 * be asked to approve.
 */
export function planTickets(
  proposed: readonly ProposedTicket[],
  opts: {
    maxTickets: number;
    specNumber: number;
    github: Pick<UnitToolContext["github"], "issueGraphNode">;
  },
): PlannedTicket[] {
  if (proposed.length === 0) refuse("the plan has no tickets. Propose at least one");
  if (proposed.length > opts.maxTickets) {
    refuse(
      `the plan has ${proposed.length} tickets and the limit is ${opts.maxTickets}. Join tickets ` +
        `that only make sense together. When the work needs more than ${opts.maxTickets}, propose ` +
        `nothing and call mark_blocked, saying the spec is too large for one plan`,
    );
  }
  checkIds(proposed);
  const ordered = inBlockingOrder(proposed);
  const positions = new Map(ordered.map((ticket, i) => [ticket.id, i]));
  const planned = ordered.map((ticket): PlannedTicket => {
    const at = `ticket "${ticket.id}"`;
    const title = line(`${at}: title`, ticket.title);
    if (title.length > TITLE_MAX) refuse(`${at}: title is over ${TITLE_MAX} characters`);
    return {
      title,
      whatToBuild: prose(`${at}: what_to_build`, ticket.what_to_build),
      acceptanceCriteria: statements(`${at}: acceptance_criteria`, ticket.acceptance_criteria),
      outOfScope: statements(`${at}: out_of_scope`, ticket.out_of_scope),
      blockedByTickets: [
        ...new Set(ticket.blocked_by_tickets.map((blocker) => positions.get(blocker)!)),
      ].sort((a, b) => a - b),
      blockedByIssues: [...new Set(ticket.blocked_by_issues)],
    };
  });
  checkBlockingIssues(proposed, opts.specNumber, opts.github);
  return planned;
}

function listItem(marker: string, text: string): string {
  return `${marker} ${text.replace(/\n/g, "\n  ")}`;
}

/**
 * A ticket's issue body. `blockers` are the names its blockers go by: issue
 * numbers once they exist, and the plan's own names before then.
 */
export function ticketBody(
  ticket: PlannedTicket,
  specNumber: number,
  blockers: readonly string[],
): string {
  return [
    `Part of #${specNumber}.`,
    "",
    "## What to build",
    "",
    ticket.whatToBuild,
    "",
    "## Acceptance criteria",
    "",
    ...ticket.acceptanceCriteria.map((criterion) => listItem("- [ ]", criterion)),
    "",
    "## Out of scope",
    "",
    ...ticket.outOfScope.map((item) => listItem("-", item)),
    ...(blockers.length > 0
      ? ["", "## Blocked by", ...blockers.flatMap((blocker) => ["", `Blocked by ${blocker}`])]
      : []),
  ].join("\n");
}

/** What a ticket's blockers are called, with `nameOf` naming the ones in the same plan. */
export function blockerNames(ticket: PlannedTicket, nameOf: (position: number) => string) {
  return [
    ...ticket.blockedByTickets.map(nameOf),
    ...ticket.blockedByIssues.map((number) => `#${number}`),
  ];
}

/** A ticket's title, followed by its blockers when it has any. */
export function titleWithBlockers(
  ticket: PlannedTicket,
  nameOf: (position: number) => string,
): string {
  const blockers = blockerNames(ticket, nameOf);
  return blockers.length > 0 ? `${ticket.title}, blocked by ${blockers.join(", ")}` : ticket.title;
}

function proposedName(position: number): string {
  return `T${position + 1}`;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

type PlanQuestion = { question: string; context: string; choices: string[] };

function planQuestion(tickets: readonly PlannedTicket[], specNumber: number): PlanQuestion {
  const lines = tickets.map((ticket, i) => {
    return `- **${proposedName(i)}** ${titleWithBlockers(ticket, proposedName)}`;
  });
  const bodies = tickets.flatMap((ticket, i) => [
    "",
    "<details>",
    `<summary>${proposedName(i)}: ${escapeHtml(ticket.title)}</summary>`,
    "",
    ticketBody(ticket, specNumber, blockerNames(ticket, proposedName)),
    "",
    "</details>",
  ]);
  const count = `${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`;
  return {
    question: `Create ${tickets.length === 1 ? "this ticket" : `these ${count}`} for #${specNumber}?`,
    context: [
      `The plan has ${count}, in the order they can be worked:`,
      "",
      ...lines,
      ...bodies,
      "",
      `Reply \`1\` or \`${APPROVE}\`, with nothing else, to create exactly what is above. Any other ` +
        `reply goes to the agent as a request to revise the plan, so say what to change.`,
    ].join("\n"),
    choices: [APPROVE, REVISE],
  };
}

function commentLength(asked: PlanQuestion, maxPauseAge: string): number {
  return pausedQuestionComment({
    question: { ...asked, id: "0".repeat(16), allowFreeform: true },
    questionCount: 999,
    maxQuestions: 999,
    maxPauseAge,
    expiresAt: new Date(0).toISOString(),
  }).length;
}

/** The tool a planning agent hands its whole proposal to, which pauses the unit for approval. */
export function proposePlanTool(opts: {
  maxTickets: number;
  maxPauseAge: string;
}): UnitToolDefinition {
  return {
    name: PROPOSE_PLAN_TOOL,
    description:
      "Propose every ticket for this spec, in one call. The engine posts the plan on the spec issue and stops this run until a person answers. If they approve, the engine creates the tickets and you are not run again. If they ask for changes, this session resumes with their reply: call this again with the whole revised plan. End your turn as soon as it returns.",
    inputSchema: INPUT_SCHEMA,
    handler(args, ctx): UnitToolPause {
      if (ctx.target === null) throw new Error("this unit has no spec issue");
      const specNumber = ctx.target.id;
      const tickets = planTickets(args["tickets"] as ProposedTicket[], {
        maxTickets: opts.maxTickets,
        specNumber,
        github: ctx.github,
      });
      const asked = planQuestion(tickets, specNumber);
      const length = commentLength(asked, opts.maxPauseAge);
      if (length > GITHUB_BODY_MAX) {
        refuse(
          `the plan makes a comment of ${length} characters and GitHub takes ` +
            `${GITHUB_BODY_MAX}. Shorten the tickets and propose again`,
        );
      }
      const plan: Plan = { id: randomBytes(8).toString("hex"), pipeline: ctx.pipeline, tickets };
      return { pause: { ...asked, data: plan } };
    },
  };
}
