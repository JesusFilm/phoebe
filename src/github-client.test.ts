import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import { resolveConfig, type PhoebeUserConfig } from "./config-schema.ts";
import {
  createGhExecutor,
  createGitHubClient,
  type GhExecutor,
  type GitHubClient,
} from "./github-client.ts";
import { GitHubRateLimitError } from "./gh-error.ts";
import { buildUnitTimeoutMarker, decideTimeoutRecord } from "./quarantine.ts";

function minimalUser(): PhoebeUserConfig {
  return {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    readyCommand: "npm run ready",
  };
}

type Call = { args: readonly string[]; input?: string; inherit?: boolean };

function stubExec(replies: readonly string[]): { exec: GhExecutor; calls: Call[] } {
  const calls: Call[] = [];
  let n = 0;
  return {
    calls,
    exec: (args, opts) => {
      calls.push({ args, ...opts });
      return replies[n++] ?? "";
    },
  };
}

function clientWith(replies: readonly string[], overrides: Partial<PhoebeUserConfig> = {}) {
  const { exec, calls } = stubExec(replies);
  const github = createGitHubClient({
    config: resolveConfig({ ...minimalUser(), ...overrides }),
    env: {},
    internal: { exec, sleep: async () => {} },
  });
  return { github, calls };
}

function jsonFields(args: readonly string[]): string | undefined {
  const at = args.indexOf("--json");
  return at === -1 ? undefined : args[at + 1];
}

describe("GraphQL review-thread pagination", () => {
  function page(opts: {
    hasNextPage: boolean;
    endCursor: string | null;
    logins: readonly string[];
  }): string {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: opts.hasNextPage, endCursor: opts.endCursor },
              nodes: opts.logins.map((login) => ({
                isResolved: false,
                isOutdated: false,
                comments: { nodes: [{ createdAt: "2026-01-01T00:00:00Z", author: { login } }] },
              })),
            },
          },
        },
      },
    });
  }

  test("follows the cursor to the next page and concatenates every thread", () => {
    const { github, calls } = clientWith([
      page({ hasNextPage: true, endCursor: "CUR1", logins: ["alice"] }),
      page({ hasNextPage: false, endCursor: "CUR2", logins: ["bob", "carol"] }),
    ]);

    const threads = github.reviewThreads(asPrNumber(7));

    expect(calls).toHaveLength(2);
    expect(threads.map((t) => t.comments[0]?.authorLogin)).toEqual(["alice", "bob", "carol"]);
  });

  test("omits `after` on the first page and sends the previous cursor on the second", () => {
    const { github, calls } = clientWith([
      page({ hasNextPage: true, endCursor: "CUR1", logins: [] }),
      page({ hasNextPage: false, endCursor: null, logins: [] }),
    ]);

    github.reviewThreads(asPrNumber(7));

    const queryOf = (call: Call): string => {
      const at = call.args.findIndex((a) => a.startsWith("query="));
      return call.args[at] ?? "";
    };
    expect(queryOf(calls[0]!)).not.toContain("after:");
    expect(queryOf(calls[1]!)).toContain('after:"CUR1"');
    expect(queryOf(calls[1]!)).toContain('reviewThreads(first:100, after:"CUR1")');
  });

  test("passes owner, repo and PR number as typed GraphQL variables", () => {
    const { github, calls } = clientWith([
      page({ hasNextPage: false, endCursor: null, logins: [] }),
    ]);

    github.reviewThreads(asPrNumber(42));

    expect(calls[0]!.args).toEqual([
      "api",
      "graphql",
      "-f",
      expect.stringContaining("query=query($owner:String!,$repo:String!,$pr:Int!)"),
      "-f",
      "owner=acme",
      "-f",
      "repo=widget",
      "-F",
      "pr=42",
    ]);
  });

  test("a null comment author reads as no login rather than throwing", () => {
    const { github } = clientWith([
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    isResolved: true,
                    isOutdated: false,
                    comments: { nodes: [{ createdAt: "2026-01-01T00:00:00Z", author: null }] },
                  },
                ],
              },
            },
          },
        },
      }),
    ]);

    expect(github.reviewThreads(asPrNumber(1))[0]?.comments[0]?.authorLogin).toBeNull();
  });
});

type ArgvCase = {
  name: string;
  call: (g: GitHubClient) => void;
  replies: string[];
  fields?: string;
};

const ARGV_CASES: ArgvCase[] = [
  {
    name: "listReadyIssues",
    call: (g) => void g.listReadyIssues(),
    replies: ["[]"],
    fields: "number,title,body,labels,createdAt",
  },
  {
    name: "listResearchIssues",
    call: (g) => void g.listResearchIssues(),
    replies: ["[]"],
    fields: "number,title,body,labels,createdAt",
  },
  {
    name: "issueBody",
    call: (g) => void g.issueBody(1),
    replies: [JSON.stringify({ body: "" })],
    fields: "body",
  },
  {
    name: "listOpenPhoebePrs",
    call: (g) => void g.listOpenPhoebePrs(),
    replies: ["[]", "[]"],
    fields: "number,headRefName,isDraft,isCrossRepository,labels,author",
  },
  {
    name: "currentMergeInfo",
    call: (g) => void g.currentMergeInfo(asPrNumber(1)),
    replies: [
      JSON.stringify({
        number: 1,
        headRefName: "b",
        baseRefName: "main",
        headRefOid: "s",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
    ],
    fields: "number,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus",
  },
  {
    name: "prCommentBodies",
    call: (g) => void g.prCommentBodies(asPrNumber(1)),
    replies: [JSON.stringify({ comments: [] })],
    fields: "comments",
  },
  {
    name: "issueText",
    call: (g) => void g.issueText(1),
    replies: [JSON.stringify({ number: 1, title: "t", body: "b", labels: [], comments: [] })],
    fields: "number,title,body,labels,comments",
  },
  {
    name: "prText",
    call: (g) => void g.prText(asPrNumber(1)),
    replies: [JSON.stringify({ number: 1, title: "t", body: null })],
    fields: "number,title,body,headRefName,baseRefName,mergeable,mergeStateStatus",
  },
  {
    name: "recentPhoebePrs",
    call: (g) => void g.recentPhoebePrs(10),
    replies: ["[]"],
    fields: "number,title",
  },
  {
    name: "issueCommentBodies",
    call: (g) => void g.issueCommentBodies(1),
    replies: [JSON.stringify({ comments: [] })],
    fields: "comments",
  },
  {
    name: "commitCheckItems",
    call: (g) => void g.commitCheckItems(asSha("abc")),
    replies: ["[]"],
    fields: "workflowName,status,conclusion",
  },
  {
    name: "listQuarantinedIssues",
    call: (g) => void g.listQuarantinedIssues(),
    replies: ["[]"],
    fields: "number,body,comments",
  },
  {
    name: "listQuarantinedPrs",
    call: (g) => void g.listQuarantinedPrs(),
    replies: ["[]"],
    fields: "number,headRefOid,comments",
  },
  {
    name: "findIssuePr",
    call: (g) => void g.findIssuePr(1),
    replies: ["[]"],
    fields: "number",
  },
  {
    name: "issueAuthorLogin",
    call: (g) => void g.issueAuthorLogin(1),
    replies: [JSON.stringify({ author: null })],
    fields: "author",
  },
  { name: "postPrComment", call: (g) => g.postPrComment(asPrNumber(1), "hi"), replies: [""] },
  {
    name: "postUnitComment",
    call: (g) => g.postUnitComment({ objectType: "issue", id: 1 }, "hi"),
    replies: [""],
  },
  {
    name: "addUnitLabel",
    call: (g) => g.addUnitLabel({ objectType: "pr", id: 1 }, "phoebe:quarantined"),
    replies: [""],
  },
  {
    name: "listLabeledPrs",
    call: (g) => void g.listLabeledPrs("phoebe:bench"),
    replies: ["[]"],
    fields: "number,title,headRefName,headRefOid,labels",
  },
  {
    name: "removeUnitLabel",
    call: (g) => g.removeUnitLabel({ objectType: "pr", id: 1 }, "phoebe:bench"),
    replies: [""],
  },
  {
    name: "removeQuarantineLabel",
    call: (g) => g.removeQuarantineLabel({ objectType: "pr", id: 1 }),
    replies: [""],
  },
  {
    name: "createPr",
    call: (g) =>
      g.createPr({ head: asBranchRef("phoebe/issue-1"), base: "main", title: "t", body: "b" }),
    replies: [""],
  },
  {
    name: "prTitle",
    call: (g) => void g.prTitle(asPrNumber(1)),
    replies: [JSON.stringify({ title: "t" })],
    fields: "title",
  },
  { name: "retitlePr", call: (g) => g.retitlePr(asPrNumber(1), "fix: t"), replies: [""] },
  {
    name: "listOwnOpenPrs",
    call: (g) => void g.listOwnOpenPrs(),
    replies: ["[]"],
    fields: "number,title,headRefName,body,isCrossRepository,labels",
  },
  {
    name: "recentMergedPrTitles",
    call: (g) => void g.recentMergedPrTitles(20),
    replies: ["[]"],
    fields: "title,headRefName,mergedAt",
  },
];

describe("the -R repo suffix", () => {
  test.each(ARGV_CASES)("$name pins the call to the configured repo", (c) => {
    const { github, calls } = clientWith(c.replies);
    c.call(github);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.args.slice(-2), `${c.name} argv: ${call.args.join(" ")}`).toEqual([
        "-R",
        "acme/widget",
      ]);
    }
  });

  test("`gh api` calls carry no -R — the endpoint already names the resource", () => {
    const login = clientWith([JSON.stringify({ login: "phoebe-bot" })]);
    login.github.resolveLogin(undefined);
    expect(login.calls[0]!.args).toEqual(["api", "user"]);

    const user = clientWith([JSON.stringify({ login: "ada", id: 7, type: "User" })]);
    user.github.lookupUser("ada");
    expect(user.calls[0]!.args).toEqual(["api", "users/ada"]);
  });

  test("a login supplied by the environment wins without any call at all", () => {
    const { github, calls } = clientWith([]);
    expect(github.resolveLogin("injected-bot")).toBe("injected-bot");
    expect(calls).toHaveLength(0);
  });
});

