import type { PhoebeConfig } from "../config-schema.ts";
import { parseFeatureIssueNumber } from "../feature-branch.ts";
import {
  conflictFixFailureComment,
  isPrMergeConflicting,
  parseConflictFailWatermark,
  parseLatestMarker,
  partitionConflictFixCandidates,
  pickOldestPr,
  shouldPostConflictFixFailure,
  stackedCatchUpRetractionComment,
  type ConflictFailWatermark,
  type ConflictingPrCandidate,
} from "../orchestrator.ts";
import type { BranchRef, PrNumber, Sha } from "../branded.ts";
import {
  defineWorkKind,
  type AnyWorkKindDefinition,
  type WorkKindCtx,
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

type ConflictsGathered = {
  candidates: readonly ConflictingPrCandidate[];
  issueBodies: ReadonlyMap<number, string>;
  currentMainHead: Sha;
};

type ConflictsUnit = {
  ref: string;
  github: WorkUnitGitHubTarget;
  pr: ConflictingPrCandidate;
  mergedBlockerPrNumbers: readonly PrNumber[];
};

function currentWatermark(ctx: WorkKindCtx, pr: ConflictingPrCandidate): ConflictFailWatermark {
  return {
    ...freshPrHeadWatermark(ctx, pr),
    mainHead: ctx.origin.branchHead(ctx.config.defaultBranch),
  };
}

function isIntegrationBranch(branch: BranchRef): boolean {
  return parseFeatureIssueNumber(branch) !== null;
}

function needsFeatureCatchUp(ctx: WorkKindCtx, branch: BranchRef): boolean {
  if (!ctx.config.featureBranchCatchUp) {
    return false;
  }
  return ctx.origin.commitsBehind(branch, ctx.config.defaultBranch) > 0;
}

export function conflictsKind(config: PhoebeConfig): AnyWorkKindDefinition {
  const noun = "conflicting PR(s)";
  return defineWorkKind<ConflictsGathered, ConflictsUnit>({
    name: "conflicts",
    oneShotEligible: false,
    promptFile: config.promptFiles.conflict,
    workspace: "worktree",
    usesExecutionBackend: true,
    unitKey: "pr",
    report: {
      noun,
      describe: (unit) =>
        isIntegrationBranch(unit.pr.headRefName)
          ? `feature-branch catch-up for PR #${unit.pr.prNumber} (${unit.pr.headRefName})`
          : `conflict fix for PR #${unit.pr.prNumber} (${unit.pr.headRefName})`,
      idle: (_gathered, total) => `${total} ${noun} but none fixable this cycle.`,
    },
    async fetch(ctx) {
      ctx.origin.fetch();
      const currentMainHead = ctx.origin.branchHead(ctx.config.defaultBranch);
      const raw = await collectPrCandidates<ConflictingPrCandidate>(ctx, (info) => {
        const wanted = isIntegrationBranch(info.headRefName)
          ? needsFeatureCatchUp(ctx, info.headRefName)
          : isPrMergeConflicting(info.mergeable, info.mergeStateStatus);
        if (!wanted) return null;
        const issueNumber = issueNumberOf({ headRefName: info.headRefName });
        return {
          prNumber: info.number,
          headRefName: info.headRefName,
          baseRefName: info.baseRefName,
          headSha: info.headRefOid,
          ...(issueNumber !== null ? { issueNumber } : {}),
        };
      });
      const withWatermarks = raw.map((pr) => ({
        ...pr,
        failureWatermark: parseLatestMarker(
          ctx.github.prCommentBodies(pr.prNumber),
          parseConflictFailWatermark,
        ),
      }));
      const { candidates, issueBodies } = collectIssueBodies(withWatermarks, ctx);
      return { candidates, issueBodies, currentMainHead };
    },
    select(gathered, ctx) {
      const stack = stackContextFor(gathered, ctx);
      const { candidates, stacked, watermarked } = partitionConflictFixCandidates(
        gathered.candidates,
        stack,
        { currentMainHead: gathered.currentMainHead },
      );
      const unpaused = candidates.filter(
        (candidate) => !ctx.paused?.has(`pr:${candidate.prNumber}`),
      );
      const paused = candidates.length - unpaused.length;
      const pick = pickOldestPr(unpaused);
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
          ...(stacked > 0 ? [{ reason: "stacked on open blocker", count: stacked }] : []),
          ...(watermarked > 0
            ? [{ reason: "unchanged failure watermark", count: watermarked }]
            : []),
          ...(paused > 0 ? [{ reason: "paused on a question", count: paused }] : []),
        ],
        total: gathered.candidates.length,
      };
    },
    async run(unit, ctx) {
      const pr = unit.pr;
      const merged = unit.mergedBlockerPrNumbers;
      const base = baseBranchOf(pr, ctx);
      const what = isIntegrationBranch(pr.headRefName) ? "Feature-branch catch-up" : "Conflict fix";
      ctx.log(`${what}: PR #${pr.prNumber} (${pr.headRefName}) onto ${base}.`);
      ctx.origin.fetch();
      if (merged.length > 0) {
        ctx.log(
          `Stacked catch-up: merging blocker PR(s) ${merged.map((n) => `#${n}`).join(", ")} ` +
            `before ${base}.`,
        );
      }

      const cleanResult = await ctx.agent.cleanMerge(pr.headRefName, merged, base);
      if (cleanResult === "pushed") {
        ctx.log(`Clean merge for PR #${pr.prNumber} — pushed.`);
        if (merged.length > 0) {
          ctx.github.postPrComment(pr.prNumber, stackedCatchUpRetractionComment(merged));
        }
        return;
      }
      if (cleanResult === "failed") {
        ctx.log(`Could not start merge for PR #${pr.prNumber} — skipping.`);
        ctx.github.postPrComment(
          pr.prNumber,
          conflictFixFailureComment(pr.prNumber, currentWatermark(ctx, pr)),
        );
        return;
      }

      await ctx.agent.prWorkflow({
        pr: { prNumber: pr.prNumber, headRefName: pr.headRefName },
        promptArgs: {
          PR_NUMBER: String(pr.prNumber),
          PR_BRANCH: pr.headRefName,
          BASE_BRANCH: base,
          BLOCKER_PR_NUMBERS: merged.join(","),
        },
        primeBlockerMerges: merged,
        baseBranch: base,
        onResult: async ({ originShaBefore, originShaAfter, localCommitCount, push }) => {
          const prInfo = ctx.github.currentMergeInfo(pr.prNumber);
          if (
            shouldPostConflictFixFailure({
              hostCommitCount: localCommitCount,
              originShaBefore,
              originShaAfter,
              mergeable: prInfo.mergeable,
              mergeStateStatus: prInfo.mergeStateStatus,
            })
          ) {
            ctx.log(
              `Conflict fix for PR #${pr.prNumber} produced no commits — leaving PR unchanged.`,
            );
            ctx.github.postPrComment(
              pr.prNumber,
              conflictFixFailureComment(pr.prNumber, currentWatermark(ctx, pr)),
            );
          } else if (localCommitCount > 0) {
            await push();
            ctx.log(`Conflict resolved for PR #${pr.prNumber} — pushed.`);
          } else {
            ctx.log(`Conflict resolved for PR #${pr.prNumber} — already pushed by agent.`);
          }
        },
      });
    },
  });
}
