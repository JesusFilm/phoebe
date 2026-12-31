import {
  addWorktreeDetached,
  addWorktreeForExistingBranch,
  addWorktreeForNewBranch,
  BranchNotOnOriginError,
  commitCount,
  defaultGit,
  ensureClone,
  fetchOrigin,
  listWorktrees,
  lockWorktree,
  originBranchSha,
  pushBranch,
  pushBranchWithLease,
  pushCommit,
  pushHead,
  removeWorktree,
  unlockWorktree,
  withOutputPrefix,
  worktreeDirForBranch,
  worktreeLease,
  type CommitPush,
  type GitRunner,
} from "./git-model.ts";
import { type BranchRef, type Sha } from "./branded.ts";
import { withGitHubAuth } from "./git-auth.ts";
import type { PhoebeConfig } from "./config-schema.ts";
import { leasePipeline, type WorktreeEntry } from "./worktree-lease.ts";
import type { RepoFiles } from "./pr-title.ts";
import type { TouchedFile } from "./risk-grade.ts";

const MERGE_FETCH_TIMEOUT_MS = 120_000;

export type OriginHub = {
  fetch(): void;
  /** Land the refs a unit is about to merge, the `fetchArgs` of its merge order (src/merge-order.ts). */
  fetchForMerge(fetchArgs: readonly string[]): void;
  branchHead(branch: BranchRef): Sha;
  commitsBehind(branch: BranchRef, upstream: string): number;
  /** The files of `ref` (`origin/main`, a sha) in the clone, read through git with no checkout. */
  filesAt(ref: string): RepoFiles;
  /** The git blob of one file of `ref`, by its path from the repository root. Null when it is not there. */
  blobAt(ref: string, path: string): string | null;
  /**
   * The paths a pull request of `head` into `base` changes, counted from where
   * the two diverged. A rename lists its old path and its new one.
   */
  changedFiles(base: string, head: string): string[];
  /** {@link changedFiles} with each file's added plus deleted lines, and a rename as one file. */
  touchedFiles(base: string, head: string): TouchedFile[];
  worktreeDirFor(branch: BranchRef): string;
  addWorktreeForNew(opts: { worktreeDir: string; branch: BranchRef; baseRef: string }): void;
  addWorktreeForExisting(opts: { worktreeDir: string; branch: BranchRef }): void;
  addWorktreeDetached(opts: { worktreeDir: string; ref: string }): void;
  /** Refuses — throws `WorktreeLeasedError` — on a tree leased by anyone (#418). */
  removeWorktree(worktreeDir: string): void;
  /** Take the worktree lease on `worktreeDir` with `reason` (#418). */
  lockWorktree(worktreeDir: string, reason: string): void;
  /** Drop the lease on `worktreeDir`; a no-op when there is none. */
  unlockWorktree(worktreeDir: string): void;
  /** Who leases `worktreeDir` (`<pipeline>#<kind>:<ref>`), and whether it is locked at all. */
  worktreeLease(worktreeDir: string): { locked: boolean; holder: string | null };
  /**
   * The same hub, with every git call that would have inherited the engine's
   * stdout writing through `echo` instead, one line at a time (#423).
   *
   * A unit takes its own view at the top of its run and uses it for everything
   * it does to the clone, so `git fetch`, `worktree add` and `push` come out of
   * a concurrent pipeline attributed rather than interleaved. Everything else
   * about the hub — the clone it binds, the worktrees dir — is shared, because
   * it is the same clone.
   */
  withOutput(echo: (line: string) => void): OriginHub;
  /** Every registered worktree with its lock reason — what the boot-time break walks. */
  listWorktrees(): WorktreeEntry[];
  pushBranch(worktreeDir: string, branch: BranchRef): void;
  pushBranchWithLease(worktreeDir: string, branch: BranchRef): void;
  /** Push a commit the clone holds, from the clone rather than from a unit's checkout. */
  pushCommit(push: CommitPush): void;
  /**
   * Push the commit a worktree on no branch is at to `branch`, replacing what the last fetch saw
   * there. With `fastForward`, a branch that holds a commit the worktree lacks is refused.
   */
  pushHead(worktreeDir: string, branch: BranchRef, opts?: { fastForward?: boolean }): void;
};

export type OriginHubOptions = {
  warn?: (line: string) => void;
  /**
   * The GitHub token the hub's `fetch`, `push` and `ls-remote` authenticate
   * with, read on every call (#1140). Defaults to the process's `GH_TOKEN`.
   */
  token?: () => string | undefined;
};

