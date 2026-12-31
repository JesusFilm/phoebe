import { resolve } from "node:path";
import {
  checkoutGit,
  checkoutShell,
  type CheckoutGit,
  type CheckoutPlace,
} from "./checkout-git.ts";

const SNAPSHOT_INDEX = "phoebe-snapshot-index";
const REMOVE = 'rm -f "$@"';
const COPY_IF_THERE = 'if [ -e "$1" ]; then cp "$1" "$2"; fi';

/**
 * A worktree as it stood: the branch it was on, the commit, and a tree holding
 * every file git would track, uncommitted and untracked ones included.
 */
export type WorktreeSnapshot = {
  readonly branch: string | null;
  readonly head: string;
  readonly tree: string;
};

function runner(git: CheckoutGit) {
  return async (args: string[], env?: Readonly<Record<string, string>>): Promise<string> =>
    (await git(args, env !== undefined ? { env } : {})).trim();
}

async function currentBranch(run: ReturnType<typeof runner>): Promise<string | null> {
  const name = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
  return name === "HEAD" ? null : name;
}

async function gitPath(run: ReturnType<typeof runner>, dir: string, name: string): Promise<string> {
  return resolve(dir, await run(["rev-parse", "--git-path", name]));
}

async function treeOf(run: ReturnType<typeof runner>, place: CheckoutPlace): Promise<string> {
  const shell = checkoutShell(place);
  const index = await gitPath(run, place.dir, SNAPSHOT_INDEX);
  const removeIndex = (): Promise<string> => shell(REMOVE, [index, `${index}.lock`]);
  await removeIndex();
  try {
    await shell(COPY_IF_THERE, [await gitPath(run, place.dir, "index"), index]);
    const env = { GIT_INDEX_FILE: index };
    await run(["add", "-A"], env);
    return await run(["write-tree"], env);
  } finally {
    await removeIndex();
  }
}

/** Record how a worktree stands, without touching its index or its files. */
export async function snapshotWorktree(place: CheckoutPlace): Promise<WorktreeSnapshot> {
  const run = runner(checkoutGit(place));
  return {
    branch: await currentBranch(run),
    head: await run(["rev-parse", "HEAD"]),
    tree: await treeOf(run, place),
  };
}

async function matches(place: CheckoutPlace, snapshot: WorktreeSnapshot): Promise<boolean> {
  try {
    const now = await snapshotWorktree(place);
    return (
      now.branch === snapshot.branch && now.head === snapshot.head && now.tree === snapshot.tree
    );
  } catch {
    return false;
  }
}

/**
 * Put a worktree and its branch back to `snapshot`. Uncommitted files come back
 * uncommitted, and files git ignores are left alone. Answers `unchanged` when
 * there was nothing to do, and `partial` when the branch is back but git could
 * not put every file back, such as one in a directory it may not write. Call it
 * only once the run that had the worktree is over: a lock that run left on the
 * index is removed. Throws when the branch itself cannot be put back.
 */
export async function restoreWorktree(
  place: CheckoutPlace,
  snapshot: WorktreeSnapshot,
): Promise<"unchanged" | "restored" | "partial"> {
  const run = runner(checkoutGit(place));
  const tryRun = async (args: string[]): Promise<void> => {
    try {
      await run(args);
    } catch {}
  };
  await checkoutShell(place)(REMOVE, [await gitPath(run, place.dir, "index.lock")]);
  if (await matches(place, snapshot)) return "unchanged";
  await tryRun(["rebase", "--quit"]);
  if (snapshot.branch !== null) {
    await run(["symbolic-ref", "HEAD", `refs/heads/${snapshot.branch}`]);
    await run(["update-ref", "HEAD", snapshot.head]);
  } else {
    await run(["update-ref", "--no-deref", "HEAD", snapshot.head]);
  }
  await tryRun(["reset", "--hard", "--quiet", snapshot.head]);
  await tryRun(["clean", "-ffdq"]);
  await tryRun(["read-tree", "--reset", "-u", snapshot.tree]);
  await tryRun(["submodule", "--quiet", "update", "--force", "--recursive"]);
  await tryRun(["reset", "--mixed", "--quiet", snapshot.head]);
  return (await matches(place, snapshot)) ? "restored" : "partial";
}
