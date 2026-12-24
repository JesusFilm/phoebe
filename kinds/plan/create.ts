import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { addLabelCreatingIfMissing } from "../../src/labels.ts";
import type { WorkKindAnswerCtx } from "../../src/work-kinds/definition.ts";
import type { PlanOptions } from "./options.ts";
import {
  blockerNames,
  ticketBody,
  titleWithBlockers,
  type Plan,
  type PlannedTicket,
} from "./tickets.ts";

const LISTED_TITLE_MAX = 80;

type CreatedTicket = {
  number: number;
  linkedAndLabelled: boolean;
};

type CreationProgress = {
  plan: string;
  tickets: Array<CreatedTicket | null>;
  specTakenOffQueue: boolean;
};

function progressPath(ctx: WorkKindAnswerCtx, plan: Plan, specNumber: number): string {
  return join(ctx.config.paths.stateDir, plan.pipeline, "plans", `${specNumber}.json`);
}

function writeProgress(path: string, progress: CreationProgress): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(progress, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function readFileIfThere(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readProgress(path: string, plan: Plan): CreationProgress | null {
  const text = readFileIfThere(path);
  if (text === null) return null;
  const progress = JSON.parse(text) as CreationProgress;
  return progress.plan === plan.id ? progress : null;
}

function ticketMarker(plan: Plan, position: number): string {
  return `<!-- phoebe-plan id=${plan.id} ticket=${position + 1} -->`;
}

function recordTicketsFoundByMarker(
  plan: Plan,
  progress: CreationProgress,
  ctx: WorkKindAnswerCtx,
): void {
  if (!progress.tickets.includes(null)) return;
  const issues = [
    ...ctx.github.listNewestIssues(),
    ...ctx.github.listIssuesMentioning(`phoebe-plan id=${plan.id}`),
  ];
  for (const position of plan.tickets.keys()) {
    if (progress.tickets[position] !== null) continue;
    const found = issues.find((issue) => issue.body.includes(ticketMarker(plan, position)));
    if (found !== undefined)
      progress.tickets[position] = { number: found.number, linkedAndLabelled: false };
  }
}

function listedTitle(ticket: PlannedTicket): string {
  return ticket.title.length > LISTED_TITLE_MAX
    ? `${ticket.title.slice(0, LISTED_TITLE_MAX)}…`
    : ticket.title;
}

function incompleteMessage(plan: Plan, progress: CreationProgress, cause: unknown): string {
  const made: string[] = [];
  const missing: string[] = [];
  for (const [position, ticket] of plan.tickets.entries()) {
    const created = progress.tickets[position];
    if (created == null) missing.push(`- ${listedTitle(ticket)}`);
    else {
      const note = created.linkedAndLabelled ? "" : " (its links or label may be missing)";
      made.push(`- #${created.number} ${listedTitle(ticket)}${note}`);
    }
  }
  return [
    `Created ${made.length} of the plan's ${plan.tickets.length} tickets.`,
    ...(made.length > 0 ? ["These exist:", ...made] : []),
    ...(missing.length > 0 ? ["These do not:", ...missing] : []),
    `What stopped it: ${cause instanceof Error ? cause.message : String(cause)}`,
  ].join("\n");
}

function closingComment(
  plan: Plan,
  numbers: readonly number[],
  options: PlanOptions,
  readyLabel: string,
): string {
  const lines = plan.tickets.map((ticket, i) => {
    const title = titleWithBlockers(ticket, (position) => `#${numbers[position]}`);
    return `${i + 1}. #${numbers[i]} ${title}`;
  });
  return [
    "Phoebe created the tickets of the approved plan, in the order they can be worked:",
    "",
    ...lines,
    "",
    options.applyReadyLabel
      ? `Each one wears \`${readyLabel}\`. A blocked ticket waits until its blockers are done.`
      : `None wears \`${readyLabel}\`. Add it to the ones Phoebe should work.`,
    "",
    `This issue stays open, and \`${options.label}\` is off it. Put the label back to plan what ` +
      `its sub-issues do not cover yet.`,
  ].join("\n");
}

/**
 * Create an approved plan's tickets, link them to the spec and to each other,
 * and take the spec out of the queue. Safe to call again after a failure or a
 * restart: it creates only the tickets that do not exist yet. Throws with what
 * exists and what does not when it cannot finish. Returns the ticket numbers in
 * the plan's order.
 */
export async function createPlannedTickets(opts: {
  plan: Plan;
  specNumber: number;
  options: PlanOptions;
  ctx: WorkKindAnswerCtx;
}): Promise<number[]> {
  const { plan, specNumber, options, ctx } = opts;
  const { github, config } = ctx;
  const path = progressPath(ctx, plan, specNumber);
  const earlier = readProgress(path, plan);
  const progress: CreationProgress = earlier ?? {
    plan: plan.id,
    tickets: plan.tickets.map(() => null),
    specTakenOffQueue: false,
  };
  const save = (): void => writeProgress(path, progress);
  const numberOf = (position: number): number => progress.tickets[position]!.number;

  try {
    if (earlier !== null) recordTicketsFoundByMarker(plan, progress, ctx);
    save();
    for (const [position, ticket] of plan.tickets.entries()) {
      await setImmediate();
      ctx.signal.throwIfAborted();
      if (progress.tickets[position]?.linkedAndLabelled === true) continue;
      progress.tickets[position] ??= {
        number: github.createIssue({
          title: ticket.title,
          body: `${ticketBody(
            ticket,
            specNumber,
            blockerNames(ticket, (blocker) => `#${numberOf(blocker)}`),
          )}\n\n${ticketMarker(plan, position)}`,
        }),
        linkedAndLabelled: false,
      };
      save();
      const number = numberOf(position);
      github.addSubIssue(specNumber, number);
      for (const blocker of [...ticket.blockedByTickets.map(numberOf), ...ticket.blockedByIssues]) {
        github.addBlockedBy(number, blocker);
      }
      if (options.applyReadyLabel) {
        addLabelCreatingIfMissing(
          github,
          number,
          { name: config.readyLabel, description: "Ready for Phoebe to work" },
          ctx.log,
        );
      }
      progress.tickets[position].linkedAndLabelled = true;
      save();
      ctx.log(`Created #${number} for spec #${specNumber}: ${ticket.title}`);
    }
    const numbers = plan.tickets.map((_ticket, position) => numberOf(position));
    if (!progress.specTakenOffQueue) {
      const worn = github.issueLabels(specNumber);
      for (const label of [options.label, config.processingLabel]) {
        if (worn.includes(label)) github.removeIssueLabel(specNumber, label);
      }
      github.postUnitComment(
        { objectType: "issue", id: specNumber },
        closingComment(plan, numbers, options, config.readyLabel),
      );
      progress.specTakenOffQueue = true;
      save();
    }
    return numbers;
  } catch (error) {
    throw new Error(incompleteMessage(plan, progress, error), { cause: error });
  }
}