describe("--json field lists", () => {
  test.each(ARGV_CASES.filter((c) => c.fields !== undefined))(
    "$name asks for exactly $fields",
    (c) => {
      const { github, calls } = clientWith(c.replies);
      c.call(github);
      expect(jsonFields(calls[0]!.args)).toBe(c.fields);
    },
  );

  test("blockerPrState asks each PR query for `number` and only then reads the issue", () => {
    const { github, calls } = clientWith([
      "[]",
      "[]",
      JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }),
    ]);

    expect(github.blockerPrState(12).blockerCompleted).toBe(true);
    expect(jsonFields(calls[0]!.args)).toBe("number");
    expect(jsonFields(calls[1]!.args)).toBe("number");
    expect(jsonFields(calls[2]!.args)).toBe("state,stateReason");
  });

  test("the two blocker PR queries differ only in --state", () => {
    const { github, calls } = clientWith(["[]", "[]", JSON.stringify({ state: "OPEN" })]);
    github.blockerPrState(12);
    expect(calls[0]!.args).toContain("open");
    expect(calls[1]!.args).toContain("merged");
    expect(calls[0]!.args).toContain("phoebe/issue-12");
  });
});

describe("deleted comment authors", () => {
  function commentLines(comments: readonly object[]): string {
    return comments.map((comment) => `${JSON.stringify(comment)}\n`).join("");
  }

  test("reviewSummaryComments reads a null author as no login", () => {
    const { github } = clientWith([
      commentLines([
        { body: "gone", createdAt: "2026-01-01T00:00:00Z", author: null },
        { body: "here", createdAt: "2026-01-02T00:00:00Z", author: { login: "phoebe-bot" } },
      ]),
    ]);

    expect(github.reviewSummaryComments(asPrNumber(1)).map((c) => c.authorLogin)).toEqual([
      null,
      "phoebe-bot",
    ]);
  });

  test("issueTimeoutInputs reads a null author as no login", () => {
    const { github } = clientWith([
      JSON.stringify({ body: "issue body" }),
      commentLines([{ body: "gone", createdAt: "2026-01-01T00:00:00Z", author: null }]),
    ]);

    expect(github.issueTimeoutInputs(1).comments[0]?.authorLogin).toBeNull();
  });

  test("a ghost comment reaches decideTimeoutRecord as foreign activity", () => {
    const { github } = clientWith([
      JSON.stringify({ body: "issue body" }),
      commentLines([
        { body: buildUnitTimeoutMarker(1), createdAt: "2026-01-01T00:00:00Z", author: null },
        { body: "still broken?", createdAt: "2026-01-02T00:00:00Z", author: null },
      ]),
    ]);

    const inputs = github.issueTimeoutInputs(1);
    const record = decideTimeoutRecord({
      comments: inputs.comments,
      phoebeLogin: "phoebe-bot",
      extraActivityAt: inputs.extraActivityAt,
      k: 3,
    });

    expect(record).toEqual({ count: 1, quarantine: false });
  });
});

describe("prDiscoveryFacts", () => {
  function rawPr(number: number, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      number,
      headRefName: `phoebe/issue-${number}`,
      baseRefName: "main",
      headRefOid: "deadbeef",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: "first" }, { body: "last" }] },
      reviewThreads: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            isResolved: false,
            isOutdated: true,
            comments: {
              nodes: [
                {
                  createdAt: "2026-01-01T00:00:00Z",
                  author: { __typename: "Bot", login: "rabbit" },
                },
              ],
            },
          },
        ],
      },
      ...over,
    };
  }

  const reply = (prs: ReadonlyArray<Record<string, unknown> | null>): string =>
    JSON.stringify({
      data: { repository: Object.fromEntries(prs.map((pr, index) => [`p${index}`, pr])) },
    });

  test("reads merge state, comments and threads of several PRs in one call", () => {
    const { github, calls } = clientWith([reply([rawPr(5), rawPr(6)])]);

    const facts = github.prDiscoveryFacts([asPrNumber(5), asPrNumber(6)]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["n0=5", "n1=6"]));
    expect([...facts.keys()]).toEqual([5, 6]);
    expect(facts.get(asPrNumber(5))).toEqual({
      mergeInfo: {
        number: 5,
        headRefName: "phoebe/issue-5",
        baseRefName: "main",
        headRefOid: "deadbeef",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      },
      commentBodies: ["first", "last"],
      reviewThreads: [
        {
          isResolved: false,
          isOutdated: true,
          comments: [{ createdAt: "2026-01-01T00:00:00Z", authorLogin: "rabbit[bot]" }],
        },
      ],
    });
  });

  test("a list longer than the query reads is null, never a truncated answer", () => {
    const more = { pageInfo: { hasNextPage: true }, nodes: [] };
    const { github } = clientWith([
      reply([rawPr(5, { comments: more }), rawPr(6, { reviewThreads: more })]),
    ]);

    const facts = github.prDiscoveryFacts([asPrNumber(5), asPrNumber(6)]);

    expect(facts.get(asPrNumber(5))!.commentBodies).toBeNull();
    expect(facts.get(asPrNumber(5))!.reviewThreads).toHaveLength(1);
    expect(facts.get(asPrNumber(6))!.commentBodies).toHaveLength(2);
    expect(facts.get(asPrNumber(6))!.reviewThreads).toBeNull();
  });

  test("splits a long list into queries of 25 and leaves out a PR GitHub does not have", () => {
    const numbers = Array.from({ length: 26 }, (_, index) => asPrNumber(index + 1));
    const { github, calls } = clientWith([
      reply([null, ...numbers.slice(1, 25).map((n) => rawPr(n))]),
      reply([rawPr(26)]),
    ]);

    expect([...github.prDiscoveryFacts(numbers).keys()]).toEqual(numbers.slice(1));
    expect(calls).toHaveLength(2);
  });

  test("asks for no CI state, which a fine-grained PAT cannot read over GraphQL", () => {
    const { github, calls } = clientWith([reply([rawPr(5)])]);

    github.prDiscoveryFacts([asPrNumber(5)]);

    expect(calls[0]!.args.join(" ")).not.toMatch(/statusCheckRollup|checkSuites|checkRuns/);
  });
});

describe("the per-cycle client", () => {
  const openPrsReply = JSON.stringify([
    {
      number: 5,
      headRefName: "phoebe/issue-5",
      isDraft: false,
      isCrossRepository: false,
      labels: [],
      author: { login: "phoebe-bot" },
    },
  ]);
  const mergeInfoReply = (mergeable: string): string =>
    JSON.stringify({
      number: 5,
      headRefName: "phoebe/issue-5",
      baseRefName: "main",
      headRefOid: "deadbeef",
      mergeable,
      mergeStateStatus: "CLEAN",
    });

  test("openPrs() lists once per cycle and serves the memo thereafter", () => {
    const { github, calls } = clientWith([openPrsReply, "[]"]);
    const cycle = github.forCycle();

    expect(cycle.openPrs()).toEqual(cycle.openPrs());
    expect(calls).toHaveLength(2);
  });

  test("a second cycle re-lists rather than inheriting the first cycle's memo", () => {
    const { github, calls } = clientWith([openPrsReply, "[]", openPrsReply, "[]"]);

    github.forCycle().openPrs();
    github.forCycle().openPrs();

    expect(calls).toHaveLength(4);
  });

  test("mergeInfo() retries while GitHub still reports UNKNOWN, then memoizes", async () => {
    const { github, calls } = clientWith([
      mergeInfoReply("UNKNOWN"),
      mergeInfoReply("UNKNOWN"),
      mergeInfoReply("CONFLICTING"),
    ]);
    const cycle = github.forCycle();

    const info = await cycle.mergeInfo(asPrNumber(5));

    expect(info.mergeable).toBe("CONFLICTING");
    expect(calls).toHaveLength(3);
    await cycle.mergeInfo(asPrNumber(5));
    expect(calls).toHaveLength(3);
  });

  test("mergeInfo() gives up after the retry budget and returns the UNKNOWN answer", async () => {
    const { github, calls } = clientWith([
      mergeInfoReply("UNKNOWN"),
      mergeInfoReply("UNKNOWN"),
      mergeInfoReply("UNKNOWN"),
      mergeInfoReply("MERGEABLE"),
    ]);

    const info = await github.forCycle().mergeInfo(asPrNumber(5));

    expect(info.mergeable).toBe("UNKNOWN");
    expect(calls).toHaveLength(3);
  });

  test("currentMergeInfo() is the un-memoized read the post-agent re-check needs", () => {
    const { github, calls } = clientWith([mergeInfoReply("UNKNOWN"), mergeInfoReply("MERGEABLE")]);

    expect(github.currentMergeInfo(asPrNumber(5)).mergeable).toBe("UNKNOWN");
    expect(github.currentMergeInfo(asPrNumber(5)).mergeable).toBe("MERGEABLE");
    expect(calls).toHaveLength(2);
  });
});

describe("error enrichment", () => {
  test("a rate-limited call is reclassified and dated from the rate_limit probe", () => {
    const reset = Math.floor(Date.UTC(2026, 0, 2, 3, 4, 0) / 1000);
    const calls: Call[] = [];
    const exec: GhExecutor = (args, opts) => {
      calls.push({ args, ...opts });
      if (args[1] === "rate_limit") {
        return JSON.stringify({ resources: { core: { reset }, graphql: { reset } } });
      }
      const error = new Error("gh failed") as Error & { stderr: string };
      error.stderr = "API rate limit exceeded";
      throw error;
    };
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: { exec },
    });

    let thrown: unknown;
    try {
      github.listReadyIssues();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GitHubRateLimitError);
    expect((thrown as GitHubRateLimitError).message).toMatch(/rate limit/i);
    expect((thrown as GitHubRateLimitError).resetAt).toEqual(new Date(reset * 1000));
    expect(calls.at(-1)!.args).toEqual(["api", "rate_limit"]);
  });

  test("an unclassifiable failure rethrows the original error untouched", () => {
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: {
        exec: () => {
          throw new Error("spawn gh ENOENT");
        },
      },
    });

    expect(() => github.listReadyIssues()).toThrow("spawn gh ENOENT");
  });
});

