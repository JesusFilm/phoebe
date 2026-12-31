import { spawn } from "node:child_process";
import type { Duplex } from "node:stream";
import { asSha, type BranchRef, type Sha } from "./branded.ts";
import { withGitHubAuth } from "./git-auth.ts";
import {
  BranchNotOnOriginError,
  defaultGit,
  originBranchSha,
  type GitRunner,
} from "./git-model.ts";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const CHECK_OBJECTS = ["-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true"];
const OVER_THE_STREAM = "fd::3";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The longest a unit's branch may take to arrive. */
export const FETCH_TIMEOUT_MS = 120_000;

/** The longest a push into the runner's copy may take. The first one carries the whole repository. */
export const PUSH_TIMEOUT_MS = 30 * 60_000;

/** How long a transfer may take, in milliseconds. */
export type TransferLimits = { readonly fetchMs: number; readonly pushMs: number };

/**
 * The origin hub as unit clones need it. A stream carries git's own protocol to
 * the runner. No command here runs in a clone, or runs a hook.
 */
export type CloneHub = {
  /** The commit `ref` names in the hub. Throws when there is none. */
  commitAt(ref: string): Sha;
  /** The commit a branch is at on GitHub, as of the hub's last fetch, or null. */
  originHead(branch: BranchRef): Sha | null;
  /** Push commits to the runner's copy, each to the ref it is listed under. */
  sendCommits(stream: Duplex, commits: ReadonlyMap<string, Sha>): Promise<void>;
  /** Fetch one branch of a clone into the hub's own ref `into`, and answer with its commit. */
  fetchBranch(stream: Duplex, opts: { branch: BranchRef; into: string }): Promise<Sha>;
  /**
   * How many commits that `tips` lead to are not on GitHub, as of the hub's last
   * fetch. Null when the hub does not have them all, or when a tip is no commit.
   */
  countUnpublished(tips: readonly string[]): number | null;
  /** Push a commit that is in the hub to a branch on GitHub. */
  publish(opts: { commit: Sha; branch: BranchRef; withLease?: boolean }): void;
  /** Drop one of the hub's own refs. */
  dropRef(ref: string): void;
};

function runOverStream(
  args: readonly string[],
  opts: { readonly cwd: string; readonly stream: Duplex; readonly timeoutMs: number },
): Promise<void> {
  const { cwd, stream, timeoutMs } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "pipe"],
    });
    const toGit = child.stdio[3] as Duplex;
    toGit.allowHalfOpen = true;
    toGit.on("error", () => {});
    stream.on("error", () => {});
    stream.pipe(toGit);
    toGit.pipe(stream);
    stream.on("close", () => toGit.end());

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    }, timeoutMs);
    const stderr: Buffer[] = [];
    child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
    const settle = (error?: Error): void => {
      clearTimeout(timer);
      stream.destroy();
      if (error === undefined) resolve();
      else reject(error);
    };
    child.on("error", settle);
    child.on("exit", () => {
      stream.destroy();
      toGit.destroy();
    });
    child.on("close", (code) => {
      const command = `git ${args.join(" ")}`;
      if (timedOut) return settle(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
      if (code === 0) return settle();
      const said = Buffer.concat(stderr).toString("utf8").trim();
      settle(new Error(`Command failed: ${command} (exit ${code})\n${said}`));
    });
  });
}

/** The hub at `repoDir`. `token` authenticates pushes to GitHub, and is read on every call. */
export function createCloneHub(opts: {
  readonly repoDir: string;
  readonly token: () => string | undefined;
  readonly git?: GitRunner;
  readonly limits?: Partial<TransferLimits>;
}): CloneHub {
  const { repoDir, limits = {} } = opts;
  const { fetchMs = FETCH_TIMEOUT_MS, pushMs = PUSH_TIMEOUT_MS } = limits;
  const git = withGitHubAuth(opts.git ?? defaultGit, opts.token);
  const ask = (args: readonly string[]): string =>
    git([...NO_HOOKS, ...args], { cwd: repoDir, stdio: "pipe" }).trim();
  const commitAt = (ref: string): Sha =>
    asSha(ask(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]));

  return {
    commitAt,
    originHead: (branch) => {
      try {
        return originBranchSha(repoDir, branch, git);
      } catch (error) {
        if (error instanceof BranchNotOnOriginError) return null;
        throw error;
      }
    },
    sendCommits: async (stream, commits) => {
      const refspecs = [...commits].map(([ref, commit]) => `+${commit}:${ref}`);
      await runOverStream(
        [...NO_HOOKS, "push", "--quiet", "--recurse-submodules=no", OVER_THE_STREAM, ...refspecs],
        { cwd: repoDir, stream, timeoutMs: pushMs },
      );
    },
    fetchBranch: async (stream, { branch, into }) => {
      const options = [
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
      ];
      await runOverStream(
        [
          ...NO_HOOKS,
          ...CHECK_OBJECTS,
          "fetch",
          ...options,
          OVER_THE_STREAM,
          `+refs/heads/${branch}:${into}`,
        ],
        { cwd: repoDir, stream, timeoutMs: fetchMs },
      );
      return commitAt(into);
    },
    countUnpublished: (tips) => {
      if (!tips.every((tip) => FULL_SHA.test(tip))) return null;
      try {
        const onGitHub = ["--not", "--remotes=origin", "--tags"];
        const commits = tips.map((tip) => `${tip}^{commit}`);
        return Number(ask(["rev-list", "--count", ...commits, ...onGitHub]));
      } catch {
        return null;
      }
    },
    publish: ({ commit, branch, withLease = false }) => {
      git(
        [
          ...NO_HOOKS,
          "push",
          ...(withLease ? ["--force-with-lease"] : []),
          "origin",
          `${commit}:refs/heads/${branch}`,
        ],
        { cwd: repoDir, stdio: "inherit" },
      );
    },
    dropRef: (ref) => void ask(["update-ref", "-d", ref]),
  };
}
