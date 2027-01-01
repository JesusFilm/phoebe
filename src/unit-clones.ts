import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { BranchRef, Sha } from "./branded.ts";
import { checkoutGit, type CheckoutGit } from "./checkout-git.ts";
import type { CloneHub } from "./clone-hub.ts";
import type { CloneLeases } from "./clone-lease.ts";
import type { AgentExecution, UnitPlace } from "./execution-backend.ts";
import { stripUrlCredentials } from "./git-auth.ts";
import type { CloneExecution, RunnerConnection } from "./runner/connect.ts";
import { clonePins } from "./runner/protocol.ts";
import { leasePipeline } from "./worktree-lease.ts";

const GIT_ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
const INSPECT_TIMEOUT_MS = 120_000;
const INSPECT_INDEX = ".git/phoebe-inspect-index";
const ENTRIES_PER_COMMAND = 500;
const LATEST_BASE_REF = "refs/phoebe/base";
const MAX_SLUG_LENGTH = 60;

/** What a unit's clone is made from. */
export type CloneRequest = {
  readonly place: UnitPlace;
  /**
   * The name of an earlier clone to use again, so that a saved session finds the
   * unit's files at the paths it knows. A clone that still has the name, or one
   * being made under it, keeps it, and the new one gets a name of its own.
   */
  readonly id?: string;
  /** Who leases the clone, from `unitOwner`. */
  readonly owner: string;
  /** The branch to check out, or null for a detached checkout. */
  readonly branch: BranchRef | null;
  /** The commit to start from, as the hub names it. */
  readonly start: string;
  /** The branch the unit's work is compared against. The clone gets its remote ref. */
  readonly base: BranchRef;
  /** More of the hub's refs to put in the clone, as {@link UnitClone.bring} does. */
  readonly refs?: readonly string[];
};

/** A clone that was not deleted, and what would have been lost. */
export type KeptClone = {
  readonly id: string;
  readonly branch: BranchRef | null;
  readonly why: string;
};

/** One unit's clone on the runner, with the unit open in it. */
export type UnitClone = {
  readonly id: string;
  readonly dir: string;
  readonly execution: AgentExecution;
  /**
   * Put the clone's `refs` where the hub has them, by full name or as
   * `origin/<branch>`. One that the hub does not have is gone from the clone
   * afterwards. Files stay as they are.
   */
  bring(refs: readonly string[]): Promise<void>;
  /** Fetch one of the clone's branches into a private ref in the hub, and answer with its commit. */
  fetchBranch(branch: BranchRef): Promise<Sha>;
  /** Do what {@link fetchBranch} does for the commit the clone is at, on a branch or detached. */
  fetchHead(): Promise<Sha>;
  /**
   * Fetch a checkpoint of all the clone's work into the hub, under the ref it has
   * in the clone. After that {@link finish} deletes the clone whatever it holds.
   * When the checkpoint does not arrive this throws, and `finish` keeps the clone.
   */
  saveCheckpoint(checkpoint: { readonly ref: string; readonly sha: string }): Promise<void>;
  /**
   * Run `setUp`, closing the unit if `signal` aborts before it is done, which
   * ends whatever it is waiting for in the clone.
   */
  closingOnAbort<T>(signal: AbortSignal, setUp: () => Promise<T>): Promise<T>;
  /**
   * End the unit, and delete the clone. One that holds uncommitted files, or
   * commits that are not on GitHub, is reported and kept, and comes back.
   * `discard` deletes it whatever it holds, unless a checkpoint of it was lost.
   */
  finish(opts?: { discard?: boolean }): Promise<KeptClone | null>;
};

/** What became of the clones that nobody held. */
export type ReclaimedClones = {
  readonly removed: readonly string[];
  readonly kept: readonly KeptClone[];
  readonly busy: readonly string[];
};