describe("native PR stacking", () => {
  const STACK_LIST_PATH = "repos/acme/widget/stacks?pull_request=9";

  type StackResourceFixture = {
    number: number;
    base: { ref: string };
    open: boolean;
    pull_requests: Array<{ number: number; state: string }>;
  };

  function stackResource(
    number: number,
    prNumbers: readonly number[],
    states: readonly string[] = [],
  ): StackResourceFixture {
    return {
      number,
      base: { ref: "main" },
      open: true,
      pull_requests: prNumbers.map((n, i) => ({ number: n, state: states[i] ?? "open" })),
    };
  }

  test("adds the PR to the blocker's existing stack", () => {
    const { github, calls } = clientWith([JSON.stringify([stackResource(4, [9])]), ""]);

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({ stacked: true, stackNumber: 4 });
    expect(calls[0]!.args).toEqual(["api", STACK_LIST_PATH]);
    expect(calls[1]!.args).toEqual([
      "api",
      "--method",
      "POST",
      "repos/acme/widget/stacks/4/add",
      "--input",
      "-",
    ]);
    expect(calls[1]!.input).toBe(JSON.stringify({ pull_requests: [12] }));
  });

  test("creates a stack, blocker first, when the blocker has none", () => {
    const { github, calls } = clientWith(["[]", JSON.stringify({ number: 7 })]);

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({ stacked: true, stackNumber: 7 });
    expect(calls[1]!.args).toEqual([
      "api",
      "--method",
      "POST",
      "repos/acme/widget/stacks",
      "--input",
      "-",
    ]);
    expect(calls[1]!.input).toBe(JSON.stringify({ pull_requests: [9, 12] }));
  });

  test("joins over a merged bottom layer when the blocker is the top open entry", () => {
    const { github, calls } = clientWith([
      JSON.stringify([stackResource(4, [3, 9], ["merged", "open"])]),
      "",
    ]);

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({ stacked: true, stackNumber: 4 });
    expect(calls).toHaveLength(2);
  });

  test("a blocker buried under another open layer reports unstackable", () => {
    const { github, calls } = clientWith([JSON.stringify([stackResource(4, [9, 11])])]);

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({
      stacked: false,
      reason: "blocker PR #9 is not the top of stack #4",
    });
    expect(calls).toHaveLength(1);
  });

  test("a PR already in the blocker's stack is left alone", () => {
    const { github, calls } = clientWith([JSON.stringify([stackResource(4, [9, 12])])]);

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({ stacked: true, stackNumber: 4 });
    expect(calls).toHaveLength(1);
  });

  test("any Stacks API failure reports unavailable instead of throwing", () => {
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: {
        exec: () => {
          throw new Error("HTTP 404: Not Found");
        },
        sleep: async () => {},
      },
    });

    const outcome = github.stackPrOnto(asPrNumber(12), asPrNumber(9));

    expect(outcome).toEqual({ stacked: false, reason: "HTTP 404: Not Found" });
  });

  test("retargetPr rewrites the PR base through `gh pr edit`", () => {
    const { github, calls } = clientWith([]);

    github.retargetPr(asPrNumber(12), "main");

    expect(calls[0]!.args).toEqual(["pr", "edit", "12", "--base", "main", "-R", "acme/widget"]);
    expect(calls[0]!.inherit).toBe(true);
  });

  describe("unstackPr", () => {
    const UNSTACK_LIST_PATH = "repos/acme/widget/stacks?pull_request=12";

    test("removes the PR from its stack and returns the stack number", () => {
      const { github, calls } = clientWith([JSON.stringify([stackResource(4, [9, 12])]), ""]);

      const outcome = github.unstackPr(asPrNumber(12));

      expect(outcome).toEqual({ unstacked: true, stackNumber: 4 });
      expect(calls[0]!.args).toEqual(["api", UNSTACK_LIST_PATH]);
      expect(calls[1]!.args).toEqual([
        "api",
        "--method",
        "POST",
        "repos/acme/widget/stacks/4/unstack",
      ]);
    });

    test("reports not-in-stack when no stack contains the PR", () => {
      const { github, calls } = clientWith(["[]"]);

      const outcome = github.unstackPr(asPrNumber(12));

      expect(outcome).toEqual({ unstacked: false, reason: "not-in-stack" });
      expect(calls).toHaveLength(1);
    });

    test("any Stacks API failure reports unavailable instead of throwing", () => {
      const github = createGitHubClient({
        config: resolveConfig(minimalUser()),
        env: {},
        internal: {
          exec: () => {
            throw new Error("HTTP 404: Not Found");
          },
          sleep: async () => {},
        },
      });

      const outcome = github.unstackPr(asPrNumber(12));

      expect(outcome).toEqual({ unstacked: false, reason: "HTTP 404: Not Found" });
    });
  });

  describe("listNativelyStackedPrs", () => {
    test("returns PRs whose head and base both start with the branch prefix", () => {
      const rows = [
        {
          number: 22,
          headRefName: "phoebe/issue-8",
          baseRefName: "phoebe/issue-5",
          isCrossRepository: false,
        },
        {
          number: 23,
          headRefName: "phoebe/issue-9",
          baseRefName: "main",
          isCrossRepository: false,
        },
        {
          number: 24,
          headRefName: "other/branch",
          baseRefName: "phoebe/issue-5",
          isCrossRepository: false,
        },
        {
          number: 25,
          headRefName: "phoebe/issue-10",
          baseRefName: "phoebe/issue-5",
          isCrossRepository: true,
        },
      ];
      const { github } = clientWith([JSON.stringify(rows)]);

      const result = github.listNativelyStackedPrs();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ number: 22 });
    });

    test("includes the correct --json fields in the request", () => {
      const { github, calls } = clientWith(["[]"]);

      github.listNativelyStackedPrs();

      expect(jsonFields(calls[0]!.args)).toBe("number,headRefName,baseRefName,isCrossRepository");
    });
  });
});

describe("transient-failure retry", () => {
  function flakyExec(replies: ReadonlyArray<string | { throws: string | null }>): {
    exec: GhExecutor;
    calls: Call[];
  } {
    const calls: Call[] = [];
    let n = 0;
    return {
      calls,
      exec: (args, opts) => {
        calls.push({ args, ...opts });
        const reply = replies[n++] ?? "";
        if (typeof reply === "object") {
          throw Object.assign(new Error("Command failed: gh"), { stderr: reply.throws });
        }
        return reply;
      },
    };
  }

  function clientOver(replies: ReadonlyArray<string | { throws: string | null }>) {
    const { exec, calls } = flakyExec(replies);
    const slept: number[] = [];
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: { exec, sleep: async () => {}, sleepSync: (ms) => slept.push(ms) },
    });
    return { github, calls, slept };
  }

  test("a captured read retries through a transient failure and answers", () => {
    const { github, calls, slept } = clientOver([
      { throws: "gh: Gateway timeout (HTTP 504)" },
      JSON.stringify({ body: "hello" }),
    ]);
    expect(github.issueBody(7)).toBe("hello");
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([2_000]);
  });

  test("a persistent transient failure exhausts the schedule then throws", () => {
    const { github, calls, slept } = clientOver([
      { throws: "read tcp: connection reset by peer" },
      { throws: "read tcp: connection reset by peer" },
      { throws: "read tcp: connection reset by peer" },
    ]);
    expect(() => github.issueBody(7)).toThrow("Command failed: gh");
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([2_000, 8_000]);
  });

  test("a non-transient failure is not retried and still enriches", () => {
    const { github, calls, slept } = clientOver([
      { throws: "gh: API rate limit exceeded for installation ID 12345." },
      JSON.stringify({ resources: { core: { reset: 0 }, graphql: { reset: 0 } } }),
    ]);
    expect(() => github.issueBody(7)).toThrow(/rate limit/i);
    expect(slept).toEqual([]);
    expect(calls[0]?.args[0]).toBe("issue");
  });

  test("an inherited-stdio write is never retried (no stderr to classify)", () => {
    const { github, calls, slept } = clientOver([{ throws: null }]);
    expect(() => github.postPrComment(asPrNumber(9), "hi")).toThrow("Command failed: gh");
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });
});

describe("pauseThread", () => {
  function restComment(id: number, overrides: Record<string, unknown> = {}) {
    return {
      id,
      body: `comment ${id}`,
      created_at: "2026-08-18T01:00:00Z",
      author_association: "MEMBER",
      user: { login: "octo", type: "User" },
      ...overrides,
    };
  }

  test("reads state, labels and comments since the pause, with each author's association, for a PR as for an issue", () => {
    const { github, calls } = clientWith([
      JSON.stringify({ state: "open", labels: [{ name: "phoebe:paused" }] }),
      JSON.stringify([
        restComment(1),
        restComment(2, {
          body: null,
          author_association: "NONE",
          user: { login: "helper[bot]", type: "Bot" },
        }),
        restComment(3, { user: null }),
      ]),
    ]);
    const thread = github.pauseThread({ objectType: "pr", id: 7 }, "2026-08-18T00:00:00.000Z");

    expect(calls.map((call) => call.args)).toEqual([
      ["api", "repos/acme/widget/issues/7"],
      [
        "api",
        "repos/acme/widget/issues/7/comments?since=2026-08-18T00%3A00%3A00.000Z&per_page=100&page=1",
      ],
    ]);
    expect(thread).toEqual({
      state: "open",
      labels: ["phoebe:paused"],
      comments: [
        {
          id: 1,
          body: "comment 1",
          createdAt: "2026-08-18T01:00:00Z",
          authorLogin: "octo",
          authorAssociation: "MEMBER",
          authorIsBot: false,
        },
        {
          id: 2,
          body: "",
          createdAt: "2026-08-18T01:00:00Z",
          authorLogin: "helper[bot]",
          authorAssociation: "NONE",
          authorIsBot: true,
        },
        {
          id: 3,
          body: "comment 3",
          createdAt: "2026-08-18T01:00:00Z",
          authorLogin: null,
          authorAssociation: "MEMBER",
          authorIsBot: false,
        },
      ],
    });
  });

  test("carries each comment's page when GitHub sends one", () => {
    const { github } = clientWith([
      JSON.stringify({ state: "open", labels: [] }),
      JSON.stringify([
        restComment(5, { html_url: "https://github.com/acme/widget/issues/7#issuecomment-5" }),
      ]),
    ]);
    const thread = github.pauseThread({ objectType: "issue", id: 7 }, "2026-08-18T00:00:00Z");
    expect(thread.comments[0]!.url).toBe("https://github.com/acme/widget/issues/7#issuecomment-5");
  });

  test("pages through a busy thread until a short page", () => {
    const full = Array.from({ length: 100 }, (_, i) => restComment(i));
    const { github, calls } = clientWith([
      JSON.stringify({ state: "closed", labels: [] }),
      JSON.stringify(full),
      JSON.stringify([restComment(100)]),
    ]);
    const thread = github.pauseThread({ objectType: "issue", id: 12 }, "2026-08-18T00:00:00Z");
    expect(calls).toHaveLength(3);
    expect(calls[2]!.args[1]).toMatch(/&page=2$/);
    expect(thread.state).toBe("closed");
    expect(thread.comments).toHaveLength(101);
  });
});

