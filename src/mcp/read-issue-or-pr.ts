import { createAsyncGh, type AsyncGh } from "./unit-github.ts";
import {
  UNIT_TOOL_READ_TIMEOUT_MS,
  UNIT_TOOL_TEXT_CAP_BYTES,
  type UnitToolDefinition,
} from "./unit-tool.ts";

export const READ_ISSUE_OR_PR_TOOL = "read_issue_or_pr";

const PAGE_BYTES = UNIT_TOOL_TEXT_CAP_BYTES - 1024;

const QUERY = `query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    issueOrPullRequest(number:$number) {
      __typename
      ... on Issue {
        title url body closedAt author { login } labels(first:50) { nodes { name } }
        issueState: state stateReason
        comments(last:100) { ...comments }
      }
      ... on PullRequest {
        title url body closedAt author { login } labels(first:50) { nodes { name } }
        prState: state isDraft mergedAt mergeCommit { oid } headRefName baseRefName
        comments(last:100) { ...comments }
        reviews(last:100) { totalCount nodes { state submittedAt body author { login } } }
        reviewThreads(last:100) {
          totalCount
          nodes {
            isResolved isOutdated path line originalLine
            comments(first:50) { totalCount nodes { createdAt body author { login } } }
          }
        }
        commits(last:100) {
          totalCount
          nodes { commit { oid messageHeadline committedDate author { name email } } }
        }
      }
    }
  }
}
fragment comments on IssueCommentConnection {
  totalCount nodes { createdAt body author { login } }
}`;

type Author = { login: string } | null;
type Listed<T> = { totalCount: number; nodes: T[] };
type Remark = { createdAt: string; body: string; author: Author };

type Conversation = {
  title: string;
  url: string;
  body: string;
  closedAt: string | null;
  author: Author;
  labels: { nodes: Array<{ name: string }> } | null;
  comments: Listed<Remark>;
};

type Issue = Conversation & {
  __typename: "Issue";
  issueState: string;
  stateReason: string | null;
};

type PullRequest = Conversation & {
  __typename: "PullRequest";
  prState: string;
  isDraft: boolean;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  headRefName: string;
  baseRefName: string;
  reviews: Listed<{
    state: string;
    submittedAt: string | null;
    body: string;
    author: Author;
  }> | null;
  reviewThreads: Listed<{
    isResolved: boolean;
    isOutdated: boolean;
    path: string;
    line: number | null;
    originalLine: number | null;
    comments: Listed<Remark>;
  }>;
  commits: Listed<{
    commit: {
      oid: string;
      messageHeadline: string;
      committedDate: string;
      author: { name: string | null; email: string | null } | null;
    };
  }>;
};

const by = (author: Author): string => author?.login ?? "(deleted account)";

const said = ({ author, createdAt, body }: Remark): string =>
  `--- ${by(author)} at ${createdAt}\n${body}`;

function counted({ totalCount, nodes }: Listed<unknown>, shown: "newest" | "oldest"): string {
  return totalCount > nodes.length
    ? `the ${shown} ${nodes.length} of ${totalCount}`
    : String(totalCount);
}

function section<T>(title: string, listed: Listed<T>, render: (node: T) => string): string[] {
  if (listed.totalCount === 0) return [];
  return [`## ${title} (${counted(listed, "newest")})`, ...listed.nodes.map(render)];
}

function reviewThread(thread: PullRequest["reviewThreads"]["nodes"][number]): string {
  const line = thread.line ?? thread.originalLine;
  const at = `${thread.path}${line === null ? "" : `:${line}`}`;
  const state = `${thread.isResolved ? "resolved" : "open"}${thread.isOutdated ? ", outdated" : ""}`;
  const count = `comments: ${counted(thread.comments, "oldest")}`;
  return [`### ${at} (${state}, ${count})`, ...thread.comments.nodes.map(said)].join("\n");
}

