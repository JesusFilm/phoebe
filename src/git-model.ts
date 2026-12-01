// Origin-hub git model: a private clone owns all local git state, work units
// run in worktrees off it, finished branches push straight to origin. Every
// function takes the clone directory explicitly so tests can run against a
// temp clone.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { withBackoffSync, type SleepSync } from "./backoff.ts";
import { asSha, type BranchRef, type Sha } from "./branded.ts";
import { outputLines } from "./prefixed-output.ts";
import {
  leaseHolder,
  parseWorktreeList,
  WorktreeLeasedError,
  type WorktreeEntry,
} from "./worktree-lease.ts";

export type GitRunner = (
  args: string[],
  opts?: {
    cwd?: string;
    stdio?: "inherit" | "ignore" | "pipe";
    timeout?: number;
    /**
     * Take the child's output line by line instead of letting it reach the
     * engine's own stdout (#423). Set by `withOutputPrefix` in place of
     * `stdio: "inherit"`, which is unattributable once a pipeline runs several
     * units at once. Both streams are collected: git says most of what an
     * operator wants — fetch progress, push results, worktree creation — on
     * stderr.
     */
    echo?: (line: string) => void;
  },
) => string;

export const defaultGit: GitRunner = (args, opts) => {
  if (opts?.echo) return gitCapturing(args, opts, opts.echo);
  return execFileSync("git", args, {
    encoding: "utf8",
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    ...(opts?.stdio ? { stdio: opts.stdio } : {}),
    // A network git call on the supervisor's event loop (reconcile's `ls-remote`)
    // must not block it forever on a hung remote — the caller bounds it.
    ...(opts?.timeout ? { timeout: opts.timeout } : {}),
  }) as unknown as string;
};

/**
 * Run git with both streams piped, hand every line to `echo`, and keep
 * `execFileSync`'s contract: return stdout, throw on anything but exit 0.
 *
 * Synchronous like the rest of the model, so the output arrives as one block
 * when the command ends rather than as it is produced. That is the cost of
 * attributable output for a call that used to inherit the terminal, and these
 * are all short commands — fetch, push, worktree administration. The one long
 * inheriting call, the first `clone`, is not a unit's and keeps its live
 * stream.
 */
function gitCapturing(
  args: string[],
  opts: { cwd?: string; timeout?: number },
  echo: (line: string) => void,
): string {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  for (const line of outputLines(`${stdout}\n${stderr}`)) echo(line);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Command failed: git ${args.join(" ")}` +
        `${result.signal ? ` (killed with ${result.signal})` : ` (exit ${result.status})`}` +
        `${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
    );
  }
  return stdout;
}

/**
 * The same runner, with every call that would have inherited the engine's
 * stdout writing through `write` instead — one line at a time, so a caller can
 * put a unit's ref on each (#423).
 *
 * A wrapper rather than a parameter on every git helper: `stdio: "inherit"` is
 * spread across the model, and the thing that varies is who is asking, not what
 * is asked. Calls that capture already, or deliberately discard, pass through
 * untouched.
 */
export function withOutputPrefix(git: GitRunner, write: (line: string) => void): GitRunner {
  return (args, opts) => {
    if (opts?.stdio !== "inherit") return git(args, opts);
    const { stdio: _inherit, ...rest } = opts;
    return git(args, { ...rest, echo: write });
  };
}

/**
 * Clone the repo into `repoDir` unless a clone already exists there.
 *
 * An existing clone is only adopted if its `origin` actually points at
 * `repoUrl`. Each tenant's `/data/repos/<owner>/<repo>/repo` dir is supposed to
 * be that tenant's private clone, but two Phoebe containers on one host can end
 * up sharing the `phoebe-data` volume (a compose project-name collision
 * namespaces the "private" volumes identically). Adopting
 * a foreign clone by mere presence of `.git` would silently run every worktree,
 * branch, and push against the wrong repo while `gh` calls still used this
 * instance's `repoSlug` — reading one repo's issues and doing the work on
 * another's tree. So a mismatch fails loudly instead: isolate the instances (see
 * `COMPOSE_PROJECT_NAME`) or wipe the shared volume.
 */