describe("sub-issue links and blocking edges", () => {
  type FakeIssue = {
    id: number;
    number: number;
    title: string;
    state: "open" | "closed";
    parent: number | null;
    blockedBy: number[];
  };

  function linkedRepo(issues: ReadonlyArray<Partial<FakeIssue> & { number: number }>) {
    const slug = "acme/widget";
    const byNumber = new Map<number, FakeIssue>(
      issues.map((issue) => [
        issue.number,
        {
          id: issue.number + 9000,
          title: `Issue ${issue.number}`,
          state: "open",
          parent: null,
          blockedBy: [],
          ...issue,
        },
      ]),
    );
    const foreign: Array<Record<string, unknown>> = [];
    const writes: string[] = [];
    const lost = { replies: 0 };
    const byId = (id: number): FakeIssue => [...byNumber.values()].find((i) => i.id === id)!;
    const rest = (issue: FakeIssue): Record<string, unknown> => ({
      id: issue.id,
      number: issue.number,
      title: issue.title,
      state: issue.state,
      body: null,
      labels: [],
      repository_url: `https://api.github.com/repos/${slug}`,
      parent_issue_url:
        issue.parent === null
          ? null
          : `https://api.github.com/repos/${slug}/issues/${issue.parent}`,
      issue_dependencies_summary: {
        blocked_by: issue.blockedBy.filter((n) => byNumber.get(n)!.state === "open").length,
        total_blocked_by: issue.blockedBy.length,
      },
    });
    const refuse = (detail: string): never => {
      throw Object.assign(new Error(`gh: ${detail} (HTTP 422)`), { stderr: detail });
    };
    const exec: GhExecutor = (args, opts) => {
      const post = args[1] === "--method" && args[2] === "POST";
      const path = post ? args[3]! : args[1]!;
      const match = /^repos\/acme\/widget\/issues\/(\d+)(?:\/([a-z_/]+))?(?:\?(.*))?$/.exec(path)!;
      const issue = byNumber.get(Number(match[1]))!;
      const list = match[2];
      if (list === undefined) return JSON.stringify(rest(issue));
      if (post) {
        const body = JSON.parse(opts!.input!) as { sub_issue_id?: number; issue_id?: number };
        writes.push(`${path} ${opts!.input}`);
        if (list === "sub_issues") {
          const child = byId(body.sub_issue_id!);
          if (child.parent !== null) refuse("Sub issue may only have one parent");
          child.parent = issue.number;
        } else {
          const blocker = byId(body.issue_id!).number;
          if (issue.blockedBy.includes(blocker)) refuse("Dependency already exists");
          issue.blockedBy.push(blocker);
        }
        if (lost.replies > 0) {
          lost.replies -= 1;
          refuse("the reply was lost");
        }
        return "{}";
      }
      const rows =
        list === "sub_issues"
          ? [
              ...[...byNumber.values()].filter((i) => i.parent === issue.number).map(rest),
              ...foreign,
            ]
          : issue.blockedBy.map((n) => rest(byNumber.get(n)!));
      const query = new URLSearchParams(match[3]);
      const size = Number(query.get("per_page"));
      const page = Number(query.get("page"));
      return JSON.stringify(rows.slice((page - 1) * size, page * size));
    };
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: { exec, sleep: async () => {} },
    });
    const dependencySummary = (issueNumber: number): unknown =>
      (
        JSON.parse(exec(["api", `repos/${slug}/issues/${issueNumber}`])) as {
          issue_dependencies_summary: unknown;
        }
      ).issue_dependencies_summary;
    return { github, writes, foreign, lost, dependencySummary };
  }

  test("a linked child reads back its parent, and the parent lists it", () => {
    const { github, writes } = linkedRepo([
      { number: 7 },
      { number: 12, title: "Add the widget" },
      { number: 13, title: "Paint the widget", state: "closed", parent: 7 },
    ]);
    github.addSubIssue(7, 12);
    expect(writes).toEqual(['repos/acme/widget/issues/7/sub_issues {"sub_issue_id":9012}']);
    expect(github.issueGraphNode(12).parentNumber).toBe(7);
    expect(github.listSubIssues(7)).toEqual([
      { number: 12, title: "Add the widget", state: "open" },
      { number: 13, title: "Paint the widget", state: "closed" },
    ]);
  });

  test("a recorded blocker shows as one open blocker in GitHub's dependency summary", () => {
    const { github, writes, dependencySummary } = linkedRepo([{ number: 7 }, { number: 12 }]);
    github.addBlockedBy(12, 7);
    expect(writes).toEqual([
      'repos/acme/widget/issues/12/dependencies/blocked_by {"issue_id":9007}',
    ]);
    expect(dependencySummary(12)).toEqual({ blocked_by: 1, total_blocked_by: 1 });
  });

  test("linking or blocking a second time succeeds and writes nothing", () => {
    const { github, writes } = linkedRepo([{ number: 7 }, { number: 12 }]);
    for (let i = 0; i < 2; i += 1) {
      github.addSubIssue(7, 12);
      github.addBlockedBy(12, 7);
    }
    expect(writes).toHaveLength(2);
  });

  test("a write GitHub took but reported as failed counts as done", () => {
    const { github, lost, dependencySummary } = linkedRepo([{ number: 7 }, { number: 12 }]);
    lost.replies = 2;
    github.addSubIssue(7, 12);
    github.addBlockedBy(12, 7);
    expect(github.issueGraphNode(12).parentNumber).toBe(7);
    expect(dependencySummary(12)).toEqual({ blocked_by: 1, total_blocked_by: 1 });
  });

  test("a child that already has another parent is an error, and keeps that parent", () => {
    const { github } = linkedRepo([{ number: 7 }, { number: 8 }, { number: 12, parent: 8 }]);
    expect(() => github.addSubIssue(7, 12)).toThrow(/only have one parent/);
    expect(github.issueGraphNode(12).parentNumber).toBe(8);
  });

  test("listing reads every page and leaves out another repository's sub-issues", () => {
    const children = Array.from({ length: 101 }, (_, i) => ({ number: 100 + i, parent: 7 }));
    const { github, foreign } = linkedRepo([{ number: 7 }, ...children]);
    foreign.push({
      id: 1,
      number: 1,
      title: "Elsewhere",
      state: "open",
      repository_url: "https://api.github.com/repos/acme/other",
    });
    const listed = github.listSubIssues(7);
    expect(listed).toHaveLength(101);
    expect(listed.map((issue) => issue.number)).not.toContain(1);
  });
});

describe("unitTitle", () => {
  test("reads a PR's title through the issues endpoint, as an issue's", () => {
    const { github, calls } = clientWith([JSON.stringify({ title: "Add the widget" })]);
    expect(github.unitTitle({ objectType: "pr", id: 7 })).toBe("Add the widget");
    expect(calls[0]!.args).toEqual(["api", "repos/acme/widget/issues/7"]);
  });
});

test("the newest issues come from the issue list, not search, without its pull requests", () => {
  const { github, calls } = clientWith([
    JSON.stringify([
      { number: 9, body: "<!-- marker -->" },
      { number: 8, body: "a PR", pull_request: {} },
      { number: 7, body: null },
    ]),
  ]);
  expect(github.listNewestIssues()).toEqual([
    { number: 9, body: "<!-- marker -->" },
    { number: 7, body: "" },
  ]);
  expect(calls[0]!.args).toEqual([
    "api",
    "repos/acme/widget/issues?state=all&sort=created&direction=desc&per_page=100",
  ]);
});

test("a unit comment longer than one argument may be goes to gh on stdin", () => {
  const { github, calls } = clientWith([""]);
  const body = "計".repeat(60_000);
  github.postUnitComment({ objectType: "issue", id: 1 }, body);
  expect(calls[0]!.args.join(" ")).not.toContain("計");
  expect(calls[0]!.input).toBe(body);
});

test("a unit comment returns the page gh prints, or nothing when it prints none", () => {
  const url = "https://github.com/acme/widget/issues/1#issuecomment-5";
  const { github } = clientWith([`${url}\n`, ""]);
  expect(github.postUnitComment({ objectType: "issue", id: 1 }, "hi")).toBe(url);
  expect(github.postUnitComment({ objectType: "issue", id: 1 }, "hi")).toBeUndefined();
});

test("quarantineLabelledAt reads the newest quarantine label event", () => {
  const events = (names: readonly string[]) =>
    JSON.stringify({
      data: {
        repository: {
          issueOrPullRequest: {
            timelineItems: {
              nodes: names.map((name, i) => ({
                createdAt: `2026-01-0${i + 1}T00:00:00Z`,
                label: { name },
              })),
            },
          },
        },
      },
    });
  const { github } = clientWith([
    events(["phoebe:quarantined", "phoebe:quarantined", "processing"]),
    events(["processing"]),
  ]);

  expect(github.quarantineLabelledAt({ objectType: "issue", id: 7 })).toBe("2026-01-02T00:00:00Z");
  expect(github.quarantineLabelledAt({ objectType: "pr", id: 7 })).toBeNull();
});

test("a refused unit comment throws with gh's stderr on it, after one attempt", () => {
  const calls: Call[] = [];
  const refusal = Object.assign(new Error("Command failed: gh issue comment"), {
    stderr: "GraphQL: Commenting is disabled on issues with more than 2500 comments (addComment)",
  });
  const github = createGitHubClient({
    config: resolveConfig(minimalUser()),
    env: {},
    internal: {
      exec: (args, opts) => {
        calls.push({ args, ...opts });
        throw refusal;
      },
      sleep: async () => {},
    },
  });

  expect(() => github.postUnitComment({ objectType: "issue", id: 1 }, "hi")).toThrow(refusal);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.inherit).toBeUndefined();
});

describe("issueGraphNode", () => {
  function restIssue(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      number: 12,
      title: "Test issue",
      state: "open",
      body: "Part of #341.",
      labels: [{ name: "enhancement" }],
      parent_issue_url: "https://api.github.com/repos/acme/widget/issues/341",
      ...overrides,
    });
  }

  test("reads the issue through the REST API — `--json` exposes no parent field", () => {
    const { github, calls } = clientWith([restIssue()]);
    github.issueGraphNode(12);
    expect(calls[0]!.args).toEqual(["api", "repos/acme/widget/issues/12"]);
  });

  test("maps title, labels, body, state and the native parent", () => {
    const { github } = clientWith([restIssue()]);
    expect(github.issueGraphNode(12)).toEqual({
      number: 12,
      title: "Test issue",
      labels: ["enhancement"],
      body: "Part of #341.",
      closed: false,
      parentNumber: 341,
    });
  });

  test("a closed issue reads as closed", () => {
    const { github } = clientWith([restIssue({ state: "closed" })]);
    expect(github.issueGraphNode(12).closed).toBe(true);
  });

  test("a pull request's number is told apart from an issue's", () => {
    const { github } = clientWith([restIssue({ pull_request: { url: "u" } }), restIssue()]);
    expect(github.issueGraphNode(12).isPullRequest).toBe(true);
    expect(github.issueGraphNode(12).isPullRequest).toBeUndefined();
  });

  test("an issue with no parent and a null body reads as parentless and empty", () => {
    const { github } = clientWith([restIssue({ parent_issue_url: null, body: null })]);
    const node = github.issueGraphNode(12);
    expect(node.parentNumber).toBeNull();
    expect(node.body).toBe("");
  });

  test("a parent in another repository is no parent — Phoebe works one repo", () => {
    const { github } = clientWith([
      restIssue({ parent_issue_url: "https://api.github.com/repos/other/repo/issues/5" }),
    ]);
    expect(github.issueGraphNode(12).parentNumber).toBeNull();
  });
});

