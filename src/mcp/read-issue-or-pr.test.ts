import { describe, expect, test } from "vite-plus/test";
import { stubKindGitHub } from "../github-stub.ts";
import { readIssueOrPrTool } from "./read-issue-or-pr.ts";
import { UNIT_TOOL_TEXT_CAP_BYTES, type UnitToolContext } from "./unit-tool.ts";

const none = { totalCount: 0, nodes: [] };
const alice = { login: "alice" };
const remark = (body: string) => ({ createdAt: "2026-12-02T00:00:00Z", body, author: alice });

const issue = {
  __typename: "Issue",
  title: "Fix the widget",
  url: "https://github.com/acme/widget/issues/88",
  body: "The widget is broken.",
  closedAt: "2026-12-03T00:00:00Z",
  author: null,
  labels: { nodes: [{ name: "bug" }, { name: "ready-for-agent" }] },
  issueState: "CLOSED",
  stateReason: "NOT_PLANNED",
  comments: { totalCount: 1, nodes: [remark("Works here.")] },
};

const pullRequest = {
  __typename: "PullRequest",
  title: "Mend the widget",
  url: "https://github.com/acme/widget/pull/12",
  body: "",
  closedAt: "2026-12-03T00:00:00Z",
  author: alice,
  labels: { nodes: [] },
  prState: "MERGED",
  isDraft: false,
  mergedAt: "2026-12-03T00:00:00Z",
  mergeCommit: { oid: "c0ffee" },
  headRefName: "phoebe/issue-88",
  baseRefName: "main",
  comments: none,
  reviews: {
    totalCount: 1,
    nodes: [
      {
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-12-02T00:00:00Z",
        body: "Use pnpm.",
        author: alice,
      },
    ],
  },
  reviewThreads: {
    totalCount: 140,
    nodes: [
      {
        isResolved: false,
        isOutdated: true,
        path: "src/a.ts",
        line: null,
        originalLine: 9,
        comments: { totalCount: 1, nodes: [remark("Off by one.")] },
      },
    ],
  },
  commits: {
    totalCount: 1,
    nodes: [
      {
        commit: {
          oid: "abc123",
          messageHeadline: "Correct the build command",
          committedDate: "2026-12-02T00:00:00Z",
          author: { name: "Alice", email: "alice@example.com" },
        },
      },
    ],
  },
};

function reading(item: unknown) {
  const calls: (readonly string[])[] = [];
  const tokens: unknown[] = [];
  const tool = readIssueOrPrTool((env) => async (args) => {
    calls.push(args);
    tokens.push(env["GH_TOKEN"]);
    return JSON.stringify({ data: { repository: { issueOrPullRequest: item } } });
  });
  const ctx: UnitToolContext = {
    repo: "acme/widget",
    pipeline: "observe",
    kind: "observer",
    ref: "observer",
    target: null,
    env: { GH_TOKEN: "t" },
    github: stubKindGitHub(),
    signal: new AbortController().signal,
    log: () => {},
  };
  return {
    calls,
    tokens,
    read: async (args: Record<string, unknown>) => (await tool.handler(args, ctx)) as string,
  };
}

describe("read_issue_or_pr", () => {
  test("shows an issue with why it closed and what was said on it", async () => {
    const { read, calls, tokens } = reading(issue);
    expect(await read({ number: 88 })).toBe(
      [
        "issue #88: Fix the widget",
        "url: https://github.com/acme/widget/issues/88",
        "state: closed (not_planned)",
        "closed: 2026-12-03T00:00:00Z",
        "author: (deleted account)",
        "labels: bug, ready-for-agent",
        "",
        "The widget is broken.",
        "",
        "## Comments (1)",
        "",
        "--- alice at 2026-12-02T00:00:00Z",
        "Works here.",
      ].join("\n"),
    );
    expect(calls[0]).toEqual(
      expect.arrayContaining(["owner=acme", "repo=widget", "-F", "number=88"]),
    );
    expect(tokens).toEqual(["t"]);
  });

  test("shows a pull request with its commits, reviews and review threads", async () => {
    const text = await reading(pullRequest).read({ number: 12 });
    expect(text).toContain("PR #12: Mend the widget");
    expect(text).toContain("state: merged\nmerged: 2026-12-03T00:00:00Z\nmerge commit: c0ffee");
    expect(text).toContain(
      "abc123 2026-12-02T00:00:00Z Alice <alice@example.com> Correct the build command",
    );
    expect(text).toContain("--- alice: changes_requested at 2026-12-02T00:00:00Z\nUse pnpm.");
    expect(text).toContain("## Review threads (the newest 1 of 140)");
    expect(text).toContain(
      "### src/a.ts:9 (open, outdated, comments: 1)\n--- alice at 2026-12-02T00:00:00Z\nOff by one.",
    );
    expect(text).not.toContain("## Comments");
  });

  test("a long one comes in pages that together hold all of it", async () => {
    const body = "é".repeat(UNIT_TOOL_TEXT_CAP_BYTES);
    const { read } = reading({ ...issue, body });
    const pages = await Promise.all([1, 2, 3].map((page) => read({ number: 88, page })));
    for (const page of pages) {
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(UNIT_TOOL_TEXT_CAP_BYTES);
    }
    expect(pages[0]).toContain("[phoebe: page 1 of 3. Pass page: 2 for more.]");
    expect(pages[2]).toMatch(/Works here\.\n\n\[phoebe: page 3 of 3\.\]$/);
    const whole = pages.map((page) => page.replace(/\n\n\[phoebe: page [^\]]*\]$/, "")).join("");
    expect(whole).toContain(body);
    await expect(read({ number: 88, page: 4 })).rejects.toThrow("page must be from 1 to 3");
    await expect(read({ number: 88, page: 0 })).rejects.toThrow("page must be from 1 to 3");
  });

  test("a number that names nothing is an error the agent can read", async () => {
    await expect(reading(null).read({ number: 5 })).rejects.toThrow(
      "acme/widget has no issue or pull request #5",
    );
  });
});
