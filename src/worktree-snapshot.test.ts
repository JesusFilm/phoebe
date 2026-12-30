import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { checkoutGit, type CheckoutGit } from "./checkout-git.ts";
import { startLocalProcess } from "./local-backend.ts";
import { restoreWorktree, snapshotWorktree } from "./worktree-snapshot.ts";

function git(cwd: string, ...args: string[]): string {
  const config = ["user.name=t", "user.email=t@e", "protocol.file.allow=always"];
  return execFileSync("git", [...config.flatMap((c) => ["-c", c]), ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

const checkout = (dir: string): CheckoutGit =>
  checkoutGit({ start: startLocalProcess, dir, env: () => process.env });

function repo(name = "repo"): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-snapshot-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, name);
  git(root, "init", "--quiet", "--initial-branch=work", dir);
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "base");
  return dir;
}

describe("restoreWorktree", () => {
  test("leaves an untouched worktree alone, its staged files included", async () => {
    const dir = repo();
    writeFileSync(join(dir, "staged.txt"), "s\n");
    git(dir, "add", "staged.txt");
    writeFileSync(join(dir, "loose.txt"), "l\n");
    const before = git(dir, "status", "--porcelain");
    const snapshot = await snapshotWorktree(checkout(dir), dir);
    expect(await restoreWorktree(checkout(dir), dir, snapshot)).toBe("unchanged");
    expect(git(dir, "status", "--porcelain")).toBe(before);
  });

  test("undoes commits, a deleted branch and edits, and brings uncommitted files back", async () => {
    const dir = repo();
    writeFileSync(join(dir, "loose.txt"), "l\n");
    const snapshot = await snapshotWorktree(checkout(dir), dir);
    git(dir, "checkout", "--quiet", "-b", "other");
    git(dir, "branch", "-D", "work");
    rmSync(join(dir, "loose.txt"));
    writeFileSync(join(dir, "a.txt"), "changed\n");
    git(dir, "commit", "--quiet", "-am", "sneak");
    expect(await restoreWorktree(checkout(dir), dir, snapshot)).toBe("restored");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("work");
    expect(git(dir, "rev-parse", "work")).toBe(snapshot.head);
    expect(git(dir, "status", "--porcelain")).toBe("?? loose.txt");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
  });

  test("puts a submodule back on its commit", async () => {
    const sub = repo("sub");
    const dir = repo();
    git(dir, "submodule", "--quiet", "add", sub, "sub");
    git(dir, "commit", "--quiet", "-m", "sub");
    const snapshot = await snapshotWorktree(checkout(dir), dir);
    git(join(dir, "sub"), "commit", "--quiet", "--allow-empty", "-m", "moved");
    expect(await restoreWorktree(checkout(dir), dir, snapshot)).toBe("restored");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  test.skipIf(process.getuid?.() === 0)(
    "puts the branch back even when a file cannot be removed",
    async () => {
      const dir = repo();
      const snapshot = await snapshotWorktree(checkout(dir), dir);
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "sneak");
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "x"), "x\n");
      chmodSync(locked, 0o555);
      onTestFinished(() => chmodSync(locked, 0o755));
      expect(await restoreWorktree(checkout(dir), dir, snapshot)).toBe("partial");
      expect(git(dir, "rev-parse", "work")).toBe(snapshot.head);
    },
  );
});
