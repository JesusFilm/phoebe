import type { PhoebeConfig } from "../config-schema.ts";
import {
  checksFixFailureComment,
  formatFailingChecksForPrompt,
  isPrMergeConflicting,
  listFailingChecks,
  parseChecksFailWatermark,
  parseLatestMarker,
  pickOldestPr,
  selectChecksCandidates,
  shouldPostChecksFixFailure,
  stackedCatchUpRetractionComment,
  statusCheckRollupState,
  workflowRunsToCheckItems,
  type ChecksCandidate,
} from "../orchestrator.ts";
import type { PrNumber } from "../branded.ts";
import {
  defineWorkKind,
  type AnyWorkKindDefinition,
  type WorkUnitGitHubTarget,
} from "./definition.ts";
import {
  baseBranchOf,
  collectIssueBodies,
  collectPrCandidates,
  freshPrHeadWatermark,
  issueNumberOf,
  mergedBlockersFor,
  stackContextFor,
} from "./pr-stack.ts";

const CHECKS_PENDING_RETRY_MS = 5_000;
const CHECKS_PENDING_RETRY_COUNT = 3;

type ChecksGathered = {
  candidates: readonly ChecksCandidate[];
  issueBodies: ReadonlyMap<number, string>;
};

type ChecksUnit = {
  ref: string;
  github: WorkUnitGitHubTarget;
  pr: ChecksCandidate;
  mergedBlockerPrNumbers: readonly PrNumber[];
};

export function checksKind(config: PhoebeConfig): AnyWorkKindDefinition {
  const noun = "failing-CI PR(s)";
  return defineWorkKind<ChecksGathered, ChecksUnit>({
    name: "checks",
    oneShotEligible: false,
    promptFile: config.promptFiles.checks,
    workspace: "worktree",
    usesExecutionBackend: true,
    unitKey: "pr",
    report: {
      noun,
      describe: (unit) => `checks fix for PR #${unit.pr.prNumber} (${unit.pr.headRefName})`,
      idle: (_gathered, total) => `${total} ${noun} but none fixable this cycle.`,
    },
    async fetch(ctx) {
      const raw = await collectPrCandidates<ChecksCandidate>(ctx, async (info) => {
        if (isPrMergeConflicting(info.mergeable, info.mergeStateStatus)) return null;
        for (let attempt = 0; attempt < CHECKS_PENDING_RETRY_COUNT; attempt++) {
          const checkItems = workflowRunsToCheckItems(ctx.github.commitCheckItems(info.headRefOid));
          const rollup = statusCheckRollupState(checkItems);
          if (rollup === "FAILURE") {
            const issueNumber = issueNumberOf({ headRefName: info.headRefName });
            return {
              prNumber: info.number,
              headRefName: info.headRefName,
              baseRefName: info.baseRefName,
              headSha: info.headRefOid,
              mergeable: info.mergeable,
              mergeStateStatus: info.mergeStateStatus,
              failingChecks: listFailingChecks(checkItems),
              ...(issueNumber !== null ? { issueNumber } : {}),
            };
          }
          if (rollup !== "PENDING") break;
          if (attempt < CHECKS_PENDING_RETRY_COUNT - 1) {
            await ctx.clock.sleep(CHECKS_PENDING_RETRY_MS);
          }
        }
        return null;
      });
      const withWatermarks = raw.map((pr) => ({
        ...pr,
        failureWatermark: parseLatestMarker(
          ctx.github.prCommentBodies(pr.prNumber),
          parseChecksFailWatermark,
        ),
      }));
      const { candidates, issueBodies } = collectIssueBodies(withWatermarks, ctx);
      return { candidates, issueBodies };
    },
    select(gathered, ctx) {
      const stack = stackContextFor(gathered, ctx);
      const eligible = selectChecksCandidates(gathered.candidates, stack);
      const candidates = eligible.filter(
        (candidate) => !ctx.paused?.has(`pr:${candidate.prNumber}`),
      );
      const pick = pickOldestPr(candidates);
      const turnedAway = gathered.candidates.length - eligible.length;
      const paused = eligible.length - candidates.length;
      return {
        unit: pick
          ? {
              ref: `pr:${pick.prNumber}`,
              github: { objectType: "pr", id: Number(pick.prNumber) },
              pr: pick,
              mergedBlockerPrNumbers: mergedBlockersFor(
                pick,
                gathered.issueBodies,
                stack.blockerStates,
              ),
            }
          : null,
        skipped: [
          ...(turnedAway > 0
            ? [{ reason: "conflicting, stacked, or watermarked", count: turnedAway }]
            : []),
          ...(paused > 0 ? [{ reason: "paused on a question", count: paused }] : []),
        ],
        total: gathered.candidates.length,
      };
    },
    async run(unit, ctx) {
      const pr = unit.pr;
      ctx.log(
        `Checks fix: PR #${pr.prNumber} (${pr.headRefName}) — ` +
          `${pr.failingChecks.map((c) => c.name).join(", ")}.`,
      );
      ctx.origin.fetch();
      const base = baseBranchOf(pr, ctx);

      if (pr.mergeStateStatus === "BEHIND") {
        const merged = unit.mergedBlockerPrNumbers;
        if (merged.length > 0) {
          ctx.log(
            `Behind ${base} — catch-up merging blocker PR(s) ${merged.map((n) => `#${n}`).join(", ")} ` +
              `before ${base}.`,
          );
        } else {
          ctx.log(`Behind ${base} — catch-up merge for PR #${pr.prNumber}.`);
        }

        const cleanResult = await ctx.agent.cleanMerge(pr.headRefName, merged, base);
        if (cleanResult === "pushed") {
          ctx.log(`Catch-up merge for PR #${pr.prNumber} — pushed; waiting for CI on next cycle.`);
          if (merged.length > 0) {
            ctx.github.postPrComment(pr.prNumber, stackedCatchUpRetractionComment(merged));
          }
          return;
        }
        if (cleanResult === "conflicted") {
          ctx.log(
            `Catch-up merge conflicted for PR #${pr.prNumber} — deferring to the conflicts kind.`,
          );
          return;
        }
        if (cleanResult === "failed") {
          ctx.log(`Could not start the catch-up merge for PR #${pr.prNumber} — skipping.`);
          return;
        }
      }

      await ctx.agent.prWorkflow({
        pr: { prNumber: pr.prNumber, headRefName: pr.headRefName },
        promptArgs: {
          PR_NUMBER: String(pr.prNumber),
          PR_BRANCH: pr.headRefName,
          BASE_BRANCH: base,
          FAILING_CHECKS: formatFailingChecksForPrompt(pr.failingChecks),
        },
        baseBranch: base,
        onResult: async ({ originShaBefore, originShaAfter, localCommitCount, push }) => {
          if (
            shouldPostChecksFixFailure({
              hostCommitCount: localCommitCount,
              originShaBefore,
              originShaAfter,
            })
          ) {
            ctx.log(
              `Checks fix for PR #${pr.prNumber} produced no commits — leaving PR unchanged.`,
            );
            ctx.github.postPrComment(
              pr.prNumber,
              checksFixFailureComment(pr.prNumber, freshPrHeadWatermark(ctx, pr)),
            );
          } else if (localCommitCount > 0) {
            await push();
            ctx.log(`Checks fixed for PR #${pr.prNumber} — pushed.`);
          } else {
            ctx.log(`Checks fixed for PR #${pr.prNumber} — already pushed by agent.`);
          }
        },
      });
    },
  });
}
