import { describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha, type BranchRef, type PrNumber } from "../branded.ts";
import { resolveConfig } from "../config-schema.ts";
import { featureBranch } from "../feature-branch.ts";
import { issueBranch } from "../orchestrator.ts";
import { checksKind } from "./checks.ts";
import { conflictsKind } from "./conflicts.ts";
import type { AgentHelpers, WorkKindRunCtx } from "./definition.ts";

const CONFIG = resolveConfig({
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  readyCommand: "npm run ready",
});

const MEMBER_BRANCH = issueBranch(42);
const FEATURE_BRANCH = featureBranch(9);

type Recorded = {
  cleanMerge: { branch: BranchRef; base: string | undefined }[];
  prWorkflow: { baseBranch: string | undefined; promptArgs: Record<string, string> }[];
  logs: string[];
};

function makeCtx(cleanMergeOutcome: Awaited<ReturnType<AgentHelpers["cleanMerge"]>>): {
  ctx: WorkKindRunCtx;
  recorded: Recorded;
} {
  const recorded: Recorded = { cleanMerge: [], prWorkflow: [], logs: [] };
  const ctx = {
    kind: "conflicts",
    config: CONFIG,
    options: undefined,
    env: {},
    cycle: {
      issueBody: () => null,
      registerIssues: () => {},
      blockerStates: () => new Map(),
      feature: () => null,
    },
    clock: { now: () => new Date(), sleep: () => Promise.resolve() },
    log: (line: string) => recorded.logs.push(line),
    github: new Proxy({} as WorkKindRunCtx["github"], {
      get(_target, prop) {
        if (prop === "currentMergeInfo") {
          return () => ({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
        }
        if (prop === "postPrComment") return () => {};
        if (typeof prop !== "string" || prop === "then") return undefined;
        throw new Error(`github.${prop} was not expected in this test`);
      },
    }),
    origin: {
      fetch: () => {},
      branchHead: () => asSha("a".padEnd(40, "0")),
      commitsBehind: () => 0,
    },
    workspace: { mode: "worktree" as const, dir: "/tmp/test-worktree" },
    signal: new AbortController().signal,
    agent: {
      run: () => Promise.resolve(),
      prWorkflow: (opts: Parameters<AgentHelpers["prWorkflow"]>[0]) => {
        recorded.prWorkflow.push({
          baseBranch: opts.baseBranch,
          promptArgs: opts.promptArgs,
        });
        return Promise.resolve();
      },
      issueWorkflow: () => Promise.resolve(),
      cleanMerge: (branch: BranchRef, _blockers?: readonly PrNumber[], base?: string) => {
        recorded.cleanMerge.push({ branch, base });
        return Promise.resolve(cleanMergeOutcome);
      },
      withCheckout: () => Promise.reject(new Error("unused")),
      regradePr: () => {},
    },
  } as unknown as WorkKindRunCtx;
  return { ctx, recorded };
}

function conflictsUnit(opts: { headRefName: BranchRef; baseRefName?: BranchRef }): unknown {
  return {
    ref: "pr:7",
    github: { objectType: "pr", id: 7 },
    pr: {
      prNumber: asPrNumber(7),
      headRefName: opts.headRefName,
      ...(opts.baseRefName !== undefined ? { baseRefName: opts.baseRefName } : {}),
      headSha: asSha("f7".padEnd(40, "0")),
    },
    mergedBlockerPrNumbers: [],
  };
}

function checksUnit(opts: {
  headRefName: BranchRef;
  baseRefName?: BranchRef;
  mergeStateStatus?: string;
}): unknown {
  return {
    ref: "pr:7",
    github: { objectType: "pr", id: 7 },
    pr: {
      prNumber: asPrNumber(7),
      headRefName: opts.headRefName,
      ...(opts.baseRefName !== undefined ? { baseRefName: opts.baseRefName } : {}),
      headSha: asSha("f7".padEnd(40, "0")),
      mergeable: "MERGEABLE",
      mergeStateStatus: opts.mergeStateStatus ?? "BEHIND",
      failingChecks: [{ name: "ci", conclusion: "failure" }],
    },
    mergedBlockerPrNumbers: [],
  };
}

describe("conflicts: the catch-up merges the PR's own base", () => {
  test("a feature member is caught up with its feature branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await conflictsKind(CONFIG).run(
      conflictsUnit({ headRefName: MEMBER_BRANCH, baseRefName: FEATURE_BRANCH }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([{ branch: MEMBER_BRANCH, base: FEATURE_BRANCH }]);
  });

  test("an ordinary PR is caught up with the default branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await conflictsKind(CONFIG).run(
      conflictsUnit({ headRefName: MEMBER_BRANCH, baseRefName: asBranchRef("main") }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([{ branch: MEMBER_BRANCH, base: "main" }]);
  });

  test("a feature's integration PR is caught up with the default branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await conflictsKind(CONFIG).run(
      conflictsUnit({ headRefName: FEATURE_BRANCH, baseRefName: asBranchRef("main") }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([{ branch: FEATURE_BRANCH, base: "main" }]);
  });

  test("a candidate carrying no base falls back to the default branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await conflictsKind(CONFIG).run(conflictsUnit({ headRefName: MEMBER_BRANCH }), ctx);
    expect(recorded.cleanMerge).toEqual([{ branch: MEMBER_BRANCH, base: "main" }]);
  });

  test("the agent pass primes and names the same base", async () => {
    const { ctx, recorded } = makeCtx("conflicted");
    await conflictsKind(CONFIG).run(
      conflictsUnit({ headRefName: MEMBER_BRANCH, baseRefName: FEATURE_BRANCH }),
      ctx,
    );
    expect(recorded.prWorkflow).toHaveLength(1);
    expect(recorded.prWorkflow[0]?.baseBranch).toBe(FEATURE_BRANCH);
    expect(recorded.prWorkflow[0]?.promptArgs.BASE_BRANCH).toBe(FEATURE_BRANCH);
  });
});

describe("checks: the catch-up and the agent pass use the PR's own base", () => {
  test("a feature member is caught up with its feature branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await checksKind(CONFIG).run(
      checksUnit({ headRefName: MEMBER_BRANCH, baseRefName: FEATURE_BRANCH }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([{ branch: MEMBER_BRANCH, base: FEATURE_BRANCH }]);
    expect(recorded.prWorkflow).toEqual([]);
  });

  test("an ordinary PR is caught up with the default branch", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await checksKind(CONFIG).run(
      checksUnit({ headRefName: MEMBER_BRANCH, baseRefName: asBranchRef("main") }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([{ branch: MEMBER_BRANCH, base: "main" }]);
  });

  test("the agent pass names the PR's base for its baseline check", async () => {
    const { ctx, recorded } = makeCtx("pushed");
    await checksKind(CONFIG).run(
      checksUnit({
        headRefName: MEMBER_BRANCH,
        baseRefName: FEATURE_BRANCH,
        mergeStateStatus: "CLEAN",
      }),
      ctx,
    );
    expect(recorded.cleanMerge).toEqual([]);
    expect(recorded.prWorkflow).toHaveLength(1);
    expect(recorded.prWorkflow[0]?.promptArgs.BASE_BRANCH).toBe(FEATURE_BRANCH);
  });
});