describe("featureIntegrationPr", () => {
  test("lists every PR on the feature branch, in every state", () => {
    const { github, calls } = clientWith(["[]"]);
    github.featureIntegrationPr(341);
    expect(calls[0]!.args).toEqual([
      "pr",
      "list",
      "--head",
      "phoebe/feature-341",
      "--state",
      "all",
      "--json",
      "number,state",
      "--limit",
      "10",
      "-R",
      "acme/widget",
    ]);
  });

  test("is null when the branch has carried no PR", () => {
    const { github } = clientWith(["[]"]);
    expect(github.featureIntegrationPr(341)).toBeNull();
  });

  test("an open PR wins over a newer closed one — an open PR means the feature is live", () => {
    const { github } = clientWith([
      JSON.stringify([
        { number: 9, state: "CLOSED" },
        { number: 7, state: "OPEN" },
      ]),
    ]);
    expect(github.featureIntegrationPr(341)).toEqual({ number: 7, state: "OPEN" });
  });

  test("with no open PR, the newest terminal one answers", () => {
    const { github } = clientWith([
      JSON.stringify([
        { number: 7, state: "CLOSED" },
        { number: 9, state: "MERGED" },
      ]),
    ]);
    expect(github.featureIntegrationPr(341)).toEqual({ number: 9, state: "MERGED" });
  });
});

describe("createFeatureBranch", () => {
  const SHA = "a".repeat(40);
  const TREE = "b".repeat(40);
  const SEED = "c".repeat(40);
  const ghError = (text: string) => {
    const error = new Error(`gh: ${text}`) as Error & { stderr: string };
    error.stderr = text;
    return error;
  };
  function probingExec(
    probeError: Error | null,
    replies: readonly string[],
    failAt?: { call: number; error: Error },
  ) {
    const { exec, calls } = stubExec(replies);
    let n = 0;
    const wrapped: GhExecutor = (args, opts) => {
      n++;
      if (n === 2 && probeError) {
        calls.push({ args, ...opts });
        throw probeError;
      }
      if (failAt && n === failAt.call) {
        calls.push({ args, ...opts });
        throw failAt.error;
      }
      return exec(args, opts);
    };
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: { exec: wrapped, sleep: async () => {} },
    });
    return { github, calls };
  }
  const seedReplies = [
    JSON.stringify({ object: { sha: SHA } }),
    JSON.stringify({ tree: { sha: TREE } }),
    JSON.stringify({ sha: SEED }),
    "",
  ];

  test("seeds a missing branch with an empty commit on the default branch's tree", () => {
    const { github, calls } = probingExec(ghError("Not Found (HTTP 404)"), seedReplies);
    github.createFeatureBranch(341);
    expect(calls.map((c) => c.args)).toEqual([
      ["api", "repos/acme/widget/git/ref/heads/main"],
      ["api", "repos/acme/widget/git/ref/heads/phoebe/feature-341"],
      ["api", `repos/acme/widget/git/commits/${SHA}`],
      ["api", "--method", "POST", "repos/acme/widget/git/commits", "--input", "-"],
      ["api", "--method", "POST", "repos/acme/widget/git/refs", "--input", "-"],
    ]);
    const commit = JSON.parse(calls[3]!.input ?? "{}") as {
      tree: string;
      parents: string[];
      message: string;
    };
    expect(commit.tree).toBe(TREE);
    expect(commit.parents).toEqual([SHA]);
    expect(commit.message).toContain("#341");
    expect(JSON.parse(calls[4]!.input ?? "{}")).toEqual({
      ref: "refs/heads/phoebe/feature-341",
      sha: SEED,
    });
  });

  test("uses an existing branch as-is and mints nothing", () => {
    const ref = JSON.stringify({ object: { sha: SHA } });
    const { github, calls } = probingExec(null, [ref, ref]);
    github.createFeatureBranch(341);
    expect(calls).toHaveLength(2);
  });

  test("surfaces a repository-level failure from the default-branch read, not the probe", () => {
    const { github, calls } = probingExec(null, [], {
      call: 1,
      error: ghError("Not Found (HTTP 404)"),
    });
    expect(() => github.createFeatureBranch(341)).toThrow("Not Found");
    expect(calls).toHaveLength(1);
  });

  test("re-throws a probe failure that is not a 404", () => {
    const { github } = probingExec(ghError("Bad credentials (HTTP 401)"), seedReplies);
    expect(() => github.createFeatureBranch(341)).toThrow("Bad credentials");
  });

  test("swallows 'Reference already exists' when a sibling won the race", () => {
    const { github } = probingExec(ghError("Not Found (HTTP 404)"), seedReplies, {
      call: 5,
      error: ghError("Reference already exists (HTTP 422)"),
    });
    expect(() => github.createFeatureBranch(341)).not.toThrow();
  });

  test("re-throws any other 422 from the ref write", () => {
    const { github } = probingExec(ghError("Not Found (HTTP 404)"), seedReplies, {
      call: 5,
      error: ghError("Invalid request.\n\nFor 'links/0/schema', nil is not an object. (HTTP 422)"),
    });
    expect(() => github.createFeatureBranch(341)).toThrow("links/0/schema");
  });
});

describe("ensureDraftIntegrationPr", () => {
  test("creates a draft PR when none exists", () => {
    const { github, calls } = clientWith(["[]", ""]);
    github.ensureDraftIntegrationPr(341, "My feature");
    const createCall = calls.find((c) => c.args.includes("--draft"));
    expect(createCall).toBeDefined();
    expect(createCall?.args).toContain("--draft");
    expect(createCall?.args).toContain("My feature");
    expect(createCall?.args).toContain("phoebe/feature-341");
  });

  test("skips creation when an open PR already exists", () => {
    const { github, calls } = clientWith([JSON.stringify([{ number: 99, state: "OPEN" }])]);
    github.ensureDraftIntegrationPr(341, "My feature");
    const createCall = calls.find((c) => c.args.includes("--draft"));
    expect(createCall).toBeUndefined();
  });
});

describe("listFeatureIntegrationPrs", () => {
  test("lists open PRs on the default branch and keeps only feature heads", () => {
    const { github, calls } = clientWith([
      JSON.stringify([
        {
          number: 99,
          headRefName: "phoebe/feature-341",
          body: "Part of #341.",
          isCrossRepository: false,
          labels: [{ name: "enhancement" }],
        },
        {
          number: 22,
          headRefName: "phoebe/issue-380",
          body: "Closes #380",
          isCrossRepository: false,
          labels: [],
        },
        {
          number: 23,
          headRefName: "phoebe/feature-7",
          body: "",
          isCrossRepository: true,
          labels: [],
        },
      ]),
    ]);

    expect(github.listFeatureIntegrationPrs()).toEqual([
      { number: 99, featureIssueNumber: 341, body: "Part of #341.", labels: ["enhancement"] },
    ]);
    expect(calls[0]!.args).toEqual([
      "pr",
      "list",
      "--state",
      "open",
      "--base",
      "main",
      "--json",
      "number,headRefName,body,isCrossRepository,labels",
      "--limit",
      "1000",
      "-R",
      "acme/widget",
    ]);
  });

  test("reads a null body as empty", () => {
    const { github } = clientWith([
      JSON.stringify([
        {
          number: 99,
          headRefName: "phoebe/feature-341",
          body: null,
          isCrossRepository: false,
          labels: [],
        },
      ]),
    ]);
    expect(github.listFeatureIntegrationPrs()[0]?.body).toBe("");
  });
});

describe("listOpenPhoebePrs", () => {
  function prRow(over: Record<string, unknown>): Record<string, unknown> {
    return {
      number: 1,
      headRefName: "phoebe/issue-1",
      isDraft: false,
      isCrossRepository: false,
      labels: [],
      author: { login: "phoebe-bot" },
      ...over,
    };
  }

  function integrationPrs(featureIssueNumbers: readonly number[]): string {
    return JSON.stringify(
      featureIssueNumbers.map((n) => ({
        number: 900 + n,
        headRefName: `phoebe/feature-${n}`,
        body: `Part of #${n}.`,
        isCrossRepository: false,
        labels: [],
      })),
    );
  }

  function listedBases(calls: readonly Call[]): string[] {
    return calls
      .filter((call) => call.args[0] === "pr" && call.args[1] === "list")
      .map((call) => call.args[call.args.indexOf("--base") + 1]!);
  }

  test("lists the default branch, then one base per live feature branch", () => {
    const { github, calls } = clientWith([
      JSON.stringify([prRow({ number: 5 })]),
      integrationPrs([341, 7]),
      JSON.stringify([prRow({ number: 12, headRefName: "phoebe/issue-12" })]),
      JSON.stringify([prRow({ number: 13, headRefName: "phoebe/issue-13" })]),
    ]);

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5, 12, 13]);
    expect(listedBases(calls)).toEqual(["main", "main", "phoebe/feature-341", "phoebe/feature-7"]);
  });

  test("a member PR is asked for with the same fields and window as any other", () => {
    const { github, calls } = clientWith([
      "[]",
      integrationPrs([341]),
      JSON.stringify([prRow({ number: 12, headRefName: "phoebe/issue-12" })]),
    ]);

    github.listOpenPhoebePrs();

    expect(calls[2]!.args).toEqual([
      "pr",
      "list",
      "--base",
      "phoebe/feature-341",
      "--state",
      "open",
      "--json",
      "number,headRefName,isDraft,isCrossRepository,labels,author",
      "--limit",
      "100",
      "-R",
      "acme/widget",
    ]);
  });

  test("a retired feature contributes no listing", () => {
    const { github, calls } = clientWith([JSON.stringify([prRow({ number: 5 })]), "[]"]);

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5]);
    expect(listedBases(calls)).toEqual(["main", "main"]);
  });

  test("prOptOutLabel on the integration PR takes the whole feature out of scope", () => {
    const { github, calls } = clientWith([
      JSON.stringify([prRow({ number: 5 })]),
      JSON.stringify([
        {
          number: 941,
          headRefName: "phoebe/feature-341",
          body: "Part of #341.",
          isCrossRepository: false,
          labels: [{ name: "ready-for-human" }],
        },
      ]),
    ]);

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5]);
    expect(listedBases(calls)).toEqual(["main", "main"]);
  });

  test("prOptOutLabel takes a member PR out of scope exactly as any other PR", () => {
    const { github } = clientWith([
      "[]",
      integrationPrs([341]),
      JSON.stringify([
        prRow({
          number: 12,
          headRefName: "phoebe/issue-12",
          labels: [{ name: "ready-for-human" }],
        }),
        prRow({ number: 13, headRefName: "phoebe/issue-13" }),
      ]),
    ]);

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([13]);
  });

  test("one feature's listing failing keeps the other bases' PRs", () => {
    const calls: Call[] = [];
    const replies = [JSON.stringify([prRow({ number: 5 })]), integrationPrs([341, 7])];
    let n = 0;
    const exec: GhExecutor = (args, opts) => {
      calls.push({ args, ...opts });
      if (args.includes("phoebe/feature-341")) {
        throw new Error("boom");
      }
      return (
        replies[n++] ?? JSON.stringify([prRow({ number: 13, headRefName: "phoebe/issue-13" })])
      );
    };
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: { exec, sleep: async () => {} },
    });

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5, 13]);
  });

  test("an unreadable feature enumeration still yields the default branch's PRs", () => {
    const { github, calls } = clientWith([JSON.stringify([prRow({ number: 5 })]), "not json"]);

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5]);
    expect(listedBases(calls)).toEqual(["main", "main"]);
  });

  test("the listing admits what any one kind's prScope admits (#655)", () => {
    const { github } = clientWith(
      [
        JSON.stringify([
          prRow({ number: 5 }),
          prRow({ number: 6, headRefName: "renovate/lodash-4.x" }),
        ]),
        "[]",
      ],
      { workKinds: { checks: { prScope: ["renovate/"] } } },
    );

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5, 6]);
  });

  test("a prefix no kind admits is still filtered out of the listing", () => {
    const { github } = clientWith(
      [
        JSON.stringify([
          prRow({ number: 5 }),
          prRow({ number: 6, headRefName: "dependabot/npm_and_yarn/lodash-4" }),
        ]),
        "[]",
      ],
      { workKinds: { checks: { prScope: ["renovate/"] } } },
    );

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5]);
  });

  test("a per-kind env var widens the listing too", () => {
    const { exec } = stubExec([
      JSON.stringify([
        prRow({ number: 5 }),
        prRow({ number: 6, headRefName: "dependabot/npm_and_yarn/lodash-4" }),
      ]),
      "[]",
    ]);
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: { PHOEBE_REVIEWS_PR_SCOPE: "all" },
      internal: { exec, sleep: async () => {} },
    });

    expect(github.listOpenPhoebePrs().map((pr) => pr.number)).toEqual([5, 6]);
  });

  test("a per-kind env var outside the enum stops the client being built", () => {
    const { exec, calls } = stubExec([]);
    expect(() =>
      createGitHubClient({
        config: resolveConfig(minimalUser()),
        env: { PHOEBE_CHECKS_PR_SCOPE: "renovate/" },
        internal: { exec, sleep: async () => {} },
      }),
    ).toThrow(/PHOEBE_CHECKS_PR_SCOPE must be one of phoebe, all/);
    expect(calls).toEqual([]);
  });
});

