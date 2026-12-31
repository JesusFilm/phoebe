import { git as engineGit } from "../skill-updates/upstream.ts";
import type { UnitGit } from "./unit-git.ts";

/** The value of the trailer every commit this kind makes carries. */
export const KIND_TRAILER = "Phoebe-Kind: doc-updates";

/** A commit the kind has read up to. `null` is before the first commit. */
export type Position = string | null;

/** A path one merge changed. */
export type MergeChange = { status: string; path: string };

/** One merge into the default branch: a merge commit, a squash, or a direct push. */
export type Merge = { sha: string; pr: number | null; title: string; changes: MergeChange[] };

/** What one run reads. */
export type Reading = {
  /** Oldest first. */
  merges: Merge[];
  /** The last commit this run reads up to. */
  until: string;
  /** Merges that wait for the next run. */
  left: number;
  /** The files a merge is read for, or `null` when it is read for every covered file. */
  onlyFor(sha: string): readonly string[] | null;
};

type FirstParentCommit = { sha: string; title: string; message: string };

/** Whether `position` is `commit` or in its history. */
export async function isIn(git: UnitGit, position: Position, commit: string): Promise<boolean> {
  if (position === null || position === commit) return true;
  return (await git.ask(["merge-base", "--is-ancestor", position, commit])) !== null;
}

/** The later of two positions on the default branch. */
export async function later(git: UnitGit, a: Position, b: string): Promise<string> {
  return a !== null && (await isIn(git, b, a)) ? a : b;
}

/**
 * Where the commits newer than `cutoffMs` begin on the default branch. A push can
 * put any number of commits with old dates above newer ones, so the whole history
 * is searched.
 */
export async function positionBefore(
  git: UnitGit,
  head: string,
  cutoffMs: number,
): Promise<Position> {
  const log = (await git.run(["log", "--first-parent", "--format=%H %ct", head]))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(" "));
  const oldestRecent = log.findLastIndex(([, seconds]) => Number(seconds) * 1000 >= cutoffMs);
  return log[oldestRecent + 1]?.[0] ?? null;
}

/**
 * `at`, a commit in `head`'s history, as a position on the first-parent chain of
 * `head`. A commit off that chain becomes the newest one on it that `at`
 * contains, so nothing `at` had not read is passed over.
 */
export async function onFirstParent(git: UnitGit, head: string, at: Position): Promise<Position> {
  if (at === null) return null;
  const unread = (await git.run(["rev-list", "--first-parent", head, `^${at}`]))
    .split("\n")
    .filter((sha) => sha !== "");
  const oldest = unread.at(-1);
  if (oldest === undefined) return at;
  const [, parent] = (await git.run(["rev-list", "--parents", "--max-count=1", oldest]))
    .trim()
    .split(" ");
  return parent ?? null;
}

async function commitsAfter(
  git: UnitGit,
  from: Position,
  head: string,
): Promise<FirstParentCommit[]> {
  const range = from === null ? head : `${from}..${head}`;
  const format = "--format=%H%x1f%s%x1f%B";
  return (await git.run(["log", "--first-parent", "--reverse", "-z", format, range]))
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const [sha, title, message] = entry.split("\x1f");
      return { sha: sha!, title: title!, message: message! };
    });
}

async function changesOf(git: UnitGit, sha: string): Promise<MergeChange[]> {
  const names = ["--name-status", "--no-renames", "-z"];
  const fields = (await git.run(["show", "--format=", "--diff-merges=first-parent", ...names, sha]))
    .trimStart()
    .split("\0")
    .filter((field) => field !== "");
  const changes: MergeChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ status: fields[i]!, path: fields[i + 1]! });
  }
  return changes;
}

function prNumber(title: string): number | null {
  const match = /^Merge pull request #(\d+) /.exec(title) ?? /\(#(\d+)\)$/.exec(title);
  return match === null ? null : Number(match[1]);
}

/**
 * Work out what a run reads: the oldest `max` merges after `position`, plus the
 * ones each file in `behind` still has to be checked against. `ownMerges`
 * and commits with the kind's trailer are left out.
 */
export async function planReading(opts: {
  git: UnitGit;
  head: string;
  position: Position;
  behind: ReadonlyMap<string, Position>;
  max: number;
  ownMerges: ReadonlySet<string>;
}): Promise<Reading> {
  const { git, head, position, behind } = opts;
  let from = position;
  for (const at of behind.values()) {
    if (from !== null && (await isIn(git, at, from))) from = at;
  }
  const commits = await commitsAfter(git, from, head);
  const indexes = new Map(commits.map(({ sha }, i) => [sha, i]));
  const indexOf = (at: Position): number => (at === null ? -1 : (indexes.get(at) ?? -1));
  const waiting = commits.filter(
    ({ sha, message }) =>
      !opts.ownMerges.has(sha) && !message.split("\n").some((line) => line.trim() === KIND_TRAILER),
  );
  const taken = waiting.slice(0, opts.max);
  const left = waiting.length - taken.length;
  const merges: Merge[] = [];
  for (const { sha, title } of taken) {
    merges.push({ sha, title, pr: prNumber(title), changes: await changesOf(git, sha) });
  }
  return {
    merges,
    until: left === 0 ? head : taken.at(-1)!.sha,
    left,
    onlyFor: (sha) => {
      if (indexOf(sha) > indexOf(position)) return null;
      return [...behind].filter(([, at]) => indexOf(at) < indexOf(sha)).map(([file]) => file);
    },
  };
}

/** Whether `commit` has a file or folder at `path`. */
export async function hasPath(git: UnitGit, commit: string, path: string): Promise<boolean> {
  return (await git.ask(["cat-file", "-e", `${commit}:${path}`])) !== null;
}

/** Whether git can merge `theirs` into `ours` with no conflict, asked of the engine's own clone. */
export function mergesCleanly(repoDir: string, ours: string, theirs: string): boolean {
  try {
    engineGit(["merge-tree", "--write-tree", "--name-only", ours, theirs], repoDir);
    return true;
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return false;
    throw error;
  }
}