function pullRequestFacts(pr: PullRequest): string[] {
  return [
    `state: ${pr.prState.toLowerCase()}${pr.isDraft ? " (draft)" : ""}`,
    ...(pr.mergedAt !== null ? [`merged: ${pr.mergedAt}`] : []),
    ...(pr.mergeCommit !== null ? [`merge commit: ${pr.mergeCommit.oid}`] : []),
    `head: ${pr.headRefName}`,
    `base: ${pr.baseRefName}`,
  ];
}

function issueFacts(issue: Issue): string[] {
  const reason = issue.stateReason === null ? "" : ` (${issue.stateReason.toLowerCase()})`;
  return [`state: ${issue.issueState.toLowerCase()}${reason}`];
}

function pullRequestSections(pr: PullRequest): string[] {
  const reviews = pr.reviews ?? { totalCount: 0, nodes: [] };
  return [
    ...section("Commits", pr.commits, ({ commit }) => {
      const { name, email } = commit.author ?? {};
      const who = `${name ?? "(unknown)"} <${email ?? ""}>`;
      return `${commit.oid} ${commit.committedDate} ${who} ${commit.messageHeadline}`;
    }),
    ...section(
      "Reviews",
      reviews,
      ({ author, state, submittedAt, body }) =>
        `--- ${by(author)}: ${state.toLowerCase()} at ${submittedAt ?? "(not submitted)"}\n${body}`,
    ),
    ...section("Review threads", pr.reviewThreads, reviewThread),
  ];
}

function describe(number: number, item: Issue | PullRequest): string {
  const isPr = item.__typename === "PullRequest";
  const labels = (item.labels?.nodes ?? []).map((label) => label.name).join(", ");
  const facts = [
    `${isPr ? "PR" : "issue"} #${number}: ${item.title}`,
    `url: ${item.url}`,
    ...(isPr ? pullRequestFacts(item) : issueFacts(item)),
    ...(item.closedAt !== null ? [`closed: ${item.closedAt}`] : []),
    `author: ${by(item.author)}`,
    `labels: ${labels || "(none)"}`,
  ].join("\n");
  return [
    facts,
    item.body || "(empty body)",
    ...(isPr ? pullRequestSections(item) : []),
    ...section("Comments", item.comments, said),
  ].join("\n\n");
}

function pagesOf(text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  const pages: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + PAGE_BYTES, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    pages.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return pages;
}

function pageOf(text: string, wanted: number): string {
  const pages = pagesOf(text);
  const page = pages[wanted - 1];
  if (page === undefined) {
    throw new Error(`page must be from 1 to ${pages.length} (got ${wanted})`);
  }
  if (pages.length === 1) return page;
  const next = wanted < pages.length ? ` Pass page: ${wanted + 1} for more.` : "";
  return `${page}\n\n[phoebe: page ${wanted} of ${pages.length}.${next}]`;
}

/**
 * A unit tool that reads any issue or pull request of the tenant's repository
 * by its number, for a kind whose agents follow references. It writes nothing.
 * `ghFor` makes the `gh` runner from the engine's environment.
 */
export function readIssueOrPrTool(
  ghFor: (env: NodeJS.ProcessEnv) => AsyncGh = createAsyncGh,
): UnitToolDefinition {
  return {
    name: READ_ISSUE_OR_PR_TOOL,
    description:
      "Read one issue or pull request of this repository by its number: title, state, labels, body and comments. For a pull request also its commits, reviews and review threads. A long one comes in pages.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", description: "The issue or pull request number." },
        page: { type: "integer", description: "Which page of a long one to read. Defaults to 1." },
      },
      required: ["number"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    async handler(args, ctx) {
      const number = args["number"] as number;
      const [owner = "", repo = ""] = ctx.repo.split("/");
      const fields = ["-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`];
      const answer = JSON.parse(
        await ghFor(ctx.env)(["api", "graphql", ...fields, "-f", `query=${QUERY}`], {
          signal: ctx.signal,
        }),
      ) as { data: { repository: { issueOrPullRequest: Issue | PullRequest | null } } };
      const item = answer.data.repository.issueOrPullRequest;
      if (item === null) throw new Error(`${ctx.repo} has no issue or pull request #${number}`);
      return pageOf(describe(number, item), (args["page"] as number | undefined) ?? 1);
    },
  };
}
