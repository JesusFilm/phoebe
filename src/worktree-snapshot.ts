import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { GitRunner } from "./git-model.ts";

/**
 * A worktree as it stood: the branch it was on, the commit, and a tree holding
 * every file git would track, uncommitted and untracked ones included.
 */
export type WorktreeSnapshot = {
  readonly branch: string | null;
  readonly head: string;
  readonly tree: string;
};

function runner(git: GitRunner, worktreeDir: string) {
  return (args: string[], env?: Readonly<Record<string, string>>): string =>
    git(["-C", worktreeDir, ...args], {
      stdio: "pipe",
      ...(env !== undefined ? { env } : {}),
    }).trim();
}

function currentBranch(run: ReturnType<typeof runner>): string | null {
  const name = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  return name === "HEAD" ? null : name;
}

function treeOf(run: ReturnType<typeof runner>, worktreeDir: string): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-index-"));
  try {
    const index = join(dir, "index");
    const current = resolve(worktreeDir, run(["rev-parse", "--git-path", "index"]));
    if (existsSync(current)) copyFileSync(current, index);
    const env = { GIT_INDEX_FILE: index };
    run(["add", "-A"], env);
    return run(["write-tree"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Record how a worktree stands, without touching its index or its files. */
export function snapshotWorktree(git: GitRunner, worktreeDir: string): WorktreeSnapshot {
  const run = runner(git, worktreeDir);
  return {
    branch: currentBranch(run),
    head: run(["rev-parse", "HEAD"]),
    tree: treeOf(run, worktreeDir),
  };
}

function matches(git: GitRunner, worktreeDir: string, snapshot: WorktreeSnapshot): boolean {
  try {
    const now = snapshotWorktree(git, worktreeDir);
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
export function restoreWorktree(
  git: GitRunner,
  worktreeDir: string,
  snapshot: WorktreeSnapshot,
): "unchanged" | "restored" | "partial" {
  const run = runner(git, worktreeDir);
  const tryRun = (args: string[]): void => {
    try {
      run(args);
    } catch {}
  };
  rmSync(resolve(worktreeDir, run(["rev-parse", "--git-path", "index.lock"])), { force: true });
  if (matches(git, worktreeDir, snapshot)) return "unchanged";
  tryRun(["rebase", "--quit"]);
  if (snapshot.branch !== null) {
    run(["symbolic-ref", "HEAD", `refs/heads/${snapshot.branch}`]);
    run(["update-ref", "HEAD", snapshot.head]);
  } else {
    run(["update-ref", "--no-deref", "HEAD", snapshot.head]);
  }
  tryRun(["reset", "--hard", "--quiet", snapshot.head]);
  tryRun(["clean", "-ffdq"]);
  tryRun(["read-tree", "--reset", "-u", snapshot.tree]);
  tryRun(["submodule", "--quiet", "update", "--force", "--recursive"]);
  tryRun(["reset", "--mixed", "--quiet", snapshot.head]);
  return matches(git, worktreeDir, snapshot) ? "restored" : "partial";
}
