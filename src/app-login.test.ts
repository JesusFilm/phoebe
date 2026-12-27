import { describe, expect, test } from "vite-plus/test";
import { BLOCKED_MARKER, hasLiveBlockedMarker } from "./blocked.ts";
import { asPrNumber } from "./branded.ts";
import { resolveConfig } from "./config-schema.ts";
import { createGitHubClient, type GhExecutor, type GitHubClient } from "./github-client.ts";
import { hasNewNonPhoebeReviewActivity } from "./orchestrator.ts";
import {
  buildUnitTimeoutMarker,
  decideTimeoutRecord,
  loginMismatchWarning,
  type BadRunEvidence,
} from "./quarantine.ts";

const SLUG = "phoebe-app";
const APP_LOGIN = "phoebe-app[bot]";

type Account = { name: string; bot: boolean };
const APP: Account = { name: SLUG, bot: true };
const NAMESAKE: Account = { name: SLUG, bot: false };
const PERSON: Account = { name: "ada", bot: false };

type Posted = { body: string; by: Account; createdAt: string };

function commentAt(n: number, by: Account, body: string): Posted {
  return { body, by, createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString() };
}

function githubWithThread(thread: readonly Posted[], prAuthor: Account = APP): GitHubClient {
  const graphqlAuthor = (by: Account, query: string) => ({
    login: by.name,
    ...(query.includes("__typename") ? { __typename: by.bot ? "Bot" : "User" } : {}),
  });
  const cliAuthor = (by: Account) => ({
    login: by.bot ? `app/${by.name}` : by.name,
    is_bot: by.bot,
  });
  const comments = (query: string) =>
    thread.map(({ body, by, createdAt }) => ({
      body,
      createdAt,
      author: graphqlAuthor(by, query),
    }));
  const exec: GhExecutor = (args) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("reviewThreads")) {
      const reviewThreads = {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: comments(query) } }],
      };
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } });
    }
    if (query !== "") {
      const everyPage =
        args.includes("--paginate") &&
        query.includes("after:$endCursor") &&
        query.includes("pageInfo { hasNextPage endCursor }");
      return comments(query)
        .slice(0, everyPage ? undefined : 100)
        .map((comment) => `${JSON.stringify(comment)}\n`)
        .join("");
    }
    if (args[0] === "api") {
      return JSON.stringify(
        [...thread].reverse().map(({ body, by, createdAt }) => ({
          body,
          created_at: createdAt,
          user: {
            login: by.bot ? `${by.name}[bot]` : by.name,
            type: by.bot ? "Bot" : "User",
          },
        })),
      );
    }
    if (args[1] === "list") {
      return JSON.stringify([
        {
          number: 5,
          headRefName: "phoebe/issue-5",
          isDraft: false,
          isCrossRepository: false,
          labels: [],
          author: cliAuthor(prAuthor),
        },
      ]);
    }
    return JSON.stringify({
      body: "The ticket.",
      headRefOid: "abc",
      commits: [],
      comments: comments(""),
      author: cliAuthor(prAuthor),
    });
  };
  return createGitHubClient({
    config: resolveConfig({
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      readyCommand: "npm run ready",
    }),
    env: {},
    internal: { exec, sleep: async () => {} },
  });
}

type ReadThread = (github: GitHubClient) => Pick<BadRunEvidence, "comments" | "extraActivityAt">;

function runsUntilQuarantine(opts: {
  account: Account;
  login: string;
  read: ReadThread;
}): number | null {
  const thread: Posted[] = [];
  for (let run = 1; run <= 10; run += 1) {
    thread.push(commentAt(thread.length, opts.account, "## Dropped\n\nNothing to do."));
    const { count, quarantine } = decideTimeoutRecord({
      ...opts.read(githubWithThread(thread)),
      phoebeLogin: opts.login,
      k: 3,
    });
    thread.push(commentAt(thread.length, opts.account, buildUnitTimeoutMarker(count)));
    if (quarantine) return run;
  }
  return null;
}

