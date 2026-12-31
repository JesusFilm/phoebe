import { describe, expect, test } from "vite-plus/test";
import { asPrNumber, asSha } from "../branded.ts";
import { resolveConfig, type PhoebeConfig } from "../config-schema.ts";
import { emptyUnitToolOutcome } from "../mcp/shared-tools.ts";
import { issueBranch } from "../orchestrator.ts";
import { checksKind } from "./checks.ts";
import { conflictsKind } from "./conflicts.ts";
import type { AgentHelpers, AnyWorkKindDefinition, WorkKindRunCtx } from "./definition.ts";
import { reviewsKind } from "./reviews.ts";

const CONFIG = resolveConfig({
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  readyCommand: "npm run ready",
});

const BRANCH = issueBranch(10649);
const HEAD = asSha("b7d6b34".padEnd(40, "0"));
const PUSH_ERROR = "Command failed: git push origin phoebe/issue-10649 (exit 1)";

function pushFailingCtx(kind: string): { ctx: WorkKindRunCtx; comments: string[] } {
  const comments: string[] = [];
  const ctx = {
    kind,
    config: CONFIG,
    options: undefined,
    env: {},
    cycle: {
      issueBody: () => null,
      registerIssues: () => {},
      blockerStates: () => new Map(),
      feature: () => null,
    },
    clock: { now: () => new Date("2026-12-01T01:14:00Z"), sleep: () => Promise.resolve() },
    log: () => {},
    github: new Proxy({} as WorkKindRunCtx["github"], {
      get(_target, prop) {
        if (prop === "currentMergeInfo") {
          return () => ({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
        }
        if (prop === "postPrComment") {
          return (_pr: number, body: string) => comments.push(body);
        }
        if (prop === "reviewSummaryComments") return () => [];
        if (typeof prop !== "string" || prop === "then") return undefined;
        throw new Error(`github.${prop} was not expected in this test`);
      },
    }),
    origin: {
      fetch: () => {},
      branchHead: () => HEAD,
      commitsBehind: () => 0,
    },
    workspace: { mode: "worktree" as const, dir: "/tmp/test-worktree" },
    signal: new AbortController().signal,
    agent: {
      run: () => Promise.resolve(),
      prWorkflow: async (opts: Parameters<AgentHelpers["prWorkflow"]>[0]) => {
        await opts.onResult({
          worktreeDir: "/tmp/test-worktree",
          branch: BRANCH,
          originShaBefore: HEAD,
          originShaAfter: HEAD,
          localCommitCount: 1,
          push: () => {
            throw new Error(PUSH_ERROR);
          },
          unitTools: emptyUnitToolOutcome(),
        });
      },
      issueWorkflow: () => Promise.resolve(),
      cleanMerge: () => Promise.resolve("conflicted"),
      withCheckout: () => Promise.reject(new Error("unused")),
      regradePr: () => {},
    },
  } as unknown as WorkKindRunCtx;
  return { ctx, comments };
}

const pr = {
  prNumber: asPrNumber(10662),
  headRefName: BRANCH,
  headSha: HEAD,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  failingChecks: [{ name: "Danger", conclusion: "failure" }],
  threads: [],
};

const kinds: [string, (config: PhoebeConfig) => AnyWorkKindDefinition][] = [
  ["checks", checksKind],
  ["conflicts", conflictsKind],
  ["reviews", reviewsKind],
];

describe("a push that throws after the agent ran", () => {
  test.each(kinds)(
    "%s lets the error out of run, for the engine to count toward quarantine",
    async (name, kind) => {
      const { ctx, comments } = pushFailingCtx(name);
      const unit = {
        ref: "pr:10662",
        github: { objectType: "pr", id: 10662 },
        pr,
        mergedBlockerPrNumbers: [],
      };

      await expect(kind(CONFIG).run(unit as never, ctx)).rejects.toThrow(PUSH_ERROR);
      expect(comments).toEqual([]);
    },
  );
});
