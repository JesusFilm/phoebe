import type { PrNumber } from "./branded.ts";

const BLOCKER_REF_ROOT = "refs/phoebe/blockers";

/** The local ref the engine fetches a merged blocker PR's head into before a conflict fix. */
export function blockerRef(prNumber: PrNumber): string {
  return `${BLOCKER_REF_ROOT}/${prNumber}`;
}

/**
 * The single authenticated fetch that lands every ref a stacked conflict fix
 * merges, and the refs to merge in order: each blocker head, then the base.
 * Fetching them all up front leaves the agent, which holds no GitHub
 * credential, a merge order it can rerun with no network access.
 */
export function mergeOrderPlan(
  blockers: readonly PrNumber[],
  baseBranch: string,
): { fetchArgs: string[]; mergeTargets: string[] } {
  return {
    fetchArgs: [
      "fetch",
      "origin",
      ...blockers.map((n) => `+refs/pull/${n}/head:${blockerRef(n)}`),
      `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
    ],
    mergeTargets: [...blockers.map(blockerRef), `origin/${baseBranch}`],
  };
}
