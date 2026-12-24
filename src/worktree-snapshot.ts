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
 * Put a worktree and its branch back to `snapshot`, and answer whether anything
 * had changed. Uncommitted files come back uncommitted. Files git ignores are
 * left alone. Call it only once the run that had the worktree is over: a lock
 * that run left on the index is removed. Throws when git cannot put it back.
 */
export function restoreWorktree(
  git: GitRunner,
  worktreeDir: string,
  snapshot: WorktreeSnapshot,
): boolean {
  const run = runner(git, worktreeDir);
  rmSync(resolve(worktreeDir, run(["rev-parse", "--git-path", "index.lock"])), { force: true });
  if (matches(git, worktreeDir, snapshot)) return false;
  try {
    run(["rebase", "--quit"]);
  } catch {}
  if (snapshot.branch !== null) run(["symbolic-ref", "HEAD", `refs/heads/${snapshot.branch}`]);
  else run(["update-ref", "--no-deref", "HEAD", snapshot.head]);
  run(["reset", "--hard", "--quiet", snapshot.head]);
  run(["clean", "-ffdq"]);
  if (run(["rev-parse", "HEAD^{tree}"]) !== snapshot.tree) {
    run(["read-tree", "--reset", "-u", snapshot.tree]);
    run(["reset", "--mixed", "--quiet", snapshot.head]);
  }
  return true;
}
