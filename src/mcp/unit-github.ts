import { spawn } from "node:child_process";

const GH_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Runs `gh` without blocking the engine's event loop, so a deadline can stop it. */
export type AsyncGh = (
  args: readonly string[],
  opts: { signal: AbortSignal; input?: string },
) => Promise<string>;

/**
 * The real {@link AsyncGh}: `gh` as a child process with the engine's live `env`.
 * A failure carries `gh`'s `stderr`, which `classifyGhError` reads. A `gh` that
 * exits before it reads its input is judged by its exit, not by the broken pipe.
 */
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
        const message = `gh ${args[0] ?? ""} failed: ${stderr || `exit ${code ?? "signal"}`}`;
        reject(Object.assign(new Error(message), { stderr }));
      });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin.end(input ?? "");
    });
}

export type UnitIssue = {
  number: number;
  title: string;
  body: string;
  state: string;
  author: string | null;
  assignees: string[];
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

export type UnitReviewComment = { author: string | null; createdAt: string; body: string };

export type UnitReviewThread = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  comments: UnitReviewComment[];
};

/** The Actions job behind a check run: which workflow run it belongs to, on which commit. */
export type UnitCheckJob = { runId: number; headSha: string };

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
  /** Post a comment, and return its page on GitHub. */
  postComment(number: number, body: string, signal: AbortSignal): Promise<string | undefined>;
  editIssueBody(number: number, body: string, signal: AbortSignal): Promise<void>;
  closeIssue(number: number, signal: AbortSignal): Promise<void>;
  createIssue(
    opts: { title: string; body: string },
    signal: AbortSignal,
  ): Promise<{ number: number; url: string }>;
  addLabels(number: number, labels: readonly string[], signal: AbortSignal): Promise<void>;
  retitlePull(number: number, title: string, signal: AbortSignal): Promise<void>;
  /** Every review thread on a PR, resolved ones included, across every page. */
  reviewThreads(prNumber: number, signal: AbortSignal): Promise<UnitReviewThread[]>;
  replyToReviewThread(threadId: string, body: string, signal: AbortSignal): Promise<void>;
  resolveReviewThread(threadId: string, signal: AbortSignal): Promise<void>;
  checkJob(checkRunId: number, signal: AbortSignal): Promise<UnitCheckJob>;
  rerunFailedJobs(workflowRunId: number, signal: AbortSignal): Promise<void>;
};

const REVIEW_THREADS_QUERY = `
query($owner:String!,$name:String!,$pr:Int!,$endCursor:String) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$pr) {
      reviewThreads(first:50, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first:50) { nodes { author { login } body createdAt } }
        }
      }
    }
  }
}`;

const REVIEW_THREADS_JQ =
  ".data.repository.pullRequest.reviewThreads" +
  ' | if (.pageInfo.hasNextPage | type) != "boolean" then error("page without pageInfo") else . end' +
  " | .nodes[]" +
  " | {id, isResolved, isOutdated, path, line, originalLine," +
  ' comments: [.comments.nodes[] | {author: .author.login, createdAt, body: (.body // "")}]}';

const REPLY_MUTATION = `
mutation($threadId:ID!,$body:String!) {
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) {
    comment { id }
  }
}`;

const RESOLVE_MUTATION = `
mutation($threadId:ID!) {
  resolveReviewThread(input:{threadId:$threadId}) { thread { id isResolved } }
}`;

function jsonLines<T>(text: string): T[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/** {@link UnitToolGitHub} over `gh api` for `repoSlug`. */
export function createUnitToolGitHub(repoSlug: string, gh: AsyncGh): UnitToolGitHub {
  const repo = `repos/${repoSlug}`;
  const [owner = "", name = ""] = repoSlug.split("/");
  const send = async (
    method: "POST" | "PATCH",
    path: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<string> =>
    gh(["api", "--method", method, `${repo}/${path}`, "--input", "-"], {
      signal,
      input: JSON.stringify(payload),
    });
  return {
    async issue(number, signal) {
      const raw = JSON.parse(await gh(["api", `${repo}/issues/${number}`], { signal })) as {
        number: number;
        title: string;
        body: string | null;
        state: string;
        user: { login: string } | null;
        assignees?: Array<{ login: string }> | null;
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
        assignees: (raw.assignees ?? []).map((assignee) => assignee.login),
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
      const out = await gh(
        [
          "api",
          "--method",
          "POST",
          `${repo}/issues/${number}/comments`,
          "--input",
          "-",
          "--jq",
          ".html_url",
        ],
        { signal, input: JSON.stringify({ body }) },
      );
      return out.trim() || undefined;
    },
    async editIssueBody(number, body, signal) {
      await send("PATCH", `issues/${number}`, { body }, signal);
    },
    async closeIssue(number, signal) {
      await send(
        "PATCH",
        `issues/${number}`,
        { state: "closed", state_reason: "completed" },
        signal,
      );
    },
    async createIssue(opts, signal) {
      const raw = JSON.parse(
        await send("POST", "issues", { title: opts.title, body: opts.body }, signal),
      ) as { number: number; html_url: string };
      return { number: raw.number, url: raw.html_url };
    },
    async addLabels(number, labels, signal) {
      await send("POST", `issues/${number}/labels`, { labels }, signal);
    },
    async retitlePull(number, title, signal) {
      await send("PATCH", `pulls/${number}`, { title }, signal);
    },
    async reviewThreads(prNumber, signal) {
      const out = await gh(
        [
          "api",
          "graphql",
          "--paginate",
          "-F",
          `owner=${owner}`,
          "-F",
          `name=${name}`,
          "-F",
          `pr=${prNumber}`,
          "-f",
          `query=${REVIEW_THREADS_QUERY}`,
          "--jq",
          REVIEW_THREADS_JQ,
        ],
        { signal },
      );
      return jsonLines<UnitReviewThread>(out);
    },
    async replyToReviewThread(threadId, body, signal) {
      await gh(
        [
          "api",
          "graphql",
          "-f",
          `threadId=${threadId}`,
          "-f",
          `body=${body}`,
          "-f",
          `query=${REPLY_MUTATION}`,
        ],
        { signal },
      );
    },
    async resolveReviewThread(threadId, signal) {
      await gh(
        ["api", "graphql", "-f", `threadId=${threadId}`, "-f", `query=${RESOLVE_MUTATION}`],
        { signal },
      );
    },
    async checkJob(checkRunId, signal) {
      const raw = JSON.parse(
        await gh(["api", `${repo}/actions/jobs/${checkRunId}`], { signal }),
      ) as {
        run_id: number;
        head_sha: string;
      };
      return { runId: raw.run_id, headSha: raw.head_sha };
    },
    async rerunFailedJobs(workflowRunId, signal) {
      await gh(
        ["api", "--method", "POST", `${repo}/actions/runs/${workflowRunId}/rerun-failed-jobs`],
        {
          signal,
        },
      );
    },
  };
}
