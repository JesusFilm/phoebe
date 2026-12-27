import { describe, expect, test } from "vite-plus/test";
import { batchPrReads } from "./batched-pr-reads.ts";
import { asBranchRef, asPrNumber, asSha, type PrNumber } from "./branded.ts";
import type { PrDiscoveryFacts, PrMergeInfo } from "./github-client.ts";
import { stubGitHub, type GitHubStubOverrides } from "./github-stub.ts";

function mergeInfoOf(prNumber: PrNumber, mergeable = "MERGEABLE"): PrMergeInfo {
  return {
    number: prNumber,
    headRefName: asBranchRef(`phoebe/issue-${prNumber}`),
    baseRefName: asBranchRef("main"),
    headRefOid: asSha("a".repeat(40)),
    mergeable,
    mergeStateStatus: "CLEAN",
  };
}

function factsOf(prNumber: PrNumber, over: Partial<PrDiscoveryFacts> = {}): PrDiscoveryFacts {
  return {
    mergeInfo: mergeInfoOf(prNumber),
    commentBodies: [`batched ${prNumber}`],
    reviewThreads: [{ isResolved: false, isOutdated: false, comments: [] }],
    ...over,
  };
}

const ONE = asPrNumber(1);
const TWO = asPrNumber(2);

function reading(
  over: GitHubStubOverrides = {},
  facts: (prNumber: PrNumber) => PrDiscoveryFacts = factsOf,
) {
  const batches: PrNumber[][] = [];
  const single: string[] = [];
  const warnings: string[] = [];
  const github = stubGitHub({
    openPrs: () =>
      [ONE, TWO].map((number) => ({
        number,
        headRefName: asBranchRef(`phoebe/issue-${number}`),
        authorLogin: "phoebe-bot",
      })),
    prDiscoveryFacts: (prNumbers) => {
      batches.push([...prNumbers]);
      return new Map(prNumbers.map((prNumber) => [prNumber, facts(prNumber)]));
    },
    mergeInfo: async (prNumber) => {
      single.push(`mergeInfo ${prNumber}`);
      return mergeInfoOf(prNumber, "CONFLICTING");
    },
    prCommentBodies: (prNumber) => {
      single.push(`comments ${prNumber}`);
      return [`live ${prNumber}`];
    },
    reviewThreads: (prNumber) => {
      single.push(`threads ${prNumber}`);
      return [];
    },
    postPrComment: () => {},
    postUnitComment: () => {},
    ...over,
  });
  const reads = batchPrReads({
    cycle: github.forCycle(),
    github,
    warn: (message) => warnings.push(message),
  });
  return { reads, github: reads.github, batches, single, warnings };
}

const eventLoopTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("batchPrReads", () => {
  test("answers every per-PR read of the listed PRs from one query", async () => {
    const { github, batches, single } = reading();

    for (const { number } of github.openPrs()) {
      expect((await github.mergeInfo(number)).mergeable).toBe("MERGEABLE");
      expect(github.prCommentBodies(number)).toEqual([`batched ${number}`]);
      expect(github.reviewThreads(number)).toHaveLength(1);
    }

    expect(batches).toEqual([[ONE, TWO]]);
    expect(single).toEqual([]);
  });

  test("listing the PRs sends no query until one of them is read", () => {
    const { github, batches } = reading();

    github.openPrs();

    expect(batches).toEqual([]);
  });

  test("a PR nobody listed is read on its own", async () => {
    const { github, batches, single } = reading();

    github.prCommentBodies(ONE);
    github.openPrs();
    await github.mergeInfo(asPrNumber(9));

    expect(batches).toEqual([]);
    expect(single).toEqual(["comments 1", "mergeInfo 9"]);
  });

  test("an UNKNOWN merge state goes to the cycle client, which retries it", async () => {
    const { github, single } = reading({}, (prNumber) =>
      factsOf(prNumber, { mergeInfo: mergeInfoOf(prNumber, "UNKNOWN") }),
    );
    github.openPrs();

    expect((await github.mergeInfo(ONE)).mergeable).toBe("CONFLICTING");
    expect(single).toEqual(["mergeInfo 1"]);
  });

  test("comments and threads too long for the query are read on their own", () => {
    const { github, single } = reading({}, (prNumber) =>
      factsOf(prNumber, { commentBodies: null, reviewThreads: null }),
    );
    github.openPrs();

    expect(github.prCommentBodies(ONE)).toEqual(["live 1"]);
    expect(github.reviewThreads(ONE)).toEqual([]);
    expect(single).toEqual(["comments 1", "threads 1"]);
  });

  test("a failed query is warned once and every read falls back", async () => {
    const { github, single, warnings } = reading({
      prDiscoveryFacts: () => {
        throw new Error("GraphQL: timeout");
      },
    });
    github.openPrs();

    await github.mergeInfo(ONE);
    github.prCommentBodies(ONE);
    github.reviewThreads(TWO);

    expect(single).toEqual(["mergeInfo 1", "comments 1", "threads 2"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("GraphQL: timeout");
  });

  test("the warning gives GitHub's error, not the query that was sent", () => {
    const { github, warnings } = reading({
      prDiscoveryFacts: () => {
        throw Object.assign(new Error("Command failed: gh api graphql -f query=query($owner"), {
          stderr: "GraphQL: Something went wrong\n",
        });
      },
    });
    github.openPrs();

    github.prCommentBodies(ONE);

    expect(warnings).toEqual([
      "Could not read the open PRs in one query, so this cycle reads them one by one — " +
        "GraphQL: Something went wrong",
    ]);
  });

  test("a wait drops the comments, so a watermark posted meanwhile is seen", async () => {
    let body = "before";
    const { github, batches } = reading({}, (prNumber) =>
      factsOf(prNumber, { commentBodies: [body] }),
    );
    github.openPrs();
    expect(github.prCommentBodies(ONE)).toEqual(["before"]);

    body = "after";
    await eventLoopTurn();

    expect(github.prCommentBodies(ONE)).toEqual(["after"]);
    expect(batches).toHaveLength(2);
  });

  test("merge state survives a wait, so one cycle sees one head per PR", async () => {
    const { github, batches } = reading();
    github.openPrs();
    const before = await github.mergeInfo(ONE);

    await eventLoopTurn();

    expect(await github.mergeInfo(ONE)).toBe(before);
    expect(batches).toHaveLength(1);
  });

  test("a kind that waits between PRs stops sending the query after three", async () => {
    const { github, batches, single } = reading();
    github.openPrs();

    for (let read = 0; read < 5; read += 1) {
      github.prCommentBodies(ONE);
      await eventLoopTurn();
    }

    expect(batches).toHaveLength(3);
    expect(single).toEqual(["comments 1", "comments 1"]);
  });

  test.each([
    ["postPrComment", (r: ReturnType<typeof reading>) => r.github.postPrComment(ONE, "hi")],
    [
      "postUnitComment",
      (r: ReturnType<typeof reading>) =>
        r.github.postUnitComment({ objectType: "pr", id: 1 }, "hi"),
    ],
  ])("%s makes the next read of that PR live", (_name, post) => {
    const setup = reading();
    setup.github.openPrs();
    setup.github.prCommentBodies(ONE);

    post(setup);

    expect(setup.github.prCommentBodies(ONE)).toEqual(["live 1"]);
    expect(setup.github.prCommentBodies(TWO)).toEqual(["batched 2"]);
  });

  test("after close, comments and threads are live and merge state still holds", async () => {
    const { reads, github, batches, single } = reading();
    github.openPrs();
    await github.mergeInfo(ONE);

    reads.close();

    expect(github.prCommentBodies(ONE)).toEqual(["live 1"]);
    github.reviewThreads(ONE);
    expect((await github.mergeInfo(ONE)).mergeable).toBe("MERGEABLE");
    expect(single).toEqual(["comments 1", "threads 1"]);
    expect(batches).toHaveLength(1);
  });

  test("a caller that reorders its answer does not reorder the next one", () => {
    const { github } = reading({}, (prNumber) =>
      factsOf(prNumber, { commentBodies: ["old", "new"] }),
    );
    github.openPrs();

    github.prCommentBodies(ONE).reverse();

    expect(github.prCommentBodies(ONE)).toEqual(["old", "new"]);
  });
});
