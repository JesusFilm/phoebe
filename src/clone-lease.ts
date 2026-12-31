import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BranchRef } from "./branded.ts";
import {
  formatLeaseReason,
  leaseHolder,
  leasePipeline,
  WorktreeLeasedError,
} from "./worktree-lease.ts";

/** The folder of clone leases inside a tenant's `state/` folder. */
export const CLONE_LEASES_DIR = "clone.leases";

const RECORD = ".json";

/** The engine's record of one unit clone. */
export type CloneLease = {
  /** The clone's name on the runner. */
  readonly id: string;
  /** The branch the clone was made for, or null for a detached one. */
  readonly branch: BranchRef | null;
  /** Who holds it, in the words of a worktree lease, or null once nobody does. */
  readonly reason: string | null;
  /** False until the clone is complete. No unit has worked in one that is not. */
  readonly built: boolean;
  /** Set when nothing in the clone is worth keeping, so that it is deleted without a look inside. */
  readonly discard?: true;
};

/** The lease records of one tenant's unit clones. */
export type CloneLeases = {
  /**
   * Record a clone that is about to be made. Throws a {@link WorktreeLeasedError}
   * when someone holds a clone of the same branch.
   */
  take(opts: { id: string; branch: BranchRef | null; owner: string }): void;
  markBuilt(id: string): void;
  /** Keep the record and say that nobody holds the clone. */
  release(id: string): void;
  /** {@link release} a clone, and say that nothing in it is worth keeping. */
  discard(id: string): void;
  /** Drop the record of a clone that is gone. */
  forget(id: string): void;
  list(): CloneLease[];
  /** Release what a pipeline still holds from before it started, and name those clones. */
  breakOwn(pipeline: string): string[];
};

/** The leases in a tenant's `state/` folder. */
export function createCloneLeases(stateDir: string): CloneLeases {
  const dir = join(stateDir, CLONE_LEASES_DIR);
  const pathOf = (id: string): string => join(dir, `${id}${RECORD}`);

  const read = (id: string): CloneLease | null => {
    try {
      return JSON.parse(readFileSync(pathOf(id), "utf8")) as CloneLease;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const write = (lease: CloneLease): void => {
    mkdirSync(dir, { recursive: true });
    const temporary = `${pathOf(lease.id)}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(lease, null, 2)}\n`);
    renameSync(temporary, pathOf(lease.id));
  };
  const change = (id: string, changes: Partial<CloneLease>): void => {
    const lease = read(id);
    if (lease !== null) write({ ...lease, ...changes });
  };
  const recordNames = (): string[] => {
    try {
      return readdirSync(dir).filter((name) => name.endsWith(RECORD));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const list = (): CloneLease[] =>
    recordNames()
      .map((name) => read(name.slice(0, -RECORD.length)))
      .filter((lease) => lease !== null);

  return {
    take: ({ id, branch, owner }) => {
      const reason = formatLeaseReason({ owner, pid: process.pid });
      write({ id, branch, reason, built: false });
      if (branch === null) return;
      const other = list().find(
        (lease) => lease.id !== id && lease.branch === branch && lease.reason !== null,
      );
      if (other === undefined) return;
      rmSync(pathOf(id), { force: true });
      throw new WorktreeLeasedError(other.id, leaseHolder(other.reason), "unit clone");
    },
    markBuilt: (id) => change(id, { built: true }),
    release: (id) => change(id, { reason: null }),
    discard: (id) => change(id, { reason: null, discard: true }),
    forget: (id) => rmSync(pathOf(id), { force: true }),
    list,
    breakOwn: (pipeline) => {
      const own = list().filter(({ reason }) => leasePipeline(reason) === pipeline);
      for (const { id } of own) change(id, { reason: null });
      return own.map(({ id }) => id);
    },
  };
}
