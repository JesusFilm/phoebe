import { PHOEBE_BLOCKED_LABEL, hasBlockedMarker } from "../../src/blocked.ts";
import { isRateLimitedRead } from "../../src/gh-error.ts";
import type { MentioningIssue } from "../../src/github-client.ts";
import type { WorkKindCtx } from "../../src/work-kinds/definition.ts";
import { parseDropped } from "../dependencies-work/dropped.ts";
import { bundleKey } from "../dependencies/fingerprint.ts";
import type { FilingAction } from "../dependencies/filing.ts";
import type { DroppedRecord } from "./plan.ts";

/**
 * A dependency ticket with Phoebe's comments on it, oldest first. `blocked` says
 * whether it wears `phoebe:blocked` now; its drop history counts either way.
 */
export type ParkedIssue = {
  number: number;
  open: boolean;
  blocked: boolean;
  comments: readonly string[];
  /** Set when the comments could not be read this scan; `comments` is empty then. */
  unread?: true;
};

/**
 * Every issue in `issues`, open or closed, with the comments Phoebe's own
 * login wrote. The history is read whether or not the ticket still wears
 * `phoebe:blocked`: a bundle that dropped everything opened no PR, so lifting
 * the label must not erase the only record of its failures. Only Phoebe's count, so a passer-by on a
 * public repo cannot pad a failure count or lift a label by pasting a section.
 * An issue whose comments cannot be read is logged and kept with none, marked
 * `unread`: its drops count for nothing this scan, and a refresh of it waits
 * (see {@link releaseParked}). Once GitHub says the rate limit is used up, the
 * issues left are marked `unread` without being asked for.
 */
export function readParked(
  issues: readonly MentioningIssue[],
  ctx: Pick<WorkKindCtx, "github" | "env" | "log">,
): ParkedIssue[] {
  if (issues.length === 0) return [];
  const login = ctx.github.resolveLogin(ctx.env["PHOEBE_GH_LOGIN"]);
  const read: ParkedIssue[] = [];
  const unreadIssue = (issue: MentioningIssue): ParkedIssue => ({
    number: issue.number,
    open: issue.state === "open",
    blocked: issue.labels.includes(PHOEBE_BLOCKED_LABEL),
    comments: [],
    unread: true,
  });
  for (const [index, issue] of issues.entries()) {
    try {
      const { comments } = ctx.github.issueTimeoutInputs(issue.number);
      read.push({
        number: issue.number,
        open: issue.state === "open",
        blocked: issue.labels.includes(PHOEBE_BLOCKED_LABEL),
        comments: comments.filter((c) => c.authorLogin === login).map((c) => c.body),
      });
    } catch (error) {
      if (isRateLimitedRead(error)) {
        const left = issues.slice(index);
        read.push(...left.map(unreadIssue));
        ctx.log(
          `Could not read the comments on ${left.length} issue(s), from #${issue.number} on; ` +
            `their drops are not counted this scan. ${(error as Error).message}`,
        );
        break;
      }
      read.push(unreadIssue(issue));
      ctx.log(
        `Could not read the comments on #${issue.number}; its drops are not counted ` +
          `this scan. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return read;
}

/** Each of Phoebe's comments on a parked issue, under the issue's number. */
export function parkedRecords(parked: readonly ParkedIssue[]): DroppedRecord[] {
  return parked.flatMap((issue) => issue.comments.map((body) => ({ number: issue.number, body })));
}

function lastDropped(issue: ParkedIssue) {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    const body = issue.comments[i]!;
    const dropped = parseDropped(body);
    if (dropped.length > 0) return dropped;
    if (hasBlockedMarker(body)) return [];
  }
  return [];
}

/** What {@link releaseParked} did, and the decisions left to carry out. */
export type Released = {
  /** The tickets whose label was lifted. */
  released: number[];
  /** Every decision but the refresh of a ticket whose label could not be lifted. */
  actions: FilingAction[];
};

/**
 * Lift `phoebe:blocked` from each open parked ticket this scan still plans,
 * when the run that parked it dropped every bump and the ticket can pass with
 * nobody acting: either every drop was only too new, or the scan is about to
 * refresh the bundle. A ticket parked for any other reason keeps its label for
 * a person.
 *
 * Call it before the decisions are applied and apply the ones it returns. A
 * label that cannot be removed is logged and the next scan tries again. For a
 * ticket that was only too new that needs nothing more. A refresh is taken
 * out of the decisions: its body stays as it was, so the next scan decides
 * the same refresh and lifts the label then. So is the refresh of a parked
 * ticket whose comments could not be read, because nothing says whether the
 * label should come off with it.
 */
export function releaseParked(
  actions: readonly FilingAction[],
  parked: readonly ParkedIssue[],
  ctx: Pick<WorkKindCtx, "github" | "log">,
): Released {
  const byNumber = new Map(parked.map((issue) => [issue.number, issue]));
  const released: number[] = [];
  const kept = actions.filter((a) => {
    if (a.action !== "leave" && a.action !== "update") return true;
    const issue = byNumber.get(a.issue);
    if (issue === undefined || !issue.open || !issue.blocked) return true;
    if (issue.unread === true) {
      if (a.action !== "update") return true;
      ctx.log(
        `${bundleKey(a.planned.bundle)}: the comments on #${issue.number} could not be read, so ` +
          "its refresh waits for the next scan.",
      );
      return false;
    }
    const dropped = lastDropped(issue);
    if (dropped.length === 0) return true;
    const tooNew = dropped.every((bump) => bump.tooNew);
    if (a.action === "leave" && !tooNew) return true;
    const key = bundleKey(a.planned.bundle);
    try {
      ctx.github.removeIssueLabel(issue.number, PHOEBE_BLOCKED_LABEL);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log(
        `${key}: could not lift ${PHOEBE_BLOCKED_LABEL} from #${issue.number}` +
          (a.action === "update" ? ", so its refresh waits for the next scan. " : ". ") +
          message,
      );
      return a.action !== "update";
    }
    released.push(issue.number);
    ctx.log(
      `${key}: lifted ${PHOEBE_BLOCKED_LABEL} from #${issue.number}; ` +
        (a.action === "update"
          ? "the bundle it was parked on has moved."
          : "its bumps were only too new."),
    );
    return true;
  });
  return { released, actions: kept };
}