function processGitHubToken(): string | undefined {
  return process.env["GH_TOKEN"];
}

/**
 * Build the origin hub for this engine: bind the private clone directory,
 * the worktrees directory, and the git runner so every caller holds one
 * collaborator instead of three.
 *
 * In the container, `repoDir` is the private clone on the named volume.
 * On the host (selection and `--dry-run` only), it is the current checkout.
 */
export function createOriginHub(
  config: PhoebeConfig,
  inContainer: boolean,
  rawGit: GitRunner = defaultGit,
  opts: OriginHubOptions = {},
): OriginHub {
  const repo = inContainer ? config.paths.repoDir : process.cwd();
  const worktrees = config.paths.worktreesDir;
  const git = withGitHubAuth(rawGit, opts.token ?? processGitHubToken);
  return {
    fetch() {
      fetchOrigin(repo, git, undefined, opts.warn);
    },
    fetchForMerge(fetchArgs) {
      git([...fetchArgs], { cwd: repo, stdio: "inherit", timeout: MERGE_FETCH_TIMEOUT_MS });
    },
    branchHead(branch) {
      return originBranchSha(repo, branch, git);
    },
    commitsBehind(branch, upstream) {
      return commitCount(repo, `origin/${branch}..origin/${upstream}`, git);
    },
    filesAt(ref) {
      return gitTreeFiles(repo, ref, git);
    },
    blobAt(ref, path) {
      const entry = git(["ls-tree", ref, "--", path], { cwd: repo, stdio: "pipe" });
      return entry.split(/\s/)[2] ?? null;
    },
    changedFiles(base, head) {
      return git(["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`], {
        cwd: repo,
        stdio: "pipe",
      })
        .split("\0")
        .filter((path) => path !== "");
    },
    touchedFiles(base, head) {
      const range = `${base}...${head}`;
      return parseNumstat(
        git(["diff", "--numstat", "--find-renames", "--no-ext-diff", "-z", range], {
          cwd: repo,
          stdio: "pipe",
        }),
      );
    },
    worktreeDirFor(branch) {
      return worktreeDirForBranch(worktrees, branch);
    },
    addWorktreeForNew({ worktreeDir, branch, baseRef }) {
      addWorktreeForNewBranch({ repoDir: repo, worktreeDir, branch, baseRef }, git);
    },
    addWorktreeForExisting({ worktreeDir, branch }) {
      addWorktreeForExistingBranch({ repoDir: repo, worktreeDir, branch }, git);
    },
    addWorktreeDetached({ worktreeDir, ref }) {
      addWorktreeDetached({ repoDir: repo, worktreeDir, ref }, git);
    },
    removeWorktree(worktreeDir) {
      removeWorktree(repo, worktreeDir, git);
    },
    lockWorktree(worktreeDir, reason) {
      lockWorktree(repo, worktreeDir, reason, git);
    },
    unlockWorktree(worktreeDir) {
      unlockWorktree(repo, worktreeDir, git);
    },
    worktreeLease(worktreeDir) {
      return worktreeLease(repo, worktreeDir, git);
    },
    listWorktrees() {
      return listWorktrees(repo, git);
    },
    pushBranch(worktreeDir, branch) {
      pushBranch(worktreeDir, branch, git);
    },
    pushBranchWithLease(worktreeDir, branch) {
      pushBranchWithLease(worktreeDir, branch, git);
    },
    pushCommit(push) {
      pushCommit(repo, push, git);
    },
    pushHead(worktreeDir, branch, { fastForward = false } = {}) {
      pushHead({ repoDir: repo, worktreeDir, branch, fastForward }, git);
    },
    withOutput(echo) {
      return createOriginHub(config, inContainer, withOutputPrefix(rawGit, echo), opts);
    },
  };
}

function parseNumstat(output: string): TouchedFile[] {
  const fields = output.split("\0");
  const files: TouchedFile[] = [];
  for (let i = 0; i < fields.length - 1; i++) {
    const [added, deleted, ...rest] = fields[i]!.split("\t");
    const lines = (Number(added) || 0) + (Number(deleted) || 0);
    const path = rest.join("\t");
    if (path !== "") files.push({ path, lines });
    else files.push({ previousPath: fields[++i]!, path: fields[++i]!, lines });
  }
  return files;
}

type TreeEntry = { name: string; type: string };

/**
 * {@link RepoFiles} over `ref` in the clone at `repoDir`: `git ls-tree` to
 * list, `git show` to read. A path counts as absent only when its parent
 * tree's listing lacks it; any git failure throws, so a reader that caches
 * what it found does not keep an empty tree from one failed read.
 */
