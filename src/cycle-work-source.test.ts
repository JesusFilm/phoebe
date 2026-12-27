import { describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha, type PrNumber } from "./branded.ts";
import type { CycleGitHubClient, GitHubClient, PrMergeInfo } from "./github-client.ts";
import type { OriginHub } from "./origin-hub.ts";
import { issueBranch } from "./orchestrator.ts";
import { resolveConfig } from "./config-schema.ts";
import { createWorkSource, withFreshMergeInfo } from "./cycle-work-source.ts";
import { buildRegistry } from "./work-kinds/registry.ts";
import type { ChecksCandidate } from "./orchestrator.ts";
import type { IssueGraphNode } from "./feature-branch.ts";
import { stubGitHub } from "./github-stub.ts";

const TEST_CONFIG = resolveConfig({
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
});
const TEST_REGISTRY = buildRegistry(TEST_CONFIG);

type IssueBodySpy = {
  issueBody: GitHubClient["issueBody"];
  callCount: () => number;
};

function spyIssueBody(body = "no body"): IssueBodySpy {
  let count = 0;
  return {
    issueBody: (_n) => {
      count++;
      return body;
    },
    callCount: () => count,
  };
}

function failingCheckItems() {
  return [{ workflowName: "CI", status: "completed", conclusion: "failure" }];
}