describe("listMergedMemberPrs", () => {
  test("asks for merged PRs based on the feature branch", () => {
    const { github, calls } = clientWith([
      JSON.stringify([{ number: 22, headRefName: "phoebe/issue-380" }]),
    ]);

    expect(github.listMergedMemberPrs(341)).toEqual([
      { number: 22, headRefName: "phoebe/issue-380" },
    ]);
    expect(calls[0]!.args).toEqual([
      "pr",
      "list",
      "--base",
      "phoebe/feature-341",
      "--state",
      "merged",
      "--json",
      "number,headRefName",
      "--limit",
      "100",
      "-R",
      "acme/widget",
    ]);
  });
});

describe("updatePrBody", () => {
  test("pipes the new body through stdin", () => {
    const { github, calls } = clientWith([""]);
    github.updatePrBody(asPrNumber(99), "Part of #341.\n\nCloses #380\n");
    expect(calls[0]!.args).toEqual(["pr", "edit", "99", "--body-file", "-", "-R", "acme/widget"]);
    expect(calls[0]!.input).toBe("Part of #341.\n\nCloses #380\n");
  });
});

describe("prBody", () => {
  test("reads the body, empty when GitHub has none", () => {
    const { github, calls } = clientWith([JSON.stringify({ body: "Closes #1" }), '{"body":null}']);
    expect(github.prBody(asPrNumber(99))).toBe("Closes #1");
    expect(github.prBody(asPrNumber(99))).toBe("");
    expect(calls[0]!.args.slice(0, 5)).toEqual(["pr", "view", "99", "--json", "body"]);
  });
});

describe("updateIssueBody", () => {
  test("pipes the new body through stdin", () => {
    const { github, calls } = clientWith([""]);
    github.updateIssueBody(42, "| table |\n");
    expect(calls[0]!.args).toEqual([
      "issue",
      "edit",
      "42",
      "--body-file",
      "-",
      "-R",
      "acme/widget",
    ]);
    expect(calls[0]!.input).toBe("| table |\n");
  });
});

describe("closeIssue", () => {
  test("closes with the reason given", () => {
    const { github, calls } = clientWith(["", ""]);
    github.closeIssue(42, "completed");
    github.closeIssue(43, "not planned");
    expect(calls.map((c) => c.args)).toEqual([
      ["issue", "close", "42", "--reason", "completed", "-R", "acme/widget"],
      ["issue", "close", "43", "--reason", "not planned", "-R", "acme/widget"],
    ]);
  });
});

describe("createGhExecutor", () => {
  const posix = test.skipIf(process.platform === "win32");
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fakeGhOnPath(): NodeJS.ProcessEnv {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-gh-"));
    tempDirs.push(dir);
    const gh = join(dir, "gh");
    writeFileSync(gh, "#!/bin/sh\ncat\n");
    chmodSync(gh, 0o755);
    return { PATH: `${dir}:${process.env.PATH ?? ""}` };
  }

  posix("forwards input on the captured path", () => {
    const exec = createGhExecutor(fakeGhOnPath());
    expect(exec(["api", "--input", "-"], { input: '{"ref":"x"}' })).toBe('{"ref":"x"}');
  });

  posix("captures a response larger than Node's 1 MiB default buffer", () => {
    const exec = createGhExecutor(fakeGhOnPath());
    const big = "x".repeat(8 * 1024 * 1024);
    expect(exec(["api", "--input", "-"], { input: big })).toHaveLength(big.length);
  });

  posix("forwards input on the inherit path without throwing", () => {
    const exec = createGhExecutor(fakeGhOnPath());
    expect(() => exec(["api", "--input", "-"], { input: "{}", inherit: true })).not.toThrow();
  });
});

describe("issue filing surface (sentry kind)", () => {
  test("createIssue streams the body on stdin and reads the number off the printed URL", () => {
    const { github, calls } = clientWith(["https://github.com/acme/widget/issues/42\n"]);
    expect(github.createIssue({ title: "Sentry: boom", body: "the body" })).toBe(42);
    expect(calls[0]?.args).toEqual([
      "issue",
      "create",
      "--title",
      "Sentry: boom",
      "--body-file",
      "-",
      "-R",
      "acme/widget",
    ]);
    expect(calls[0]?.input).toBe("the body");
  });

  test("createIssue refuses to guess when gh prints no URL", () => {
    const { github } = clientWith(["something else"]);
    expect(() => github.createIssue({ title: "t", body: "b" })).toThrow(
      "did not print an issue URL",
    );
  });

  test("createPullRequest streams the body on stdin and reads the number off the printed URL", () => {
    const { github, calls } = clientWith(["https://github.com/acme/widget/pull/57\n"]);
    expect(
      github.createPullRequest({
        head: "phoebe/observer/x",
        base: "main",
        title: "Observer: x",
        body: "the body",
      }),
    ).toBe(57);
    expect(calls[0]?.args).toEqual([
      "pr",
      "create",
      "--head",
      "phoebe/observer/x",
      "--base",
      "main",
      "--title",
      "Observer: x",
      "--body-file",
      "-",
      "-R",
      "acme/widget",
    ]);
    expect(calls[0]?.input).toBe("the body");
    const silent = clientWith(["nothing useful"]);
    expect(() =>
      silent.github.createPullRequest({ head: "h", base: "main", title: "t", body: "b" }),
    ).toThrow("did not print a PR URL");
  });

  test("createPullRequest opens a draft when asked", () => {
    const { github, calls } = clientWith(["https://github.com/acme/widget/pull/57\n"]);
    github.createPullRequest({ head: "h", base: "main", title: "t", body: "b", draft: true });
    expect(calls[0]?.args).toContain("--draft");
  });

  test("prGradeFacts reads the branches, the body and the label names in one call", () => {
    const refs = { number: 57, headRefName: "phoebe/issue-7", baseRefName: "main" };
    const { github, calls } = clientWith([
      JSON.stringify({ ...refs, body: null, labels: [{ name: "a" }] }),
    ]);
    expect(github.prGradeFacts(asPrNumber(57))).toEqual({ ...refs, body: "", labels: ["a"] });
    expect(calls).toHaveLength(1);
  });

  test("branchGradeFacts leaves out a fork's PR from a branch of the same name", () => {
    const pr = { headRefName: "phoebe/issue-7", baseRefName: "main", body: "b", labels: [] };
    const { github } = clientWith([
      JSON.stringify([
        { ...pr, number: 58, isCrossRepository: true },
        { ...pr, number: 57, isCrossRepository: false },
      ]),
    ]);
    expect(github.branchGradeFacts(asBranchRef("phoebe/issue-7")).map((f) => f.number)).toEqual([
      57,
    ]);
  });

  test("issueState reads the REST close reason", () => {
    const { github, calls } = clientWith([
      JSON.stringify({
        state: "closed",
        state_reason: "not_planned",
        closed_at: "2026-09-10T00:00:00Z",
      }),
    ]);
    expect(github.issueState(7)).toEqual({
      state: "closed",
      stateReason: "not_planned",
      closedAt: "2026-09-10T00:00:00Z",
    });
    expect(calls[0]?.args).toEqual(["api", "repos/acme/widget/issues/7"]);
  });

  test("listIssuesMentioning searches every state, drops PRs, and walks pages until a short one", () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      body: `<!-- phoebe-sentry group=${i + 1} -->`,
      state: "open",
    }));
    const { github, calls } = clientWith([
      JSON.stringify({ items: fullPage }),
      JSON.stringify({
        items: [
          {
            number: 200,
            title: "Sentry: boom",
            body: "x",
            state: "closed",
            state_reason: "completed",
            closed_at: "2026-09-01T00:00:00Z",
            labels: [{ name: "sentry" }],
          },
          { number: 201, body: "pr", state: "open", pull_request: { url: "…" } },
        ],
      }),
    ]);
    const hits = github.listIssuesMentioning("phoebe-sentry");
    expect(hits).toHaveLength(101);
    expect(hits[100]).toEqual({
      number: 200,
      title: "Sentry: boom",
      body: "x",
      state: "closed",
      stateReason: "completed",
      closedAt: "2026-09-01T00:00:00Z",
      labels: ["sentry"],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args[1]).toBe(
      `search/issues?q=${encodeURIComponent('repo:acme/widget "phoebe-sentry" in:body is:issue')}&per_page=100&page=1&sort=created&order=desc`,
    );
    expect(calls[1]?.args[1]).toContain("page=2");
  });

  test("listPrsMentioning searches PRs in every state and reads merged from merged_at", () => {
    const { github, calls } = clientWith([
      JSON.stringify({
        items: [
          {
            number: 7,
            title: "Bump x",
            body: "m",
            state: "closed",
            closed_at: "2026-09-02T00:00:00Z",
            pull_request: { merged_at: "2026-09-02T00:00:00Z" },
          },
          {
            number: 8,
            body: null,
            state: "closed",
            closed_at: "2026-09-03T00:00:00Z",
            pull_request: { merged_at: null },
          },
          { number: 9, body: "o", state: "open", pull_request: {} },
          { number: 10, body: "issue", state: "open" },
        ],
      }),
    ]);
    expect(github.listPrsMentioning("phoebe-dependencies")).toEqual([
      {
        number: 7,
        title: "Bump x",
        body: "m",
        state: "closed",
        merged: true,
        closedAt: "2026-09-02T00:00:00Z",
      },
      {
        number: 8,
        title: "",
        body: "",
        state: "closed",
        merged: false,
        closedAt: "2026-09-03T00:00:00Z",
      },
      { number: 9, title: "", body: "o", state: "open", merged: false, closedAt: null },
    ]);
    expect(calls[0]?.args[1]).toBe(
      `search/issues?q=${encodeURIComponent('repo:acme/widget "phoebe-dependencies" in:body is:pr')}&per_page=100&page=1&sort=created&order=desc`,
    );
  });
});