export function gitTreeFiles(repoDir: string, ref: string, git: GitRunner = defaultGit): RepoFiles {
  const listings = new Map<string, readonly TreeEntry[]>();
  const entries = (dir: string): readonly TreeEntry[] => {
    const known = listings.get(dir);
    if (known !== undefined) return known;
    const slash = dir.lastIndexOf("/");
    const parent = slash === -1 ? "" : dir.slice(0, slash);
    const name = dir.slice(slash + 1);
    const present =
      dir === "" || entries(parent).some((entry) => entry.type === "tree" && entry.name === name);
    const found = present
      ? git(["ls-tree", "-z", `${ref}:${dir}`], { cwd: repoDir, stdio: "pipe" })
          .split("\0")
          .filter((line) => line !== "")
          .map((line) => {
            const tab = line.indexOf("\t");
            return { name: line.slice(tab + 1), type: line.split(" ")[1] ?? "" };
          })
      : [];
    listings.set(dir, found);
    return found;
  };
  return {
    list: (dir) => entries(dir).map((entry) => entry.name),
    read: (path) => {
      const slash = path.lastIndexOf("/");
      const dir = slash === -1 ? "" : path.slice(0, slash);
      const name = path.slice(slash + 1);
      if (!entries(dir).some((entry) => entry.type === "blob" && entry.name === name)) return null;
      return git(["show", `${ref}:${path}`], { cwd: repoDir, stdio: "pipe" });
    },
  };
}

/**
 * `hub.branchHead(branch)`, or null when origin no longer has the branch. The
 * fetch prunes (#1010), so a PR merged or closed with its branch deleted
 * between selection and the end of an agent run has no head to read. Any other
 * failure still throws.
 */
export function branchHeadOnOrigin(hub: OriginHub, branch: BranchRef): Sha | null {
  try {
    return hub.branchHead(branch);
  } catch (error) {
    if (error instanceof BranchNotOnOriginError) return null;
    throw error;
  }
}

/**
 * Bootstrap the private clone the engine needs. Clones once; on every later
 * start it scrubs any token embedded in the clone's remote URLs (#1140) and
 * returns the config keys it rewrote. Called from the process entry point
 * before the engine factory, so it never runs on the host (selection and
 * `--dry-run` need no clone).
 */
export function ensureOriginClone(
  config: PhoebeConfig,
  inContainer: boolean,
  git: GitRunner = defaultGit,
  token: () => string | undefined = processGitHubToken,
): string[] {
  const repo = inContainer ? config.paths.repoDir : process.cwd();
  return ensureClone({ repoUrl: config.repoUrl, repoDir: repo }, withGitHubAuth(git, token));
}

/**
 * Whether this pipeline's kinds need the origin hub at all (#418).
 *
 * A pipeline every one of whose kinds declares `scratch` never touches the
 * clone: no worktree, no detached checkout, no fetch. Cloning for it costs the
 * tenant a full copy of the repo and a slow first boot for nothing, and on a
 * fresh tenant it puts the process into the clone lock's queue for work it
 * will not do. The `workspace` declaration is the whole test — a kind that
 * builds its own worktrees through `ctx.agent` declares `worktree`, which is
 * what makes the five built-ins say yes.
 */
export function requiresOriginClone(
  workOrder: readonly string[],
  workspaceModeFor: (kind: string) => string,
): boolean {
  return workOrder.some((kind) => {
    const mode = workspaceModeFor(kind);
    return mode === "worktree" || mode === "readonly";
  });
}

/**
 * Drop every worktree lease this pipeline left behind, and report the trees
 * some other pipeline still holds (#418).
 *
 * Run once at boot, before any unit. A lease outlives the process that took it
 * — a killed engine leaves its trees locked — so a pipeline unconditionally
 * breaks its own, whatever it finds. It never breaks another's: that tree may
 * have a live agent inside it, and the sibling will release it itself.
 */
export function breakOwnLeases(
  hub: OriginHub,
  pipeline: string,
): { broken: string[]; heldByOthers: Array<{ dir: string; pipeline: string | null }> } {
  const broken: string[] = [];
  const heldByOthers: Array<{ dir: string; pipeline: string | null }> = [];
  for (const entry of hub.listWorktrees()) {
    if (entry.reason === null) continue;
    const owner = leasePipeline(entry.reason);
    if (owner === pipeline) {
      hub.unlockWorktree(entry.dir);
      broken.push(entry.dir);
    } else {
      heldByOthers.push({ dir: entry.dir, pipeline: owner });
    }
  }
  return { broken, heldByOthers };
}