export function ensureClone(
  opts: { repoUrl: string; repoDir: string },
  git: GitRunner = defaultGit,
): void {
  if (existsSync(join(opts.repoDir, ".git"))) {
    // `git config --get` exits non-zero when the key is unset, which `defaultGit`
    // surfaces as a throw. An unreadable origin is not the configured `repoUrl`,
    // so treat it as an absent origin and fall through to the refusal below —
    // reaching the explicit `<none>` message rather than a raw `Command failed`.
    let origin = "";
    try {
      origin = git(["config", "--get", "remote.origin.url"], { cwd: opts.repoDir }).trim();
    } catch {
      origin = "";
    }
    if (origin !== opts.repoUrl) {
      throw new Error(
        `Existing clone at ${opts.repoDir} has origin \`${origin || "<none>"}\`, but this ` +
          `Phoebe is configured for \`${opts.repoUrl}\`. Refusing to work a foreign clone — the ` +
          `state volume is shared with another instance. Give each instance a distinct compose ` +
          `project (COMPOSE_PROJECT_NAME), or wipe this volume, then retry.`,
      );
    }
    return;
  }
  mkdirSync(opts.repoDir, { recursive: true });
  git(["clone", opts.repoUrl, opts.repoDir], { stdio: "inherit" });
}

// GitHub's git endpoint blips too (HTTP 504 mid-negotiation reads as
// `fatal: expected 'acknowledgments'`). The runner inherits stdio, so there is
// no stderr to tell a blip from a real failure — but a fetch is idempotent, so
// every failure is worth the same two retries. A persistent cause (auth, a
// gone remote) still fails ~10s later into the caller's existing recovery.
const FETCH_RETRY_SCHEDULE_MS = [2_000, 8_000];

/**
 * The hub's fetch. `--prune` drops the remote-tracking ref of every branch
 * origin no longer has (#1010), so a ref under `refs/remotes/origin/` always
 * names a branch that exists. Without it a merged-and-deleted branch keeps its
 * old ref forever, and a lease built from it names a SHA origin does not hold.
 * Pruning touches only remote-tracking refs, never local branches or worktrees.
 * Test fakes for the hub's fetch run these same arguments.
 */
export const FETCH_ORIGIN_ARGS: readonly string[] = ["fetch", "--prune", "origin"];

export function fetchOrigin(
  repoDir: string,
  git: GitRunner = defaultGit,
  sleepSync?: SleepSync,
  warn: (line: string) => void = (line) => console.warn(`[phoebe] ${line}`),
): void {
  withBackoffSync(() => git([...FETCH_ORIGIN_ARGS], { cwd: repoDir, stdio: "inherit" }), {
    scheduleMs: FETCH_RETRY_SCHEDULE_MS,
    isRetryable: () => true,
    onRetry: (_error, delayMs, retry) => {
      warn(
        `\`git ${FETCH_ORIGIN_ARGS.join(" ")}\` failed — retrying in ${delayMs / 1000}s ` +
          `(retry ${retry}/${FETCH_RETRY_SCHEDULE_MS.length}).`,
      );
    },
    ...(sleepSync ? { sleepSync } : {}),
  });
}

/**
 * The hub clone has no remote-tracking ref for `branch`: origin deleted it (the
 * fetch prunes, #1010), or it was never pushed. Typed so a caller that can
 * expect a branch to vanish under it, such as a PR merged mid-run, can tell
 * this from a broken clone.
 */
export class BranchNotOnOriginError extends Error {
  readonly branch: BranchRef;

  constructor(branch: BranchRef) {
    super(`origin has no branch \`${branch}\`: it was deleted there, or never pushed.`);
    this.name = "BranchNotOnOriginError";
    this.branch = branch;
  }
}

/**
 * The SHA `refs/remotes/origin/<branch>` is at, as of the last fetch. Throws
 * {@link BranchNotOnOriginError} when there is no such ref. `for-each-ref`
 * rather than `rev-parse`: a missing ref is an empty answer, not a failure, so
 * any error git does raise is a real one.
 */
export function originBranchSha(
  repoDir: string,
  branch: BranchRef,
  git: GitRunner = defaultGit,
): Sha {
  const ref = `refs/remotes/origin/${branch}`;
  // A pattern also matches the refs below it (`origin/a` matches `origin/a/b`),
  // so the line is picked by its exact refname.
  const line = git(["for-each-ref", "--format=%(refname) %(objectname)", ref], { cwd: repoDir })
    .split("\n")
    .find((entry) => entry.startsWith(`${ref} `));
  if (line === undefined) throw new BranchNotOnOriginError(branch);
  return asSha(line.slice(ref.length + 1).trim());
}

/** Filesystem-safe worktree directory name for a branch. */
export function worktreeDirForBranch(worktreesDir: string, branch: BranchRef): string {
  return join(worktreesDir, branch.toLowerCase().replace(/[^a-z0-9]/g, "-"));
}

/** Create a worktree on a (possibly new) branch reset to `baseRef`. */
export function addWorktreeForNewBranch(
  opts: { repoDir: string; worktreeDir: string; branch: BranchRef; baseRef: string },
  git: GitRunner = defaultGit,
): void {
  git(["worktree", "add", "-B", opts.branch, opts.worktreeDir, opts.baseRef], {
    cwd: opts.repoDir,
    stdio: "inherit",
  });
}

