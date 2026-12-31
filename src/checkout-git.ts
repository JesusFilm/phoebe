import { inShell, type StartProcess } from "./execution-backend.ts";

/**
 * Runs git in one unit's checkout, through the unit's execution, and resolves
 * with its stdout. Rejects with git's stderr when it exits non-zero, cannot be
 * started, or outlives `timeoutMs`.
 */
export type CheckoutGit = (
  args: readonly string[],
  opts?: {
    /** Set on this one git process, over the environment the checkout's git has. */
    env?: Readonly<Record<string, string>>;
    timeoutMs?: number;
  },
) => Promise<string>;

const GIT_KILL_GRACE_MS = 5_000;

/** Runs a shell script in the checkout, with `args` as `$1` and on, and rejects as {@link CheckoutGit} does. */
export type CheckoutShell = (script: string, args: readonly string[]) => Promise<string>;

/** A unit's checkout, and how commands start in it. `env` is read for every command. */
export type CheckoutPlace = {
  start: StartProcess;
  dir: string;
  env: () => Readonly<NodeJS.ProcessEnv>;
};

/** Git in one checkout. */
export function checkoutGit(place: CheckoutPlace): CheckoutGit {
  return (args, opts) => runInCheckout(place, { file: "git", args }, opts);
}

/** A shell in one checkout. */
export function checkoutShell(place: CheckoutPlace): CheckoutShell {
  return (script, args) => {
    const { file, args: scriptArgs } = inShell(script);
    return runInCheckout(place, { file, args: [...scriptArgs, "sh", ...args] });
  };
}

function runInCheckout(
  place: CheckoutPlace,
  { file, args }: { file: string; args: readonly string[] },
  { env, timeoutMs }: NonNullable<Parameters<CheckoutGit>[1]> = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const command = `${file} ${args.join(" ")}`;
    const child = place.start({
      file,
      args,
      cwd: place.dir,
      env: { ...place.env(), ...env },
      stdin: "none",
      sigterm: "tree",
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));

    let timedOut: Error | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const error = new Error(`Command timed out after ${timeoutMs}ms: ${command}`);
            timedOut = error;
            child.kill("SIGTERM");
            escalation = setTimeout(() => {
              child.kill("SIGKILL");
              reject(error);
            }, GIT_KILL_GRACE_MS);
          }, timeoutMs);
    const clearTimers = (): void => {
      clearTimeout(timer);
      clearTimeout(escalation);
    };

    child.on("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimers();
      if (timedOut !== null) return reject(timedOut);
      if (code === 0) return resolve(Buffer.concat(stdout).toString("utf8"));
      const ending = code === null ? `killed with ${signal}` : `exit ${code}`;
      const said = Buffer.concat(stderr).toString("utf8").trim();
      reject(new Error(`Command failed: ${command} (${ending})${said ? `\n${said}` : ""}`));
    });
  });
}

/** How many commits `range` holds. */
export async function commitCount(git: CheckoutGit, range: string): Promise<number> {
  return Number((await git(["rev-list", "--count", range])).trim());
}

/** How many paths `git status --porcelain` reports as changed in the checkout. */
export async function dirtyFileCount(git: CheckoutGit): Promise<number> {
  const status = await git(["status", "--porcelain"]);
  return status.split("\n").filter((line) => line.trim().length > 0).length;
}

/** The checkout's branch, null when detached, and its commit. Null for what git cannot say. */
export async function readCheckoutHead(
  git: CheckoutGit,
): Promise<{ branch: string | null; sha: string | null }> {
  const read = async (args: string[]): Promise<string | null> => {
    try {
      const out = (await git(args)).trim();
      return out === "" ? null : out;
    } catch {
      return null;
    }
  };
  const sha = await read(["rev-parse", "HEAD"]);
  const branch = sha === null ? null : await read(["rev-parse", "--abbrev-ref", "HEAD"]);
  return { sha, branch: branch === "HEAD" ? null : branch };
}

export type TrailerRewriteOutcome = "rewritten" | "nothing" | "skipped-merges" | "failed";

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
 * Credit is best-effort. A range holding a merge commit is left alone (a rebase
 * would flatten it) and reported as `skipped-merges`; a rebase that fails
 * midway is aborted so HEAD is exactly what the agent left, and reported as
 * `failed`.
 */
export async function appendTrailerToCommits(
  git: CheckoutGit,
  opts: { baseRef: string; trailer: string },
): Promise<TrailerRewriteOutcome> {
  const range = `${opts.baseRef}..HEAD`;
  if ((await commitCount(git, range)) === 0) return "nothing";
  const merges = Number((await git(["rev-list", "--count", "--merges", range])).trim());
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
    shellQuote(opts.trailer),
  ].join(" ");
  try {
    await git(["rebase", "--no-verify", "--autostash", "--exec", amend, opts.baseRef]);
    return "rewritten";
  } catch {
    try {
      await git(["rebase", "--abort"]);
    } catch {}
    return "failed";
  }
}
