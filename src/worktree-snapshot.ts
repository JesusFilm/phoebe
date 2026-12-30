import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CheckoutGit } from "./checkout-git.ts";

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

async function treeOf(run: ReturnType<typeof runner>, worktreeDir: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-index-"));
  try {
    const index = join(dir, "index");
    const current = resolve(worktreeDir, await run(["rev-parse", "--git-path", "index"]));
    if (existsSync(current)) copyFileSync(current, index);
    const env = { GIT_INDEX_FILE: index };
    await run(["add", "-A"], env);
    return await run(["write-tree"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Record how the worktree `git` runs in stands, without touching its index or its files. */
export async function snapshotWorktree(
  git: CheckoutGit,
  worktreeDir: string,
): Promise<WorktreeSnapshot> {
  const run = runner(git);
  return {
    branch: await currentBranch(run),
    head: await run(["rev-parse", "HEAD"]),
    tree: await treeOf(run, worktreeDir),
  };
}

async function matches(
  git: CheckoutGit,
  worktreeDir: string,
  snapshot: WorktreeSnapshot,
): Promise<boolean> {
  try {
    const now = await snapshotWorktree(git, worktreeDir);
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
  git: CheckoutGit,
  worktreeDir: string,
  snapshot: WorktreeSnapshot,
): Promise<"unchanged" | "restored" | "partial"> {
  const run = runner(git);
  const tryRun = async (args: string[]): Promise<void> => {
    try {
      await run(args);
    } catch {}
  };
  rmSync(resolve(worktreeDir, await run(["rev-parse", "--git-path", "index.lock"])), {
    force: true,
  });
  if (await matches(git, worktreeDir, snapshot)) return "unchanged";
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
  return (await matches(git, worktreeDir, snapshot)) ? "restored" : "partial";
}
