import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import {
  appendTrailerToCommits,
  checkoutGit,
  commitCount,
  dirtyFileCount,
  readCheckoutHead,
  type CheckoutGit,
} from "./checkout-git.ts";
import { startLocalProcess } from "./local-backend.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

const checkout = (dir: string): CheckoutGit =>
  checkoutGit({ start: startLocalProcess, dir, env: () => process.env });

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-checkout-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "--quiet", "--initial-branch=work");
  git(dir, "config", "user.name", "test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "seed\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "seed");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

describe("git in a checkout", () => {
  test("a git that outlives its timeout is stopped, with what it started", async () => {
    const dir = repo();
    const hang = ["-c", "alias.hang=!sleep 60", "hang"];
    const startedAt = Date.now();
    await expect(checkout(dir)(hang, { timeoutMs: 100 })).rejects.toThrow(
      "Command timed out after 100ms: git -c alias.hang=!sleep 60 hang",
    );
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });

  test("a directory that is not there is an error", async () => {
    await expect(checkout(join(repo(), "gone"))(["status"])).rejects.toThrow("ENOENT");
  });

  test("counts commits and changed files", async () => {
    const dir = repo();
    writeFileSync(join(dir, "notes.md"), "new\n");
    writeFileSync(join(dir, "README.md"), "edited\n");
    expect(await dirtyFileCount(checkout(dir))).toBe(2);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "more");
    expect(await dirtyFileCount(checkout(dir))).toBe(0);
    expect(await commitCount(checkout(dir), "origin/main..HEAD")).toBe(1);
  });

  test("reads the head, with no branch when detached and nothing outside a checkout", async () => {
    const dir = repo();
    const sha = git(dir, "rev-parse", "HEAD").trim();
    expect(await readCheckoutHead(checkout(dir))).toEqual({ branch: "work", sha });
    git(dir, "checkout", "--quiet", "--detach");
    expect(await readCheckoutHead(checkout(dir))).toEqual({ branch: null, sha });
    expect(await readCheckoutHead(checkout(join(dir, "gone")))).toEqual({
      branch: null,
      sha: null,
    });
  });
});

describe("appendTrailerToCommits", () => {
  const TRAILER = "Co-authored-by: octocat <583231+octocat@users.noreply.github.com>";
  function commitFile(worktreeDir: string, name: string, message: string): void {
    writeFileSync(join(worktreeDir, name), `${name}\n`);
    git(worktreeDir, "add", ".");
    git(worktreeDir, "commit", "-m", message);
  }

  test("appends the trailer to every commit since base, leaving trees and authorship intact", async () => {
    const worktreeDir = repo();
    commitFile(worktreeDir, "a.txt", "Phoebe: first\n\nBody line.");
    commitFile(worktreeDir, "b.txt", "Phoebe: second");
    const treesBefore = git(worktreeDir, "log", "--format=%T %an %ae %ad", "origin/main..HEAD");

    const outcome = await appendTrailerToCommits(checkout(worktreeDir), {
      baseRef: "origin/main",
      trailer: TRAILER,
    });

    expect(outcome).toBe("rewritten");
    expect(await commitCount(checkout(worktreeDir), "origin/main..HEAD")).toBe(2);
    expect(git(worktreeDir, "log", "--format=%T %an %ae %ad", "origin/main..HEAD")).toBe(
      treesBefore,
    );
    const messages = git(worktreeDir, "log", "--format=%B%x00", "origin/main..HEAD")
      .split("\0")
      .map((m) => m.trim())
      .filter(Boolean);
    expect(messages).toEqual([
      `Phoebe: second\n\n${TRAILER}`,
      `Phoebe: first\n\nBody line.\n\n${TRAILER}`,
    ]);
    expect(git(worktreeDir, "status", "--porcelain")).toBe("");
  });

  test("does not duplicate a trailer the agent already wrote", async () => {
    const worktreeDir = repo();
    commitFile(worktreeDir, "a.txt", `Phoebe: first\n\n${TRAILER}`);

    await appendTrailerToCommits(checkout(worktreeDir), {
      baseRef: "origin/main",
      trailer: TRAILER,
    });

    const message = git(worktreeDir, "log", "-1", "--format=%B").trim();
    expect(message).toBe(`Phoebe: first\n\n${TRAILER}`);
  });

  test("survives uncommitted changes the agent left behind", async () => {
    const worktreeDir = repo();
    commitFile(worktreeDir, "a.txt", "Phoebe: first");
    writeFileSync(join(worktreeDir, "a.txt"), "modified\n");
    writeFileSync(join(worktreeDir, "untracked.txt"), "loose\n");

    const outcome = await appendTrailerToCommits(checkout(worktreeDir), {
      baseRef: "origin/main",
      trailer: TRAILER,
    });

    expect(outcome).toBe("rewritten");
    expect(git(worktreeDir, "log", "-1", "--format=%B").trim()).toBe(`Phoebe: first\n\n${TRAILER}`);
    expect(git(worktreeDir, "status", "--porcelain")).toContain(" M a.txt");
    expect(git(worktreeDir, "status", "--porcelain")).toContain("?? untracked.txt");
  });

  test("returns 'nothing' when there are no commits since base", async () => {
    const worktreeDir = repo();
    expect(
      await appendTrailerToCommits(checkout(worktreeDir), {
        baseRef: "origin/main",
        trailer: TRAILER,
      }),
    ).toBe("nothing");
  });

  test("leaves history untouched when the range contains a merge commit", async () => {
    const worktreeDir = repo();
    commitFile(worktreeDir, "a.txt", "Phoebe: mainline");
    git(worktreeDir, "checkout", "-b", "side", "origin/main");
    commitFile(worktreeDir, "b.txt", "Phoebe: side");
    git(worktreeDir, "checkout", "work");
    git(worktreeDir, "merge", "--no-ff", "-m", "Phoebe: merge side", "side");
    const headBefore = git(worktreeDir, "rev-parse", "HEAD");

    const outcome = await appendTrailerToCommits(checkout(worktreeDir), {
      baseRef: "origin/main",
      trailer: TRAILER,
    });

    expect(outcome).toBe("skipped-merges");
    expect(git(worktreeDir, "rev-parse", "HEAD")).toBe(headBefore);
  });

  test("restores the original history when the rewrite fails midway", async () => {
    const worktreeDir = repo();
    commitFile(worktreeDir, "a.txt", "Phoebe: first");
    const headBefore = git(worktreeDir, "rev-parse", "HEAD");
    const real = checkout(worktreeDir);
    const failingRebase: CheckoutGit = (args, opts) =>
      real(
        args.includes("--exec")
          ? ["rebase", "--exec", "false", ...args.slice(args.indexOf("--exec") + 2)]
          : args,
        opts,
      );

    const outcome = await appendTrailerToCommits(failingRebase, {
      baseRef: "origin/main",
      trailer: TRAILER,
    });

    expect(outcome).toBe("failed");
    expect(git(worktreeDir, "rev-parse", "HEAD")).toBe(headBefore);
    expect(existsSync(join(worktreeDir, ".git", "rebase-merge"))).toBe(false);
  });
});
