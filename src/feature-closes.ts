import type { BranchRef, PrNumber } from "./branded.ts";
import { isLandedMember, parseIssueNumberFromBranch } from "./orchestrator.ts";

/** A member PR that merged into a feature branch, as the sweep reads it. */
export type MergedMemberPr = {
  number: PrNumber;
  headRefName: BranchRef;
};

export const CLOSES_SECTION_START = "<!-- phoebe:closes:start -->";
export const CLOSES_SECTION_END = "<!-- phoebe:closes:end -->";

const SECTION_NOTE =
  "Phoebe adds a line here as each member PR merges into this branch. " +
  "Edit around the block, not inside it.";

/**
 * The issue a merged member PR resolved, read from its head branch — or `null`
 * when the branch is not a Phoebe issue branch.
 *
 * The branch, not the PR body. Phoebe derives the branch from the issue it was
 * handed, so it cannot name an issue whose work is elsewhere; body prose can,
 * and a wrong line here closes an issue whose work never reached the feature.
 * The cost is that a human's own PR onto the feature branch earns no line —
 * they can write their own `Closes` outside the block, which the sweep leaves
 * alone.
 */
export function memberIssueNumber(pr: MergedMemberPr): number | null {
  return parseIssueNumberFromBranch(pr.headRefName);
}

function listedIssueNumbers(text: string): number[] {
  return [...text.matchAll(/^Closes #(\d+)[ \t\r]*$/gm)].map((match) => Number(match[1]));
}

function renderSection(issueNumbers: readonly number[]): string {
  const lines = issueNumbers.map((n) => `Closes #${n}`).join("\n");
  return [CLOSES_SECTION_START, "", SECTION_NOTE, "", lines, "", CLOSES_SECTION_END].join("\n");
}

/**
 * `body` with every issue in `issueNumbers` listed in the `Closes` block, or
 * `null` when the body already says it and there is nothing to write.
 *
 * Idempotent by construction: the answer is a function of what the body already
 * closes, so however many cycles run over the same merged members, each one gets
 * exactly one line. Phoebe's own lines always land between the markers, and
 * everything outside them is copied through untouched — including a `Closes`
 * line a human wrote there, which counts as said. Integration PR #430 carried
 * three such lines: the sweep cannot attribute a stacked member whose PR merged
 * into a blocker branch rather than the feature branch, so a human recorded them
 * below the block. Should the sweep later attribute one, a line inside the
 * markers would only repeat the body. Phoebe neither adopts the human's line nor
 * moves it.
 */
export function withClosesSection(
  body: string,
  issueNumbers: readonly number[],
): { body: string; added: readonly number[] } | null {
  const start = body.indexOf(CLOSES_SECTION_START);
  const end = body.indexOf(CLOSES_SECTION_END);
  const hasSection = start !== -1 && end > start;
  const listed = hasSection ? listedIssueNumbers(body.slice(start, end)) : [];
  const closed = listedIssueNumbers(body);
  const added = [...new Set(issueNumbers)].filter((n) => !closed.includes(n)).sort((a, b) => a - b);
  if (added.length === 0) {
    return null;
  }
  const section = renderSection([...listed, ...added]);
  if (hasSection) {
    const tail = body.slice(end + CLOSES_SECTION_END.length);
    return { body: body.slice(0, start) + section + tail, added };
  }
  const head = body.trim() ? `${body.trimEnd()}\n\n` : "";
  return { body: `${head}${section}\n`, added };
}

/** A merged member's issue, as the swap picker reads it. */
export type MergedMemberIssue = {
  issueNumber: number;
  /** Every label the issue wears, read fresh in the cycle that will write to it. */
  labels: readonly string[];
};

/**
 * The members whose label swap is still owed: those with a merged member PR
 * that are not landed members already (#449, ticket #486).
 *
 * The whole decision, and pure, so the sweep beside it is a loop over an
 * answer rather than a condition spread across two writes. Idempotent for the
 * same reason {@link withClosesSection} is — the answer is a function of what
 * the member already wears, so the first cycle after a merge picks it and every
 * later cycle picks nothing. One entry per issue however many of its PRs
 * merged, since the labels are the issue's, not the PR's.
 */
export function membersToMark(
  members: readonly MergedMemberIssue[],
  mergedLabel: string,
): MergedMemberIssue[] {
  const picked = new Set<number>();
  const owed: MergedMemberIssue[] = [];
  for (const member of members) {
    if (isLandedMember(member, mergedLabel)) continue;
    if (picked.has(member.issueNumber)) continue;
    picked.add(member.issueNumber);
    owed.push(member);
  }
  return owed;
}
