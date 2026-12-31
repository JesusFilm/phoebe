import type { BranchRef, Sha } from "./branded.ts";
import type { AgentExecution, UnitPlace } from "./execution-backend.ts";
import type { UnitClone, UnitClones } from "./unit-clones.ts";

/** A checkout the engine made for a unit's work: a worktree of the hub, or a clone on the runner. */
export type UnitCheckout = {
  readonly dir: string;
  /** Where commands for the checkout start and its files are. */
  readonly execution: AgentExecution;
  /** The clone it is. A worktree has none. */
  readonly clone?: UnitClone;
  /** Put refs that the hub has just fetched into the checkout. A worktree has them already. */
  bring(refs: readonly string[]): Promise<void>;
  /** Push the checkout's `branch` to GitHub, from the engine. */
  push(branch: BranchRef, opts?: { withLease?: boolean }): Promise<void>;
  /**
   * End the unit's use of the checkout and remove it. A clone that holds work
   * GitHub does not have is kept, unless `discard` says that nothing in it is
   * worth keeping.
   */
  release(opts?: { discard?: boolean }): Promise<void>;
};

/** What a checkout is made from. */
export type CheckoutRequest = {
  readonly branch: BranchRef;
  /** The hub's ref to start the branch from. Omitted ⇒ where origin has the branch. */
  readonly start?: string;
  /** Refs that the unit's work reads besides the branch's own and the default branch's. */
  readonly refs: readonly string[];
};

/**
 * Make a checkout from a clone on the runner. `publish` pushes a commit that is
 * in the hub. `id` names an earlier clone to make again, as a {@link UnitClones}
 * request does.
 */
export async function openCloneCheckout(
  request: CheckoutRequest,
  opts: {
    readonly clones: UnitClones;
    readonly place: UnitPlace;
    readonly owner: string;
    readonly base: BranchRef;
    readonly publish: (push: { commit: Sha; branch: BranchRef; withLease: boolean }) => void;
    readonly id?: string;
  },
): Promise<UnitCheckout> {
  const { branch, start = `origin/${branch}`, refs } = request;
  const { clones, place, owner, base, publish, id } = opts;
  const clone = await clones.open({
    place,
    owner,
    branch,
    start,
    base,
    refs,
    ...(id !== undefined ? { id } : {}),
  });
  return {
    dir: clone.dir,
    execution: clone.execution,
    clone,
    bring: (more) => clone.bring(more),
    push: async (pushed, { withLease = false } = {}) => {
      publish({ commit: await clone.fetchBranch(pushed), branch: pushed, withLease });
    },
    release: async (how) => void (await clone.finish(how)),
  };
}