describe("the bench selection reads (#939)", () => {
  test("listMergedPrs filters by merge date, newest merge first, and reads only", () => {
    const { github, calls } = clientWith([
      JSON.stringify([
        { number: 1, headRefName: "phoebe/issue-1", mergedAt: "2026-11-01T00:00:00Z" },
        { number: 2, headRefName: "phoebe/issue-2", mergedAt: "2026-11-03T00:00:00Z" },
        { number: 3, headRefName: "phoebe/issue-3", mergedAt: null },
      ]),
    ]);
    expect(github.listMergedPrs({ since: "2026-10-01", limit: 1000 })).toEqual([
      { number: 2, headRefName: "phoebe/issue-2", mergedAt: "2026-11-03T00:00:00Z" },
      { number: 1, headRefName: "phoebe/issue-1", mergedAt: "2026-11-01T00:00:00Z" },
    ]);
    expect(calls[0]?.args).toEqual([
      "pr",
      "list",
      "--state",
      "merged",
      "--limit",
      "1000",
      "--search",
      "merged:>=2026-10-01",
      "--json",
      "number,headRefName,mergedAt",
      "-R",
      "acme/widget",
    ]);
    expect(calls[0]?.inherit).toBeUndefined();
  });

  test("listLabeledPrs leaves out PRs carrying an excluded label before the limit applies", () => {
    const { github, calls } = clientWith(["[]"]);
    github.listLabeledPrs("phoebe:bench", ["phoebe:quarantined"]);
    expect(calls[0]?.args).toEqual([
      "pr",
      "list",
      "--state",
      "open",
      "--label",
      "phoebe:bench",
      "--limit",
      "100",
      "--search",
      'sort:created-asc -label:"phoebe:quarantined"',
      "--json",
      "number,title,headRefName,headRefOid,labels",
      "-R",
      "acme/widget",
    ]);
  });

  test("benchPrFacts reads one PR's merge, commits, stack signals and closing issues", () => {
    const { github, calls } = clientWith([
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 20,
              createdAt: "2026-11-02T00:00:00Z",
              merged: true,
              baseRefName: "main",
              headRefName: "phoebe/issue-12",
              headRefOid: "a".repeat(40),
              body: null,
              mergeCommit: { oid: "b".repeat(40) },
              closingIssuesReferences: { nodes: [{ number: 12 }] },
              commits: {
                totalCount: 2,
                nodes: [
                  { commit: { oid: "a".repeat(40), author: { name: "Phoebe", email: "p@x" } } },
                ],
              },
              comments: { nodes: [{ body: "hi" }] },
              timelineItems: { nodes: [{ previousRefName: "phoebe/issue-11" }] },
            },
          },
        },
      }),
    ]);
    expect(github.benchPrFacts(asPrNumber(20))).toEqual({
      number: 20,
      createdAt: "2026-11-02T00:00:00Z",
      merged: true,
      baseRefName: "main",
      headRefName: "phoebe/issue-12",
      headRefOid: "a".repeat(40),
      mergeCommitOid: "b".repeat(40),
      body: "",
      closingIssues: [12],
      commits: [{ oid: "a".repeat(40), authorName: "Phoebe", authorEmail: "p@x" }],
      commitsTruncated: true,
      commentBodies: ["hi"],
      baseRefChanged: true,
    });
    expect(calls[0]?.args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(calls[0]?.args).toContain("pr=20");
  });

  test("benchIssueFacts walks every page of comments and collects labels ever added", () => {
    const issuePage = (cursor: string | null, comment: string) =>
      JSON.stringify({
        data: {
          repository: {
            issue: {
              number: 12,
              title: "Fix it",
              body: "Broken.",
              labels: { nodes: [{ name: "ready-for-agent" }] },
              timelineItems: {
                nodes: [{ label: { name: "processing" } }, {}, { label: { name: "processing" } }],
              },
              comments: {
                pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
                nodes: [{ body: comment, createdAt: "2026-11-01T00:00:00Z", author: null }],
              },
            },
          },
        },
      });
    const { github, calls } = clientWith([issuePage("c1", "first"), issuePage(null, "second")]);
    expect(github.benchIssueFacts(12)).toEqual({
      number: 12,
      title: "Fix it",
      body: "Broken.",
      labels: ["ready-for-agent"],
      labelsEverAdded: ["processing"],
      comments: [
        { body: "first", createdAt: "2026-11-01T00:00:00Z", authorLogin: null },
        { body: "second", createdAt: "2026-11-01T00:00:00Z", authorLogin: null },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).not.toContain("cursor=c1");
    expect(calls[1]?.args).toContain("cursor=c1");
  });
});

describe("the observer's PR outcome reads (#935)", () => {
  const rawPr = (number: number) => ({
    number,
    state: number % 2 === 0 ? "MERGED" : "CLOSED",
    createdAt: "2026-11-02T00:00:00Z",
    mergedAt: number % 2 === 0 ? "2026-11-03T00:00:00Z" : null,
    closedAt: "2026-11-03T00:00:00Z",
    headRefName: `phoebe/issue-${number}`,
    body: null,
    mergeCommit: number % 2 === 0 ? { oid: "e".repeat(40) } : null,
    labels: { nodes: [{ name: "phoebe:observer" }] },
    closingIssuesReferences: { nodes: [{ number: 5 }] },
    reviews: { totalCount: 1 },
    reviewThreads: { totalCount: 4 },
    commits: {
      totalCount: 2,
      nodes: [
        {
          commit: {
            oid: "a".repeat(40),
            author: { name: "Phoebe", email: "p@example.com" },
            parents: { totalCount: 1 },
          },
        },
      ],
    },
  });
  const batch = (numbers: number[]) =>
    JSON.stringify({
      data: {
        repository: Object.fromEntries(
          numbers.map((number, index) => [`p${index}`, rawPr(number)]),
        ),
      },
    });
  const argOf = (args: readonly string[], name: string): string | undefined =>
    args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

  test("observedPrs reads ten PRs per GraphQL query, so twenty cost two", () => {
    const numbers = Array.from({ length: 20 }, (_, index) => 100 + index);
    const { github, calls } = clientWith([batch(numbers.slice(0, 10)), batch(numbers.slice(10))]);
    const prs = github.observedPrs(numbers);
    expect(calls).toHaveLength(2);
    expect(prs.map((pr) => pr.number)).toEqual(numbers);
    expect(argOf(calls[0]!.args, "n9")).toBe("109");
    expect(argOf(calls[1]!.args, "n0")).toBe("110");
    expect(argOf(calls[0]!.args, "query")).toContain("p9: pullRequest(number:$n9) { ...O }");
    expect(argOf(calls[0]!.args, "query")).not.toContain("statusCheckRollup");
    expect(prs[0]).toEqual({
      number: 100,
      state: "merged",
      createdAt: "2026-11-02T00:00:00Z",
      mergedAt: "2026-11-03T00:00:00Z",
      closedAt: "2026-11-03T00:00:00Z",
      headRefName: "phoebe/issue-100",
      mergeCommitOid: "e".repeat(40),
      body: "",
      labels: ["phoebe:observer"],
      closingIssues: [5],
      changesRequested: 1,
      reviewThreads: 4,
      commits: [
        { oid: "a".repeat(40), authorName: "Phoebe", authorEmail: "p@example.com", parents: 1 },
      ],
      commitsTruncated: true,
    });
    expect(prs[1]?.state).toBe("closed");
  });

  test("branchPrs asks for every branch in one query, as variables", () => {
    const { github, calls } = clientWith([
      JSON.stringify({
        data: {
          r0: {
            pullRequests: {
              nodes: [{ number: 7, createdAt: "2026-11-02T00:00:00Z", closedAt: null }],
            },
          },
          r1: { pullRequests: { nodes: [] } },
        },
      }),
    ]);
    const found = github.branchPrs(["phoebe/issue-6", 'odd"branch']);
    expect(calls).toHaveLength(1);
    expect(argOf(calls[0]!.args, "b1")).toBe('odd"branch');
    expect(argOf(calls[0]!.args, "query")).not.toContain("odd");
    expect([...found]).toEqual([
      ["phoebe/issue-6", [{ number: 7, createdAt: "2026-11-02T00:00:00Z", closedAt: null }]],
      ['odd"branch', []],
    ]);
  });

  test("revertPrs is one search of this repo's PRs titled Revert", () => {
    const { github, calls } = clientWith([
      JSON.stringify({
        data: {
          search: {
            nodes: [
              {
                number: 57,
                title: 'Revert "x"',
                body: "Reverts acme/widget#7",
                headRefName: "revert-7-phoebe/issue-6",
                merged: true,
              },
              {},
            ],
          },
        },
      }),
    ]);
    expect(github.revertPrs("2026-11-01")).toEqual([
      {
        number: 57,
        title: 'Revert "x"',
        body: "Reverts acme/widget#7",
        headRefName: "revert-7-phoebe/issue-6",
        merged: true,
      },
    ]);
    expect(argOf(calls[0]!.args, "q")).toBe(
      "repo:acme/widget is:pr Revert in:title created:>=2026-11-01",
    );
    expect(argOf(calls[0]!.args, "owner")).toBeUndefined();
  });

  test("branchWorkflowRuns is one REST call per branch, projected to the fields it reads", () => {
    const { github, calls } = clientWith([
      JSON.stringify([
        {
          name: "ready",
          head_sha: "a".repeat(40),
          conclusion: "failure",
          created_at: "2026-11-02T01:00:00Z",
        },
      ]),
    ]);
    expect(github.branchWorkflowRuns("phoebe/issue-6")).toEqual([
      {
        name: "ready",
        headSha: "a".repeat(40),
        conclusion: "failure",
        createdAt: "2026-11-02T01:00:00Z",
      },
    ]);
    expect(calls[0]?.args).toEqual([
      "api",
      "repos/acme/widget/actions/runs?branch=phoebe%2Fissue-6&per_page=100",
      "--jq",
      "[.workflow_runs[] | {name, head_sha, conclusion, created_at}]",
    ]);
  });
});