/** The unit clones of one tenant. */
export type UnitClones = {
  /** Make a clone and open the unit in it. Throws when someone holds a clone of the same branch. */
  open(request: CloneRequest, opts?: { readonly signal?: AbortSignal }): Promise<UnitClone>;
  /**
   * Delete the clones that none of `pipelines` holds. What {@link UnitClone.finish}
   * would keep is reported and kept here too, unless its lease says to discard it.
   * `busy` names the ones that the runner still has a unit in, for a later call.
   */
  reclaim(pipelines: ReadonlySet<string>): Promise<ReclaimedClones>;
};

const NOT_A_UNITS_REF = /^refs\/(remotes|phoebe)\//;
const REMOTE_REFS = "refs/remotes/";
const IDENTITY = ["user.name", "user.email"];

const fullRef = (name: string): string =>
  name.startsWith("refs/") ? name : `${REMOTE_REFS}${name}`;

const privateRef = (id: string): string => `refs/phoebe/clones/${id}`;

function newCloneId({ branch, place }: CloneRequest): string {
  const slug = (branch ?? `${place.unit.kind}-${place.unit.id}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG_LENGTH);
  return `clone-${slug}-${randomBytes(4).toString("hex")}`;
}

const gitIn = (execution: AgentExecution, dir: string): CheckoutGit =>
  checkoutGit({ start: execution.start, dir, env: () => GIT_ENV });

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

const records = (output: string): string[] => output.split("\0").filter((entry) => entry !== "");

type FlaggedEntry = { readonly path: string; readonly cacheInfo: string; readonly sparse: boolean };

function flaggedEntries(listing: string): FlaggedEntry[] {
  return records(listing).flatMap((record) => {
    const tab = record.indexOf("\t");
    const [tag, mode, object] = record.slice(0, tab).split(" ") as [string, string, string];
    const sparse = tag.toUpperCase() === "S";
    if (!sparse && tag === tag.toUpperCase()) return [];
    const path = record.slice(tab + 1);
    return [{ path, cacheInfo: `${mode},${object},${path}`, sparse }];
  });
}

async function changedBehindFlags(execution: AgentExecution, dir: string): Promise<string[]> {
  const git = gitIn(execution, dir);
  const limit = { timeoutMs: INSPECT_TIMEOUT_MS };
  const flagged = flaggedEntries(await git(["ls-files", "-v", "--stage", "-z"], limit));
  if (flagged.length === 0) return [];
  const index = join(dir, INSPECT_INDEX);
  const inScratchIndex = { ...limit, env: { GIT_INDEX_FILE: index } };
  await execution.openFolder({ dir });
  await execution.files.remove(index);
  try {
    for (let from = 0; from < flagged.length; from += ENTRIES_PER_COMMAND) {
      const entries = flagged
        .slice(from, from + ENTRIES_PER_COMMAND)
        .flatMap(({ cacheInfo }) => ["--cacheinfo", cacheInfo]);
      await git(["update-index", "--add", ...entries], inScratchIndex);
    }
    const diff = ["diff", "--name-status", "--no-renames", "--no-ext-diff", "-z"];
    const found = records(await git(diff, inScratchIndex));
    const sparse = new Set(flagged.filter((entry) => entry.sparse).map(({ path }) => path));
    return found.flatMap((status, at) => {
      if (at % 2 !== 0) return [];
      const path = found[at + 1]!;
      return status === "D" && sparse.has(path) ? [] : [path];
    });
  } finally {
    await execution.files.remove(index);
  }
}

/** One line for an operator about a clone that was kept. */
export function describeKeptClone({ id, branch, why }: KeptClone): string {
  return `Kept unit clone ${id}${branch === null ? "" : ` of ${branch}`}: ${why}.`;
}

async function closingOnAbort<T>(
  execution: CloneExecution["execution"],
  signal: AbortSignal | undefined,
  setUp: () => Promise<T>,
): Promise<T> {
  const close = (): void => void execution.close().catch(() => {});
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    return await setUp();
  } finally {
    signal?.removeEventListener("abort", close);
  }
}

/**
 * Unit clones on the runner behind `connection`, made from `hub`. `report` gets
 * a line for each clone that is kept.
 */
export function createUnitClones(opts: {
  readonly connection: RunnerConnection;
  readonly hub: CloneHub;
  readonly leases: CloneLeases;
  readonly repoUrl: string;
  readonly report: (line: string) => void;
}): UnitClones {
  const { connection, hub, leases, report } = opts;
  const repoUrl = stripUrlCredentials(opts.repoUrl);

  const remove = async (id: string): Promise<void> => {
    await connection.removeClone(id);
    hub.dropRef(privateRef(id));
    leases.forget(id);
  };

  const inHub = (names: readonly string[]): Map<string, Sha> => {
    const found = new Map<string, Sha>();
    for (const ref of names.map(fullRef)) {
      try {
        found.set(ref, hub.commitAt(ref));
      } catch {}
    }
    return found;
  };

  const send = async (
    id: string,
    commits: Iterable<Sha>,
    more: Iterable<readonly [string, Sha]> = [],
  ): Promise<void> => {
    const pins = [...new Set(commits)].map((commit) => [`${clonePins(id)}${commit}`, commit]);
    await hub.sendCommits(
      await connection.pushToRepository(),
      new Map([...more, ...(pins as [string, Sha][])]),
    );
  };

  const setRefs = async (git: CheckoutGit, refs: ReadonlyMap<string, Sha>): Promise<void> => {
    for (const [ref, commit] of refs) await git(["update-ref", ref, commit]);
  };

  const checkOut = async (
    { execution, dir, borrowFrom }: CloneExecution,
    from: { branch: BranchRef | null; start: Sha; refs: ReadonlyMap<string, Sha> },
  ): Promise<void> => {
    const git = gitIn(execution, dir);
    await execution.openFolder({ dir });
    await git(["init", "--quiet"]);
    await execution.files.write(join(dir, ".git/objects/info/alternates"), `${borrowFrom}\n`);
    await git(["remote", "add", "origin", repoUrl]);
    for (const key of IDENTITY) {
      const value = hub.configured(key);
      if (value !== null) await git(["config", key, value]);
    }
    await setRefs(git, from.refs);
    const onto = from.branch === null ? ["--detach"] : ["-B", from.branch];
    await git(["checkout", "--quiet", ...onto, from.start]);
  };

  const whatWouldBeLost = async (id: string): Promise<string | null> => {
    const place = { unit: { kind: "clone", id }, workspace: "worktree" } as const;
    const { execution, dir } = await connection.openKeptClone(place, id);
    try {
      const git = gitIn(execution, dir);
      const limit = { timeoutMs: INSPECT_TIMEOUT_MS };
      const status = ["status", "--porcelain", "--untracked-files=normal", "--no-renames", "-z"];
      const shown = records(await git(status, limit)).map((entry) => entry.slice(3));
      const changed = new Set([...shown, ...(await changedBehindFlags(execution, dir))]).size;
      const refs = lines(await git(["for-each-ref", "--format=%(objectname) %(refname)"], limit))
        .map((line) => line.split(" "))
        .filter(([, name]) => !NOT_A_UNITS_REF.test(name!))
        .map(([commit]) => commit!);
      const head = (await git(["rev-parse", "--verify", "HEAD"], limit)).trim();
      const unpublished = hub.countUnpublished([...new Set([head, ...refs])]);
      if (changed === 0 && unpublished === 0) return null;
      const commits =
        unpublished === null ? "commits the hub does not have" : `${unpublished} commit(s)`;
      return `${changed} uncommitted file(s), ${commits} not on GitHub`;
    } catch (error) {
      return `git could not say what it holds (${(error as Error).message})`;
    } finally {
      await execution.close();
    }
  };

  const keep = (kept: KeptClone): KeptClone => {
    leases.release(kept.id);
    report(describeKeptClone(kept));
    return kept;
  };

  const settle = async (
    id: string,
    { branch, built }: { branch: BranchRef | null; built: boolean },
  ): Promise<KeptClone | null> => {
    let why: string | null;
    try {
      why = built ? await whatWouldBeLost(id) : null;
      if (why === null) await remove(id);
    } catch (error) {
      why = `it could not be checked and deleted (${(error as Error).message})`;
      if (!built) leases.discard(id);
    }
    return why === null ? null : keep({ id, branch, why });
  };

  const idFor = (request: CloneRequest, there: readonly { readonly id: string }[]): string => {
    const { id: earlier } = request;
    if (earlier === undefined) return newCloneId(request);
    const taken =
      there.some(({ id }) => id === earlier) ||
      leases.list().some(({ id, reason }) => id === earlier && reason !== null);
    return taken ? newCloneId(request) : earlier;
  };

  return {
    open: async (request, { signal } = {}) => {
      const { place, owner, branch, base } = request;
      const there = request.id === undefined ? [] : await connection.listClones();
      const id = idFor(request, there);
      leases.take({ id, branch, owner });
      let opened: CloneExecution | null = null;
      try {
        const start = hub.commitAt(request.start);
        const baseHead = hub.commitAt(`refs/remotes/origin/${base}`);
        const ownBranch = branch === null ? [] : [`origin/${branch}`];
        const refs = inHub([...ownBranch, ...(request.refs ?? [])]);
        refs.set(`${REMOTE_REFS}origin/${base}`, baseHead);
        await send(id, [start, ...refs.values()], [[LATEST_BASE_REF, baseHead]]);
        const made = await connection.openNewClone(place, id);
        opened = made;
        await closingOnAbort(made.execution, signal, () => checkOut(made, { branch, start, refs }));
        leases.markBuilt(id);
      } catch (error) {
        await opened?.execution.close();
        await settle(id, { branch, built: false });
        throw error;
      }

      const { execution, dir } = opened;
      let checkpoint: "none" | "saved" | "lost" = "none";
      const fetchPrivately = async (from: string): Promise<Sha> =>
        await hub.fetchRef(await connection.fetchFromClone(id), { from, into: privateRef(id) });
      return {
        id,
        dir,
        execution,
        fetchBranch: (wanted) => fetchPrivately(`refs/heads/${wanted}`),
        fetchHead: () => fetchPrivately("HEAD"),
        saveCheckpoint: async ({ ref, sha }) => {
          checkpoint = "lost";
          const stream = await connection.fetchFromClone(id);
          const arrived = await hub.fetchRef(stream, { from: ref, into: ref });
          if (arrived !== sha) {
            hub.dropRef(ref);
            throw new Error(`${ref} moved from ${sha} to ${arrived} before the hub had it.`);
          }
          checkpoint = "saved";
        },
        bring: async (names) => {
          const refs = inHub(names);
          const git = gitIn(execution, dir);
          const gone = names.map(fullRef).filter((ref) => !refs.has(ref));
          for (const ref of gone) await git(["update-ref", "-d", ref]);
          if (refs.size === 0) return;
          await send(id, refs.values());
          await setRefs(git, refs);
        },
        closingOnAbort: (stop, setUp) => closingOnAbort(execution, stop, setUp),
        finish: async ({ discard = false } = {}) => {
          await execution.close();
          if (checkpoint === "lost") {
            return keep({ id, branch, why: "the checkpoint of its work did not reach the hub" });
          }
          return await settle(id, { branch, built: !discard && checkpoint !== "saved" });
        },
      };
    },
    reclaim: async (pipelines) => {
      const clones = await connection.listClones();
      const records = new Map(leases.list().map((lease) => [lease.id, lease]));
      const isHeld = (id: string): boolean => {
        const holder = leasePipeline(records.get(id)?.reason ?? null);
        return holder !== null && pipelines.has(holder);
      };
      const removed: string[] = [];
      const kept: KeptClone[] = [];
      const busy: string[] = [];
      for (const { id, open } of clones) {
        if (isHeld(id)) continue;
        if (open) {
          busy.push(id);
          continue;
        }
        const { branch, built, discard } = records.get(id) ?? { branch: null, built: true };
        const left = await settle(id, { branch, built: built && discard !== true });
        if (left === null) removed.push(id);
        else kept.push(left);
      }
      const there = new Set(clones.map(({ id }) => id));
      for (const id of records.keys()) if (!there.has(id) && !isHeld(id)) leases.forget(id);
      return { removed, kept, busy };
    },
  };
}
