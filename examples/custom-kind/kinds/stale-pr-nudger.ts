import type { PhoebeConfig, WorkKindDefinition } from "phoebe-agent";

/** The marker the nudge comment carries; its presence is the watermark. */
export const NUDGE_MARKER = "<!-- stale-pr-nudge -->";

const DAY_MS = 24 * 60 * 60 * 1000;

type StalePr = {
  ref: string;
  github: { objectType: "pr"; id: number };
  prNumber: number;
  branch: string;
  lastActivityAt: string | null;
};

type Gathered = {
  stale: StalePr[];
  alreadyNudged: number;
};

export default function stalePrNudger(config: PhoebeConfig): WorkKindDefinition<Gathered, StalePr> {
  return {
    name: "stale-pr-nudger",
    oneShotEligible: false,
    promptFile: "prompts/stale-pr-nudge-prompt.md",
    workspace: "scratch",
    report: {
      noun: "stale PR(s)",
      describe: (unit) => `stale-PR nudge for PR #${unit.prNumber} (${unit.branch})`,
    },
    async fetch(ctx) {
      const options = (ctx.options ?? {}) as { staleDays?: number };
      const staleDays = options.staleDays ?? 7;
      const cutoff = ctx.clock.now().getTime() - staleDays * DAY_MS;

      const stale: StalePr[] = [];
      let alreadyNudged = 0;
      for (const pr of ctx.github.openPrs()) {
        try {
          let newest: string | null = null;
          for (const thread of ctx.github.reviewThreads(pr.number)) {
            for (const comment of thread.comments) {
              if (newest === null || comment.createdAt > newest) newest = comment.createdAt;
            }
          }
          if (newest !== null && Date.parse(newest) >= cutoff) continue;
          if (ctx.github.prCommentBodies(pr.number).some((body) => body.includes(NUDGE_MARKER))) {
            alreadyNudged++;
            continue;
          }
          stale.push({
            ref: `pr:${pr.number}`,
            github: { objectType: "pr", id: Number(pr.number) },
            prNumber: Number(pr.number),
            branch: pr.headRefName,
            lastActivityAt: newest,
          });
        } catch (error) {
          console.warn(
            `[phoebe] Skipping PR #${pr.number} for stale-pr-nudger this cycle — ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return { stale, alreadyNudged };
    },
    select(gathered) {
      const unit = [...gathered.stale].sort((a, b) => a.prNumber - b.prNumber)[0] ?? null;
      return {
        unit,
        skipped:
          gathered.alreadyNudged > 0
            ? [{ reason: "already nudged", count: gathered.alreadyNudged }]
            : [],
        total: gathered.stale.length + gathered.alreadyNudged,
      };
    },
    async run(unit, ctx) {
      ctx.log(`Nudging PR #${unit.prNumber} (${unit.branch}).`);
      await ctx.agent.run({
        promptArgs: {
          PR_NUMBER: String(unit.prNumber),
          PR_BRANCH: unit.branch,
          DEFAULT_BRANCH: config.defaultBranch,
          REPO_SLUG: config.repoSlug,
          LAST_ACTIVITY_AT: unit.lastActivityAt ?? "unknown",
          NUDGE_MARKER,
        },
      });
    },
  };
}