describe("listOwnOpenPrs", () => {
  function row(over: Record<string, unknown>): Record<string, unknown> {
    return {
      number: 1,
      title: "Phoebe: t",
      headRefName: "phoebe/issue-1",
      body: null,
      isCrossRepository: false,
      labels: [],
      ...over,
    };
  }

  test("keeps Phoebe's own branches, drafts included, and drops forks and opted-out PRs", () => {
    const { github } = clientWith([
      JSON.stringify([
        row({ number: 1 }),
        row({ number: 2, headRefName: "renovate/react" }),
        row({ number: 3, isCrossRepository: true }),
        row({ number: 4, labels: [{ name: "ready-for-human" }] }),
        row({ number: 5, headRefName: "phoebe/feature-9", body: "Part of #9." }),
      ]),
    ]);
    expect(github.listOwnOpenPrs()).toEqual([
      { number: 1, title: "Phoebe: t", headRefName: "phoebe/issue-1", body: "" },
      { number: 5, title: "Phoebe: t", headRefName: "phoebe/feature-9", body: "Part of #9." },
    ]);
  });
});

describe("the prompt's reads", () => {
  test("issueText keeps label names and every comment body, in order", () => {
    const { github } = clientWith([
      JSON.stringify({
        number: 7,
        title: "Fix it",
        body: "Broken.",
        labels: [{ name: "bug" }, { name: "ready-for-agent" }],
        comments: [
          { body: "first", author: { login: "ada" } },
          { body: "second", author: null },
        ],
      }),
    ]);
    expect(github.issueText(7)).toEqual({
      number: 7,
      title: "Fix it",
      body: "Broken.",
      labels: ["bug", "ready-for-agent"],
      comments: ["first", "second"],
    });
  });

  test("recentPhoebePrs searches merged PRs on Phoebe's branch prefix", () => {
    const { github, calls } = clientWith([JSON.stringify([{ number: 3, title: "Phoebe: a" }])]);
    expect(github.recentPhoebePrs(10)).toEqual([{ number: 3, title: "Phoebe: a" }]);
    expect(calls[0]!.args.slice(0, 8)).toEqual([
      "pr",
      "list",
      "--state",
      "merged",
      "--search",
      "head:phoebe/",
      "--limit",
      "10",
    ]);
  });
});

describe("recentMergedPrTitles", () => {
  test("orders by merge time and leaves out Phoebe's own PRs", () => {
    const { github, calls } = clientWith([
      JSON.stringify([
        { title: "fix: updated last", headRefName: "fix-a", mergedAt: "2026-11-01T00:00:00Z" },
        { title: "Phoebe: mine", headRefName: "phoebe/issue-3", mergedAt: "2026-12-02T00:00:00Z" },
        { title: "feat: merged last", headRefName: "feat-b", mergedAt: "2026-12-01T00:00:00Z" },
        { title: "docs: in between", headRefName: "docs-c", mergedAt: "2026-11-15T00:00:00Z" },
      ]),
    ]);
    expect(github.recentMergedPrTitles(2)).toEqual(["feat: merged last", "docs: in between"]);
    expect(calls[0]!.args).toContain("sort:updated-desc");
  });

  test("reads further back when Phoebe's own PRs fill the first page", () => {
    const mine = Array.from({ length: 100 }, (_, i) => ({
      title: `Phoebe: ${i}`,
      headRefName: `phoebe/issue-${i}`,
      mergedAt: "2026-12-02T00:00:00Z",
    }));
    const theirs = { title: "fix: older", headRefName: "fix-a", mergedAt: "2026-10-01T00:00:00Z" };
    const { github, calls } = clientWith([JSON.stringify(mine), JSON.stringify([...mine, theirs])]);
    expect(github.recentMergedPrTitles(20)).toEqual(["fix: older"]);
    expect(calls.map((call) => call.args[call.args.indexOf("--limit") + 1])).toEqual([
      "100",
      "1000",
    ]);
  });
});

describe("retitlePr", () => {
  test("edits the title and nothing else", () => {
    const { github, calls } = clientWith([""]);
    github.retitlePr(asPrNumber(7), "fix(deps): bump tar");
    expect(calls[0]!.args.slice(0, -2)).toEqual([
      "pr",
      "edit",
      "7",
      "--title",
      "fix(deps): bump tar",
    ]);
  });
});

describe("workflow runs, their jobs and logs", () => {
  const row = (id: number, createdAt: string, over: Record<string, unknown> = {}) => ({
    id,
    name: "CI",
    head_branch: "feature",
    head_sha: "a".repeat(40),
    head: "acme/widget",
    base: "acme/widget",
    status: "completed",
    conclusion: "failure",
    run_attempt: 2,
    created_at: createdAt,
    ...over,
  });
  const period = {
    from: new Date("2026-12-01T00:00:00.500Z"),
    to: new Date("2026-12-02T00:00:00.900Z"),
  };

  test("a run says whether its head is a fork, a deleted one included", () => {
    const at = "2026-12-01T10:00:00Z";
    const { github, calls } = clientWith([
      JSON.stringify([row(1, at), row(2, at, { head: "ada/widget" }), row(3, at, { head: null })]),
    ]);
    const runs = github.workflowRuns(period);
    expect(runs.map((run) => run.fromFork)).toEqual([false, true, true]);
    expect(runs[0]).toEqual({
      id: 1,
      name: "CI",
      headBranch: "feature",
      headSha: "a".repeat(40),
      fromFork: false,
      status: "completed",
      conclusion: "failure",
      attempt: 2,
      createdAt: at,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[1]).toBe(
      "repos/acme/widget/actions/runs?created=2026-12-01T00%3A00%3A00Z..2026-12-02T00%3A00%3A00Z&per_page=100&page=1",
    );
  });

  test("a period with more runs than one search returns is read in several, each run once", () => {
    const newest = Date.parse("2026-12-01T23:00:00Z");
    const all = Array.from({ length: 2_350 }, (_, i) =>
      row(i + 1, new Date(newest - Math.floor(i / 3) * 1_000).toISOString().replace(".000", "")),
    );
    const searches = new Set<string>();
    const github = createGitHubClient({
      config: resolveConfig(minimalUser()),
      env: {},
      internal: {
        exec: (args) => {
          const url = new URL(args[1]!, "https://api.github.com/");
          const [from, to] = url.searchParams.get("created")!.split("..");
          searches.add(to!);
          const page = Number(url.searchParams.get("page"));
          return JSON.stringify(
            all
              .filter((run) => run.created_at >= from! && run.created_at <= to!)
              .slice(0, 1_000)
              .slice((page - 1) * 100, page * 100),
          );
        },
      },
    });
    const ids = github.workflowRuns(period).map((run) => run.id);
    expect(new Set(ids).size).toBe(2_350);
    expect(ids).toHaveLength(2_350);
    expect(searches.size).toBe(3);
  });

  test("the jobs of every attempt are read, over every page", () => {
    const jobRow = (id: number, attempt: number) => ({
      id,
      name: "test",
      run_attempt: attempt,
      conclusion: "success",
      started_at: "2026-12-01T10:00:00Z",
      completed_at: null,
      html_url: null,
    });
    const { github, calls } = clientWith([
      JSON.stringify(Array.from({ length: 100 }, (_, i) => jobRow(i, 1))),
      JSON.stringify([jobRow(100, 2)]),
    ]);
    const jobs = github.workflowJobs(7);
    expect(jobs).toHaveLength(101);
    expect(jobs.at(-1)).toEqual({
      id: 100,
      name: "test",
      attempt: 2,
      conclusion: "success",
      startedAt: "2026-12-01T10:00:00Z",
      completedAt: null,
      url: "https://github.com/acme/widget/actions/runs/7/job/100",
    });
    expect(calls.map((call) => call.args[1])).toEqual([
      "repos/acme/widget/actions/runs/7/jobs?filter=all&per_page=100&page=1",
      "repos/acme/widget/actions/runs/7/jobs?filter=all&per_page=100&page=2",
    ]);
  });

  test("a job's log comes back as it is", () => {
    const { github, calls } = clientWith(["line one\nline two\n"]);
    expect(github.jobLog(9)).toBe("line one\nline two\n");
    expect(calls[0]!.args).toEqual(["api", "repos/acme/widget/actions/jobs/9/logs"]);
  });
});

test("openIssuesNaming searches titles and bodies of open issues, with their authors", () => {
  const { github, calls } = clientWith([
    JSON.stringify({
      items: [
        { number: 4, title: "a.test.ts is flaky", body: null, user: { login: "ada" } },
        { number: 3, title: "t", body: "a.test.ts", user: null },
      ],
    }),
  ]);
  expect(github.openIssuesNaming('a".test.ts')).toEqual([
    { number: 4, title: "a.test.ts is flaky", body: "", authorLogin: "ada" },
    { number: 3, title: "t", body: "a.test.ts", authorLogin: null },
  ]);
  expect(decodeURIComponent(calls[0]!.args[1]!)).toContain(
    'q=repo:acme/widget "a .test.ts" in:title,body is:issue is:open&',
  );
});

test("openIssuesMatching searches open issues for every word, and takes a qualifier as text", () => {
  const { github, calls } = clientWith([
    JSON.stringify({ items: [{ number: 4, title: "t", body: null, user: { login: "ada" } }] }),
  ]);
  expect(github.openIssuesMatching('TypeError: "cart" — repo:other/private')).toEqual([
    { number: 4, title: "t", body: "", authorLogin: "ada" },
  ]);
  expect(decodeURIComponent(calls[0]!.args[1]!)).toContain(
    'q=repo:acme/widget "TypeError:" "cart" "repo:other/private" is:issue is:open&',
  );
  expect(() => github.openIssuesMatching(' "" — ')).toThrow("at least one word");
  expect(calls).toHaveLength(1);
});