function checksGitHub(opts: {
  prNumbers: number[];
  issueNumber: number;
  issueBody: GitHubClient["issueBody"];
  blockerPrState?: GitHubClient["blockerPrState"];
}): GitHubClient {
  const { prNumbers, issueNumber } = opts;
  const branch = issueBranch(issueNumber);
  const sha = (n: number) => asSha(`${"f" + n}`.padEnd(40, "0"));

  const cycle: CycleGitHubClient = {
    openPrs: () =>
      prNumbers.map((n) => ({
        number: asPrNumber(n),
        headRefName: branch,
        authorLogin: "phoebe-bot",
      })),
    mergeInfo: (prNumber: PrNumber) =>
      Promise.resolve({
        number: prNumber,
        headRefName: branch,
        headRefOid: sha(Number(prNumber)),
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
    prCommentBodies: () => [],
    resolveLogin: () => "phoebe-bot",
    reviewThreads: () => [],
    commitCheckItems: () => failingCheckItems(),
  } as unknown as CycleGitHubClient;

  return {
    forCycle: () => cycle,
    issueBody: opts.issueBody,
    commitCheckItems: () => failingCheckItems(),
    blockerPrState: opts.blockerPrState ?? (() => ({ open: false, merged: true })),
    listReadyIssues: () => [],
    listResearchIssues: () => [],
  } as unknown as GitHubClient;
}

function noopOriginHub(): OriginHub {
  return {
    fetch: () => {},
    branchHead: () => asSha("a".padEnd(40, "0")),
    commitsBehind: () => 0,
    worktreeDirFor: () => "/tmp/stub",
    addWorktreeForNew: () => {},
    addWorktreeForExisting: () => {},
    addWorktreeDetached: () => {},
    removeWorktree: () => {},
    lockWorktree: () => {},
    unlockWorktree: () => {},
    worktreeLease: () => ({ locked: false, holder: null }),
    listWorktrees: () => [],
    commitCount: () => 0,
    dirtyFileCount: () => 0,
    pushBranch: () => {},
    pushBranchWithLease: () => {},
    appendTrailerToCommits: () => "nothing" as const,
    withOutput: () => noopOriginHub(),
    filesAt: () => ({ list: () => [], read: () => null }),
    changedFiles: () => [],
    touchedFiles: () => [],
  };
}

const stubClock = { sleep: () => Promise.resolve(), now: () => new Date() };

describe("cycle-scoped issue-body cache", () => {
  test("two PRs sharing one issue number → issueBody fetched once per gather", async () => {
    const spy = spyIssueBody("body for issue 42");
    const github = checksGitHub({ prNumbers: [1, 2], issueNumber: 42, issueBody: spy.issueBody });
    const workSource = createWorkSource({
      github,
      originHub: noopOriginHub(),
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });

    await workSource.gatherCycle(["checks"]);
    expect(spy.callCount()).toBe(1);
  });

  test("a second gather fetches the same issue body again", async () => {
    const spy = spyIssueBody("body for issue 42");
    const github = checksGitHub({ prNumbers: [1], issueNumber: 42, issueBody: spy.issueBody });
    const workSource = createWorkSource({
      github,
      originHub: noopOriginHub(),
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });

    await workSource.gatherCycle(["checks"]);
    await workSource.gatherCycle(["checks"]);
    expect(spy.callCount()).toBe(2);
  });

  test("same issue gathered by two kinds in one cycle → fetched once", async () => {
    let bodyCallCount = 0;
    const issueBodySpy: GitHubClient["issueBody"] = (_n) => {
      bodyCallCount++;
      return "shared body";
    };

    const branch = issueBranch(55);
    const sha = asSha("c".padEnd(40, "0"));

    const cycle: CycleGitHubClient = {
      openPrs: () => [{ number: asPrNumber(10), headRefName: branch, authorLogin: "phoebe-bot" }],
      mergeInfo: (prNumber: PrNumber) =>
        Promise.resolve({
          number: prNumber,
          headRefName: branch,
          headRefOid: sha,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
        }),
      prCommentBodies: () => [],
      resolveLogin: () => "phoebe-bot",
      reviewThreads: () => [],
      commitCheckItems: () => failingCheckItems(),
    } as unknown as CycleGitHubClient;

    const github: GitHubClient = {
      forCycle: () => cycle,
      issueBody: issueBodySpy,
      commitCheckItems: () => failingCheckItems(),
      blockerPrState: () => ({ open: false, merged: true }),
      listReadyIssues: () => [],
      listResearchIssues: () => [],
    } as unknown as GitHubClient;

    const originHub = noopOriginHub();
    const workSource = createWorkSource({
      github,
      originHub,
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });

    await workSource.gatherCycle(["checks", "reviews"]);
    expect(bodyCallCount).toBe(1);
  });
});

describe("issue-body error isolation", () => {
  test("unreadable body drops the candidate but gather completes", async () => {
    const branch = issueBranch(77);
    const sha = (n: number) => asSha(`${"e" + n}`.padEnd(40, "0"));

    const cycle: CycleGitHubClient = {
      openPrs: () => [
        { number: asPrNumber(20), headRefName: branch, authorLogin: "phoebe-bot" },
        { number: asPrNumber(21), headRefName: issueBranch(78), authorLogin: "phoebe-bot" },
      ],
      mergeInfo: (prNumber: PrNumber) =>
        Promise.resolve({
          number: prNumber,
          headRefName: Number(prNumber) === 20 ? branch : issueBranch(78),
          headRefOid: sha(Number(prNumber)),
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
        }),
      prCommentBodies: () => [],
      resolveLogin: () => "phoebe-bot",
      reviewThreads: () => [],
      commitCheckItems: () => failingCheckItems(),
    } as unknown as CycleGitHubClient;

    const github: GitHubClient = {
      forCycle: () => cycle,
      issueBody: (n: number) => {
        if (n === 77) throw new Error("not found");
        return "body for 78";
      },
      commitCheckItems: () => failingCheckItems(),
      blockerPrState: () => ({ open: false, merged: true }),
      listReadyIssues: () => [],
      listResearchIssues: () => [],
    } as unknown as GitHubClient;

    const workSource = createWorkSource({
      github,
      originHub: noopOriginHub(),
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });

    const { record } = await workSource.gatherCycle(["checks"]);
    const checks = record.gathered.get("checks") as { candidates: ChecksCandidate[] };
    expect(checks.candidates.map((p) => Number(p.prNumber))).toEqual([21]);
  });
});

describe("cycle-scoped feature membership", () => {
  function featureGitHub(opts: { graphFails?: readonly number[] } = {}) {
    const nodeReads: number[] = [];
    const prReads: number[] = [];
    const graph: Record<number, IssueGraphNode> = {
      200: { number: 200, title: "", labels: [], body: "", closed: false, parentNumber: 100 },
      201: { number: 201, title: "", labels: [], body: "", closed: false, parentNumber: 100 },
      100: { number: 100, title: "", labels: [], body: "", closed: false, parentNumber: 1 },
      1: {
        number: 1,
        title: "Feature",
        labels: [TEST_CONFIG.featureLabel],
        body: "",
        closed: false,
        parentNumber: null,
      },
    };
    const github = stubGitHub({
      issueGraphNode: (n: number) => {
        nodeReads.push(n);
        if (opts.graphFails?.includes(n)) throw new Error("gh: 404");
        const node = graph[n];
        if (!node) throw new Error(`no stub node for #${n}`);
        return node;
      },
      featureIntegrationPr: (n: number) => {
        prReads.push(n);
        return null;
      },
    });
    return { github, nodeReads, prReads };
  }

  async function cycleServices(github: GitHubClient) {
    const workSource = createWorkSource({
      github,
      originHub: noopOriginHub(),
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });
    const { ctxFor } = await workSource.gatherCycle([]);
    return { services: ctxFor("issues").cycle, workSource };
  }

  test("two siblings resolve to one feature, reading each ancestor once", async () => {
    const { github, nodeReads, prReads } = featureGitHub();
    const { services } = await cycleServices(github);

    expect(services.feature(200)?.branch).toBe("phoebe/feature-1");
    expect(services.feature(201)?.issueNumber).toBe(1);
    expect(nodeReads).toEqual([200, 100, 1, 201]);
    expect(prReads).toEqual([1]);
  });

  test("a repeat question is answered from the memo, with no further reads", async () => {
    const { github, nodeReads } = featureGitHub();
    const { services } = await cycleServices(github);

    services.feature(200);
    const readsAfterFirst = nodeReads.length;
    services.feature(200);
    expect(nodeReads.length).toBe(readsAfterFirst);
  });

  test("an unreadable ancestor leaves the issue unaffiliated instead of throwing", async () => {
    const { github, nodeReads } = featureGitHub({ graphFails: [100] });
    const { services } = await cycleServices(github);

    expect(services.feature(200)).toBeNull();
    expect(services.feature(201)).toBeNull();
    expect(nodeReads.filter((n) => n === 100).length).toBe(1);
  });

  test("a second gather walks the graph again", async () => {
    const { github, nodeReads } = featureGitHub();
    const { services, workSource } = await cycleServices(github);
    services.feature(200);
    const first = nodeReads.length;

    const { ctxFor } = await workSource.gatherCycle([]);
    ctxFor("issues").cycle.feature(200);
    expect(nodeReads.length).toBeGreaterThan(first);
  });
});

describe("batched PR reads", () => {
  test("three janitor kinds share one query, and a run reads comments live", async () => {
    const prNumbers = [1, 2].map(asPrNumber);
    const calls: string[] = [];
    const github = stubGitHub({
      openPrs: () =>
        prNumbers.map((number) => ({
          number,
          headRefName: issueBranch(Number(number)),
          authorLogin: "phoebe-bot",
        })),
      prDiscoveryFacts: (asked) => {
        calls.push(`batch ${asked.join(",")}`);
        return new Map(
          asked.map((number) => [
            number,
            {
              mergeInfo: {
                number,
                headRefName: issueBranch(Number(number)),
                baseRefName: asBranchRef("main"),
                headRefOid: asSha("a".repeat(40)),
                mergeable: number === 1 ? "CONFLICTING" : "MERGEABLE",
                mergeStateStatus: "CLEAN",
              },
              commentBodies: [],
              reviewThreads: [],
            },
          ]),
        );
      },
      prCommentBodies: (number) => {
        calls.push(`comments ${number}`);
        return ["posted by the run"];
      },
      commitCheckItems: () => failingCheckItems(),
      resolveLogin: () => "phoebe-bot",
      issueBody: () => "",
    });
    const workSource = createWorkSource({
      github,
      originHub: noopOriginHub(),
      clock: stubClock,
      env: {},
      config: TEST_CONFIG,
      registry: TEST_REGISTRY,
    });

    const { ctxFor } = await workSource.gatherCycle(["conflicts", "checks", "reviews"]);
    expect(calls).toEqual(["batch 1,2"]);

    expect(ctxFor("reviews").github.prCommentBodies(asPrNumber(2))).toEqual(["posted by the run"]);
    expect(calls).toEqual(["batch 1,2", "comments 2"]);
  });
});

describe("withFreshMergeInfo", () => {
  test("forwards a member the Proxy cycle client answers", () => {
    const github = stubGitHub({ resolveLogin: () => "phoebe-bot" });
    const workGitHub = withFreshMergeInfo(github.forCycle(), github);
    expect(workGitHub.resolveLogin(undefined)).toBe("phoebe-bot");
  });

  test("reads currentMergeInfo from the uncached client, not the cycle", () => {
    const fresh: PrMergeInfo = {
      number: asPrNumber(7),
      headRefName: issueBranch(7),
      baseRefName: asBranchRef("main"),
      headRefOid: asSha("a".repeat(40)),
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
    };
    const github = stubGitHub({ currentMergeInfo: () => fresh });
    const workGitHub = withFreshMergeInfo(github.forCycle(), github);
    expect(workGitHub.currentMergeInfo(asPrNumber(7))).toBe(fresh);
  });
});
