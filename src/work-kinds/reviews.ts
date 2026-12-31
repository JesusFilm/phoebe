import type { PhoebeConfig } from "../config-schema.ts";
import { parseFeatureIssueNumber } from "../feature-branch.ts";
import {
  buildReviewsHandledComment,
  isPrMergeConflicting,
  isReviewFailureComment,
  isReviewSummaryComment,
  newestReviewThreadCommentCreatedAt,
  parseLatestMarker,
  parseReviewsHandledWatermark,
  pickOldestPr,
  selectReviewsCandidates,
  type ReviewsCandidate,
} from "../orchestrator.ts";
import {
  defineWorkKind,
  type AnyWorkKindDefinition,
  type WorkKindRunCtx,
  type WorkUnitGitHubTarget,
} from "./definition.ts";
import {
  collectIssueBodies,
  collectPrCandidates,
  issueNumberOf,
  stackContextFor,
} from "./pr-stack.ts";

type ReviewsGathered = {
  candidates: readonly ReviewsCandidate[];
  issueBodies: ReadonlyMap<number, string>;
  phoebeLogin: string;
};

type ReviewsUnit = {
  ref: string;
  github: WorkUnitGitHubTarget;
  pr: ReviewsCandidate;
  phoebeLogin: string;
};

function newReviewSummaryOutcome(
  ctx: WorkKindRunCtx,
  unit: ReviewsUnit,
  since: string,
): { summary: boolean; failure: boolean } {
  const bodies = ctx.github
    .reviewSummaryComments(unit.pr.prNumber)
    .filter((comment) => comment.authorLogin === unit.phoebeLogin && comment.createdAt > since)
    .map((comment) => comment.body);
  return {
    summary: bodies.some(isReviewSummaryComment),
    failure: bodies.some(isReviewFailureComment),
  };
}

export function reviewsKind(config: PhoebeConfig): AnyWorkKindDefinition {
  const noun = "review-feedback PR(s)";
  return defineWorkKind<ReviewsGathered, ReviewsUnit>({
    name: "reviews",
    oneShotEligible: false,
    pausable: true,
    promptFile: config.promptFiles.reviews,
    workspace: "worktree",
    usesExecutionBackend: true,
    unitKey: "pr",
    report: {
      noun,
      describe: (unit) => `review feedback for PR #${unit.pr.prNumber} (${unit.pr.headRefName})`,
      idle: (_gathered, total) => `${total} ${noun} but none fixable this cycle.`,
    },
    async fetch(ctx) {
      const phoebeLogin = ctx.github.resolveLogin(ctx.env["PHOEBE_GH_LOGIN"]);
      const candidates = await collectPrCandidates<ReviewsCandidate>(ctx, (info, pr) => {
        if (parseFeatureIssueNumber(info.headRefName) !== null) return null;
        if (isPrMergeConflicting(info.mergeable, info.mergeStateStatus)) return null;
        const issueNumber = issueNumberOf({ headRefName: info.headRefName });
        return {
          prNumber: info.number,
          headRefName: info.headRefName,
          authorLogin: pr.authorLogin,
          mergeable: info.mergeable,
          mergeStateStatus: info.mergeStateStatus,
          threads: ctx.github.reviewThreads(pr.number),
          handledWatermark: parseLatestMarker(
            ctx.github.prCommentBodies(pr.number),
            parseReviewsHandledWatermark,
          ),
          ...(issueNumber !== null ? { issueNumber } : {}),
        };
      });
      const collected = collectIssueBodies(candidates, ctx);
      return { candidates: collected.candidates, issueBodies: collected.issueBodies, phoebeLogin };
    },
    select(gathered, ctx) {
      if (!gathered.phoebeLogin) {
        return { unit: null, skipped: [], total: 0 };
      }
      const stack = stackContextFor(gathered, ctx);
      const candidates = selectReviewsCandidates(
        gathered.candidates,
        stack,
        gathered.phoebeLogin,
      ).filter((candidate) => !ctx.paused?.has(`pr:${candidate.prNumber}`));
      const pick = pickOldestPr(candidates);
      const turnedAway = gathered.candidates.length - candidates.length;
      return {
        unit: pick
          ? {
              ref: `pr:${pick.prNumber}`,
              github: { objectType: "pr", id: Number(pick.prNumber) },
              pr: pick,
              phoebeLogin: gathered.phoebeLogin,
            }
          : null,
        skipped:
          turnedAway > 0
            ? [{ reason: "stacked, watermarked, or no new activity", count: turnedAway }]
            : [],
        total: gathered.candidates.length,
      };
    },
    async run(unit, ctx) {
      const pr = unit.pr;
      ctx.log(`Reviews fix: PR #${pr.prNumber} (${pr.headRefName}).`);
      ctx.origin.fetch();
      const runStartedAt = ctx.clock.now().toISOString();
      await ctx.agent.prWorkflow({
        pr: { prNumber: pr.prNumber, headRefName: pr.headRefName },
        promptArgs: {
          PR_NUMBER: String(pr.prNumber),
          PR_BRANCH: pr.headRefName,
        },
        onResult: async ({
          originShaBefore,
          originShaAfter,
          localCommitCount,
          push,
          unitTools,
        }) => {
          if (localCommitCount > 0) {
            await push();
            ctx.log(`Review feedback handled for PR #${pr.prNumber} — pushed.`);
          } else if (originShaAfter !== originShaBefore) {
            ctx.log(`Review feedback handled for PR #${pr.prNumber} — already pushed by agent.`);
          }

          const reported =
            unitTools.review === null
              ? newReviewSummaryOutcome(ctx, unit, runStartedAt)
              : { summary: unitTools.review.handled, failure: !unitTools.review.handled };
          const pushed = localCommitCount > 0 || originShaAfter !== originShaBefore;
          const latestActivityAt = newestReviewThreadCommentCreatedAt(pr.threads);

          let failed: boolean;
          if (reported.failure) {
            ctx.log(`Review handling for PR #${pr.prNumber} reported it could not finish.`);
            failed = true;
          } else if (reported.summary) {
            ctx.log(`Review summary posted for PR #${pr.prNumber}.`);
            failed = false;
          } else {
            if (!pushed) {
              ctx.log(`Review handling for PR #${pr.prNumber} produced no summary or push.`);
            }
            failed = !pushed;
          }

          ctx.github.postPrComment(
            pr.prNumber,
            buildReviewsHandledComment({ latestActivityAt, failed }),
          );
        },
      });
    },
  });
}