describe("an App login against the author shapes GitHub returns", () => {
  test.each<[string, ReadThread]>([
    ["an issue", (github) => github.issueTimeoutInputs(7)],
    ["a PR", (github) => github.prTimeoutInputs(asPrNumber(7))],
  ])("the App's own comments do not reset the quarantine count on %s", (_what, read) => {
    expect(runsUntilQuarantine({ account: APP, login: APP_LOGIN, read })).toBe(3);
  });

  test("a thread of more than one page is read to its end", () => {
    const thread = Array.from({ length: 150 }, (_, n) => commentAt(n, APP, `comment ${n}`));
    const github = githubWithThread(thread);

    expect(github.issueTimeoutInputs(7).comments.at(-1)?.body).toBe("comment 149");
    expect(github.prTimeoutInputs(asPrNumber(7)).comments).toHaveLength(150);
  });

  test("a PAT login still counts to quarantine the same way", () => {
    expect(
      runsUntilQuarantine({
        account: { name: "phoebe-user", bot: false },
        login: "phoebe-user",
        read: (github) => github.issueTimeoutInputs(7),
      }),
    ).toBe(3);
  });

  test("the App's blocked marker is live", () => {
    const github = githubWithThread([commentAt(0, APP, `Needs a person.\n\n${BLOCKED_MARKER}`)]);
    expect(hasLiveBlockedMarker(github.issueTimeoutInputs(7).comments, APP_LOGIN)).toBe(true);
  });

  test("a person whose username is the App's slug is not the App", () => {
    const github = githubWithThread([
      commentAt(0, APP, buildUnitTimeoutMarker(2)),
      commentAt(1, NAMESAKE, BLOCKED_MARKER),
    ]);
    const { comments } = github.issueTimeoutInputs(7);

    expect(comments.map((comment) => comment.authorLogin)).toEqual([APP_LOGIN, SLUG]);
    expect(hasLiveBlockedMarker(comments, APP_LOGIN)).toBe(false);
    expect(decideTimeoutRecord({ comments, phoebeLogin: APP_LOGIN, k: 3 }).count).toBe(1);
  });

  test("the App's review summary is recognised as its own", () => {
    const github = githubWithThread([commentAt(0, APP, "summary")]);
    expect(github.reviewSummaryComments(asPrNumber(7))[0]?.authorLogin).toBe(APP_LOGIN);
  });

  test("the App's own review replies are not new review activity", () => {
    const activity = (by: Account) =>
      hasNewNonPhoebeReviewActivity({
        threads: githubWithThread([commentAt(0, by, "Fixed.")]).reviewThreads(asPrNumber(7)),
        phoebeLogin: APP_LOGIN,
        watermark: null,
      });

    expect(activity(APP)).toBe(false);
    expect(activity(PERSON)).toBe(true);
  });

  test("a bot's PR and its review replies name one author", () => {
    const helper: Account = { name: "helper-app", bot: true };
    const github = githubWithThread([commentAt(0, helper, "Done.")], helper);
    const [pr] = github.listOpenPhoebePrs();

    expect(pr?.authorLogin).toBe("helper-app[bot]");
    expect(
      hasNewNonPhoebeReviewActivity({
        threads: github.reviewThreads(asPrNumber(5)),
        phoebeLogin: APP_LOGIN,
        authorLogin: pr?.authorLogin ?? null,
        watermark: null,
      }),
    ).toBe(false);
  });

  test("the boot check compares two logins in one form", () => {
    const github = githubWithThread([commentAt(0, APP, buildUnitTimeoutMarker(1))]);
    expect(loginMismatchWarning(APP_LOGIN, github.newestUnitMarkerAuthor())).toBeNull();
    expect(loginMismatchWarning(SLUG, github.newestUnitMarkerAuthor())).toContain(APP_LOGIN);
  });
});
