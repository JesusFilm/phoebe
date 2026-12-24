import {
  isLandedMember,
  selectIssue,
  unresolvedBlockerNumbers,
  type BaseResolution,
  type Issue,
} from "../orchestrator.ts";
import { PHOEBE_BLOCKED_LABEL } from "../blocked.ts";
import { addLabelCreatingIfMissing, processingLabelOf } from "../labels.ts";
import {
  defineWorkKind,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkUnitGitHubTarget,
} from "./definition.ts";
import { readSetting, settingAt } from "../settings-catalogue.ts";
import { intentFromTitle, prTitle } from "../pr-title.ts";

const BASE_SETTING = settingAt("kinds.issues.base");

export type IssueProducerGathered = { issues: readonly Issue[] };

export type IssueProducerUnit = {
  ref: string;
  github: WorkUnitGitHubTarget;
  issue: Issue;
  resolution: BaseResolution;
};

function landedCounts(issues: readonly Issue[], ctx: WorkKindCtx): string[] {
  const perFeature = new Map<number, number>();
  let unplaced = 0;
  for (const issue of issues) {
    if (!isLandedMember(issue, ctx.config.mergedLabel)) continue;
    const feature = ctx.cycle.feature(issue.number);
    if (feature) {
      perFeature.set(feature.issueNumber, (perFeature.get(feature.issueNumber) ?? 0) + 1);
    } else {
      unplaced += 1;
    }
  }
  const phrases = [...perFeature.entries()]
    .sort(([a], [b]) => a - b)
    .map(([featureNumber, count]) => `${count} landed on feature #${featureNumber}`);
  if (unplaced > 0) phrases.push(`${unplaced} landed`);
  return phrases;
}

function idleBlockerReason(issues: readonly Issue[], ctx: WorkKindCtx): string {
  const waiting = unresolvedBlockerNumbers(
    issues,
    ctx.cycle.blockerStates(),
    readSetting(ctx.env, BASE_SETTING)?.value,
    ctx.config.processingLabel,
    (issueNumber) => ctx.cycle.feature(issueNumber),
  );
  if (waiting.length > 0) return `(waiting on blockers ${waiting.map((n) => `#${n}`).join(", ")})`;
  const label = ctx.config.processingLabel;
  const processingCount = issues.filter(
    (i) => label && i.labels.includes(label) && !isLandedMember(i, ctx.config.mergedLabel),
  ).length;
  const counts = processingCount > 0 ? [`${processingCount} in progress`] : [];
  counts.push(...landedCounts(issues, ctx));
  const blockedCount = issues.filter((i) => i.labels.includes(PHOEBE_BLOCKED_LABEL)).length;
  if (blockedCount > 0) counts.push(`${blockedCount} waiting on a human`);
  if (counts.length > 0) return `(${counts.join(", ")})`;
  return "(blocked or waiting on blocker PR)";
}

/** Put the processing label on an issue, or return `false` when another run already holds it. */
export function claimIssue(issueNumber: number, ctx: WorkKindRunCtx): boolean {
  const label = processingLabelOf(ctx.config);
  if (ctx.github.issueLabels(issueNumber).includes(label.name)) return false;
  addLabelCreatingIfMissing(ctx.github, issueNumber, label, ctx.log);
  return true;
}

/**
 * Build an issue-keyed producer kind: fetch the labelled tickets, pick the
 * highest-priority workable one (blockers and quarantine respected), and run
 * one agent over it via the issue workflow. `unitNoun` is how one unit is
 * named in log lines ("issue", "research ticket"); `verb` opens the run's
 * narration ("Working", "Researching").
 */
export function issueProducerKind(opts: {
  name: string;
  promptFile: string;
  noun: string;
  unitNoun: string;
  verb: string;
  oneShotEligible?: boolean;
  unitLabel: string;
  listIssues: (ctx: WorkKindCtx) => Issue[];
  prBodyTrailer?: (issue: Issue) => string | null;
  legacyAgentGitHubToken?: boolean;
}): WorkKindDefinition<IssueProducerGathered, IssueProducerUnit> {
  const { name, promptFile, noun, unitNoun, verb, unitLabel, listIssues } = opts;
  return defineWorkKind<IssueProducerGathered, IssueProducerUnit>({
    name,
    oneShotEligible: opts.oneShotEligible ?? true,
    pausable: true,
    promptFile,
    workspace: "worktree",
    unitKey: "issue",
    unitLabel,
    ...(opts.legacyAgentGitHubToken === true ? { legacyAgentGitHubToken: true } : {}),
    report: {
      noun,
      describe: (unit) =>
        `${unitNoun} #${unit.issue.number} — base ${unit.resolution.worktreeBase}`,
      idle: (gathered, total, ctx) =>
        `${total} ${noun} but none workable this cycle ${idleBlockerReason(gathered.issues, ctx)}.`,
    },
    async fetch(ctx) {
      const issues = listIssues(ctx);
      ctx.cycle.registerIssues(issues);
      return { issues };
    },
    select(gathered, ctx) {
      const pick = selectIssue(
        gathered.issues.filter((issue) => !ctx.paused?.has(`issue:${issue.number}`)),
        ctx.cycle.blockerStates(),
        readSetting(ctx.env, BASE_SETTING)?.value,
        ctx.config.processingLabel,
        (issueNumber) => ctx.cycle.feature(issueNumber),
      );
      return {
        unit: pick
          ? {
              ref: `issue:${pick.issue.number}`,
              github: { objectType: "issue", id: pick.issue.number },
              issue: pick.issue,
              resolution: pick.resolution,
            }
          : null,
        skipped: [],
        total: gathered.issues.length,
      };
    },
    async run(unit, ctx) {
      const { issue, resolution } = unit;
      ctx.log(
        `${verb} #${issue.number} — base ${resolution.worktreeBase}` +
          (resolution.stacked ? ` (stacked on #${resolution.blockerIssueNumber})` : "") +
          (resolution.featureIssueNumber !== undefined
            ? ` (feature #${resolution.featureIssueNumber})`
            : "") +
          ".",
      );
      if (!claimIssue(issue.number, ctx)) {
        ctx.log(
          `Issue #${issue.number} already carries processingLabel — another run owns it; skipping.`,
        );
        return;
      }
      if (resolution.featureIssueNumber !== undefined) {
        ctx.github.createFeatureBranch(resolution.featureIssueNumber);
        const featureTitle =
          resolution.featureIssueTitle ?? `Feature #${resolution.featureIssueNumber}`;
        ctx.github.ensureDraftIntegrationPr(
          resolution.featureIssueNumber,
          prTitle(
            ctx.origin.titleConvention(),
            intentFromTitle(featureTitle, { feature: true }),
            featureTitle,
          ),
        );
      }
      const trailer = opts.prBodyTrailer?.(issue) ?? null;
      await ctx.agent.issueWorkflow({
        issueNumber: issue.number,
        issueTitle: issue.title,
        worktreeBase: resolution.worktreeBase,
        stacked: resolution.stacked,
        ...(trailer !== null ? { prBodyTrailer: trailer } : {}),
        ...(resolution.blockerIssueNumber !== undefined
          ? { blockerIssueNumber: resolution.blockerIssueNumber }
          : {}),
        ...(resolution.blockerPrNumber !== undefined
          ? { blockerPrNumber: resolution.blockerPrNumber }
          : {}),
        ...(resolution.featureIssueNumber !== undefined
          ? { featureIssueNumber: resolution.featureIssueNumber }
          : {}),
      });
    },
  });
}