/**
 * Create a worktree on an existing branch, with the local branch reset to
 * `origin/<branch>` (#1024).
 *
 * Origin is the only copy of a PR branch the engine can trust. The local
 * branch in the hub clone is shared by every kind that works the same branch
 * name, and an issue kind's `-B <branch> … origin/main` resets it to the
 * default branch. Checking that local branch out put a PR kind's agent on
 * `main`, and its "fix" was every `main` commit the PR lacked.
 */
export function addWorktreeForExistingBranch(
  opts: { repoDir: string; worktreeDir: string; branch: BranchRef },
  git: GitRunner = defaultGit,
): void {
  git(["worktree", "add", "-B", opts.branch, opts.worktreeDir, `origin/${opts.branch}`], {
    cwd: opts.repoDir,
    stdio: "inherit",
  });
}

/**
 * Create a worktree detached at `ref` — a checkout with no branch attached.
 *
 * The read-only workspace (#397) is this and nothing else: no local ref is
 * created or moved in the clone, and `git push` from a detached HEAD fails for
 * want of a refspec. Not a sandbox — a kind is trusted as the tenant and holds
 * the token — but the shape means publishing takes deliberate effort rather
 * than habit.
 */
export function addWorktreeDetached(
  opts: { repoDir: string; worktreeDir: string; ref: string },
  git: GitRunner = defaultGit,
): void {
  git(["worktree", "add", "--detach", opts.worktreeDir, opts.ref], {
    cwd: opts.repoDir,
    stdio: "inherit",
  });
}

/** How many paths `git status --porcelain` reports as changed in a worktree. */
export function dirtyFileCount(worktreeDir: string, git: GitRunner = defaultGit): number {
  return git(["status", "--porcelain"], { cwd: worktreeDir })
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
}

// --- The worktree lease (#418) -----------------------------------------------
// `git worktree lock` is the lease's enforcement, not a flag beside it: a
// locked tree refuses `worktree remove --force` (it wants a second `-f`) and
// `worktree prune` skips it. The reason string's grammar lives in
// worktree-lease.ts.

/** Take the lease on `worktreeDir`, stamping `reason` on it. */
export function lockWorktree(
  repoDir: string,
  worktreeDir: string,
  reason: string,
  git: GitRunner = defaultGit,
): void {
  git(["worktree", "lock", "--reason", reason, worktreeDir], { cwd: repoDir, stdio: "ignore" });
}

/**
 * Release the lease on `worktreeDir`. Best-effort: git exits non-zero when the
 * tree is not locked or no longer registered, and both are the state the caller
 * was asking for.
 */
export function unlockWorktree(
  repoDir: string,
  worktreeDir: string,
  git: GitRunner = defaultGit,
): void {
  try {
    git(["worktree", "unlock", worktreeDir], { cwd: repoDir, stdio: "ignore" });
  } catch {
    // Already unlocked, or already gone.
  }
}

/** Every worktree registered on the clone, with the lock reason each carries. */
export function listWorktrees(repoDir: string, git: GitRunner = defaultGit): WorktreeEntry[] {
  return parseWorktreeList(git(["worktree", "list", "--porcelain"], { cwd: repoDir }));
}

/**
 * Resolve a path for comparison against git's listing, which prints each tree's
 * real absolute path. `realpathSync` is what makes a symlinked data root
 * compare equal; a path that does not exist yet falls back to lexical
 * resolution.
 */
function comparablePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The lease on `worktreeDir`. `locked: false` covers the tree being
 * unregistered as much as unlocked; `locked: true` with a null holder is a
 * lock nothing here wrote — a hand-placed one — which callers treat as another
 * writer's, not their own. A clone that cannot be listed at all reports no
 * lease: there is none this process could honour, and the caller's existing
 * tolerance for a missing clone is what it falls back on.
 *
 * `holder` is the whole owner — `<pipeline>#<kind>:<ref>` (#423) — because the
 * caller is one unit asking whether the tree is its own, and a sibling unit's
 * lease is not.
 */
export function worktreeLease(
  repoDir: string,
  worktreeDir: string,
  git: GitRunner = defaultGit,
): { locked: boolean; holder: string | null } {
  let entries: WorktreeEntry[];
  try {
    entries = listWorktrees(repoDir, git);
  } catch {
    return { locked: false, holder: null };
  }
  const wanted = comparablePath(worktreeDir);
  const entry = entries.find((row) => comparablePath(row.dir) === wanted);
  if (!entry || entry.reason === null) return { locked: false, holder: null };
  return { locked: true, holder: leaseHolder(entry.reason) };
}

/**
 * Remove a worktree, unless it is leased.
 *
 * The lease check comes first and throws, because the fallback below is a
 * recursive delete: git's own refusal would be enough to stop `worktree
 * remove`, and the fallback would then go around it and take a sibling
 * pipeline's live tree out from under a running agent (#418). A caller drops
 * its own lease first (`unlockWorktree`); anything still locked here belongs to
 * someone else and must survive. Past the lease, the fallback stays what it
 * was: a directory left behind by a killed run is not a worktree git will
 * remove, and clearing it is how the next run self-heals.
 */
export function removeWorktree(
  repoDir: string,
  worktreeDir: string,
  git: GitRunner = defaultGit,
): void {
  const lease = worktreeLease(repoDir, worktreeDir, git);
  if (lease.locked) throw new WorktreeLeasedError(worktreeDir, lease.holder);
  try {
    git(["worktree", "remove", "--force", worktreeDir], { cwd: repoDir, stdio: "ignore" });
  } catch {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
  try {
    git(["worktree", "prune"], { cwd: repoDir, stdio: "ignore" });
  } catch {
    // Best-effort.
  }
}

export function commitCount(
  worktreeDir: string,
  range: string,
  git: GitRunner = defaultGit,
): number {
  return Number(git(["rev-list", "--count", range], { cwd: worktreeDir }).trim());
}

export function pushBranch(
  worktreeDir: string,
  branch: BranchRef,
  git: GitRunner = defaultGit,
): void {
  git(["push", "origin", branch], { cwd: worktreeDir, stdio: "inherit" });
}

/**
 * Push `branch` to origin with `--force-with-lease`.
 *
 * Use this after `appendTrailerToCommits`: Phoebe owns the branch exclusively,
 * but the agent may have already published it before control returned to the
 * daemon. The trailer rewrite changes every SHA in the range, so a plain push
 * is rejected as non-fast-forward. `--force-with-lease` republishes safely —
 * it still fails loudly if any writer other than this run touched the ref.
 */
export function pushBranchWithLease(
  worktreeDir: string,
  branch: BranchRef,
  git: GitRunner = defaultGit,
): void {
  git(["push", "--force-with-lease", "origin", branch], { cwd: worktreeDir, stdio: "inherit" });
}

export type TrailerRewriteOutcome = "rewritten" | "nothing" | "skipped-merges" | "failed";

/** Single-quote `value` for POSIX `sh` — the only shell `git rebase --exec` runs through. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Append `trailer` to the message of every commit in `baseRef..HEAD` (#198).
 * Phoebe is the sole writer on issue branches, but the agent prompt includes a
 * `gh pr create` step — so the branch may already be published by the time
 * control returns here. The push that follows must use `pushBranchWithLease`
 * rather than `pushBranch`. Trees, authorship, and order are preserved; only
 * messages change.
 *
 * Runs `git rebase --exec 'git commit --amend --trailer …'` over the range with
 * `--autostash` (the agent may leave uncommitted files) and `--no-verify` on
 * both the rebase and the amend (repo hooks already ran on the original
 * commit). `trailer.ifexists=addIfDifferent` keeps a trailer the agent already
 * wrote from being duplicated.
 *
 * Never throws: credit is best-effort. A range holding a merge commit is left
 * alone (a rebase would flatten it) and reported as `skipped-merges`; a rebase
 * that fails midway is aborted so HEAD is exactly what the agent left, and
 * reported as `failed`.
 */
export function appendTrailerToCommits(
  opts: { worktreeDir: string; baseRef: string; trailer: string },
  git: GitRunner = defaultGit,
): TrailerRewriteOutcome {
  const { worktreeDir, baseRef, trailer } = opts;
  const range = `${baseRef}..HEAD`;
  if (commitCount(worktreeDir, range, git) === 0) return "nothing";
  const merges = Number(
    git(["rev-list", "--count", "--merges", range], { cwd: worktreeDir }).trim(),
  );
  if (merges > 0) return "skipped-merges";

  const amend = [
    "git",
    "-c",
    "trailer.ifexists=addIfDifferent",
    "commit",
    "--amend",
    "--no-edit",
    "--no-verify",
    "--trailer",
    shellQuote(trailer),
  ].join(" ");
  try {
    git(["rebase", "--no-verify", "--autostash", "--exec", amend, baseRef], {
      cwd: worktreeDir,
      stdio: "pipe",
    });
    return "rewritten";
  } catch {
    try {
      git(["rebase", "--abort"], { cwd: worktreeDir, stdio: "ignore" });
    } catch {
      // Nothing to abort — the rebase never started.
    }
    return "failed";
  }
}
