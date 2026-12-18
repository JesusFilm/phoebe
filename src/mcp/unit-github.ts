import { spawn } from "node:child_process";

const GH_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Runs `gh` without blocking the engine's event loop, so a deadline can stop it. */
export type AsyncGh = (
  args: readonly string[],
  opts: { signal: AbortSignal; input?: string },
) => Promise<string>;

/** The real {@link AsyncGh}: `gh` as a child process with the engine's live `env`. */
export function createAsyncGh(env: NodeJS.ProcessEnv): AsyncGh {
  return (args, { signal, input }) =>
    new Promise((resolve, reject) => {
      const child = spawn("gh", [...args], {
        env,
        signal,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > GH_MAX_OUTPUT_BYTES) {
          child.kill("SIGKILL");
          return;
        }
        out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) {
          resolve(Buffer.concat(out).toString("utf8"));
          return;
        }
        const stderr = Buffer.concat(err).toString("utf8").trim();
        reject(new Error(`gh ${args[0] ?? ""} failed: ${stderr || `exit ${code ?? "signal"}`}`));
      });
      child.stdin.on("error", reject);
      child.stdin.end(input ?? "");
    });
}

export type UnitIssue = {
  number: number;
  title: string;
  body: string;
  state: string;
  author: string | null;
  labels: string[];
  url: string;
  isPullRequest: boolean;
};

export type UnitPull = {
  number: number;
  headRef: string;
  headSha: string;
  baseRef: string;
  draft: boolean;
  mergeable: boolean | null;
};

export type UnitComment = { author: string | null; createdAt: string; body: string };

export type UnitCheckRun = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
};

/**
 * The GitHub reads and writes the shared unit tools make, all against one
 * repository. Every method takes the call's signal so a tool deadline stops
 * the `gh` child.
 */
export type UnitToolGitHub = {
  issue(number: number, signal: AbortSignal): Promise<UnitIssue>;
  pull(number: number, signal: AbortSignal): Promise<UnitPull>;
  comments(number: number, signal: AbortSignal): Promise<UnitComment[]>;
  checkRuns(sha: string, signal: AbortSignal): Promise<UnitCheckRun[]>;
  /** The log of the Actions job behind a check run. */
  checkRunLog(checkRunId: number, signal: AbortSignal): Promise<string>;
  postComment(number: number, body: string, signal: AbortSignal): Promise<void>;
};

function jsonLines<T>(text: string): T[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/** {@link UnitToolGitHub} over `gh api` for `repoSlug`. */
export function createUnitToolGitHub(repoSlug: string, gh: AsyncGh): UnitToolGitHub {
  const repo = `repos/${repoSlug}`;
  return {
    async issue(number, signal) {
      const raw = JSON.parse(await gh(["api", `${repo}/issues/${number}`], { signal })) as {
        number: number;
        title: string;
        body: string | null;
        state: string;
        user: { login: string } | null;
        labels: Array<{ name: string }>;
        html_url: string;
        pull_request?: unknown;
      };
      return {
        number: raw.number,
        title: raw.title,
        body: raw.body ?? "",
        state: raw.state,
        author: raw.user?.login ?? null,
        labels: raw.labels.map((label) => label.name),
        url: raw.html_url,
        isPullRequest: raw.pull_request !== undefined,
      };
    },
    async pull(number, signal) {
      const raw = JSON.parse(await gh(["api", `${repo}/pulls/${number}`], { signal })) as {
        number: number;
        head: { ref: string; sha: string };
        base: { ref: string };
        draft?: boolean;
        mergeable: boolean | null;
      };
      return {
        number: raw.number,
        headRef: raw.head.ref,
        headSha: raw.head.sha,
        baseRef: raw.base.ref,
        draft: raw.draft ?? false,
        mergeable: raw.mergeable,
      };
    },
    async comments(number, signal) {
      const out = await gh(
        [
          "api",
          "--paginate",
          `${repo}/issues/${number}/comments?per_page=100`,
          "--jq",
          '.[] | {author: .user.login, createdAt: .created_at, body: (.body // "")}',
        ],
        { signal },
      );
      return jsonLines<UnitComment>(out);
    },
    async checkRuns(sha, signal) {
      const out = await gh(
        [
          "api",
          "--paginate",
          `${repo}/commits/${sha}/check-runs?per_page=100`,
          "--jq",
          ".check_runs[] | {id, name, status, conclusion, url: .html_url}",
        ],
        { signal },
      );
      return jsonLines<UnitCheckRun>(out);
    },
    checkRunLog(checkRunId, signal) {
      return gh(["api", `${repo}/actions/jobs/${checkRunId}/logs`], { signal });
    },
    async postComment(number, body, signal) {
      await gh(["api", "--method", "POST", `${repo}/issues/${number}/comments`, "--input", "-"], {
        signal,
        input: JSON.stringify({ body }),
      });
    },
  };
}
