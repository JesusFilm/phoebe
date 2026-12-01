// The engine's cycle, tested end to end: build an engine with `createEngine`,
// hand it a GitHub stub and a git stub, and assert what one `--dry-run` pass
// selects. This is the file the seam work (#279, #280) existed to make
// possible — until it, `main.ts` had no test at all and the real bugs lived in
// how it called the pure selectors, not in the selectors themselves.
//
// Most of it runs under `--dry-run`: the loop selects, prints what it would
// execute, and breaks before the worktree, the agent or the push. That is what
// makes selection testable on its own. The tests that have to watch an agent
// child — what the engine puts on its lines — hand `createEngine` a fake spawn
// instead, and nothing anywhere here reaches a real agent CLI.
//
// Two doubles carry the tests. `stubGitHub` (src/github-stub.ts) throws for
// any method a test did not declare, so a cycle that reaches further than the
// test says fails loudly instead of quietly finding no work. `stubGit` below
// answers the three commands the selection path issues — `fetch origin`,
// the `for-each-ref` branch-head read and the `rev-list --count` behind-check — and
// records every call, so "no worktree, no push" is an assertion rather than a
// hope.

import { EventEmitter } from "node:events";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  asBranchRef,
  asPrNumber,
  asSha,
  type BranchRef,
  type PrNumber,
  type Sha,
} from "./branded.ts";
import { resolveConfig, type PhoebeUserConfig } from "./config-schema.ts";
import type { GitRunner } from "./git-model.ts";
import { featureBranch, type IssueGraphNode } from "./feature-branch.ts";
import { CLOSES_SECTION_START } from "./feature-closes.ts";
import type { QuarantinedUnit } from "./github-client.ts";
import { stubGitHub, type GitHubStubOverrides } from "./github-stub.ts";
import {
  buildChecksFailWatermarkMarker,
  buildConflictFailWatermarkMarker,
  issueBranch,
  RUN_ONCE_NOTHING_MESSAGE,
  type Issue,
  type ReviewThread,
  type WorkflowRunItem,
} from "./orchestrator.ts";
import {
  buildQuarantineBaselineMarker,
  buildQuarantineComment,
  buildUnitTimeoutMarker,
  buildUnstickComment,
  PHOEBE_QUARANTINE_LABEL,
} from "./quarantine.ts";
import { BLOCKED_MARKER, buildBlockedComment } from "./blocked.ts";
import { createEngine, type EngineRunOptions } from "./main.ts";
import type { DrainSignal } from "./drain.ts";
import { CredentialRefreshBlockedError, type CredentialClient } from "./credential-client.ts";
import type { SlotClient } from "./slot-client.ts";
import type { ReportClient } from "./report-client.ts";
import { createManualRunInbox, MANUAL_RUN, type ManualRunInbox } from "./manual-run.ts";
import {
  createSpendHoldState,
  SPEND_HOLD,
  SPEND_RELEASE,
  type SpendHoldState,
} from "./spend-hold.ts";
import {
  createEmitUnitEvent,
  createForgetInherited,
  type SnapshotWriterDeps,
  type StatusSnapshot,
  type UnitRef,
} from "./unit-event.ts";
import type {
  AnyWorkKindDefinition,
  WorkKindRunCtx,
  WorkKindRunResult,
  WorkspaceMode,
  WorkUnitGitHubTarget,
} from "./work-kinds/definition.ts";
import { buildRegistry, type LoadedCustomKind } from "./work-kinds/registry.ts";
import type { AgentChild, SpawnAgent } from "./providers/run-agent.ts";
import {
  abandonedRecord,
  promptShaOf,
  type RecordUnit,
  type UnitRecordInput,
} from "./unit-record.ts";
import { RunTimeoutError } from "./run-timeout.ts";

// ---------------------------------------------------------------------------
// The world a cycle runs against
// ---------------------------------------------------------------------------

const PHOEBE_LOGIN = "phoebe-bot";

/** A 40-hex SHA that reads back as its own label in a failure message. */
function sha(label: string): Sha {
  return asSha(label.padEnd(40, "0"));
}

const MAIN_HEAD = sha("aa");
const MAIN_HEAD_MOVED = sha("bb");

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

/** The deployment both harnesses name their engine, as a bootstrapper would (#686). */
const DEPLOYMENT = "fleet";

/** The tag every line this engine writes carries (#418, #686): deployment, slug, pipeline. */
const TAG = "[fleet:acme/widget:work]";

function anIssue(number: number, overrides: Partial<Issue> = {}): Issue {
  return {
    number,
    title: `Ticket ${number}`,
    body: "",
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

/**
 * Records every label write a sweep makes, in the order it makes them. Shared
 * by the two sweeps that write labels — the feature-closes swap and the
 * stranded-unit re-arm — so both are read the same way, and so a sweep that
 * writes when it should be idempotent shows up as an entry nobody expected.
 * Any method a test does not declare still throws.
 */
function labelWriteRecorder(): { writes: string[]; overrides: GitHubStubOverrides } {
  const writes: string[] = [];
  return {
    writes,
    overrides: {
      addIssueLabel: (issueNumber, label) => {
        writes.push(`add-label issue #${issueNumber} ${label}`);
      },
      removeIssueLabel: (issueNumber, label) => {
        writes.push(`remove-label issue #${issueNumber} ${label}`);
      },
      createLabel: (name) => {
        writes.push(`create-label ${name}`);
      },
    },
  };
}

/**
 * One open PR as the cycle sees it. Branches are built with `issueBranch` so
 * the fixture and the parser agree on the prefix without either naming it.
 */
type PrFixture = {
  number: number;
  issueNumber: number;
  /** Overrides the derived `issueBranch` — how a feature's integration PR is declared. */
  headRefName?: BranchRef;
  /** Overrides the default branch — how a feature member's base is declared. */
  baseRefName?: BranchRef;
  authorLogin?: string | null;
  mergeable?: string;
  mergeStateStatus?: string;
  headSha?: Sha;
  /** Comment bodies, oldest first — where every watermark marker is read from. */
  comments?: string[];
  checkRuns?: WorkflowRunItem[];
  threads?: ReviewThread[];
};

function headOf(pr: PrFixture): Sha {
  return pr.headSha ?? sha(`f${pr.number}`);
}

function branchOf(pr: PrFixture): BranchRef {
  return pr.headRefName ?? issueBranch(pr.issueNumber);
}

function baseOf(pr: PrFixture): BranchRef {
  return pr.baseRefName ?? asBranchRef("main");
}

/**
 * The PR-facing half of the GitHub surface, derived from one list of PRs. The
 * issue-facing half (`listReadyIssues`, `issueBody`, `blockerPrState`) stays
 * with the test, so each test still declares what it depends on.
 */
function prWorld(prs: readonly PrFixture[]): GitHubStubOverrides {
  const byNumber = (prNumber: PrNumber): PrFixture => {
    const pr = prs.find((candidate) => candidate.number === prNumber);
    if (!pr) throw new Error(`prWorld: no PR #${prNumber} was declared`);
    return pr;
  };
  return {
    openPrs: () =>
      prs.map((pr) => ({
        number: asPrNumber(pr.number),
        headRefName: branchOf(pr),
        authorLogin: pr.authorLogin === undefined ? PHOEBE_LOGIN : pr.authorLogin,
      })),
    mergeInfo: (prNumber) => {
      const pr = byNumber(prNumber);
      return Promise.resolve({
        number: asPrNumber(pr.number),
        headRefName: branchOf(pr),
        baseRefName: baseOf(pr),
        headRefOid: headOf(pr),
        mergeable: pr.mergeable ?? "MERGEABLE",
        mergeStateStatus: pr.mergeStateStatus ?? "CLEAN",
      });
    },
    prCommentBodies: (prNumber) => byNumber(prNumber).comments ?? [],
    commitCheckItems: (headSha) => {
      const pr = prs.find((candidate) => headOf(candidate) === headSha);
      if (!pr) throw new Error(`prWorld: no PR was declared with head ${headSha}`);
      return pr.checkRuns ?? [];
    },
    reviewThreads: (prNumber) => byNumber(prNumber).threads ?? [],
    resolveLogin: () => PHOEBE_LOGIN,
  };
}

/** A CI run that has finished red — enough for the checks kind to bite. */
const RED_CI: WorkflowRunItem[] = [
  { workflowName: "CI", status: "completed", conclusion: "failure" },
];

/** An unresolved review thread carrying one comment from a human. */
function humanThread(createdAt: string): ReviewThread {
  return {
    isResolved: false,
    isOutdated: false,
    comments: [{ createdAt, authorLogin: "a-reviewer" }],
  };
}

/** The same, from a reviewer whose account has since been deleted. */
function ghostThread(createdAt: string): ReviewThread {
  return {
    isResolved: false,
    isOutdated: false,
    comments: [{ createdAt, authorLogin: null }],
  };
}

// ---------------------------------------------------------------------------
// Running one cycle
// ---------------------------------------------------------------------------

type CycleResult = {
  /** Everything the cycle printed, in order, across log/warn/error. */
  lines: string[];
  /** Every `git` argv the cycle issued — the "executes nothing" evidence. */
  gitCalls: string[][];
  /** Unit events emitted; a dry cycle must produce none. */
  events: UnitRef[];
  /** Unit records the cycle wrote to its history (#926). */
  records: UnitRecordInput[];
};

/**
 * Swap the console for a recorder. The engine reports selection by printing,
 * so the printed lines are the observable behaviour of a dry cycle.
 */
function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const record = (...args: unknown[]): void => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = record;
  console.warn = record;
  console.error = record;
  return {
    lines,
    restore: () => {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

/**
 * The git side of a cycle: the two commands a selection pass issues, plus a
 * record of every call. Shaped like `stubExec` in src/github-client.test.ts —
 * the double and its recording are one object, so a test can both answer git
 * and assert what git was asked to do.
 */
/** Lock reasons keyed by worktree dir, read out of a porcelain listing. */
function parseLeases(porcelain: string): Map<string, string> {
  const leases = new Map<string, string>();
  let dir: string | null = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) dir = line.slice("worktree ".length);
    else if (dir !== null && line.startsWith("locked ")) leases.set(dir, line.slice(7));
  }
  return leases;
}

/** The porcelain listing those leases would produce. */
function renderWorktrees(leases: ReadonlyMap<string, string>): string {
  return [...leases]
    .map(([dir, reason]) => `worktree ${dir}\nHEAD ${"2".repeat(40)}\nlocked ${reason}\n`)
    .join("\n");
}

function stubGit(
  shas: Record<string, Sha>,
  behind: Record<string, number> = {},
  dirtyPaths: readonly string[] = [],
  worktreeList = "",
  gone: readonly string[] = [],
): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const leases = parseLeases(worktreeList);
  const git: GitRunner = (args) => {
    calls.push([...args]);
    if (args[0] === "fetch") return "";
    // `rev-list --count origin/<branch>..origin/<upstream>` — how far a branch
    // has fallen behind. Undeclared branches are current, which is what every
    // test that never mentions a feature wants.
    if (args[0] === "rev-list") {
      const branch = (args[2] ?? "").split("..")[0]?.replace(/^origin\//, "") ?? "";
      return `${behind[branch] ?? 0}\n`;
    }
    // Worktree plumbing answers emptily rather than throwing: an executing
    // cycle (the workspace tests below) reaches it, and a stub that threw here
    // would send `removeWorktree` down its rmSync fallback against a real path.
    // The worktree lease (#418). `lock`/`unlock` mutate what `list` answers,
    // so a cycle that takes a lease and then tears its tree down sees the
    // lease it actually took — a static listing would let a release that never
    // unlocks pass. The rest of the worktree plumbing answers emptily rather
    // than throwing, since an executing cycle reaches it.
    if (args[0] === "worktree") {
      if (args[1] === "list") return renderWorktrees(leases);
      if (args[1] === "lock") leases.set(String(args[4]), String(args[3]));
      if (args[1] === "unlock") leases.delete(String(args[2]));
      return "";
    }
    // `status --porcelain` — what the readonly workspace's boundary check
    // (#397) asks of a tree the engine is about to delete.
    if (args[0] === "status") return dirtyPaths.map((path) => ` M ${path}`).join("\n");
    // `for-each-ref --format=... refs/remotes/origin/<branch>` — the branch-head read.
    if (args[0] === "for-each-ref") {
      const refname = args[2] ?? "";
      const branch = refname.replace(/^refs\/remotes\/origin\//, "");
      // A branch origin deleted: the pruning fetch left no ref, so no line (#1010).
      if (gone.includes(branch)) return "";
      const found = shas[branch];
      if (!found) throw new Error(`stubGit: no sha declared for \`git ${args.join(" ")}\``);
      return `${refname} ${found}\n`;
    }
    throw new Error(`stubGit: unexpected \`git ${args.join(" ")}\``);
  };
  return { git, calls };
}

async function runCycle(opts: {
  github: GitHubStubOverrides;
  /** This engine's config — the whole point of #280 is that it is an argument. */
  config?: Partial<PhoebeUserConfig>;
  /** The SHA `refs/remotes/origin/<ref>` is at, keyed by ref. */
  shas?: Record<string, Sha>;
  env?: NodeJS.ProcessEnv;
  run?: Partial<EngineRunOptions>;
  /** Custom kinds to register beside the built-ins (#303). */
  customKinds?: LoadedCustomKind[];
  /** Drive an executing cycle (with `run.dryRun: false`) rather than a dry one. */
  inContainer?: boolean;
  /** How many commits the default branch is ahead of each branch, keyed by branch. */
  behind?: Record<string, number>;
  /** Root for this engine's derived tenant paths — a tmpdir when a test lets one be written. */
  dataBase?: string;
  /** Paths `git status --porcelain` reports as changed in any worktree. */
  dirtyPaths?: readonly string[];
  /** What `git worktree list --porcelain` answers — the worktree leases (#418). */
  worktreeList?: string;
  /** Branches the pruning fetch removed: no remote-tracking ref to read (#1010). */
  gone?: readonly string[];
  /** Which pipeline this engine is (#418); defaults to the reserved `work`. */
  pipeline?: string;
  /** The deployment's name (#686); null builds the engine without one. */
  deployment?: string | null;
  /** A fake agent spawn, for a cycle that has to reach the agent child (#675). */
  spawnAgent?: SpawnAgent;
  /** The snapshot writer's boot-time half (#670), when a test watches for the call. */
  forgetInherited?: () => void;
  /** Where the cycle's unit records land, for a test whose cycle rejects (#926). */
  records?: UnitRecordInput[];
  /** Where the cycle's git argv lands, for a test whose cycle rejects (#1024). */
  gitCalls?: string[][];
}): Promise<CycleResult> {
  const { git: stub, calls: gitCalls } = stubGit(
    opts.shas ?? {},
    opts.behind ?? {},
    opts.dirtyPaths ?? [],
    opts.worktreeList ?? "",
    opts.gone ?? [],
  );
  const sink = opts.gitCalls;
  const git: GitRunner =
    sink === undefined
      ? stub
      : (args, runOpts) => {
          sink.push([...args]);
          return stub(args, runOpts);
        };
  const events: UnitRef[] = [];
  const records = opts.records ?? [];
  const config = resolveConfig(
    { ...minimalUser(), ...opts.config },
    opts.dataBase !== undefined ? { dataBase: opts.dataBase } : {},
  );
  const engine = createEngine({
    config,
    ...(opts.pipeline !== undefined ? { pipeline: opts.pipeline } : {}),
    ...(opts.deployment === null ? {} : { deployment: opts.deployment ?? DEPLOYMENT }),
    ...(opts.spawnAgent !== undefined ? { spawnAgent: opts.spawnAgent } : {}),
    registry: buildRegistry(config, opts.customKinds ?? []),
    env: opts.env ?? {},
    ...(opts.inContainer !== undefined ? { inContainer: opts.inContainer } : {}),
    github: stubGitHub(opts.github),
    git,
    clock: { sleep: () => Promise.resolve(), now: () => new Date("2026-08-19T00:00:00Z") },
    drain: {
      requested: false,
      // A dry cycle breaks out of the loop rather than polling. Throwing keeps
      // a regression that reaches here a failed test instead of a hung suite.
      wait: () => Promise.reject(new Error("drain.wait: a dry cycle must not poll")),
      dispose: () => {},
    },
    slotClient: null,
    credentialClient: null,
    emitUnitEvent: (event) => {
      events.push(event.unit);
    },
    ...(opts.forgetInherited !== undefined ? { forgetInherited: opts.forgetInherited } : {}),
    recordUnit: (record) => {
      records.push(record);
    },
    run: { runOnce: false, dryRun: true, pollIntervalMs: 1_000, ...opts.run },
  });

  const captured = captureConsole();
  try {
    await engine.runLoop();
  } finally {
    captured.restore();
  }
  return { lines: captured.lines, gitCalls, events, records };
}

/** The one line a dry cycle prints for the unit it picked, or undefined. */
function selection(result: CycleResult): string | undefined {
  return result.lines.find((line) => line.startsWith("[fleet:acme/widget:work] Would execute:"));
}

// ---------------------------------------------------------------------------

// The stub holds no state and needs no suite of its own, but every test below
// leans on this one property — an undeclared call must fail rather than answer
// emptily — so it is pinned here, once.
describe("the stub's declared surface", () => {
  test("a method the test did not stub throws, naming itself", async () => {
    // The `issues` kind reaches `listReadyIssues`; nothing here supplies it.
    await expect(runCycle({ github: {}, config: { workOrder: ["issues"] } })).rejects.toThrow(
      /listReadyIssues\(\) was called, but this test did not stub it/,
    );
  });
});

describe("selecting one unit, per work kind", () => {
  test("issues: the workable ready ticket wins the cycle", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: { listReadyIssues: () => [anIssue(7)] },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: issue #7 — base origin/main.",
    );
  });

  test("research: the workable research ticket wins the cycle", async () => {
    const result = await runCycle({
      config: { workOrder: ["research"] },
      github: { listResearchIssues: () => [anIssue(9)] },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: research ticket #9 — base origin/main.",
    );
  });

  test("conflicts: the conflicting PR wins the cycle", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      github: {
        ...prWorld([{ number: 21, issueNumber: 7, mergeable: "CONFLICTING" }]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: conflict fix for PR #21 (${issueBranch(7)}).`,
    );
  });

  test("checks: the red-CI PR wins the cycle", async () => {
    const result = await runCycle({
      config: { workOrder: ["checks"] },
      github: {
        ...prWorld([{ number: 22, issueNumber: 8, checkRuns: RED_CI }]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: checks fix for PR #22 (${issueBranch(8)}).`,
    );
  });

  test("reviews: the PR with unhandled human feedback wins the cycle", async () => {
    const result = await runCycle({
      config: { workOrder: ["reviews"] },
      github: {
        ...prWorld([
          { number: 23, issueNumber: 9, threads: [humanThread("2026-08-01T00:00:00Z")] },
        ]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: review feedback for PR #23 (${issueBranch(9)}).`,
    );
  });
});

describe("processingLabel skips", () => {
  test("issues: a ticket carrying processingLabel is invisible to selection", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [
          anIssue(7, { labels: ["ready-for-agent", "processing"] }),
          anIssue(8),
        ],
      },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: issue #8 — base origin/main.",
    );
  });

  test("research: a ticket carrying processingLabel is invisible to selection", async () => {
    const result = await runCycle({
      config: { workOrder: ["research"] },
      github: {
        listResearchIssues: () => [
          anIssue(9, { labels: ["wayfinder:research", "processing"] }),
          anIssue(10, { labels: ["wayfinder:research"] }),
        ],
      },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: research ticket #10 — base origin/main.",
    );
  });

  test("all processing: nothing selected, idle report shown", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [anIssue(7, { labels: ["ready-for-agent", "processing"] })],
      },
    });

    expect(selection(result)).toBeUndefined();
  });

  test("issues: a landed member is invisible to selection despite readyLabel (#485)", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [
          anIssue(7, { labels: ["ready-for-agent", "merged-to-feature"] }),
          anIssue(8),
        ],
      },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: issue #8 — base origin/main.",
    );
  });
});

// A deleted account has no login. Nothing else in the cycle has no login either
// — Phoebe's own is always resolved before it is compared against — so `null` is
// nobody, and the selectors must read it that way rather than as "the same
// author as whoever else is missing one".
describe("comments with no author", () => {
  test("reviews: a ghost reviewer's comment is feedback, not the PR author's own", async () => {
    const result = await runCycle({
      config: { workOrder: ["reviews"] },
      github: {
        ...prWorld([
          {
            number: 23,
            issueNumber: 9,
            authorLogin: null,
            threads: [ghostThread("2026-08-01T00:00:00Z")],
          },
        ]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: review feedback for PR #23 (${issueBranch(9)}).`,
    );
  });

  test("reviews: the PR author's own comment is still not feedback", async () => {
    const result = await runCycle({
      config: { workOrder: ["reviews"] },
      github: {
        ...prWorld([
          {
            number: 23,
            issueNumber: 9,
            authorLogin: "a-contributor",
            threads: [
              {
                isResolved: false,
                isOutdated: false,
                comments: [{ createdAt: "2026-08-01T00:00:00Z", authorLogin: "a-contributor" }],
              },
            ],
          },
        ]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBeUndefined();
  });
});

describe("work order", () => {
  /** One world with work waiting in three kinds at once. */
  function contestedWorld(): GitHubStubOverrides {
    return {
      ...prWorld([
        { number: 21, issueNumber: 7, mergeable: "CONFLICTING" },
        { number: 22, issueNumber: 8, checkRuns: RED_CI },
      ]),
      issueBody: () => "",
      listReadyIssues: () => [anIssue(30)],
      listResearchIssues: () => [],
    };
  }

  test("the first kind in workOrder with a workable unit wins", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts", "checks", "reviews", "issues", "research"] },
      shas: { main: MAIN_HEAD },
      github: contestedWorld(),
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: conflict fix for PR #21 (${issueBranch(7)}).`,
    );
  });

  test("a reordered workOrder picks a different kind from the same world", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues", "research", "conflicts", "checks", "reviews"] },
      shas: { main: MAIN_HEAD },
      github: contestedWorld(),
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: issue #30 — base origin/main.",
    );
  });

  test("the idle report names the labels this engine was configured with", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"], readyLabel: "needs-robot" },
      github: {
        listReadyIssues: () => [anIssue(7, { body: "Blocked by #10" })],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: false }),
      },
    });

    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 needs-robot issue(s) but none workable this cycle (waiting on blockers #10).",
    );
  });
});

// The idle report is rendered from the record `selectFirstWorkUnit` returns, so
// there is one answer to "what is workable this cycle?" rather than two. These
// tests still assert twice — `selection()` for the pick, the reported line for
// the explanation — because the two are different observations of that one
// answer. The checks message names three causes at once, so the pair of tests
// below — one skipped, one workable off the same fixture — is what says *which*
// cause bit.
describe("watermark skips", () => {
  const conflictedPr: PrFixture = {
    number: 21,
    issueNumber: 7,
    mergeable: "CONFLICTING",
    headSha: sha("c1"),
    comments: [buildConflictFailWatermarkMarker({ prHead: sha("c1"), mainHead: MAIN_HEAD })],
  };

  test("conflicts: an unchanged watermark skips the PR and says so", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      github: { ...prWorld([conflictedPr]), issueBody: () => "" },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) skipped (unchanged failure watermark).",
    );
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) but none fixable this cycle.",
    );
  });

  test("conflicts: the same PR is workable once git says main has moved", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD_MOVED },
      github: { ...prWorld([conflictedPr]), issueBody: () => "" },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: conflict fix for PR #21 (${issueBranch(7)}).`,
    );
  });

  test("checks: a watermark at the current head skips the PR", async () => {
    const result = await runCycle({
      config: { workOrder: ["checks"] },
      github: {
        ...prWorld([
          {
            number: 22,
            issueNumber: 8,
            headSha: sha("d1"),
            checkRuns: RED_CI,
            comments: [buildChecksFailWatermarkMarker({ prHead: sha("d1") })],
          },
        ]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 failing-CI PR(s) skipped (conflicting, stacked, or watermarked).",
    );
  });

  test("checks: a watermark from an earlier head leaves the PR workable", async () => {
    const result = await runCycle({
      config: { workOrder: ["checks"] },
      github: {
        ...prWorld([
          {
            number: 22,
            issueNumber: 8,
            headSha: sha("d2"),
            checkRuns: RED_CI,
            comments: [buildChecksFailWatermarkMarker({ prHead: sha("d1") })],
          },
        ]),
        issueBody: () => "",
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: checks fix for PR #22 (${issueBranch(8)}).`,
    );
  });
});

describe("stacked-blocker skips", () => {
  test("issues: a ticket whose blocker has no PR yet is left alone", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [anIssue(7, { body: "Blocked by #10" })],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: false }),
      },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines.join("\n")).toContain("waiting on blockers #10");
  });

  test("conflicts: a PR stacked on an open blocker PR is skipped", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      github: {
        ...prWorld([{ number: 21, issueNumber: 7, mergeable: "CONFLICTING" }]),
        issueBody: () => "Blocked by #10",
        blockerPrState: () => ({
          hasOpenPr: true,
          openPrNumber: asPrNumber(20),
          hasMergedPr: false,
        }),
      },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) skipped (stacked on open blocker).",
    );
  });
});

// One cycle's issue bodies are gathered per work kind and merged into a single
// map, and the stack selectors read that map to tell a real conflict from an
// expected divergence. `conflicts` *assigned* the map where `checks` and
// `reviews` merged into it, so any workOrder fetching conflicts second threw
// away every body gathered before it — and a body the selectors cannot find
// reads as "not stacked" (orchestrator.ts:609 coerces a miss to ""). The
// default order hides it: conflicts fetches first, into a map that is empty
// anyway.
describe("issue bodies survive every work order", () => {
  /**
   * Two PRs, both stacked on the same blocker and neither workable for it: #21
   * conflicts, #22 fails CI. Fetching conflicts last must not cost #22 the body
   * that makes it stacked.
   */
  function stackedWorld(): GitHubStubOverrides {
    return {
      ...prWorld([
        { number: 21, issueNumber: 7, mergeable: "CONFLICTING" },
        { number: 22, issueNumber: 8, headSha: sha("d1"), checkRuns: RED_CI },
      ]),
      issueBody: () => "Blocked by #10",
      blockerPrState: () => ({
        hasOpenPr: true,
        openPrNumber: asPrNumber(20),
        hasMergedPr: false,
      }),
    };
  }

  test("checks before conflicts: the checks PR is still seen as stacked", async () => {
    const result = await runCycle({
      config: { workOrder: ["checks", "conflicts"] },
      shas: { main: MAIN_HEAD },
      github: stackedWorld(),
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 failing-CI PR(s) skipped (conflicting, stacked, or watermarked).",
    );
  });

  test("conflicts before checks: the same world reaches the same verdict", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts", "checks"] },
      shas: { main: MAIN_HEAD },
      github: stackedWorld(),
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) skipped (stacked on open blocker).",
    );
  });
});

// The idle report walks this engine's `workOrder`, not an order of its own. The
// two used to be separate walks and could name different kinds — the report
// reaching a kind the loop would never have got to, or stopping before the kind
// it actually chose (docs/research/engine-runtime-seam.md, ticket D).
describe("the idle report follows workOrder", () => {
  /**
   * Two kinds with work waiting and neither workable, for opposite reasons: the
   * conflicting PR is stacked on a blocker that has an open PR, and the ready
   * ticket waits on a blocker nobody has started.
   */
  function blockedWorld(): GitHubStubOverrides {
    return {
      ...prWorld([{ number: 21, issueNumber: 7, mergeable: "CONFLICTING" }]),
      issueBody: () => "Blocked by #10",
      listReadyIssues: () => [anIssue(30, { body: "Blocked by #11" })],
      blockerPrState: (blocker) =>
        blocker === 10
          ? { hasOpenPr: true, openPrNumber: asPrNumber(20), hasMergedPr: false }
          : { hasOpenPr: false, hasMergedPr: false, blockerCompleted: false },
    };
  }

  test("conflicts first: the conflicts skip is what the operator is told", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts", "issues"] },
      shas: { main: MAIN_HEAD },
      github: blockedWorld(),
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) skipped (stacked on open blocker).",
    );
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) but none fixable this cycle.",
    );
    expect(result.lines.join("\n")).not.toContain("issue(s) but none workable");
  });

  test("issues first: the same world reports the issues skip instead", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues", "conflicts"] },
      shas: { main: MAIN_HEAD },
      github: blockedWorld(),
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 ready-for-agent issue(s) but none workable this cycle (waiting on blockers #11).",
    );
    expect(result.lines.join("\n")).not.toContain("conflicting PR(s)");
  });

  test("a kind left out of workOrder is never reported on", async () => {
    const result = await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [],
        // `conflicts` is absent from workOrder, so nothing may reach the PR
        // surface at all — every method here is unstubbed and would throw.
      },
    });

    expect(result.lines).toContain("[fleet:acme/widget:work] No work this cycle — idle.");
  });
});

describe("an empty cycle", () => {
  test("nothing is selected and the idle report is rendered", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts", "checks", "reviews", "issues", "research"] },
      shas: { main: MAIN_HEAD },
      github: {
        ...prWorld([]),
        listReadyIssues: () => [],
        listResearchIssues: () => [],
      },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain("[fleet:acme/widget:work] No work this cycle — idle.");
    expect(result.events).toEqual([]);
  });
});

// The un-stick sweep is the one part of a cycle a dry run must not reach, so
// these run wet: `--run-once` with no work waiting, which sweeps, finds nothing
// to do, and exits before any execution gate. The two callers of the sweep — a
// live tenant and a disabled one — differ only in which units they clear and
// what they say, so both are pinned here.
describe("the un-stick sweep", () => {
  /** A wet `--run-once` cycle: it sweeps, finds no work, and exits. */
  function sweepCycle(github: GitHubStubOverrides, config?: Partial<PhoebeUserConfig>) {
    return runCycle({
      // A PAT arm, so the cycle does not try to mint an App token on its way in.
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"], ...config },
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  /** One quarantined unit, with the escalation comment that recorded `baseline`. */
  function quarantined(id: number, baseline: string, currentBaseline: string): QuarantinedUnit {
    return {
      target: { objectType: "issue", id },
      currentBaseline,
      comments: [{ body: buildQuarantineBaselineMarker(baseline) }],
    };
  }

  /** Records the writes the sweep makes; anything it does not stub still throws. */
  function writeRecorder(): { writes: string[]; overrides: GitHubStubOverrides } {
    const writes: string[] = [];
    return {
      writes,
      overrides: {
        removeQuarantineLabel: (target) => {
          writes.push(`remove-label ${target.objectType} #${target.id}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment ${target.objectType} #${target.id} ${body.split("\n")[0]}`);
        },
      },
    };
  }

  test("a unit whose content advanced loses the label and is told why", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listQuarantinedIssues: () => [quarantined(7, "body:old", "body:new")],
      listQuarantinedPrs: () => [],
    });

    expect(writes).toEqual([
      "remove-label issue #7",
      `comment issue #7 ${buildUnstickComment().split("\n")[0]}`,
    ]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Un-quarantined issue #7 — its content advanced past the quarantine baseline.",
    );
  });

  test("a unit whose content has not moved keeps its label", async () => {
    // Every write method is unstubbed, so touching this unit at all would throw.
    const result = await sweepCycle({
      listQuarantinedIssues: () => [quarantined(7, "body:same", "body:same")],
      listQuarantinedPrs: () => [],
    });

    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });

  test("a disabled tenant clears the same unit the live sweep would leave", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle(
      {
        ...overrides,
        listQuarantinedIssues: () => [quarantined(7, "body:same", "body:same")],
        listQuarantinedPrs: () => [],
      },
      { disabled: true },
    );

    expect(writes).toEqual([
      "remove-label issue #7",
      `comment issue #7 ${buildUnstickComment().split("\n")[0]}`,
    ]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Un-quarantined issue #7 — tenant is disabled; cleared so it starts fresh when re-enabled.",
    );
  });

  test("a failed listing is reported and the cycle carries on", async () => {
    const result = await sweepCycle({
      listQuarantinedIssues: () => {
        throw new Error("gh exploded");
      },
      listQuarantinedPrs: () => [],
    });

    expect(result.lines.join("\n")).toContain("gh exploded");
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });
});

describe("the stale-stack sweep", () => {
  /** An issue belonging to no feature — what the sweep reads to place a PR. */
  function unaffiliated(issueNumber: number): IssueGraphNode {
    return {
      number: issueNumber,
      title: `Ticket ${issueNumber}`,
      labels: [],
      body: "",
      closed: false,
      parentNumber: null,
    };
  }

  /** A wet `--run-once` cycle: it sweeps, finds no work, and exits. */
  function sweepCycle(github: GitHubStubOverrides) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [],
        issueGraphNode: unaffiliated,
        ...github,
      },
      run: { runOnce: true, dryRun: false },
    });
  }

  test("a natively stacked PR whose blocker completed is unstacked and retargeted", async () => {
    const writes: string[] = [];
    const result = await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
      ],
      blockerPrState: (n) =>
        n === 5
          ? { hasOpenPr: false, hasMergedPr: false, blockerCompleted: true }
          : { hasOpenPr: false, hasMergedPr: false, blockerCompleted: false },
      unstackPr: (prNumber) => {
        writes.push(`unstack ${prNumber}`);
        return { unstacked: true, stackNumber: 3 };
      },
      retargetPr: (prNumber, base) => {
        writes.push(`retarget ${prNumber} ${base}`);
      },
    });

    expect(writes).toEqual(["unstack 22", "retarget 22 main"]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] PR #22 removed from stack #3 — blocker #5 completed without merging its PR.",
    );
    expect(result.lines).toContain("[fleet:acme/widget:work] PR #22 retargeted onto main.");
  });

  test("a member's PR goes back onto its feature branch, not the default branch", async () => {
    const writes: string[] = [];
    const result = await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
      ],
      issueGraphNode: (n) =>
        n === 8
          ? { ...unaffiliated(8), parentNumber: 1 }
          : n === 1
            ? { ...unaffiliated(1), labels: ["phoebe:feature"] }
            : unaffiliated(n),
      featureIntegrationPr: () => ({ number: asPrNumber(50), state: "OPEN" }),
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: true }),
      unstackPr: () => ({ unstacked: true, stackNumber: 3 }),
      retargetPr: (prNumber, base) => {
        writes.push(`retarget ${prNumber} ${base}`);
      },
    });

    expect(writes).toEqual([`retarget 22 ${featureBranch(1)}`]);
    expect(result.lines).toContain(
      `[fleet:acme/widget:work] PR #22 retargeted onto ${featureBranch(1)}.`,
    );
  });

  test("an unreadable feature graph leaves the PR's base unchanged", async () => {
    const writes: string[] = [];
    const result = await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
      ],
      issueGraphNode: (n) => {
        if (n === 8) throw new Error("gh exploded");
        return unaffiliated(n);
      },
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: true }),
      unstackPr: () => ({ unstacked: true, stackNumber: 3 }),
      retargetPr: (prNumber, base) => {
        writes.push(`retarget ${prNumber} ${base}`);
      },
    });

    expect(writes).toEqual([]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Could not determine feature membership for PR #22 — " +
        "leaving its base unchanged until the next sweep.",
    );
  });

  test("a stacked PR whose blocker still has an open PR is left alone", async () => {
    // unstackPr and retargetPr not stubbed — any call would throw.
    await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
      ],
      blockerPrState: () => ({
        hasOpenPr: true,
        openPrNumber: asPrNumber(21),
        hasMergedPr: false,
      }),
    });
  });

  test("a stacked PR whose blocker completed but is not in a stack is still retargeted", async () => {
    const writes: string[] = [];
    const result = await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
      ],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: true }),
      unstackPr: () => ({ unstacked: false, reason: "not-in-stack" }),
      retargetPr: (prNumber, base) => {
        writes.push(`retarget ${prNumber} ${base}`);
      },
    });

    expect(writes).toEqual(["retarget 22 main"]);
    expect(result.lines).toContain("[fleet:acme/widget:work] PR #22 retargeted onto main.");
  });

  test("dissolving one stack retargets all members whose blocker completed in the same sweep", async () => {
    // Two PRs in the same stack: PR #23 (deeper, base = issue-8) and PR #22
    // (above it, base = issue-5). Both blockers completed. The stack is dissolved
    // when PR #22 is processed first; PR #23 comes back not-in-stack and must
    // still be retargeted.
    const writes: string[] = [];
    await sweepCycle({
      listNativelyStackedPrs: () => [
        {
          number: asPrNumber(22),
          headRefName: issueBranch(8),
          baseRefName: issueBranch(5),
        },
        {
          number: asPrNumber(23),
          headRefName: issueBranch(9),
          baseRefName: issueBranch(8),
        },
      ],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false, blockerCompleted: true }),
      unstackPr: (prNumber) => {
        if (prNumber === 22) {
          writes.push(`unstack ${prNumber}`);
          return { unstacked: true, stackNumber: 3 };
        }
        // Stack already dissolved when PR #23 is processed.
        return { unstacked: false, reason: "not-in-stack" };
      },
      retargetPr: (prNumber, base) => {
        writes.push(`retarget ${prNumber} ${base}`);
      },
    });

    expect(writes).toEqual(["unstack 22", "retarget 22 main", "retarget 23 main"]);
  });

  test("a failed listing is reported and the cycle carries on", async () => {
    const result = await sweepCycle({
      listNativelyStackedPrs: () => {
        throw new Error("stacks API exploded");
      },
    });

    expect(result.lines.join("\n")).toContain("stacks API exploded");
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });
});

// A feature branch is long-lived by construction, so `main` moves under it and
// nothing about GitHub's mergeability read says so until the drift has already
// become a conflict pile. `conflicts` therefore selects the integration PR on
// distance from the default branch, and `reviews` stands off it entirely (#382).
describe("keeping the feature branch current with the default branch", () => {
  /** The integration PR for feature #341, as the janitors' listing returns it. */
  const integrationPr: PrFixture = {
    number: 99,
    issueNumber: 341,
    headRefName: featureBranch(341),
    headSha: sha("e1"),
  };

  test("a default branch that has moved ahead makes the integration PR the unit", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      behind: { [featureBranch(341)]: 3 },
      github: prWorld([integrationPr]),
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: feature-branch catch-up for PR #99 (${featureBranch(341)}).`,
    );
  });

  test("a branch already level with the default branch is not a unit at all", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      github: prWorld([integrationPr]),
    });

    expect(selection(result)).toBeUndefined();
    // Zero candidates, so the kind reports nothing rather than reporting a skip:
    // a caught-up feature is not news.
    expect(result.lines.join("\n")).not.toContain("conflicting PR(s)");
  });

  test("`featureBranchCatchUp: false` leaves the branch untouched", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts"], featureBranchCatchUp: false },
      shas: { main: MAIN_HEAD },
      behind: { [featureBranch(341)]: 3 },
      github: prWorld([integrationPr]),
    });

    expect(selection(result)).toBeUndefined();
    // The knob is read before git is: a tenant that switched the catch-up off
    // does not pay for the distance question either.
    expect(result.gitCalls.map((args) => args[0])).not.toContain("rev-list");
  });

  test("a failed catch-up watermarks rather than looping", async () => {
    const world = {
      ...integrationPr,
      comments: [buildConflictFailWatermarkMarker({ prHead: sha("e1"), mainHead: MAIN_HEAD })],
    };
    const skipped = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD },
      behind: { [featureBranch(341)]: 3 },
      github: prWorld([world]),
    });

    expect(selection(skipped)).toBeUndefined();
    expect(skipped.lines).toContain(
      "[fleet:acme/widget:work] 1 conflicting PR(s) skipped (unchanged failure watermark).",
    );

    // The same branch is workable again the moment the default branch moves.
    const retried = await runCycle({
      config: { workOrder: ["conflicts"] },
      shas: { main: MAIN_HEAD_MOVED },
      behind: { [featureBranch(341)]: 3 },
      github: prWorld([world]),
    });

    expect(selection(retried)).toBe(
      `[fleet:acme/widget:work] Would execute: feature-branch catch-up for PR #99 (${featureBranch(341)}).`,
    );
  });

  test("the integration PR is never a reviews unit", async () => {
    const result = await runCycle({
      config: { workOrder: ["reviews"] },
      github: prWorld([{ ...integrationPr, threads: [humanThread("2026-08-18T00:00:00Z")] }]),
    });

    expect(selection(result)).toBeUndefined();
    // Not "skipped" either: reviewing the human's review of the feature is not
    // work Phoebe declines this cycle, it is work that is never hers.
    expect(result.lines.join("\n")).not.toContain("review-feedback PR(s)");
  });

  test("`checks` still works the integration PR", async () => {
    const result = await runCycle({
      config: { workOrder: ["checks"] },
      github: prWorld([{ ...integrationPr, checkRuns: RED_CI }]),
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: checks fix for PR #99 (${featureBranch(341)}).`,
    );
  });
});

// The feature-closes sweep runs wet, before selection, and keeps each live
// feature's integration PR body listing one `Closes #N` per member PR that has
// merged into the feature branch — the only way merging that PR into the
// default branch closes the whole set (#380). The same pass swaps
// processingLabel for mergedLabel on each of those members (#449).
describe("the feature-closes sweep", () => {
  /** A wet `--run-once` cycle: it sweeps, finds no work, and exits. */
  function sweepCycle(github: GitHubStubOverrides) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"] },
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  /** A merged member PR, and the labels its issue wears when the sweep reads it. */
  type MemberFixture = { issueNumber: number; labels: string[] };

  /** A member mid-flight: claimed by the run that opened the PR that has now merged. */
  function claimedMember(issueNumber: number): MemberFixture {
    return { issueNumber, labels: ["ready-for-agent", "processing"] };
  }

  /** The same member after a cycle has swapped its labels. */
  function landedMember(issueNumber: number): MemberFixture {
    return { issueNumber, labels: ["ready-for-agent", "merged-to-feature"] };
  }

  /** One live feature: integration PR #99 on the branch for feature #341. */
  function featureWorld(opts: {
    body: string;
    mergedMembers: readonly MemberFixture[];
    bodies: string[];
  }): GitHubStubOverrides {
    return {
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(99), featureIssueNumber: 341, body: opts.body, labels: [] },
      ],
      listMergedMemberPrs: (featureIssueNumber) =>
        featureIssueNumber === 341
          ? opts.mergedMembers.map((member) => ({
              number: asPrNumber(400 + member.issueNumber),
              headRefName: issueBranch(member.issueNumber),
            }))
          : [],
      issueLabels: (issueNumber) =>
        opts.mergedMembers.find((member) => member.issueNumber === issueNumber)?.labels ?? [],
      updatePrBody: (prNumber, body) => {
        expect(prNumber).toBe(99);
        opts.bodies.push(body);
      },
    };
  }

  test("a merged member PR earns a Closes line on the integration PR", async () => {
    const bodies: string[] = [];
    const { overrides } = labelWriteRecorder();
    const result = await sweepCycle({
      ...featureWorld({ body: "Part of #341.", mergedMembers: [claimedMember(381)], bodies }),
      ...overrides,
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(CLOSES_SECTION_START);
    expect(bodies[0]).toContain("Closes #381");
    expect(bodies[0]).toContain("Part of #341.");
    expect(result.lines).toContain(
      `[fleet:acme/widget:work] Integration PR #99 now closes #381 — merged into ${featureBranch(341)}.`,
    );
  });

  test("the member is marked landed: mergedLabel on, then processingLabel off", async () => {
    const bodies: string[] = [];
    const { writes, overrides } = labelWriteRecorder();
    const result = await sweepCycle({
      ...featureWorld({ body: "Part of #341.", mergedMembers: [claimedMember(381)], bodies }),
      ...overrides,
    });

    // Add first, remove second: a failure between the two leaves the member
    // wearing both labels rather than neither.
    expect(writes).toEqual([
      "add-label issue #381 merged-to-feature",
      "remove-label issue #381 processing",
    ]);
    // readyLabel is the human's and is never touched.
    expect(writes.join("\n")).not.toContain("ready-for-agent");
    expect(result.lines).toContain(
      `[fleet:acme/widget:work] Member #381 landed on ${featureBranch(341)} — ` +
        `merged-to-feature added, processing removed.`,
    );
  });

  test("a second cycle over the same merged member writes nothing", async () => {
    const bodies: string[] = [];
    const first = labelWriteRecorder();
    await sweepCycle({
      ...featureWorld({ body: "Part of #341.", mergedMembers: [claimedMember(381)], bodies }),
      ...first.overrides,
    });
    // The stub holds no state, so the second cycle's world declares what the
    // first one wrote: the new body, and the member wearing its new label.
    const second = labelWriteRecorder();
    await sweepCycle({
      ...featureWorld({ body: bodies[0]!, mergedMembers: [landedMember(381)], bodies }),
      ...second.overrides,
    });

    expect(bodies).toHaveLength(1);
    expect(second.writes).toEqual([]);
  });

  test("a member whose Closes line a human wrote is still marked landed", async () => {
    // No body edit is owed — the line is already there — and the label still is.
    const bodies: string[] = [];
    const { writes, overrides } = labelWriteRecorder();
    await sweepCycle({
      ...featureWorld({
        body: "Part of #341.\n\nCloses #381\n",
        mergedMembers: [claimedMember(381)],
        bodies,
      }),
      ...overrides,
    });

    expect(bodies).toEqual([]);
    expect(writes).toEqual([
      "add-label issue #381 merged-to-feature",
      "remove-label issue #381 processing",
    ]);
  });

  test("a member wearing no claim is marked without a remove", async () => {
    const bodies: string[] = [];
    const { writes, overrides } = labelWriteRecorder();
    const result = await sweepCycle({
      ...featureWorld({
        body: "Part of #341.",
        mergedMembers: [{ issueNumber: 381, labels: ["ready-for-agent"] }],
        bodies,
      }),
      ...overrides,
    });

    expect(writes).toEqual(["add-label issue #381 merged-to-feature"]);
    expect(result.lines).toContain(
      `[fleet:acme/widget:work] Member #381 landed on ${featureBranch(341)} — ` +
        `merged-to-feature added.`,
    );
  });

  test("one member's failed label write does not cost its siblings the swap", async () => {
    const bodies: string[] = [];
    const { writes, overrides } = labelWriteRecorder();
    const result = await sweepCycle({
      ...featureWorld({
        body: "Part of #341.",
        mergedMembers: [claimedMember(381), claimedMember(382)],
        bodies,
      }),
      ...overrides,
      addIssueLabel: (issueNumber, label) => {
        if (issueNumber === 381) throw new Error("label write exploded");
        writes.push(`add-label issue #${issueNumber} ${label}`);
      },
    });

    expect(result.lines.join("\n")).toContain("label write exploded");
    expect(writes).toEqual([
      "add-label issue #382 merged-to-feature",
      "remove-label issue #382 processing",
    ]);
  });

  test("a feature whose integration PR is no longer open is not swept", async () => {
    // The listing is open-only, so a retired feature drops out before any read
    // of its members — which is the whole reason nothing has to clear the label
    // when the integration PR merges (#450).
    const bodies: string[] = [];
    let membersRead = false;
    const { writes, overrides } = labelWriteRecorder();
    await sweepCycle({
      ...featureWorld({ body: "Part of #341.", mergedMembers: [claimedMember(381)], bodies }),
      ...overrides,
      listFeatureIntegrationPrs: () => [],
      listMergedMemberPrs: () => {
        membersRead = true;
        return [];
      },
    });

    expect(membersRead).toBe(false);
    expect(writes).toEqual([]);
    expect(bodies).toEqual([]);
  });

  test("a feature whose members have not merged is left alone", async () => {
    // updatePrBody is stubbed to fail the test if it is reached.
    await sweepCycle({
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(99), featureIssueNumber: 341, body: "Part of #341.", labels: [] },
      ],
      listMergedMemberPrs: () => [],
    });
  });

  test("a merged PR Phoebe did not branch earns no line", async () => {
    await sweepCycle({
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(99), featureIssueNumber: 341, body: "Part of #341.", labels: [] },
      ],
      listMergedMemberPrs: () => [
        { number: asPrNumber(22), headRefName: asBranchRef("contributor/typo-fix") },
      ],
    });
  });

  test("one feature's failed read does not stop the next feature", async () => {
    const bodies: string[] = [];
    const result = await sweepCycle({
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(98), featureIssueNumber: 7, body: "", labels: [] },
        { number: asPrNumber(99), featureIssueNumber: 341, body: "Part of #341.", labels: [] },
      ],
      listMergedMemberPrs: (featureIssueNumber) => {
        if (featureIssueNumber === 7) throw new Error("gh exploded");
        return [{ number: asPrNumber(22), headRefName: issueBranch(381) }];
      },
      // #381 was marked on an earlier cycle, so the swap owes it nothing and
      // every label write here would be a bug.
      issueLabels: () => ["merged-to-feature"],
      updatePrBody: (prNumber, body) => {
        bodies.push(`${prNumber}:${body}`);
      },
    });

    expect(result.lines.join("\n")).toContain("gh exploded");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("99:");
  });

  test("a failed listing is reported and the cycle carries on", async () => {
    const result = await sweepCycle({
      listFeatureIntegrationPrs: () => {
        throw new Error("pr list exploded");
      },
    });

    expect(result.lines.join("\n")).toContain("pr list exploded");
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });
});

// The 2026-09-04 hang, pinned end to end (#488). Fourteen members of one
// feature sat open wearing `processing` after their PRs had merged into the
// feature branch: GitHub honours a closing keyword only on the default branch,
// so nothing closed them, and `processing` was the only thing keeping the queue
// from handing the finished work out again. Three worlds walk the whole route a
// member takes — claimed, landed, retired — as three run-once cycles, each one
// declaring what the last one left behind. Writes and printed lines only; no
// engine internals, and no state carried by the stub between cycles.
describe("the member lifecycle", () => {
  const FEATURE = 341;
  const MEMBER = 381;
  const MEMBER_PR = 400;
  const INTEGRATION_PR = 99;

  /** The member as the queue lists it, wearing whatever this world put on it. */
  function member(labels: readonly string[]): Issue {
    return anIssue(MEMBER, { labels: [...labels], body: `Part of #${FEATURE}.` });
  }

  /** A wet `--run-once` cycle over one hand-declared world. */
  function cycle(github: GitHubStubOverrides) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"] },
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        ...github,
      },
      run: { runOnce: true, dryRun: false },
    });
  }

  /** The feature's integration PR, open with `body`. */
  function integrationPr(body: string): GitHubStubOverrides {
    return {
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(INTEGRATION_PR), featureIssueNumber: FEATURE, body, labels: [] },
      ],
    };
  }

  test("claimed: the member is mid-run, and nothing is written about it", async () => {
    // The member wears the claim, its PR is open against the feature branch, and
    // the integration PR has nothing new to close. Both sweeps see the member,
    // and both are meant to leave it exactly as it is.
    const { writes, overrides } = labelWriteRecorder();
    const result = await cycle({
      ...overrides,
      ...integrationPr(`Part of #${FEATURE}.`),
      listReadyIssues: () => [member(["ready-for-agent", "processing"])],
      listLabeledIssues: () => [member(["ready-for-agent", "processing"])],
      blockerPrState: () => ({
        hasOpenPr: true,
        openPrNumber: asPrNumber(MEMBER_PR),
        hasMergedPr: false,
      }),
      listMergedMemberPrs: () => [],
    });

    expect(writes).toEqual([]);
    expect(result.lines.join("\n")).not.toContain(`#${MEMBER}`);
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });

  test("landed: the Closes line is written and the labels swap in order", async () => {
    // The member's PR has merged into the feature branch. `blockerPrState`
    // still finds it — a merged PR is not a deleted one — so the stranded sweep
    // passes over the member and the feature-closes sweep does the marking.
    const bodies: string[] = [];
    const { writes, overrides } = labelWriteRecorder();
    const result = await cycle({
      ...overrides,
      ...integrationPr(`Part of #${FEATURE}.`),
      listReadyIssues: () => [member(["ready-for-agent", "processing"])],
      listLabeledIssues: () => [member(["ready-for-agent", "processing"])],
      blockerPrState: () => ({
        hasOpenPr: false,
        hasMergedPr: true,
        mergedPrNumber: asPrNumber(MEMBER_PR),
      }),
      listMergedMemberPrs: (featureIssueNumber) =>
        featureIssueNumber === FEATURE
          ? [{ number: asPrNumber(MEMBER_PR), headRefName: issueBranch(MEMBER) }]
          : [],
      issueLabels: () => ["ready-for-agent", "processing"],
      updatePrBody: (prNumber, body) => {
        expect(prNumber).toBe(INTEGRATION_PR);
        bodies.push(body);
      },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`Closes #${MEMBER}`);
    // Add before remove: a failure between the two must leave the member
    // wearing both labels, never neither.
    expect(writes).toEqual([
      `add-label issue #${MEMBER} merged-to-feature`,
      `remove-label issue #${MEMBER} processing`,
    ]);
    expect(result.lines).toContain(
      `${TAG} Integration PR #${INTEGRATION_PR} now closes #${MEMBER} — ` +
        `merged into ${featureBranch(FEATURE)}.`,
    );
    expect(result.lines).toContain(
      `${TAG} Member #${MEMBER} landed on ${featureBranch(FEATURE)} — ` +
        `merged-to-feature added, processing removed.`,
    );
  });

  test("retired: the integration PR merged, and Phoebe writes nothing at all", async () => {
    // GitHub's `Closes` cascade closed the member the moment the integration PR
    // reached the default branch, which takes both of them out of every listing
    // Phoebe makes — all of them are open-only. Nothing is left to write, and
    // every write method is unstubbed here, so any attempt at one throws.
    const result = await cycle({
      listFeatureIntegrationPrs: () => [],
      listReadyIssues: () => [],
      listLabeledIssues: () => [],
      listMergedMemberPrs: () => {
        throw new Error("a retired feature must not be enumerated");
      },
    });

    // The stub names itself in the message it throws, so this covers every
    // write method at once — the labels, the PR body and the comments.
    expect(result.lines.join("\n")).not.toContain("stubGitHub:");
    expect(result.lines.join("\n")).not.toContain(`#${MEMBER}`);
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });
});

describe("--dry-run", () => {
  test("prints the selection and executes nothing", async () => {
    const result = await runCycle({
      config: { workOrder: ["conflicts", "checks", "reviews", "issues", "research"] },
      shas: { main: MAIN_HEAD },
      github: {
        ...prWorld([{ number: 21, issueNumber: 7, mergeable: "CONFLICTING" }]),
        issueBody: () => "",
        listReadyIssues: () => [anIssue(30)],
        listResearchIssues: () => [],
      },
    });

    expect(selection(result)).toBe(
      `[fleet:acme/widget:work] Would execute: conflict fix for PR #21 (${issueBranch(7)}).`,
    );
    // No worktree, no push: discovery reads origin and nothing else. Every
    // GitHub write is unstubbed, so one attempted comment would have thrown.
    expect(result.gitCalls.map((args) => args[0])).toEqual(["fetch", "for-each-ref"]);
    // Nothing was started, so nothing was observed as started.
    expect(result.events).toEqual([]);
    // And nothing ran, so the unit history stays empty (#926).
    expect(result.records).toEqual([]);
  });
});

// The stranded-unit sweep runs wet, before selection, and re-arms any issue
// that carries processingLabel but has no open or merged Phoebe PR — issues
// whose run ended without producing one (crash, kill, timeout). Like the
// un-stick and stale-stack sweeps, the other two sweeps are allowed to fail
// silently when their methods go unstubbed.
describe("the stranded-unit sweep", () => {
  /** A wet `--run-once` cycle: sweeps, finds no work to select, then exits. */
  function sweepCycle(github: GitHubStubOverrides, config?: Partial<PhoebeUserConfig>) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"], ...config },
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  /** A claimed `issues` ticket: processingLabel beside the queue label it was selected by. */
  function claimed(number: number, extraLabels: string[] = []): Issue {
    return anIssue(number, { labels: ["processing", "ready-for-agent", ...extraLabels] });
  }

  /**
   * The shared label recorder plus the quarantine and comment writes only this
   * sweep makes; any un-declared method still throws.
   */
  function writeRecorder(): { writes: string[]; overrides: GitHubStubOverrides } {
    const { writes, overrides } = labelWriteRecorder();
    return {
      writes,
      overrides: {
        ...overrides,
        resolveLogin: () => PHOEBE_LOGIN,
        addUnitLabel: (target, label) => {
          writes.push(`unit-label ${target.objectType} #${target.id} ${label}`);
        },
        issueTimeoutInputs: () => ({
          comments: [],
          extraActivityAt: null,
          baseline: "body:aabbcc",
        }),
        postUnitComment: (target, body) => {
          writes.push(`comment issue #${target.id} ${body}`);
        },
      },
    };
  }

  test("a claimed issue with no PR is re-armed and logged", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    expect(writes).toEqual([
      "remove-label issue #7 processing",
      `comment issue #7 ${buildUnitTimeoutMarker(1)}`,
    ]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Re-armed issue #7 — stranded with no PR.",
    );
  });

  test("a landed member with no PR is left alone (#485)", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7, ["ready-for-agent", "merged-to-feature"])],
      blockerPrState: () => {
        throw new Error("the sweep must not ask about a landed member's PRs");
      },
    });

    expect(writes).toEqual([]);
    expect(result.lines.find((line) => line.includes("Re-armed issue #7"))).toBeUndefined();
  });

  test("the counter increments from the last recorded value", async () => {
    const { writes, overrides } = writeRecorder();
    overrides.issueTimeoutInputs = () => ({
      comments: [
        {
          body: buildUnitTimeoutMarker(2),
          createdAt: "2026-01-01T00:00:00Z",
          authorLogin: PHOEBE_LOGIN,
        },
      ],
      extraActivityAt: null,
      baseline: "body:aabbcc",
    });
    await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    expect(writes).toContain(`comment issue #7 ${buildUnitTimeoutMarker(3)}`);
  });

  test("at K runs the issue is quarantined with an unproductive-runs comment", async () => {
    const { writes, overrides } = writeRecorder();
    overrides.issueTimeoutInputs = () => ({
      comments: [
        {
          body: buildUnitTimeoutMarker(2),
          createdAt: "2026-01-01T00:00:00Z",
          authorLogin: PHOEBE_LOGIN,
        },
      ],
      extraActivityAt: null,
      baseline: "body:aabbcc",
    });
    await sweepCycle(
      {
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      },
      { maxUnproductiveRuns: 3 },
    );

    expect(writes).toContain(`unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`);
    const quarantineComment = writes.find((w) => w.includes("produced no PR"));
    expect(quarantineComment).toBeDefined();
    expect(quarantineComment).not.toContain("timed out");
  });

  test("a repo without phoebe:quarantined gets it created, and the quarantine lands (#823)", async () => {
    const { writes, overrides } = writeRecorder();
    let exists = false;
    overrides.addUnitLabel = (target, label) => {
      if (!exists) {
        const err = new Error("Command failed: gh issue edit") as Error & { stderr: string };
        err.stderr = `failed to update https://github.com/acme/widget/issues/${target.id}: '${label}' not found\n`;
        throw err;
      }
      writes.push(`unit-label ${target.objectType} #${target.id} ${label}`);
    };
    overrides.createLabel = (name) => {
      exists = true;
      writes.push(`create-label ${name}`);
    };
    overrides.issueTimeoutInputs = () => ({
      comments: [
        {
          body: buildUnitTimeoutMarker(2),
          createdAt: "2026-01-01T00:00:00Z",
          authorLogin: PHOEBE_LOGIN,
        },
      ],
      extraActivityAt: null,
      baseline: "body:aabbcc",
    });
    const result = await sweepCycle(
      {
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      },
      { maxUnproductiveRuns: 3 },
    );

    const created = writes.indexOf(`create-label ${PHOEBE_QUARANTINE_LABEL}`);
    const added = writes.indexOf(`unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`);
    expect(created).toBeGreaterThanOrEqual(0);
    expect(added).toBeGreaterThan(created);
    expect(writes.some((w) => w.includes("produced no PR"))).toBe(true);
    expect(result.lines.some((line) => line.includes("Could not re-arm"))).toBe(false);
  });

  test("a foreign comment resets the counter via decideTimeoutRecord", async () => {
    const { writes, overrides } = writeRecorder();
    overrides.issueTimeoutInputs = () => ({
      comments: [
        {
          body: buildUnitTimeoutMarker(2),
          createdAt: "2026-01-01T00:00:00Z",
          authorLogin: PHOEBE_LOGIN,
        },
        {
          body: "looks broken",
          createdAt: "2026-06-01T00:00:00Z",
          authorLogin: "human",
        },
      ],
      extraActivityAt: null,
      baseline: "body:aabbcc",
    });
    await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    // Count resets to 1 — newer foreign activity is treated as fresh start
    expect(writes).toContain(`comment issue #7 ${buildUnitTimeoutMarker(1)}`);
    expect(writes).not.toContain(`unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`);
  });

  // #753: nothing in the engine removes a queue label, so a claimed ticket
  // without one was claimed, or stripped, by a person. Re-arming it would
  // mean guessing a queue, and putting `readyLabel` back would overrule them.
  test("a claimed ticket wearing no queue label is left for a person", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [anIssue(7, { labels: ["processing"] })],
      blockerPrState: () => {
        throw new Error("the sweep must not ask about a ticket it does not own");
      },
    });

    expect(writes).toEqual([]);
    expect(result.lines.find((line) => line.includes("Re-armed issue #7"))).toBeUndefined();
  });

  test("a re-arm adds no label, so no ticket lands on another kind's queue", async () => {
    const { writes, overrides } = writeRecorder();
    await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    expect(writes.filter((write) => write.startsWith("add-label"))).toEqual([]);
    expect(writes).toContain("remove-label issue #7 processing");
  });

  test("a claimed issue whose run opened a PR is left alone", async () => {
    // removeIssueLabel not stubbed — any call would throw.
    await sweepCycle({
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({ hasOpenPr: true, openPrNumber: asPrNumber(99), hasMergedPr: false }),
    });
  });

  test("a claimed issue whose run merged a PR is left alone", async () => {
    await sweepCycle({
      listLabeledIssues: () => [claimed(7)],
      blockerPrState: () => ({
        hasOpenPr: false,
        hasMergedPr: true,
        mergedPrNumber: asPrNumber(99),
      }),
    });
  });

  test("a failed listing is reported and the cycle carries on", async () => {
    const result = await sweepCycle({
      listLabeledIssues: () => {
        throw new Error("gh listing exploded");
      },
    });

    expect(result.lines.join("\n")).toContain("gh listing exploded");
    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });

  test("a failed PR check is reported and the sweep continues with other issues", async () => {
    const { overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7), claimed(8)],
      blockerPrState: (n) => {
        if (n === 7) throw new Error("PR check failed");
        return { hasOpenPr: false, hasMergedPr: false };
      },
    });

    expect(result.lines.join("\n")).toContain("PR check failed");
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Re-armed issue #8 — stranded with no PR.",
    );
  });

  test("a quarantined claimed issue is re-armed unconditionally", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7, ["phoebe:quarantined"])],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    expect(writes).toContain("remove-label issue #7 processing");
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Re-armed issue #7 — stranded with no PR.",
    );
  });

  // #817: a run that said it needs a human is labelled phoebe:blocked, not
  // re-armed, and that counts no unproductive run against the ticket.
  describe("a run that left a blocked marker", () => {
    function blockedInputs(extra: { body: string; authorLogin: string }[] = []) {
      return () => ({
        comments: [
          {
            body: `The Question needs a product decision.\n\n${BLOCKED_MARKER}`,
            createdAt: "2026-01-01T00:00:00Z",
            authorLogin: PHOEBE_LOGIN,
          },
          ...extra.map((c) => ({ ...c, createdAt: "2026-01-02T00:00:00Z" })),
        ],
        extraActivityAt: null,
        baseline: "body:aabbcc",
      });
    }

    test("is labelled phoebe:blocked with no unproductive-run marker", async () => {
      const { writes, overrides } = writeRecorder();
      overrides.issueTimeoutInputs = blockedInputs();
      const result = await sweepCycle({
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      });

      expect(writes).toEqual([
        "add-label issue #7 phoebe:blocked",
        "remove-label issue #7 processing",
        `comment issue #7 ${buildBlockedComment()}`,
      ]);
      expect(result.lines).toContain(
        `${TAG} Labelled issue #7 phoebe:blocked — its run says it needs a human.`,
      );
    });

    test("creates the label in a repo that has never seen it", async () => {
      const { writes, overrides } = writeRecorder();
      overrides.issueTimeoutInputs = blockedInputs();
      let added = false;
      overrides.addIssueLabel = (issueNumber, label) => {
        if (!added) {
          added = true;
          throw Object.assign(new Error("gh failed"), {
            stderr: `GraphQL: Label not found: ${label} (addLabelsToLabelable)`,
          });
        }
        writes.push(`add-label issue #${issueNumber} ${label}`);
      };
      await sweepCycle({
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      });

      expect(writes.slice(0, 3)).toEqual([
        "create-label phoebe:blocked",
        "add-label issue #7 phoebe:blocked",
        "remove-label issue #7 processing",
      ]);
    });

    test("a marker the engine already acknowledged is spent, so the claim is re-armed", async () => {
      const { writes, overrides } = writeRecorder();
      overrides.issueTimeoutInputs = blockedInputs([
        { body: buildBlockedComment(), authorLogin: PHOEBE_LOGIN },
      ]);
      await sweepCycle({
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      });

      expect(writes).toContain("remove-label issue #7 processing");
      expect(writes).not.toContain("add-label issue #7 phoebe:blocked");
      expect(writes.some((w) => w.includes("phoebe-unit-timeout"))).toBe(true);
    });
  });
});

// The map's invariant (#303): after boot-time registration, the engine cannot
// tell built-in from custom. These cycles drive a tenant-authored kind through
// the same walk the built-ins use — same selection line, same idle report,
// same free-string skip rendering — with nothing in the engine special-cased.
describe("a custom kind in the walk", () => {
  /** A stale-PR nudger: selects the oldest open PR, or reports why not. */
  function nudgeKind(opts: { workable: boolean }): LoadedCustomKind {
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: false,
      promptFile: "prompts/nudge.md",
      workspace: "worktree",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number }[] }) => {
        if (!opts.workable) {
          return {
            unit: null,
            skipped:
              gathered.prs.length > 0
                ? [{ reason: "already nudged", count: gathered.prs.length }]
                : [],
            total: gathered.prs.length,
          };
        }
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick
            ? {
                ref: `pr:${pick.number}`,
                github: { objectType: "pr" as const, id: Number(pick.number) },
                prNumber: Number(pick.number),
              }
            : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: () => Promise.resolve(),
    };
    return { name: "nudge", definition, options: undefined };
  }

  test("a workable custom unit wins the cycle through the one walk", async () => {
    const result = await runCycle({
      config: { workOrder: ["nudge", "issues"] },
      customKinds: [nudgeKind({ workable: true })],
      github: { ...prWorld([{ number: 44, issueNumber: 4 }]), listReadyIssues: () => [] },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: stale-PR nudge for PR #44.",
    );
  });

  test("its free-string skip reason and noun render in the idle report", async () => {
    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [nudgeKind({ workable: false })],
      github: {
        ...prWorld([
          { number: 44, issueNumber: 4 },
          { number: 45, issueNumber: 5 },
        ]),
      },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 2 stale PR(s) skipped (already nudged).",
    );
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 2 stale PR(s) but none workable this cycle.",
    );
  });

  test("a kind whose declared key the pipeline cannot read stays off, and the cycle goes on", async () => {
    const declaring = nudgeKind({ workable: true });
    declaring.definition.requiredEnv = ["SLACK_BOT_TOKEN"];

    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [declaring],
      env: {},
      github: { ...prWorld([{ number: 44, issueNumber: 4 }]) },
    });

    expect(selection(result)).toBeUndefined();
    expect(result.lines.join("\n")).toContain(
      'Work kind "nudge" declares SLACK_BOT_TOKEN, which this pipeline\'s env does not hold',
    );
  });

  test("the same kind works its unit once the key is set", async () => {
    const declaring = nudgeKind({ workable: true });
    declaring.definition.requiredEnv = ["SLACK_BOT_TOKEN"];

    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [declaring],
      env: { SLACK_BOT_TOKEN: "xoxb-1" },
      github: { ...prWorld([{ number: 44, issueNumber: 4 }]) },
    });

    expect(selection(result)).toBe(
      "[fleet:acme/widget:work] Would execute: stale-PR nudge for PR #44.",
    );
  });

  test("workOrder rejects a kind nobody registered", async () => {
    await expect(runCycle({ config: { workOrder: ["nudge"] }, github: {} })).rejects.toThrow(
      /Unknown work kind "nudge"/,
    );
  });

  // Reporting is outside the failure contract that makes `fetch` and `run`
  // cycle-fatal: a custom kind is authored code, and words it failed to produce
  // must not take the engine down.
  test("a report.idle that throws falls back to the engine's wording", async () => {
    const kind = nudgeKind({ workable: false });
    kind.definition.report.idle = () => {
      throw new Error("idle reporter exploded");
    };

    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [kind],
      github: { ...prWorld([{ number: 44, issueNumber: 4 }]) },
    });

    expect(result.lines).toContain(
      "[fleet:acme/widget:work] 1 stale PR(s) but none workable this cycle.",
    );
    expect(result.lines.join("\n")).toContain("idle reporter exploded");
  });

  test("a report.describe that throws falls back to the unit's (kind, ref)", async () => {
    const kind = nudgeKind({ workable: true });
    kind.definition.report.describe = () => {
      throw new Error("describe exploded");
    };

    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [kind],
      github: { ...prWorld([{ number: 44, issueNumber: 4 }]), listReadyIssues: () => [] },
    });

    expect(selection(result)).toBe("[fleet:acme/widget:work] Would execute: nudge pr:44.");
  });
});

// The engine-prepared workspace, in all three declared modes. It is prepared on
// first read of `ctx.workspace.dir`, not up front (#356); `scratch` is a plain
// directory with no clone and no git state (#358), and `readonly` is a worktree
// detached at the default branch, with no branch to push (#397). These are the only
// tests that let a unit actually execute — the container marker is injected
// rather than read — because "what did the engine build?" is a question about
// the run path, not the selection path.
/** A tenant data root a test may actually write to, removed afterwards. */
function tenantRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-workspace-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("the run workspace", () => {
  /** What a run saw when it read `ctx.workspace.dir` and `ctx.workspace.scratch`. */
  type WorkspaceSighting = {
    mode: string;
    dir: string;
    exists: boolean;
    entries: string[];
    scratch?: string;
    scratchEntries?: string[];
  };

  /** A custom kind that executes, recording whether and what it read. */
  function workspaceKind(opts: {
    readsDir: boolean;
    mode?: WorkspaceMode;
    /** Also read the handle's scratch dir, and leave a draft in it (#423). */
    writesScratch?: boolean;
    /** Override the unit ref, for the paths a kind-owned ref has to survive. */
    ref?: string;
  }): {
    kind: LoadedCustomKind;
    seen: WorkspaceSighting[];
  } {
    const seen: WorkspaceSighting[] = [];
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile: "prompts/nudge.md",
      workspace: opts.mode ?? "worktree",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick
            ? { ref: opts.ref ?? `pr:${pick.number}`, prNumber: Number(pick.number) }
            : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: (_unit, ctx) => {
        if (opts.readsDir) {
          const dir = ctx.workspace.dir;
          const exists = existsSync(dir);
          const sighting: WorkspaceSighting = {
            mode: ctx.workspace.mode,
            dir,
            exists,
            entries: exists ? readdirSync(dir) : [],
          };
          if (opts.writesScratch) {
            const scratch = ctx.workspace.scratch;
            writeFileSync(join(scratch, "draft.md"), "what the kind produced");
            sighting.scratch = scratch;
            sighting.scratchEntries = readdirSync(scratch);
          }
          seen.push(sighting);
        }
        return Promise.resolve();
      },
    };
    return { kind: { name: "nudge", definition, options: undefined }, seen };
  }

  async function executeNudge(opts: {
    readsDir: boolean;
    mode?: WorkspaceMode;
    writesScratch?: boolean;
    ref?: string;
    dataBase?: string;
    dirtyPaths?: readonly string[];
  }): Promise<{ result: CycleResult; seen: WorkspaceSighting[] }> {
    const { kind, seen } = workspaceKind(opts);
    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [kind],
      ...(opts.dataBase !== undefined ? { dataBase: opts.dataBase } : {}),
      ...(opts.dirtyPaths !== undefined ? { dirtyPaths: opts.dirtyPaths } : {}),
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        // The boot-time login cross-check (#346) runs on an executing cycle.
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      // A token puts the engine on the PAT arm; without one it takes the app
      // arm and refuses the cycle for want of GH_APP_ID.
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });
    return { result, seen };
  }

  /** Worktree calls that build or tear one down — not the boot-time lease read (#418). */
  const worktreeMutations = (calls: readonly string[][]): string[][] =>
    calls.filter((args) => args[0] === "worktree" && args[1] !== "list");

  test("a run that never reads the dir builds no worktree", async () => {
    const { result, seen } = await executeNudge({ readsDir: false });

    expect(result.events).toEqual([
      { kind: "nudge", id: "pr:44" },
      { kind: "nudge", id: "pr:44" },
    ]);
    expect(seen).toEqual([]);
    // The unit ran to completion without a single worktree command — the churn
    // the eager workspace used to cost every unit, built-ins included.
    expect(worktreeMutations(result.gitCalls)).toEqual([]);
  });

  test("reading the dir materializes the worktree, and it is removed after", async () => {
    const { seen } = await executeNudge({ readsDir: true });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.mode).toBe("worktree");
    expect(seen[0]?.dir).toContain("phoebe-workspace");
  });

  test("the materialized worktree is added off the default branch and removed", async () => {
    const { result } = await executeNudge({ readsDir: true });
    const worktreeCalls = worktreeMutations(result.gitCalls);

    expect(worktreeCalls.some((args) => args[1] === "add")).toBe(true);
    expect(worktreeCalls.some((args) => args[1] === "remove")).toBe(true);
    expect(worktreeCalls.find((args) => args[1] === "add")?.at(-1)).toBe("origin/main");
  });

  test("a scratch kind gets a real, empty directory and no git at all", async () => {
    const dataBase = tenantRoot();
    const { result, seen } = await executeNudge({ readsDir: true, mode: "scratch", dataBase });

    expect(seen[0]?.mode).toBe("scratch");
    expect(seen[0]?.exists).toBe(true);
    expect(seen[0]?.entries).toEqual([]);
    expect(seen[0]?.dir).toBe(join(dataBase, "acme/widget/scratch/nudge/pr%3A44"));
    // No clone, no branch, no worktree plumbing: that is the whole point of the
    // mode, and the assertion that separates it from a worktree that happens to
    // look empty under the git stub.
    expect(worktreeMutations(result.gitCalls)).toEqual([]);
  });

  test("the scratch directory is removed when the unit finishes", async () => {
    const dataBase = tenantRoot();
    const { seen } = await executeNudge({ readsDir: true, mode: "scratch", dataBase });

    expect(seen[0]?.exists).toBe(true);
    expect(existsSync(seen[0]?.dir ?? "")).toBe(false);
  });

  test("a scratch run that never reads the dir creates nothing", async () => {
    const dataBase = tenantRoot();
    await executeNudge({ readsDir: false, mode: "scratch", dataBase });

    expect(existsSync(join(dataBase, "acme/widget/scratch"))).toBe(false);
  });

  test("a directory left behind by a killed run is cleared, not inherited", async () => {
    const dataBase = tenantRoot();
    const stale = join(dataBase, "acme/widget/scratch/nudge");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "half-written-draft.md"), "from the run that died");

    const { seen } = await executeNudge({ readsDir: true, mode: "scratch", dataBase });

    expect(seen[0]?.entries).toEqual([]);
  });

  // `readonly` (#397): the same worktree the `worktree` arm prepares, detached
  // at the default branch. The mode's whole claim is what it does *not* build —
  // no branch to commit onto, none created in the clone — so the assertions are
  // about the argv, plus the one thing the engine does check.
  test("a readonly kind gets a detached worktree of the default branch, per unit", async () => {
    const { result, seen } = await executeNudge({ readsDir: true, mode: "readonly" });

    expect(seen[0]?.mode).toBe("readonly");
    expect(seen[0]?.dir).toBe(
      join("/data/repos/acme/widget/worktrees", "readonly", "nudge", "pr%3A44"),
    );
    const add = result.gitCalls.find((args) => args[0] === "worktree" && args[1] === "add");
    expect(add).toEqual(["worktree", "add", "--detach", seen[0]?.dir, "origin/main"]);
    expect(result.gitCalls.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(
      true,
    );
  });

  test("a readonly run that never reads the dir builds no worktree", async () => {
    const { result } = await executeNudge({ readsDir: false, mode: "readonly" });

    expect(worktreeMutations(result.gitCalls)).toEqual([]);
  });

  test("a clean readonly tree is discarded without a word", async () => {
    const { result } = await executeNudge({ readsDir: true, mode: "readonly" });

    expect(result.lines.filter((line) => line.includes("readonly workspace"))).toEqual([]);
  });

  test("a readonly tree the kind wrote into is warned about as it is discarded", async () => {
    const { result } = await executeNudge({
      readsDir: true,
      mode: "readonly",
      dirtyPaths: ["src/index.ts", "README.md"],
    });

    expect(result.lines).toContainEqual(
      expect.stringContaining(
        "nudge pr:44: the readonly workspace was modified (2 changed file(s)",
      ),
    );
    // Warned, not blocked: the unit still completed.
    expect(result.events).toHaveLength(2);
  });

  // The scratch every handle carries (#423). The mode still names the git
  // shape; where a kind may write is no longer part of that choice.
  test("a readonly kind gets somewhere to write beside its reading room", async () => {
    const dataBase = tenantRoot();
    const { seen } = await executeNudge({
      readsDir: true,
      writesScratch: true,
      mode: "readonly",
      dataBase,
    });

    expect(seen[0]?.scratch).toBe(join(dataBase, "acme/widget/scratch/nudge/pr%3A44"));
    expect(seen[0]?.scratchEntries).toEqual(["draft.md"]);
    // The two are different places: the reading room is the detached tree.
    expect(seen[0]?.scratch).not.toBe(seen[0]?.dir);
  });

  test("the scratch a readonly unit wrote goes with the unit", async () => {
    const dataBase = tenantRoot();
    const { seen } = await executeNudge({
      readsDir: true,
      writesScratch: true,
      mode: "readonly",
      dataBase,
    });

    expect(existsSync(seen[0]?.scratch ?? "")).toBe(false);
  });

  test("a scratch kind reads one directory under both names", async () => {
    const dataBase = tenantRoot();
    const { seen } = await executeNudge({
      readsDir: true,
      writesScratch: true,
      mode: "scratch",
      dataBase,
    });

    expect(seen[0]?.scratch).toBe(seen[0]?.dir);
  });

  // A ref is a kind's own string: nothing in the engine parses one, so nothing
  // in the engine may assume it is path-shaped either.
  test("a ref carrying / and % lands on one directory of its own", async () => {
    const dataBase = tenantRoot();
    const { seen } = await executeNudge({
      readsDir: true,
      mode: "scratch",
      ref: "feed/2026%mix",
      dataBase,
    });

    expect(seen[0]?.dir).toBe(join(dataBase, "acme/widget/scratch/nudge/feed%2F2026%25mix"));
    expect(seen[0]?.exists).toBe(true);
  });
});

// The whole-unit run deadline (#359): the budget now races against the whole
// `definition.run`, not just the agent spawn. `ctx.signal` carries the
// AbortSignal so cooperative kinds can stop early; the engine races regardless.
describe("the run deadline signal", () => {
  /** A custom kind that records whatever signal it received on `ctx`. */
  function signalCapturingKind(): { kind: LoadedCustomKind; signals: AbortSignal[] } {
    const signals: AbortSignal[] = [];
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile: "prompts/nudge.md",
      workspace: "worktree",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick ? { ref: `pr:${pick.number}`, prNumber: Number(pick.number) } : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: (_unit, ctx) => {
        signals.push(ctx.signal);
        return Promise.resolve();
      },
    };
    return { kind: { name: "nudge", definition, options: undefined }, signals };
  }

  test("ctx.signal is an AbortSignal and is not yet aborted during normal execution", async () => {
    const { kind, signals } = signalCapturingKind();
    await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [kind],
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// What a pipeline owns on disk (#418)
// ---------------------------------------------------------------------------

describe("the stdout tag", () => {
  test("every line an engine writes carries deployment, slug and pipeline", async () => {
    const result = await runCycle({
      github: { listReadyIssues: () => [], listResearchIssues: () => [] },
      config: { workOrder: ["issues", "research"] },
    });

    expect(result.lines).not.toEqual([]);
    for (const line of result.lines) {
      expect(line.startsWith("[fleet:acme/widget:work]")).toBe(true);
    }
  });

  test("a second pipeline on the same tenant tags itself apart", async () => {
    const result = await runCycle({
      github: { listReadyIssues: () => [] },
      config: { workOrder: ["issues"] },
      pipeline: "intake",
    });

    expect(result.lines).not.toEqual([]);
    for (const line of result.lines) {
      expect(line.startsWith("[fleet:acme/widget:intake]")).toBe(true);
    }
  });

  test("an engine told no deployment name opens with its own slug (#686)", async () => {
    const result = await runCycle({
      github: { listReadyIssues: () => [] },
      config: { workOrder: ["issues"] },
      deployment: null,
    });

    expect(result.lines).not.toEqual([]);
    for (const line of result.lines) {
      expect(line.startsWith("[acme/widget:acme/widget:work]")).toBe(true);
    }
  });
});

// Since #418 a tenant runs one engine process per pipeline, so two pipelines on
// the same provider used to pour their agent output into one indistinguishable
// stream (#675). The tag builder is pinned in run-agent.test.ts; what is pinned
// here is the wiring — that the deployment and pipeline reaching the bracket are
// the ones the engine was built with, so an agent line opens with the engine's
// own bracket (#686), not one a call site hardcoded.
describe("what an agent's own lines carry", () => {
  /** An agent that says one thing on each stream and exits clean. */
  function chattyAgent(): SpawnAgent {
    return () => {
      const listeners = new Map<string, ((...args: never[]) => void)[]>();
      const on = (key: string, listener: (...args: never[]) => void): void => {
        listeners.set(key, [...(listeners.get(key) ?? []), listener]);
      };
      const emit = (key: string, ...args: unknown[]): void => {
        for (const listener of listeners.get(key) ?? []) {
          (listener as (...a: unknown[]) => void)(...args);
        }
      };
      const child: AgentChild = {
        stdout: { on: (event, l) => on(`stdout:${event}`, l as never) },
        stderr: { on: (event, l) => on(`stderr:${event}`, l as never) },
        stdin: { write: () => {}, end: () => {} },
        on: (event: string, l) => on(`child:${event}`, l as never),
      };
      queueMicrotask(() => {
        const text = JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Reading the ticket" }] },
        });
        emit("stdout:data", Buffer.from(`${text}\n`));
        emit("stderr:data", Buffer.from("cli warning\n"));
        emit("child:close", 0);
      });
      return child;
    };
  }

  /** A scratch kind whose whole run is one `ctx.agent.run()`. */
  function agentKind(
    promptFile: string,
    runOpts: Parameters<WorkKindRunCtx["agent"]["run"]>[0] = {},
  ): LoadedCustomKind {
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile,
      workspace: "scratch",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick ? { ref: `pr:${pick.number}`, prNumber: Number(pick.number) } : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: (_unit, ctx: WorkKindRunCtx) => ctx.agent.run(runOpts),
    };
    return { name: "nudge", definition, options: undefined };
  }

  /** Run one unit of that kind through a real `createEngine`, on `pipeline`. */
  async function agentLines(
    pipeline?: string,
    opts: { spawnAgent?: SpawnAgent; runOpts?: Parameters<typeof agentKind>[1] } = {},
  ): Promise<string[]> {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, "Nudge PR {{DEFAULT_BRANCH}}.");
    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [agentKind(promptFile, opts.runOpts)],
      dataBase,
      spawnAgent: opts.spawnAgent ?? chattyAgent(),
      ...(pipeline !== undefined ? { pipeline } : {}),
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });
    return result.lines;
  }

  /** The lines the agent wrote, told apart from the engine's by the provider bracket. */
  const fromAgent = (lines: string[]): string[] => lines.filter((line) => line.includes("[claude"));

  test("an agent line opens with the bracket the pipeline's own lines use", async () => {
    const lines = await agentLines();
    expect(fromAgent(lines)).toEqual([
      "[fleet:acme/widget:work][nudge pr:44][claude] Reading the ticket",
      "[fleet:acme/widget:work][nudge pr:44][claude:stderr] cli warning",
    ]);
    expect(lines.length).toBeGreaterThan(fromAgent(lines).length);
    for (const line of lines) expect(line.startsWith(TAG)).toBe(true);
  });

  test("a second pipeline's agent tags itself apart from the first's", async () => {
    expect(fromAgent(await agentLines("intake"))).toEqual([
      "[fleet:acme/widget:intake][nudge pr:44][claude] Reading the ticket",
      "[fleet:acme/widget:intake][nudge pr:44][claude:stderr] cli warning",
    ]);
  });

  test("a signal the kind hands `agent.run` stops the child before the run deadline does", async () => {
    const killed: string[] = [];
    const chatty = chattyAgent();
    const spawnAgent: SpawnAgent = (file, args, spawnOpts) => ({
      ...chatty(file, args, spawnOpts),
      kill: (signal) => {
        killed.push(signal ?? "");
        return true;
      },
    });
    await agentLines(undefined, { spawnAgent, runOpts: { signal: AbortSignal.abort() } });
    expect(killed).toEqual(["SIGTERM"]);
  });
});

// The fetch prunes (#1010), so a PR merged with its branch deleted after it
// was picked has no remote-tracking ref left. The PR workflow reads that as the
// PR being gone, not as a crash, and builds no tree a push would bring back.
describe("a PR workflow on a branch origin deleted", () => {
  test("ends before the worktree, the agent and onResult", async () => {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, "Nudge PR {{DEFAULT_BRANCH}}.");
    const results: unknown[] = [];
    const spawned: string[] = [];
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile,
      workspace: "worktree",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number; headRefName: BranchRef }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick
            ? { ref: `pr:${pick.number}`, prNumber: Number(pick.number), branch: pick.headRefName }
            : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: (unit: { prNumber: number; branch: BranchRef }, ctx: WorkKindRunCtx) =>
        ctx.agent.prWorkflow({
          pr: { prNumber: asPrNumber(unit.prNumber), headRefName: unit.branch },
          promptArgs: {},
          onResult: (outcome) => {
            results.push(outcome);
          },
        }),
    };
    const result = await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [{ name: "nudge", definition, options: undefined }],
      dataBase,
      gone: [issueBranch(4)],
      spawnAgent: (file) => {
        spawned.push(file);
        throw new Error("no agent should start");
      },
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });

    expect(results).toEqual([]);
    expect(spawned).toEqual([]);
    expect(result.lines).toContain(
      `${TAG}[nudge pr:44] ${issueBranch(4)} is gone from origin; the PR was merged or closed since it was picked.`,
    );
    const writes = result.gitCalls.filter(
      (args) => args[0] === "push" || (args[0] === "worktree" && args[1] === "add"),
    );
    expect(writes).toEqual([]);
  });
});

// #1024: the hub clone's local branch is not the PR. An issue kind's
// `-B <branch> … origin/main` can have reset it to the default branch, so the
// PR workflow's tree comes from origin's tip, with no local-first lookup.
describe("a PR workflow's worktree", () => {
  test("is the branch reset to origin/<branch>", async () => {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, "Nudge PR {{DEFAULT_BRANCH}}.");
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile,
      workspace: "worktree",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number; headRefName: BranchRef }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick
            ? { ref: `pr:${pick.number}`, prNumber: Number(pick.number), branch: pick.headRefName }
            : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: (unit: { prNumber: number; branch: BranchRef }, ctx: WorkKindRunCtx) =>
        ctx.agent.prWorkflow({
          pr: { prNumber: asPrNumber(unit.prNumber), headRefName: unit.branch },
          promptArgs: {},
          onResult: () => {},
        }),
    };
    const branch = issueBranch(4);
    const gitCalls: string[][] = [];
    try {
      await runCycle({
        config: { workOrder: ["nudge"], installCommand: "exit 1" },
        customKinds: [{ name: "nudge", definition, options: undefined }],
        dataBase,
        shas: { [branch]: asSha("4".repeat(40)) },
        gitCalls,
        spawnAgent: () => {
          throw new Error("the failing install ends the unit first");
        },
        github: {
          ...prWorld([{ number: 44, issueNumber: 4 }]),
          resolveLogin: () => PHOEBE_LOGIN,
          newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        },
        env: { GH_TOKEN: "t" },
        inContainer: true,
        run: { runOnce: true, dryRun: false },
      });
    } catch {
      // The install fails on purpose, after the tree is built, so the agent
      // never starts; the unit's failure ends the --run-once cycle.
    }

    const adds = gitCalls.filter((args) => args[0] === "worktree" && args[1] === "add");
    expect(adds).toHaveLength(1);
    expect(adds[0]?.slice(0, 4)).toEqual(["worktree", "add", "-B", branch]);
    expect(adds[0]?.at(-1)).toBe(`origin/${branch}`);
  });
});

// #1026: an issue picked up again while its PR is open starts from the PR's
// head, so the agent sees the PR's commits and its push is a fast-forward.
describe("an issue run's worktree", () => {
  /** The `worktree add` argv one executing issues cycle issued. */
  async function issueWorktreeAdds(openPr: number | null): Promise<string[][]> {
    const gitCalls: string[][] = [];
    try {
      await runCycle({
        config: { workOrder: ["issues"], installCommand: "exit 1" },
        dataBase: tenantRoot(),
        shas: { main: sha("main"), [issueBranch(7)]: sha("pr7") },
        gitCalls,
        spawnAgent: () => {
          throw new Error("the failing install ends the unit first");
        },
        github: {
          listReadyIssues: () => [anIssue(7)],
          issueLabels: () => ["ready-for-agent"],
          addIssueLabel: () => {},
          findIssuePr: () => (openPr === null ? null : asPrNumber(openPr)),
          resolveLogin: () => PHOEBE_LOGIN,
          newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        },
        env: { GH_TOKEN: "t" },
        inContainer: true,
        run: { runOnce: true, dryRun: false },
      });
    } catch {
      // The install fails on purpose, after the tree is built.
    }
    return gitCalls.filter((args) => args[0] === "worktree" && args[1] === "add");
  }

  test("continues from the PR head on origin when the issue's PR is open", async () => {
    const adds = await issueWorktreeAdds(70);
    expect(adds).toHaveLength(1);
    expect(adds[0]?.slice(0, 4)).toEqual(["worktree", "add", "-B", issueBranch(7)]);
    expect(adds[0]?.at(-1)).toBe(`origin/${issueBranch(7)}`);
  });

  test("starts from the resolved base when the issue has no PR", async () => {
    const adds = await issueWorktreeAdds(null);
    expect(adds).toHaveLength(1);
    expect(adds[0]?.at(-1)).toBe("origin/main");
  });
});

// The unit history (#926): every unit that completes, fails or times out leaves
// one record, carrying what its agent runs reported. The writer and its rotation
// are pinned in unit-record.test.ts and the stream parsing in usage.test.ts;
// what is pinned here is the wiring — that a unit run through a real
// `createEngine` hands the writer the record its settlement describes.
describe("the unit history", () => {
  const PROMPT = "Nudge PR {{DEFAULT_BRANCH}}.";

  /** A Claude assistant line: one tool call, and the usage its message opened with. */
  const toolLine = JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude-sonnet-5-5",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 50,
        output_tokens: 1,
      },
      content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } }],
    },
  });

  /** Claude's terminal line, trimmed from a live run (#915). */
  const resultLine = JSON.stringify({
    type: "result",
    subtype: "success",
    num_turns: 2,
    duration_ms: 2160,
    stop_reason: "end_turn",
    total_cost_usd: 0.0024,
    modelUsage: {
      "claude-sonnet-5-5": {
        inputTokens: 4,
        outputTokens: 80,
        cacheReadInputTokens: 17194,
        cacheCreationInputTokens: 17302,
        thinkingTokens: 0,
        costUSD: 0.0024,
      },
    },
    result: "done",
  });

  /** An agent that writes `lines` and then exits with `exitCode`, or never exits when null. */
  function scriptedAgent(lines: readonly string[], exitCode: number | null): SpawnAgent {
    return () => {
      const listeners = new Map<string, ((...args: never[]) => void)[]>();
      const on = (key: string, listener: (...args: never[]) => void): void => {
        listeners.set(key, [...(listeners.get(key) ?? []), listener]);
      };
      const emit = (key: string, ...args: unknown[]): void => {
        for (const listener of listeners.get(key) ?? []) {
          (listener as (...a: unknown[]) => void)(...args);
        }
      };
      queueMicrotask(() => {
        for (const line of lines) emit("stdout:data", Buffer.from(`${line}\n`));
        if (exitCode !== null) emit("child:close", exitCode);
      });
      return {
        stdout: { on: (event, l) => on(`stdout:${event}`, l as never) },
        stderr: { on: (event, l) => on(`stderr:${event}`, l as never) },
        stdin: { write: () => {}, end: () => {} },
        on: (event: string, l) => on(`child:${event}`, l as never),
        // A kill the child ignores, so a timed-out run is still going when its
        // unit is recorded — the case the surviving usage exists for.
        kill: () => true,
      };
    };
  }

  /** A scratch kind whose run is one agent run, then whatever `after` does. */
  function agentKind(
    promptFile: string,
    after: () => void | WorkKindRunResult = () => {},
  ): LoadedCustomKind {
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile,
      workspace: "scratch",
      report: {
        noun: "stale PR(s)",
        describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
      },
      fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
      select: (gathered: { prs: { number: number }[] }) => {
        const pick = gathered.prs[0] ?? null;
        return {
          unit: pick
            ? {
                ref: `pr:${pick.number}`,
                prNumber: Number(pick.number),
                github: { objectType: "pr" as const, id: Number(pick.number) },
              }
            : null,
          skipped: [],
          total: gathered.prs.length,
        };
      },
      run: async (_unit, ctx: WorkKindRunCtx) => {
        await ctx.agent.run();
        return after();
      },
    };
    return { name: "nudge", definition, options: undefined };
  }

  /** Run one `--run-once` unit of that kind and return the records it wrote. */
  async function unitRecords(opts: {
    agent: SpawnAgent;
    env?: NodeJS.ProcessEnv;
    config?: Partial<PhoebeUserConfig>;
    after?: () => void | WorkKindRunResult;
    github?: GitHubStubOverrides;
  }): Promise<{ records: UnitRecordInput[]; error: unknown }> {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, PROMPT);
    const records: UnitRecordInput[] = [];
    let error: unknown;
    try {
      await runCycle({
        config: { workOrder: ["nudge"], ...opts.config },
        customKinds: [agentKind(promptFile, opts.after)],
        dataBase,
        spawnAgent: opts.agent,
        records,
        github: {
          ...prWorld([{ number: 44, issueNumber: 4 }]),
          resolveLogin: () => PHOEBE_LOGIN,
          newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
          ...opts.github,
        },
        env: { GH_TOKEN: "t", ...opts.env },
        inContainer: true,
        run: { runOnce: true, dryRun: false },
      });
    } catch (thrown) {
      error = thrown;
    }
    return { records, error };
  }

  test("a completed unit appends one record carrying its agent run's usage", async () => {
    const { records, error } = await unitRecords({
      agent: scriptedAgent([toolLine, resultLine], 0),
      env: { ANTHROPIC_API_KEY: "sk-test" },
    });

    expect(error).toBeUndefined();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record).toMatchObject({
      unit: { kind: "nudge", id: "pr:44" },
      outcome: "completed",
      quarantined: false,
      detail: null,
      provider: "claude",
      prNumber: 44,
      // A scratch directory is no git tree, so there is no head to name.
      branch: null,
      headSha: null,
    });
    expect(record?.agentRuns).toEqual([
      {
        startedAt: "2026-08-19T00:00:00.000Z",
        durationMs: 0,
        exitCode: 0,
        promptSha: promptShaOf(PROMPT),
        inputTokens: 4,
        outputTokens: 80,
        cacheReadTokens: 17194,
        cacheWriteTokens: 17302,
        reasoningTokens: 0,
        costUsd: 0.0024,
        turns: 2,
        providerDurationMs: 2160,
        stopReason: "end_turn",
        reportedModels: ["claude-sonnet-5-5"],
        usageComplete: true,
        costBasis: "api",
        toolCalls: { Bash: 1 },
      },
    ]);
  });

  test("a completed unit's summary becomes its record's detail, on one line", async () => {
    const { records } = await unitRecords({
      agent: scriptedAgent([resultLine], 0),
      env: { ANTHROPIC_API_KEY: "sk-test" },
      after: () => ({ summary: "2 proposals filed (#41, #42),\n1 skipped" }),
    });

    expect(records[0]).toMatchObject({
      outcome: "completed",
      detail: "2 proposals filed (#41, #42), 1 skipped",
    });
  });

  test("a subscription token marks Claude's cost as an estimate", async () => {
    const { records } = await unitRecords({
      agent: scriptedAgent([resultLine], 0),
      config: { providerEnv: { claude: "CLAUDE_CODE_OAUTH_TOKEN" } },
      env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-test" },
    });

    expect(records[0]?.agentRuns[0]?.costBasis).toBe("subscription-estimate");
    expect(records[0]?.agentRuns[0]?.costUsd).toBe(0.0024);
  });

  test("a unit its budget kills keeps the usage that survived, marked incomplete", async () => {
    const { records, error } = await unitRecords({
      agent: scriptedAgent([toolLine], null),
      env: { ANTHROPIC_API_KEY: "sk-test", PHOEBE_RUN_TIMEOUT_MS: "20" },
      github: {
        prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
        postUnitComment: () => {},
      },
    });

    expect(error).toBeInstanceOf(RunTimeoutError);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "timed-out", detail: "0s budget exceeded" });
    expect(records[0]?.agentRuns[0]).toMatchObject({
      exitCode: null,
      inputTokens: 10,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      outputTokens: null,
      costUsd: null,
      costBasis: null,
      usageComplete: false,
      toolCalls: { Bash: 1 },
    });
  });

  test("a failed unit records its error", async () => {
    const { records } = await unitRecords({
      agent: scriptedAgent([resultLine], 0),
      after: () => {
        throw new Error("push rejected");
      },
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "failed", detail: "push rejected" });
  });

  /** Cursor's per-call usage line and terminal result, as its bundle writes them (#915). */
  const cursorUsageLine = JSON.stringify({
    type: "usage",
    subtype: "model_call",
    model_call_id: "mc_1",
    usage: { inputTokens: 12, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 40 },
  });
  const cursorToolLine = JSON.stringify({
    type: "tool_call",
    subtype: "started",
    call_id: "call_1",
    tool_call: { readToolCall: { args: { path: "README.md" } } },
  });
  const cursorResultLine = JSON.stringify({
    type: "result",
    subtype: "success",
    duration_ms: 3100,
    result: "done",
    usage: { inputTokens: 12, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 40 },
  });

  /** A Codex command item and the turn total it reports (#915). */
  const codexToolLine = JSON.stringify({
    type: "item.started",
    item: { id: "item_0", type: "command_execution", command: "ls" },
  });
  const codexTurnLine = JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 24763,
      cached_input_tokens: 24448,
      cache_write_input_tokens: 0,
      output_tokens: 122,
      reasoning_output_tokens: 0,
    },
  });

  /** A unit killed by a 20 ms budget, for the timeout cases. */
  const killedBy = (agent: string) => ({
    env: { PHOEBE_AGENT: agent, PHOEBE_RUN_TIMEOUT_MS: "20" },
    github: {
      prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
      postUnitComment: () => {},
    },
  });

  test("a Cursor run records its tokens and duration, with no cost", async () => {
    const { records } = await unitRecords({
      agent: scriptedAgent([cursorUsageLine, cursorToolLine, cursorResultLine], 0),
      env: { PHOEBE_AGENT: "cursor" },
    });

    expect(records[0]?.provider).toBe("cursor");
    expect(records[0]?.agentRuns[0]).toMatchObject({
      inputTokens: 12,
      outputTokens: 30,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
      providerDurationMs: 3100,
      costUsd: null,
      costBasis: null,
      usageComplete: true,
      toolCalls: { read: 1 },
    });
  });

  test("a Cursor run its budget kills keeps its per-call usage, marked incomplete", async () => {
    const { records, error } = await unitRecords({
      agent: scriptedAgent([cursorUsageLine, cursorToolLine], null),
      ...killedBy("cursor"),
    });

    expect(error).toBeInstanceOf(RunTimeoutError);
    expect(records[0]).toMatchObject({ outcome: "timed-out", provider: "cursor" });
    expect(records[0]?.agentRuns[0]).toMatchObject({
      exitCode: null,
      inputTokens: 12,
      outputTokens: 30,
      cacheReadTokens: 900,
      costUsd: null,
      usageComplete: false,
      toolCalls: { read: 1 },
    });
  });

  test("a Codex run records turn.completed with cached tokens out of the input", async () => {
    const { records } = await unitRecords({
      agent: scriptedAgent([codexToolLine, codexTurnLine], 0),
      env: { PHOEBE_AGENT: "codex" },
    });

    expect(records[0]?.provider).toBe("codex");
    expect(records[0]?.agentRuns[0]).toMatchObject({
      inputTokens: 315,
      outputTokens: 122,
      cacheReadTokens: 24448,
      cacheWriteTokens: 0,
      costUsd: null,
      costBasis: null,
      usageComplete: true,
      toolCalls: { command_execution: 1 },
    });
  });

  test("a Codex run its budget kills records no usage, marked incomplete", async () => {
    const { records, error } = await unitRecords({
      agent: scriptedAgent([codexToolLine], null),
      ...killedBy("codex"),
    });

    expect(error).toBeInstanceOf(RunTimeoutError);
    expect(records[0]).toMatchObject({ outcome: "timed-out", provider: "codex" });
    expect(records[0]?.agentRuns[0]).toMatchObject({
      exitCode: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      usageComplete: false,
      toolCalls: { command_execution: 1 },
    });
  });
});

describe("sweeps scoped to the pipeline's kinds", () => {
  /** A wet `--run-once` cycle that selects nothing, so only the sweeps run. */
  function sweepCycle(opts: {
    github: GitHubStubOverrides;
    config?: Partial<PhoebeUserConfig>;
    customKinds?: LoadedCustomKind[];
  }) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      github: opts.github,
      ...(opts.config !== undefined ? { config: opts.config } : {}),
      ...(opts.customKinds !== undefined ? { customKinds: opts.customKinds } : {}),
      run: { runOnce: true, dryRun: false },
    });
  }

  /** A kind that gathers nothing, so a pipeline can schedule work without units. */
  function idleKind(name: string): LoadedCustomKind {
    return {
      name,
      options: undefined,
      definition: {
        name,
        oneShotEligible: true,
        promptFile: "prompts/nudge.md",
        workspace: "scratch",
        report: { noun: `${name}(s)`, describe: () => name },
        fetch: () => Promise.resolve({}),
        select: () => ({ unit: null, skipped: [], total: 0 }),
        run: () => Promise.resolve(),
      } as AnyWorkKindDefinition,
    };
  }

  // The acceptance case: the sweep that re-arms issues must not run at all from
  // a pipeline that works no issues, or it hands a sibling's in-flight ticket back
  // to the queue.
  test("a pipeline that schedules no issue kind lists no claimed issue", async () => {
    const result = await sweepCycle({
      config: { workOrder: ["conflicts"] },
      github: {
        openPrs: () => [],
        // Every listing the issue-side sweeps would reach is left unstubbed:
        // the stub throws on an undeclared call, so reaching one fails here.
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        listQuarantinedPrs: () => [],
        listNativelyStackedPrs: () => [],
      },
    });

    expect(result.lines.some((line) => line.includes("Re-armed"))).toBe(false);
  });

  test("a pipeline of custom kinds alone sweeps nothing at all", async () => {
    const result = await sweepCycle({
      config: { workOrder: ["digest"] },
      customKinds: [idleKind("digest")],
      github: { resolveLogin: () => PHOEBE_LOGIN, newestUnitMarkerAuthor: () => PHOEBE_LOGIN },
    });

    expect(result.lines).toContain(`[fleet:acme/widget:work] ${RUN_ONCE_NOTHING_MESSAGE}`);
  });

  test("an issue pipeline re-arms its own tickets and leaves the research pipeline's alone", async () => {
    const rearmed: number[] = [];
    const result = await sweepCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [],
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        listLabeledIssues: () => [
          anIssue(7, { labels: ["processing", "ready-for-agent"] }),
          anIssue(8, { labels: ["processing", "wayfinder:research"] }),
        ],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "body:aa" }),
        removeIssueLabel: (issueNumber) => {
          rearmed.push(issueNumber);
        },
        addIssueLabel: () => {},
        postUnitComment: () => {},
      },
    });

    expect(rearmed).toEqual([7]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Re-armed issue #7 — stranded with no PR.",
    );
  });

  test("a research pipeline re-arms the research ticket and nothing else", async () => {
    const rearmed: number[] = [];
    await sweepCycle({
      config: { workOrder: ["research"] },
      github: {
        listResearchIssues: () => [],
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        listLabeledIssues: () => [
          anIssue(7, { labels: ["processing", "ready-for-agent"] }),
          anIssue(8, { labels: ["processing", "wayfinder:research"] }),
        ],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "body:aa" }),
        removeIssueLabel: (issueNumber) => {
          rearmed.push(issueNumber);
        },
        addIssueLabel: () => {},
        postUnitComment: () => {},
      },
    });

    expect(rearmed).toEqual([8]);
  });

  // #753's review: a `dependencies` pipeline beside the main one. Each pipeline
  // sees only its own custom kinds, so the main pipeline does not know the
  // dependency label; it must still leave a dependency ticket alone, and the
  // dependency pipeline must leave a mid-run `issues` ticket alone.
  describe("a custom issue kind in a pipeline of its own", () => {
    const DEPENDENCIES = "phoebe:dependencies";
    const dependenciesKind: LoadedCustomKind = {
      ...idleKind("dependencies"),
      definition: {
        ...idleKind("dependencies").definition,
        workspace: "worktree",
        unitKey: "issue",
        unitLabel: DEPENDENCIES,
      } as AnyWorkKindDefinition,
    };
    const tickets = [
      anIssue(7, { labels: ["processing", "ready-for-agent"] }),
      anIssue(8, { labels: ["processing", "wayfinder:research"] }),
      anIssue(9, { labels: ["processing", DEPENDENCIES] }),
    ];
    function sweepGithub(rearmed: number[], added: string[]): GitHubStubOverrides {
      return {
        listReadyIssues: () => [],
        listResearchIssues: () => [],
        listLabeledIssues: (label) => (label === "processing" ? tickets : []),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "body:aa" }),
        removeIssueLabel: (issueNumber) => {
          rearmed.push(issueNumber);
        },
        addIssueLabel: (issueNumber, label) => {
          added.push(`${issueNumber} ${label}`);
        },
        postUnitComment: () => {},
      };
    }

    test("the main pipeline re-arms its own tickets and not the dependency one", async () => {
      const rearmed: number[] = [];
      const added: string[] = [];
      await sweepCycle({
        config: { workOrder: ["issues", "research"] },
        github: sweepGithub(rearmed, added),
      });

      expect(rearmed).toEqual([7, 8]);
      expect(added).toEqual([]);
    });

    test("the dependency pipeline re-arms the dependency ticket and nothing else", async () => {
      const rearmed: number[] = [];
      const added: string[] = [];
      await sweepCycle({
        config: { workOrder: ["dependencies"] },
        customKinds: [dependenciesKind],
        github: sweepGithub(rearmed, added),
      });

      expect(rearmed).toEqual([9]);
      expect(added).toEqual([]);
    });

    // #862, reproducing #858: a retry bundle whose only bump dropped left no
    // PR, and the sweep re-armed it three times into quarantine. The
    // implementer's comment now ends with the blocked line, so its one run
    // parks the ticket and counts nothing unproductive.
    test("a dependency ticket whose every bump dropped is parked, not re-armed", async () => {
      const added: string[] = [];
      const removed: string[] = [];
      const comments: string[] = [];
      const allDropped = [
        "Every bump in this bundle was dropped, so there is no commit and no PR.",
        "",
        "## Dropped",
        "",
        "- `electron@45.3.2`: install refused the version",
        "",
        BLOCKED_MARKER,
      ].join("\n");
      const result = await sweepCycle({
        config: { workOrder: ["dependencies"] },
        customKinds: [dependenciesKind],
        github: {
          ...sweepGithub([], added),
          removeIssueLabel: (issueNumber, label) => {
            removed.push(`${issueNumber} ${label}`);
          },
          listLabeledIssues: (label) =>
            label === "processing" ? [anIssue(858, { labels: ["processing", DEPENDENCIES] })] : [],
          issueTimeoutInputs: () => ({
            comments: [
              { body: allDropped, createdAt: "2026-11-13T21:25:20Z", authorLogin: PHOEBE_LOGIN },
            ],
            extraActivityAt: null,
            baseline: "body:aa",
          }),
          postUnitComment: (_target, body) => {
            comments.push(body);
          },
        },
      });

      expect(added).toEqual(["858 phoebe:blocked"]);
      expect(removed).toEqual(["858 processing"]);
      expect(comments).toEqual([buildBlockedComment()]);
      expect(result.lines.join("\n")).not.toContain("Re-armed issue #858");
      expect(result.lines.join("\n")).toContain("Labelled issue #858 phoebe:blocked");
    });
  });
});

describe("the worktree lease at the unit boundary", () => {
  const WORKSPACE_DIR = "/data/repos/acme/widget/worktrees/phoebe-workspace";

  /** A `git worktree list --porcelain` answer with one leased workspace tree. */
  const leasedBy = (reason: string): string =>
    [
      "worktree /data/repos/acme/widget/repo",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      `worktree ${WORKSPACE_DIR}`,
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/phoebe/workspace",
      `locked ${reason}`,
      "",
    ].join("\n");

  /** A kind that reads its workspace, so the engine has to build the worktree. */
  function workspaceReader(): LoadedCustomKind {
    return {
      name: "nudge",
      options: undefined,
      definition: {
        name: "nudge",
        oneShotEligible: true,
        promptFile: "prompts/nudge.md",
        workspace: "worktree",
        report: {
          noun: "stale PR(s)",
          describe: (unit: { prNumber: number }) => `stale-PR nudge for PR #${unit.prNumber}`,
        },
        fetch: (ctx) => Promise.resolve({ prs: ctx.github.openPrs() }),
        select: (gathered: { prs: { number: number }[] }) => {
          const pick = gathered.prs[0] ?? null;
          return {
            unit: pick ? { ref: `pr:${pick.number}`, prNumber: Number(pick.number) } : null,
            skipped: [],
            total: gathered.prs.length,
          };
        },
        run: (_unit, ctx) => {
          void ctx.workspace.dir;
          return Promise.resolve();
        },
      } as AnyWorkKindDefinition,
    };
  }

  function leaseCycle(worktreeList: string, pipeline?: string) {
    return runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [workspaceReader()],
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      worktreeList,
      ...(pipeline !== undefined ? { pipeline } : {}),
      run: { runOnce: true, dryRun: false },
    });
  }

  test("a boot of the owning pipeline breaks its own stale lease", async () => {
    const result = await leaseCycle(leasedBy("pipeline=work pid=999"));

    expect(result.gitCalls).toContainEqual(["worktree", "unlock", WORKSPACE_DIR]);
    expect(result.lines).toContain(
      `[fleet:acme/widget:work] Broke a stale worktree lease on ${WORKSPACE_DIR} — it was this pipeline's own.`,
    );
  });

  test("a boot of a different pipeline leaves the lease alone and says so", async () => {
    const result = await leaseCycle(leasedBy("pipeline=work pid=999"), "intake");

    expect(result.gitCalls).not.toContainEqual(["worktree", "unlock", WORKSPACE_DIR]);
    expect(result.lines).toContain(
      `[fleet:acme/widget:intake] Worktree ${WORKSPACE_DIR} is leased by pipeline work — leaving it alone.`,
    );
  });

  // The whole point: the sibling's tree survives. The old teardown would have
  // fallen through to a recursive delete on git's refusal.
  test("a unit whose tree another pipeline leases is skipped, not failed", async () => {
    const result = await leaseCycle(leasedBy("pipeline=work pid=999"), "intake");

    expect(
      result.lines.some(
        (line) =>
          line.includes("Skipped stale-PR nudge for PR #44") && line.includes("leased by work"),
      ),
    ).toBe(true);
    expect(result.gitCalls).not.toContainEqual(["worktree", "remove", "--force", WORKSPACE_DIR]);
    expect(result.lines.some((line) => line.includes("Failed executing"))).toBe(false);
    // No work happened, so the unit history has nothing to say (#926).
    expect(result.records).toEqual([]);
  });

  test("an unleased tree is claimed, built, leased, and released", async () => {
    const result = await leaseCycle("");
    const worktreeArgv = result.gitCalls.filter((args) => args[0] === "worktree");

    expect(worktreeArgv).toContainEqual([
      "worktree",
      "lock",
      "--reason",
      `pipeline=work#nudge:pr%3A44 pid=${process.pid}`,
      WORKSPACE_DIR,
    ]);
    expect(worktreeArgv).toContainEqual(["worktree", "unlock", WORKSPACE_DIR]);
    expect(worktreeArgv).toContainEqual(["worktree", "remove", "--force", WORKSPACE_DIR]);
  });
});

// ---------------------------------------------------------------------------
// Rolling top-up: several units in flight inside one pipeline (#422)
// ---------------------------------------------------------------------------

/**
 * A drain latch the test drives by hand. `wait` never times out on its own, so
 * the loop only moves when the test says so — `tick()` wakes an idle poll,
 * `request()` drains — and a pass that neither settles a unit nor is ticked is
 * a hung test rather than a flaky one.
 */
function manualDrain(): DrainSignal & { request(): void; tick(): void } {
  let requested = false;
  const wakers = new Set<() => void>();
  const wakeAll = (): void => {
    for (const wake of wakers) wake();
  };
  return {
    get requested() {
      return requested;
    },
    wait: () =>
      requested
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const wake = (): void => {
              wakers.delete(wake);
              resolve();
            };
            wakers.add(wake);
          }),
    dispose: () => {},
    request: () => {
      requested = true;
      wakeAll();
    },
    tick: wakeAll,
  };
}

/** One work kind whose units block in `run` until the test releases them. */
type GatedKind = {
  kind: LoadedCustomKind;
  /** Refs whose `run` has been entered, in admission order. */
  started: string[];
  /** Let one running unit finish; `error` makes it finish by throwing. */
  release(ref: string, error?: Error): Promise<void>;
  /** Put one more unit on the kind's list, for the next gather to see. */
  offer(id: number): void;
};

/**
 * A kind offering one unit per entry of `refs`, each blocking in `run`. It is
 * the instrument every test below uses: the engine's concurrency is observable
 * as which units are inside `run` at the same moment.
 *
 * `ignoresInFlight` models the careless kind the contract has to survive — its
 * `select` always offers its first ref, whatever is already running.
 */
function gatedKind(opts: {
  refs: readonly number[];
  ignoresInFlight?: boolean;
  /** The GitHub object each unit declares; omitted ⇒ the unit declares none. */
  target?: (id: number) => WorkUnitGitHubTarget;
  name?: string;
  /** Which workspace the kind declares; a plain directory, and no git, by default. */
  workspace?: WorkspaceMode;
  /** Run inside `run` before the unit blocks — where a test touches its workspace. */
  onRun?: (ref: string, ctx: WorkKindRunCtx) => void;
}): GatedKind {
  const name = opts.name ?? "gated";
  const refs = [...opts.refs];
  const started: string[] = [];
  const gates = new Map<string, (error?: Error) => void>();
  const settled = new Map<string, Promise<void>>();
  return {
    started,
    async release(ref, error) {
      gates.get(ref)?.(error);
      await settled.get(ref);
    },
    offer: (id) => refs.push(id),
    kind: {
      name,
      options: undefined,
      definition: {
        name,
        oneShotEligible: true,
        promptFile: `prompts/${name}.md`,
        workspace: opts.workspace ?? "scratch",
        report: {
          noun: `${name} unit(s)`,
          describe: (unit: { ref: string }) => `${name} ${unit.ref}`,
        },
        fetch: () => Promise.resolve({ refs: [...refs] }),
        select: (gathered: { refs: readonly number[] }, ctx) => {
          const free = opts.ignoresInFlight
            ? gathered.refs
            : gathered.refs.filter((id) => !ctx.inFlight.has(`u:${id}`));
          const pick = free[0];
          return {
            unit:
              pick === undefined
                ? null
                : {
                    ref: `u:${pick}`,
                    ...(opts.target ? { github: opts.target(pick) } : {}),
                  },
            skipped: [],
            total: gathered.refs.length,
          };
        },
        run: (unit: { ref: string }, ctx: WorkKindRunCtx) => {
          started.push(unit.ref);
          // Handed out once: a real kind stops offering a unit it has worked,
          // and without that the gate would re-offer the same ref forever.
          // Before `onRun`, which is allowed to throw.
          const at = refs.indexOf(Number(unit.ref.slice(2)));
          if (at !== -1) refs.splice(at, 1);
          opts.onRun?.(unit.ref, ctx);
          const promise = new Promise<void>((resolve, reject) => {
            gates.set(unit.ref, (error) => (error ? reject(error) : resolve()));
          });
          settled.set(
            unit.ref,
            promise.catch(() => {}),
          );
          return promise;
        },
      } as AnyWorkKindDefinition,
    },
  };
}

/** An engine running `kinds` for real, with the drain latch the test drives. */
function concurrentEngine(opts: {
  /** Anything that carries a loaded kind — the gated one, or #424's hanging one. */
  kinds: readonly { kind: LoadedCustomKind }[];
  concurrency: number;
  workOrder?: readonly string[];
  github?: GitHubStubOverrides;
  credentialClient?: CredentialClient;
  slotClient?: SlotClient;
  /** The deployment report's rail (#532), when a test watches what it hears. */
  reportClient?: ReportClient;
  /** Root for the derived tenant paths — a tmpdir when a test lets one be written. */
  dataBase?: string;
  /** Wrap the git stub, to see what the engine asked of it (#423). */
  git?: (base: GitRunner) => GitRunner;
  /** Extra environment, over the token every engine here starts with. */
  env?: NodeJS.ProcessEnv;
  /** The `status.json` this engine boots on — what a previous child left (#670). */
  inherited?: StatusSnapshot;
  /** Manual runs the bootstrapper forwards (#937). */
  manualRuns?: ManualRunInbox;
  /** The spend hold the bootstrapper sends (#990). */
  spendHold?: SpendHoldState;
  /** The unit history writer, wired the way the entry point wires it (#928). */
  recordUnit?: RecordUnit;
}): {
  drain: ReturnType<typeof manualDrain>;
  lines: string[];
  status: () => StatusSnapshot | null;
  env: NodeJS.ProcessEnv;
  loop: () => Promise<void>;
} {
  const drain = manualDrain();
  const config = resolveConfig(
    {
      ...minimalUser(),
      workOrder: opts.workOrder ?? opts.kinds.map((gated) => gated.kind.name),
    },
    opts.dataBase !== undefined ? { dataBase: opts.dataBase } : {},
  );
  const env: NodeJS.ProcessEnv = { GH_TOKEN: "t0", ...opts.env };
  let snapshot: StatusSnapshot | null = opts.inherited ?? null;
  const lines: string[] = [];
  const snapshotWriter: SnapshotWriterDeps = {
    deployment: DEPLOYMENT,
    tenant: config.repoSlug,
    pipeline: "work",
    statusPath: "status.json",
    log: (line) => lines.push(line),
    read: () => snapshot,
    write: (_path, next) => {
      snapshot = next;
    },
    onSnapshot: (next) => opts.reportClient?.snapshot(next),
  };
  const engine = createEngine({
    config,
    deployment: DEPLOYMENT,
    registry: buildRegistry(
      config,
      opts.kinds.map((gated) => gated.kind),
    ),
    env,
    inContainer: true,
    github: stubGitHub({
      resolveLogin: () => PHOEBE_LOGIN,
      newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      ...opts.github,
    }),
    git: opts.git ? opts.git(stubGit({}).git) : stubGit({}).git,
    clock: { sleep: () => Promise.resolve(), now: () => new Date("2026-08-19T00:00:00Z") },
    drain,
    slotClient: opts.slotClient ?? null,
    credentialClient: opts.credentialClient ?? null,
    reportClient: opts.reportClient ?? null,
    manualRuns: opts.manualRuns ?? null,
    spendHold: opts.spendHold ?? null,
    emitUnitEvent: createEmitUnitEvent(snapshotWriter),
    forgetInherited: createForgetInherited(snapshotWriter, (abandoned) =>
      opts.recordUnit?.(abandonedRecord(abandoned)),
    ),
    ...(opts.recordUnit !== undefined ? { recordUnit: opts.recordUnit } : {}),
    run: {
      runOnce: false,
      dryRun: false,
      pollIntervalMs: 1_000,
      concurrency: opts.concurrency,
    },
  });
  return {
    drain,
    lines,
    env,
    status: () => snapshot,
    loop: async () => {
      const original = { log: console.log, warn: console.warn, error: console.error };
      const restore = (): void => {
        Object.assign(console, original);
      };
      const record = (...args: unknown[]): void => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      console.log = record;
      console.warn = record;
      console.error = record;
      // Also on the way out of a test that threw mid-loop, so one failure does
      // not silence the rest of the file.
      onTestFinished(restore);
      try {
        await engine.runLoop();
      } finally {
        restore();
      }
    },
  };
}

/** Give the loop room to run its passes up to its next await on the test. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

describe("the deployment report's rail", () => {
  test("every completed pass is reported, carrying this pipeline's cadence", async () => {
    // #532/#507: the supervisor cannot know a pipeline's poll interval — it is
    // declared on the pipeline and overlaid by env, both resolved in here — and
    // without the pass itself an engine whose loop has stopped looks idle forever.
    const gated = gatedKind({ refs: [1] });
    const passes: number[] = [];
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      reportClient: {
        pass: (pollIntervalMs) => passes.push(pollIntervalMs),
        snapshot: () => {},
        record: () => {},
      },
    });
    const loop = engine.loop();
    await settle();

    await gated.release("u:1");
    await settle();
    expect(passes.length).toBeGreaterThan(0);
    expect(new Set(passes)).toEqual(new Set([1_000]));

    engine.drain.request();
    await loop;
  });
});

describe("manual runs (#937)", () => {
  test("an arrival ends the idle wait, and the kind takes the run in its fetch", async () => {
    // The test drain never times out on its own, so a loop that only woke on
    // the poll interval would sit idle here for good.
    const gated = gatedKind({ refs: [] });
    const taken: unknown[] = [];
    const definition = gated.kind.definition;
    const manualKind: LoadedCustomKind = {
      ...gated.kind,
      definition: {
        ...definition,
        fetch: (ctx) => {
          const run = ctx.takeManualRun?.() ?? null;
          taken.push(run);
          if (run !== null) gated.offer(1);
          return definition.fetch(ctx);
        },
      },
    };
    const channel = new EventEmitter();
    const inbox = createManualRunInbox(
      { on: (event, listener) => channel.on(event, listener) },
      { schedules: (kind) => kind === "gated", log: () => {} },
    )!;
    const engine = concurrentEngine({
      kinds: [{ kind: manualKind }],
      concurrency: 1,
      manualRuns: inbox,
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual([]);
    expect(taken).toEqual([null]);

    const run = { kind: "gated", by: "shell", at: "2026-08-19T00:00:00.000Z", lookback: "3d" };
    channel.emit("message", { type: MANUAL_RUN, run });
    await settle();

    expect(taken).toEqual([null, run]);
    expect(gated.started).toEqual(["u:1"]);
    // Taken once: the inbox holds nothing for the next pass.
    expect(inbox.take("gated")).toBeNull();

    await gated.release("u:1");
    engine.drain.request();
    await loop;
  });
});

describe("the spend hold (#990)", () => {
  test("a held pipeline admits no unit, lets the running one finish, and resumes on release", async () => {
    const gated = gatedKind({ refs: [1] });
    const channel = new EventEmitter();
    const spendHold = createSpendHoldState(
      { on: (event, listener) => channel.on(event, listener) },
      { log: () => {} },
    )!;
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2, spendHold });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1"]);

    channel.emit("message", {
      type: SPEND_HOLD,
      hold: {
        scope: "tenant",
        measure: "usd",
        window: "24h",
        limit: 5,
        spent: 6,
        since: "2026-08-19T00:00:00.000Z",
        releaseAt: "2026-08-19T20:00:00.000Z",
      },
    });
    gated.offer(2);
    // The settle wakes the loop for a pass, which the hold turns away.
    await gated.release("u:1");
    await settle();
    expect(gated.started).toEqual(["u:1"]);
    const said = engine.lines.filter((line) => line.includes("Spend ceiling reached"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("`spend.ceiling.usd24h`");

    // The release ends the wait, so admission resumes without a poll interval.
    channel.emit("message", { type: SPEND_RELEASE });
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);

    await gated.release("u:2");
    engine.drain.request();
    await loop;
  });

  test("a hold arriving mid-unit never touches the unit already running", async () => {
    const gated = gatedKind({ refs: [1] });
    const channel = new EventEmitter();
    const spendHold = createSpendHoldState(
      { on: (event, listener) => channel.on(event, listener) },
      { log: () => {} },
    )!;
    const engine = concurrentEngine({ kinds: [gated], concurrency: 1, spendHold });
    const loop = engine.loop();
    await settle();
    channel.emit("message", {
      type: SPEND_HOLD,
      hold: {
        scope: "pipeline",
        measure: "tokens",
        window: "7d",
        limit: 10,
        spent: 10,
        since: "2026-08-19T00:00:00.000Z",
        releaseAt: "2026-08-25T00:00:00.000Z",
      },
    });
    await settle();
    expect(engine.status()?.currentUnits.map((unit) => unit.unit.id)).toEqual(["u:1"]);

    await gated.release("u:1");
    await settle();
    expect(engine.status()?.currentUnits).toEqual([]);
    engine.drain.request();
    await loop;
  });
});

// #670: a child killed mid-unit never settles it, and the snapshot only drops
// a unit on that unit's own settling event. So the file a new child boots on can
// claim work nobody is doing — and until this, kept claiming it for good.
describe("a snapshot inherited from a child that is gone", () => {
  const abandonedConflicts: StatusSnapshot = {
    tenant: "acme/widget",
    pipeline: "work",
    currentUnits: [
      {
        unit: { kind: "conflicts", id: "pr:565" },
        startedAt: "2026-07-01T18:01:06.007Z",
        runBudgetMs: 2_700_000,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      },
    ],
    waitingForSlot: false,
    lastError: "push rejected",
    lastTimeoutAt: null,
    updatedAt: "2026-08-18T03:12:17.540Z",
  };

  test("the abandoned unit is gone before the first pass, and the log names it", async () => {
    const gated = gatedKind({ refs: [] });
    const reported: StatusSnapshot[] = [];
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      inherited: abandonedConflicts,
      reportClient: {
        pass: () => {},
        snapshot: (snapshot) => reported.push(snapshot),
        record: () => {},
      },
    });
    const loop = engine.loop();
    await settle();

    // Nothing is in flight, and the snapshot — and so the report — now says so.
    expect(engine.status()?.currentUnits).toEqual([]);
    expect(reported.at(-1)?.currentUnits).toEqual([]);
    expect(engine.status()?.lastError).toBe("push rejected");
    expect(
      engine.lines.filter((line) => line.includes("dropped conflicts pr:565 from status.json")),
    ).toHaveLength(1);

    engine.drain.request();
    await loop;
  });

  // #928: killed mid-unit and restarted, the pipeline's history says so. The
  // first engine admits a unit and never settles it; the second boots on the
  // snapshot it left.
  test("a unit the killed child was running becomes one abandoned record", async () => {
    const gated = gatedKind({ refs: [1] });
    const first = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      env: { PHOEBE_MODEL: "claude-opus-5-5", PHOEBE_EFFORT: "high" },
    });
    const firstLoop = first.loop();
    await settle();
    const left = first.status();
    const running = left!.currentUnits[0]!;
    expect(left?.currentUnits).toHaveLength(1);
    expect(running).toMatchObject({
      unit: { id: "u:1" },
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    });

    const records: UnitRecordInput[] = [];
    const second = concurrentEngine({
      kinds: [gatedKind({ refs: [] })],
      concurrency: 1,
      inherited: left!,
      recordUnit: (record) => records.push(record),
    });
    const loop = second.loop();
    await settle();

    expect(records).toEqual([
      {
        unit: running.unit,
        outcome: "abandoned",
        quarantined: false,
        detail: null,
        startedAt: running.startedAt,
        settledAt: null,
        durationMs: null,
        runBudgetMs: running.runBudgetMs,
        provider: running.provider,
        model: running.model,
        effort: running.effort,
        branch: null,
        headSha: null,
        prNumber: null,
        agentRuns: [],
      },
    ]);

    second.drain.request();
    await loop;
    first.drain.request();
    await gated.release("u:1");
    await firstLoop;
  });

  test("a unit this child starts is still listed as in flight", async () => {
    const gated = gatedKind({ refs: [1] });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      inherited: abandonedConflicts,
    });
    const loop = engine.loop();
    await settle();

    // The reset ran once, at boot. It is not a filter on what the loop admits.
    expect(engine.status()?.currentUnits.map((current) => current.unit.id)).toEqual(["u:1"]);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
    expect(engine.status()?.currentUnits).toEqual([]);
  });

  test("a dry run leaves the snapshot alone", async () => {
    // `--dry-run` is how an agent previews selection from inside the container,
    // against the same state dir, while the real child has a unit running. That
    // unit is not abandoned, and a preview must not say it is.
    let calls = 0;
    await runCycle({
      config: { workOrder: ["issues"] },
      github: { listReadyIssues: () => [anIssue(7)] },
      inContainer: true,
      run: { dryRun: true },
      forgetInherited: () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
  });

  test("nor does --run-once, which may be a second process beside the daemon", async () => {
    // `docker compose run --rm phoebe --run-once` is a second container on the
    // same data volume, with a supervisor of its own. Clearing here would hide
    // the daemon's live unit from the report for the rest of that unit's run.
    let calls = 0;
    await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [],
        // The boot-time login cross-check (#346) runs on an executing cycle.
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
      forgetInherited: () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
  });
});

describe("rolling top-up inside one pipeline", () => {
  test("concurrency 2 has both units running before either finishes", async () => {
    const gated = gatedKind({ refs: [1, 2] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    // Both entered `run`, and the snapshot says so with a start time each.
    expect(gated.started).toEqual(["u:1", "u:2"]);
    const running = engine.status()?.currentUnits ?? [];
    expect(running.map((current) => current.unit.id)).toEqual(["u:1", "u:2"]);
    expect(running.every((current) => current.startedAt.length > 0)).toBe(true);
    expect(running.every((current) => current.runBudgetMs !== null)).toBe(true);

    engine.drain.request();
    await gated.release("u:1");
    await gated.release("u:2");
    await loop;
    expect(engine.status()?.currentUnits).toEqual([]);
  });

  test("concurrency 1 admits the second unit only once the first has settled", async () => {
    const gated = gatedKind({ refs: [1, 2] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 1 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    await gated.release("u:1");
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);

    engine.drain.request();
    await gated.release("u:2");
    await loop;
  });

  test("a settled failure is reconsidered immediately, with no poll sleep", async () => {
    const gated = gatedKind({ refs: [1, 2] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 1 });
    const loop = engine.loop();
    await settle();

    // No `tick()` between the two: the settle is what wakes the pass.
    await gated.release("u:1", new Error("push rejected"));
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);
    expect(engine.status()?.lastError).toBe("push rejected");

    engine.drain.request();
    await gated.release("u:2");
    await loop;
  });

  test("a settle that lands while a sibling admission is blocked still wakes the pass", async () => {
    // #456: `u:1` finishes while the pass is parked inside `acquire()` for
    // `u:2`, so no waker is registered to hear it. The latch has to carry it.
    const gated = gatedKind({ refs: [1, 2] });
    const grants: Array<() => void> = [];
    let acquires = 0;
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      slotClient: {
        acquire: () => {
          acquires += 1;
          // The second unit of the first pass waits on the test for its slot.
          if (acquires === 2) return new Promise<void>((resolve) => grants.push(resolve));
          return Promise.resolve();
        },
        release: () => {},
      },
    });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    expect(grants).toHaveLength(1);

    gated.offer(3);
    await gated.release("u:1");
    await settle();
    grants[0]?.();
    await settle();

    // No `tick()` anywhere: had the settle been dropped, the pass that admitted
    // `u:2` would be asleep for a poll interval and `u:3` would still be waiting.
    expect(gated.started).toEqual(["u:1", "u:2", "u:3"]);

    engine.drain.request();
    await gated.release("u:2");
    await gated.release("u:3");
    await loop;
  });

  test("a settle latched with nothing left in flight wakes the idle pass", async () => {
    // The `inFlight.size === 0` branch of the wait: the unit settles while the
    // pass is held at its top-of-poll credential lease, and by the time the pass
    // reaches the wait there is nothing running to register a waker against.
    const gated = gatedKind({ refs: [1] });
    const held: Array<() => void> = [];
    let holdLeases = false;
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      credentialClient: {
        requestLease: () =>
          holdLeases
            ? new Promise<string>((resolve) => held.push(() => resolve("t")))
            : Promise.resolve("t"),
      },
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1"]);

    // Park the next pass at its first lease, then let the only running unit go.
    holdLeases = true;
    engine.drain.tick();
    await settle();
    expect(held).toHaveLength(1);
    await gated.release("u:1");
    await settle();

    // That pass finds no work and waits with nothing in flight. The latch is
    // what gets it round again — the second held lease is the proof it did.
    held[0]?.();
    await settle();
    expect(held).toHaveLength(2);

    gated.offer(2);
    holdLeases = false;
    held[1]?.();
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);

    engine.drain.request();
    await gated.release("u:2");
    await loop;
  });

  test("a kind ignoring ctx.inFlight runs one unit at a time, and the drop is logged", async () => {
    const gated = gatedKind({ refs: [1, 2], ignoresInFlight: true });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    expect(
      engine.lines.some(
        (line) => line.includes("gated offered u:1") && line.includes("already running"),
      ),
    ).toBe(true);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });

  test("two units on the same GitHub object are never in flight together", async () => {
    const gated = gatedKind({
      refs: [1, 2],
      // Distinct refs, one shared PR — exactly what admission must refuse.
      target: () => ({ objectType: "pr", id: 7 }),
    });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    expect(
      engine.lines.some(
        (line) => line.includes("Not admitting gated u:2") && line.includes("PR #7"),
      ),
    ).toBe(true);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });

  test("a unit with no GitHub target is admitted, and the absent exclusion is logged", async () => {
    const gated = gatedKind({ refs: [1] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    expect(engine.lines.some((line) => line.includes("gated u:1 declares no GitHub target"))).toBe(
      true,
    );

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });

  test("draining with two units in flight waits for both, then exits", async () => {
    const gated = gatedKind({ refs: [1, 2] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);

    engine.drain.request();
    let exited = false;
    void loop.then(() => {
      exited = true;
    });
    await settle();
    // Neither unit has finished, so neither has the loop.
    expect(exited).toBe(false);

    await gated.release("u:1");
    await settle();
    expect(exited).toBe(false);

    await gated.release("u:2");
    await loop;
    expect(exited).toBe(true);
    expect(engine.lines.some((line) => line.includes("awaiting 2 in flight"))).toBe(true);
  });

  test("priority still means priority: the first kind fills both slots", async () => {
    const first = gatedKind({ refs: [1, 2], name: "first" });
    const second = gatedKind({ refs: [3], name: "second" });
    const engine = concurrentEngine({ kinds: [first, second], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(first.started).toEqual(["u:1", "u:2"]);
    expect(second.started).toEqual([]);

    engine.drain.request();
    await first.release("u:1");
    await first.release("u:2");
    await loop;
  });

  test("the stranded-unit sweep leaves an issue this pipeline is running alone", async () => {
    const gated = gatedKind({
      refs: [88],
      target: (id) => ({ objectType: "issue", id }),
    });
    const rearmed: number[] = [];
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      // `issues` is in the order so the pipeline owns issue-shaped objects and the
      // stranded sweep actually runs; it offers nothing itself.
      workOrder: ["gated", "issues"],
      github: {
        listReadyIssues: () => [],
        // Claimed only once its unit is running: the first pass sweeps before
        // it admits anything, and an issue nobody holds is fair game.
        listLabeledIssues: () =>
          gated.started.length > 0
            ? [anIssue(88, { labels: ["processing", "ready-for-agent"] })]
            : [],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        removeIssueLabel: (issueNumber) => rearmed.push(issueNumber),
      },
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:88"]);

    // A second pass, with the unit still between its claim and its first push.
    engine.drain.tick();
    await settle();
    expect(rearmed).toEqual([]);

    engine.drain.request();
    await gated.release("u:88");
    await loop;
  });

  test("a blocked credential refresh admits nothing while the running unit finishes", async () => {
    const gated = gatedKind({ refs: [1] });
    let leases = 0;
    const slots = { acquired: 0, released: 0 };
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      slotClient: {
        acquire: () => {
          slots.acquired += 1;
          return Promise.resolve();
        },
        release: () => {
          slots.released += 1;
        },
      },
      credentialClient: {
        requestLease: () => {
          leases += 1;
          // 1 and 2 are the first pass's top-of-poll and its admission; 3 is
          // the second pass's top-of-poll; 4 is the admission that fails.
          if (leases >= 4) return Promise.reject(new CredentialRefreshBlockedError());
          return Promise.resolve(`t${leases}`);
        },
      },
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1"]);

    // A second unit appears, and the lease that would admit it fails.
    gated.offer(2);
    engine.drain.tick();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    // The cell was not cleared, so the running unit still has a token — and no
    // slot was taken for the unit that was never admitted, so none was given
    // back either.
    expect(engine.env["GH_TOKEN"]).toBe("t3");
    expect(slots).toEqual({ acquired: 1, released: 0 });

    engine.drain.request();
    await gated.release("u:1");
    await loop;
    expect(slots).toEqual({ acquired: 1, released: 1 });
  });
});

// ---------------------------------------------------------------------------
// Per-unit isolation under concurrency (#423)
// ---------------------------------------------------------------------------
//
// #422 put several units in flight inside one pipeline and left them sharing
// everything below the pipeline: one lease owner, one directory per kind, one
// inherited stdout. These are the tests that they no longer do.

describe("per-unit isolation under concurrency", () => {
  test("two units of one pipeline never both hold a worktree; the second is skipped", async () => {
    // Both declare `worktree`, so both want the one engine-named workspace
    // tree — the collision the pipeline's `concurrency` used to make possible.
    const gated = gatedKind({
      refs: [1, 2],
      workspace: "worktree",
      onRun: (_ref, ctx) => void ctx.workspace.dir,
    });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1", "u:2"]);
    // The second says whose tree it is, so an operator reading the log knows
    // what it is waiting for rather than just that something went wrong.
    expect(
      engine.lines.some(
        (line) => line.includes("Skipped gated u:2") && line.includes("work#gated:u%3A1"),
      ),
    ).toBe(true);
    // Skipped, not failed: the unit comes back next cycle.
    expect(engine.lines.some((line) => line.includes("Failed executing"))).toBe(false);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });

  test("the surviving unit keeps its tree: nobody removed it out from under it", async () => {
    const worktreeCalls: string[][] = [];
    const gated = gatedKind({
      refs: [1, 2],
      workspace: "worktree",
      onRun: (_ref, ctx) => void ctx.workspace.dir,
    });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      git: (base) => (args, opts) => {
        if (args[0] === "worktree") worktreeCalls.push([...args]);
        return base(args, opts);
      },
    });
    const loop = engine.loop();
    await settle();

    // u:1's own preparation clears whatever a killed predecessor left, then
    // takes the lease. What must not happen is anything after that, which is
    // where the old teardown's recursive delete would have taken the tree apart.
    const afterLease = worktreeCalls.slice(
      worktreeCalls.findIndex((args) => args[1] === "lock") + 1,
    );
    expect(afterLease.filter((args) => args[1] === "remove" || args[1] === "unlock")).toEqual([]);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
    // And the release happened once u:1 was done with it.
    expect(worktreeCalls.filter((args) => args[1] === "remove").length).toBeGreaterThan(1);
  });

  test("two units of one kind write into scratch directories of their own", async () => {
    const dataBase = tenantRoot();
    const dirs = new Map<string, string>();
    const gated = gatedKind({
      refs: [1, 2],
      onRun: (ref, ctx) => {
        dirs.set(ref, ctx.workspace.dir);
        writeFileSync(join(ctx.workspace.dir, "draft.md"), ref);
      },
    });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2, dataBase });
    const loop = engine.loop();
    await settle();

    expect(dirs.get("u:1")).toBe(join(dataBase, "acme/widget/scratch/gated/u%3A1"));
    expect(dirs.get("u:2")).toBe(join(dataBase, "acme/widget/scratch/gated/u%3A2"));
    // The claim in full: the second unit's preparation did not clear the first
    // unit's work, which one kind-keyed directory would have.
    expect(readdirSync(dirs.get("u:1") ?? "")).toEqual(["draft.md"]);
    expect(readdirSync(dirs.get("u:2") ?? "")).toEqual(["draft.md"]);

    engine.drain.request();
    await gated.release("u:1");
    await gated.release("u:2");
    await loop;
    expect(existsSync(dirs.get("u:1") ?? "")).toBe(false);
    expect(existsSync(dirs.get("u:2") ?? "")).toBe(false);
  });

  test("two units of one kind get read-only trees of their own", async () => {
    const dirs: string[] = [];
    const gated = gatedKind({
      refs: [1, 2],
      workspace: "readonly",
      onRun: (_ref, ctx) => dirs.push(ctx.workspace.dir),
    });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(dirs).toEqual([
      "/data/repos/acme/widget/worktrees/readonly/gated/u%3A1",
      "/data/repos/acme/widget/worktrees/readonly/gated/u%3A2",
    ]);

    engine.drain.request();
    await gated.release("u:1");
    await gated.release("u:2");
    await loop;
  });

  // The output half of the same problem: with two units running, a line that
  // says nothing about which unit produced it is a line an operator cannot use.
  test("every git line carries the unit that caused it, and none goes unstamped", async () => {
    const printed: string[] = [];
    const gated = gatedKind({
      refs: [1, 2],
      workspace: "worktree",
      onRun: (_ref, ctx) => void ctx.workspace.dir,
    });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      // Every unit fetches the clone before it prepares its tree, so both units
      // reach an inheriting git call even though only one gets the tree.
      git: (base) => (args, opts) => {
        if (args[0] === "fetch") opts?.echo?.("remote: Counting objects: 12, done.");
        return base(args, opts);
      },
    });
    const loop = engine.loop();
    await settle();

    const gitLines = engine.lines.filter((line) => line.includes("Counting objects"));
    expect(gitLines).toContain(
      "[fleet:acme/widget:work][gated u:1] remote: Counting objects: 12, done.",
    );
    expect(gitLines).toContain(
      "[fleet:acme/widget:work][gated u:2] remote: Counting objects: 12, done.",
    );
    expect(gitLines.every((line) => line.startsWith("[fleet:acme/widget:work][gated u:"))).toBe(
      true,
    );

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });
});

// ---------------------------------------------------------------------------
// Units the engine cannot see: the in-memory quarantine (#424)
// ---------------------------------------------------------------------------

/**
 * A kind whose one unit always hangs, so every pass that admits it ends in a
 * whole-unit timeout. It is the shape #424 exists for: no `github` target, so
 * the label path has nowhere to write and the count lives in the engine's
 * memory instead.
 *
 * `state` is what a test moves — the unit's `revision`, for the mid-count
 * hand-over the `github` target it gains, and `offers`, how many further passes
 * may admit it. Left null, every pass admits it, which is what a test driving
 * the ref all the way to the threshold wants; set, the timeout count is exact,
 * so a test can flip the rest of `state` at a count it chose rather than racing
 * the 1ms run budget. `honoursQuarantine` picks between the two kinds the engine
 * has to survive: one that filters `ctx.quarantined` in `select`, and the
 * careless one that does not.
 */
function hangingKind(opts: { name?: string; ref?: string; honoursQuarantine?: boolean } = {}): {
  kind: LoadedCustomKind;
  /** Refs handed to `run`, in admission order — one entry per timed-out pass. */
  started: string[];
  /** What `ctx.quarantined` held at each `select`, oldest first. */
  seen: string[][];
  state: {
    revision: string | undefined;
    target: WorkUnitGitHubTarget | undefined;
    /** Passes still allowed to admit the unit; null is "as many as it takes". */
    offers: number | null;
  };
} {
  const name = opts.name ?? "opaque";
  const ref = opts.ref ?? "thread:1";
  const started: string[] = [];
  const seen: string[][] = [];
  const state: {
    revision: string | undefined;
    target: WorkUnitGitHubTarget | undefined;
    offers: number | null;
  } = {
    revision: undefined,
    target: undefined,
    offers: null,
  };
  return {
    started,
    seen,
    state,
    kind: {
      name,
      options: undefined,
      definition: {
        name,
        oneShotEligible: true,
        promptFile: `prompts/${name}.md`,
        workspace: "scratch",
        report: {
          noun: `${name} thread(s)`,
          describe: (unit: { ref: string }) => `${name} ${unit.ref}`,
        },
        fetch: () => Promise.resolve({}),
        select: (_gathered: unknown, ctx) => {
          seen.push([...ctx.quarantined]);
          const held = opts.honoursQuarantine === true && ctx.quarantined.has(ref);
          const spent = state.offers !== null && state.offers <= 0;
          const offer = !held && !spent && !ctx.inFlight.has(ref);
          if (offer && state.offers !== null) state.offers -= 1;
          return {
            unit: offer
              ? {
                  ref,
                  ...(state.target ? { github: state.target } : {}),
                  ...(state.revision !== undefined ? { revision: state.revision } : {}),
                }
              : null,
            skipped: held ? [{ reason: "quarantined", count: 1 }] : [],
            total: 1,
          };
        },
        // Never settles: the unit's wall-clock budget is what ends the run.
        run: (unit: { ref: string }) => {
          started.push(unit.ref);
          return new Promise<void>(() => {});
        },
      } as AnyWorkKindDefinition,
    },
  };
}

/**
 * Wait, in real time, until `check` holds. The timeout path races a real timer,
 * so these tests cannot drive it by flushing microtasks the way the rolling
 * top-up ones do.
 */
async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A one-millisecond run budget, and the threshold this suite counts against. */
function quarantineEnv(k: number): NodeJS.ProcessEnv {
  return { PHOEBE_RUN_TIMEOUT_MS: "1", PHOEBE_MAX_UNPRODUCTIVE_RUNS: String(k) };
}

describe("the in-memory quarantine for units with no GitHub target", () => {
  test("K timeouts put the ref in ctx.quarantined, and the next pick is dropped", async () => {
    const hanging = hangingKind();
    const engine = concurrentEngine({ kinds: [hanging], concurrency: 1, env: quarantineEnv(2) });
    const loop = engine.loop();

    await waitUntil(
      () => engine.lines.some((line) => line.includes("quarantined in memory — dropped")),
      "the quarantined pick to be dropped",
    );

    // Two timeouts, and the third pass never reached `run`.
    expect(hanging.started).toEqual(["thread:1", "thread:1"]);
    // The kind was told, on the very pass where it offered the unit anyway.
    expect(hanging.seen.at(-1)).toEqual(["thread:1"]);
    // And the operator is told twice: at the drop, and in the idle report.
    expect(
      engine.lines.some((line) =>
        line.includes("1 opaque thread(s) skipped (quarantined in memory)."),
      ),
    ).toBe(true);

    engine.drain.request();
    await loop;
  });

  test("a kind honouring ctx.quarantined stops offering the unit itself", async () => {
    const hanging = hangingKind({ honoursQuarantine: true });
    const engine = concurrentEngine({ kinds: [hanging], concurrency: 1, env: quarantineEnv(2) });
    const loop = engine.loop();

    await waitUntil(
      () => engine.lines.some((line) => line.includes("1 opaque thread(s) skipped (quarantined).")),
      "the kind's own skip reason",
    );

    expect(hanging.started).toEqual(["thread:1", "thread:1"]);
    // Nothing was dropped at admission: the kind never offered the unit again.
    expect(engine.lines.some((line) => line.includes("quarantined in memory — dropped"))).toBe(
      false,
    );

    engine.drain.request();
    await loop;
  });

  test("the same ref with a different revision is admitted, and its count restarts", async () => {
    const hanging = hangingKind();
    hanging.state.revision = "ts:1";
    const engine = concurrentEngine({ kinds: [hanging], concurrency: 1, env: quarantineEnv(2) });
    const loop = engine.loop();

    const drops = (): number =>
      engine.lines.filter((line) => line.includes("quarantined in memory — dropped")).length;
    await waitUntil(() => drops() === 1, "the quarantined pick to be dropped");
    expect(hanging.started).toHaveLength(2);

    // The thread has a new message: the content advanced, so the count is void.
    hanging.state.revision = "ts:2";
    engine.drain.tick();
    await waitUntil(() => drops() === 2, "the re-admitted unit to reach K again");

    // Two more timeouts before the second quarantine, and the first of them
    // counted as a first: the count started over rather than carrying.
    expect(hanging.started).toHaveLength(4);
    expect(engine.lines.filter((line) => line.includes("timed out 1×"))).toHaveLength(2);

    engine.drain.request();
    await loop;
  });

  test("a ref that gains a GitHub target hands over to the label path at one", async () => {
    const hanging = hangingKind();
    // Two timeouts and no more, so the hand-over below happens at a count this
    // test picked rather than at whatever the 1ms budget got through first.
    hanging.state.offers = 2;
    const posted: { id: number; body: string }[] = [];
    const engine = concurrentEngine({
      kinds: [hanging],
      concurrency: 1,
      env: quarantineEnv(5),
      github: {
        prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
        postUnitComment: (target, body) => posted.push({ id: target.id, body }),
      },
    });
    const loop = engine.loop();

    await waitUntil(() => hanging.started.length === 2, "the timeouts with no target");

    // The unit's PR now exists, so the label path owns the write half from here.
    hanging.state.target = { objectType: "pr", id: 7 };
    hanging.state.offers = 1;
    engine.drain.tick();
    await waitUntil(() => posted.length > 0, "the first timeout marker");

    expect(posted[0]).toEqual({ id: 7, body: buildUnitTimeoutMarker(1) });
    // The in-memory entry went with it: nothing carried over, and the ref never
    // reached the threshold, so `ctx.quarantined` stayed empty throughout.
    expect(hanging.seen.every((refs) => refs.length === 0)).toBe(true);

    engine.drain.request();
    await loop;
  });
});

// The livelock the accrual decision (#452) left standing, walked end to end
// (#488): a member claimed and then dropped by a feature scaffold that throws
// never opens a PR, so every cycle re-arms it and hands it straight back out.
// The stranded sweep already counts those runs — this is the test that the
// count actually reaches K and stops the churn, over the real `issues` kind
// rather than a stand-in. It needs the persistent loop: `--run-once` rethrows a
// failed unit, so it cannot host a route that fails four times.
describe("a claim whose run throws before any PR accrues to quarantine", () => {
  const FEATURE = 341;
  const MEMBER = 381;
  /** Runs the member gets before the count reaches `maxUnproductiveRuns`. */
  const RUNS = 3;
  const BASELINE = "body:aabbcc";

  /** One issue as the membership walk reads it. */
  function graphNode(issueNumber: number, overrides: Partial<IssueGraphNode> = {}): IssueGraphNode {
    return {
      number: issueNumber,
      title: `Ticket ${issueNumber}`,
      labels: [],
      body: "",
      closed: false,
      parentNumber: null,
      ...overrides,
    };
  }

  test("the K-th run writes the quarantine label and the escalation comment", async () => {
    const writes: string[] = [];
    const records: UnitRecordInput[] = [];
    // The world, advanced by the writes the engine makes. The claim is on from
    // a run's label add until the re-arm takes it off, and each timeout marker
    // posted is the one the next count reads back. Each claim is settled as its
    // run settles (#985), so the sweep that opens the next pass finds nothing.
    let claimed = false;
    let markers = 0;
    let quarantined = false;
    const engine = concurrentEngine({
      kinds: [],
      concurrency: 1,
      workOrder: ["issues"],
      recordUnit: (record) => records.push(record),
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        addIssueLabel: (issueNumber, label) => {
          writes.push(`add-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = true;
        },
        removeIssueLabel: (issueNumber, label) => {
          writes.push(`remove-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = false;
        },
        createLabel: (name) => {
          writes.push(`create-label ${name}`);
        },
        listLabeledIssues: () =>
          claimed ? [anIssue(MEMBER, { labels: ["ready-for-agent", "processing"] })] : [],
        issueState: () => ({ state: "open", stateReason: null, closedAt: null }),
        issueLabels: () => (claimed ? ["ready-for-agent", "processing"] : ["ready-for-agent"]),
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({
          comments:
            markers > 0
              ? [
                  {
                    body: buildUnitTimeoutMarker(markers),
                    createdAt: "2026-01-01T00:00:00Z",
                    authorLogin: PHOEBE_LOGIN,
                  },
                ]
              : [],
          extraActivityAt: null,
          baseline: BASELINE,
        }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
          if (label === PHOEBE_QUARANTINE_LABEL) quarantined = true;
        },
        postUnitComment: (target, body) => {
          writes.push(`comment issue #${target.id} ${body}`);
          if (body === buildUnitTimeoutMarker(markers + 1)) markers += 1;
        },
        listReadyIssues: () => [
          anIssue(MEMBER, {
            labels: quarantined
              ? ["ready-for-agent", PHOEBE_QUARANTINE_LABEL]
              : ["ready-for-agent"],
          }),
        ],
        issueGraphNode: (issueNumber) =>
          issueNumber === MEMBER
            ? graphNode(MEMBER, { parentNumber: FEATURE })
            : graphNode(issueNumber, { labels: ["phoebe:feature"] }),
        // The feature is live with no integration PR yet — which is precisely what
        // the run below fails to change.
        featureIntegrationPr: () => null,
        createFeatureBranch: () => {
          throw new Error("feature scaffolding exploded");
        },
      },
    });
    const loop = engine.loop();

    await waitUntil(() => records.length === RUNS, "the member's third run to be recorded");

    // The whole route, in order: three claims that die in the scaffolding, a
    // re-arm and a marker after each, and the quarantine on the K-th of them —
    // not before.
    const claim = `add-label issue #${MEMBER} processing`;
    const rearm = `remove-label issue #${MEMBER} processing`;
    expect(writes).toEqual([
      claim,
      rearm,
      `comment issue #${MEMBER} ${buildUnitTimeoutMarker(1)}`,
      claim,
      rearm,
      `comment issue #${MEMBER} ${buildUnitTimeoutMarker(2)}`,
      claim,
      rearm,
      `comment issue #${MEMBER} ${buildUnitTimeoutMarker(3)}`,
      `add-label issue #${MEMBER} ${PHOEBE_QUARANTINE_LABEL}`,
      `comment issue #${MEMBER} ` +
        buildQuarantineComment({
          kind: "issues",
          id: MEMBER,
          k: RUNS,
          baseline: BASELINE,
          cause: "unproductive",
        }),
    ]);
    // Three runs, each one dying in the scaffolding before it could open a PR —
    // which is the whole reason the count had anything to accrue.
    expect(
      engine.lines.filter((line) => line.includes(`Failed executing issue #${MEMBER}`)),
    ).toHaveLength(RUNS);
    // And the history says which run did it (#985).
    expect(records.map((record) => [record.outcome, record.quarantined])).toEqual([
      ["failed", false],
      ["failed", false],
      ["failed", true],
    ]);

    engine.drain.request();
    await loop;
  });
});

// #985: a run that returns without throwing but leaves its issue claimed with no
// PR used to read `completed`, and the sweep's count and quarantine landed on no
// record at all. The claim is now settled as the unit settles, and the record
// carries what the count made of it. A custom issue-keyed kind stands in for
// `issues`, whose no-commit route needs a real worktree.
describe("an issue-keyed run that ends with its claim on and no PR", () => {
  const TICKET = 12;
  const BASELINE = "body:aabbcc";

  function claimingEngine(opts: { state: "open" | "closed"; priorMarkers: number }) {
    const writes: string[] = [];
    const records: UnitRecordInput[] = [];
    let offered = true;
    let claimed = false;
    const kind: LoadedCustomKind = {
      name: "tickets",
      options: undefined,
      definition: {
        name: "tickets",
        oneShotEligible: true,
        promptFile: "prompts/tickets.md",
        workspace: "scratch",
        unitKey: "issue",
        unitLabel: "tickets",
        report: { noun: "ticket(s)", describe: (unit: { ref: string }) => unit.ref },
        fetch: () => Promise.resolve({}),
        select: () => ({
          unit: offered
            ? { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } }
            : null,
          skipped: [],
          total: offered ? 1 : 0,
        }),
        // Claims the ticket, then returns having opened nothing.
        run: (_unit: unknown, ctx: WorkKindRunCtx) => {
          offered = false;
          ctx.github.addIssueLabel(TICKET, "processing");
          return Promise.resolve();
        },
      } as AnyWorkKindDefinition,
    };
    const engine = concurrentEngine({
      kinds: [{ kind }],
      concurrency: 1,
      recordUnit: (record) => records.push(record),
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        addIssueLabel: (issueNumber, label) => {
          writes.push(`add-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = true;
        },
        removeIssueLabel: (issueNumber, label) => {
          writes.push(`remove-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = false;
        },
        listLabeledIssues: () =>
          claimed && opts.state === "open"
            ? [anIssue(TICKET, { labels: ["tickets", "processing"] })]
            : [],
        issueState: () => ({ state: opts.state, stateReason: null, closedAt: null }),
        issueLabels: () => (claimed ? ["tickets", "processing"] : ["tickets"]),
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({
          comments:
            opts.priorMarkers > 0
              ? [
                  {
                    body: buildUnitTimeoutMarker(opts.priorMarkers),
                    createdAt: "2026-01-01T00:00:00Z",
                    authorLogin: PHOEBE_LOGIN,
                  },
                ]
              : [],
          extraActivityAt: null,
          baseline: BASELINE,
        }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment issue #${target.id} ${body}`);
        },
      },
    });
    return { engine, writes, records };
  }

  test("is recorded unproductive, and re-armed and counted as it settles", async () => {
    const { engine, writes, records } = claimingEngine({ state: "open", priorMarkers: 0 });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the run to be recorded");

    expect(records[0]).toMatchObject({
      unit: { kind: "tickets", id: `issue:${TICKET}` },
      outcome: "unproductive",
      quarantined: false,
      detail: "ended with no PR",
    });
    expect(writes).toEqual([
      `add-label issue #${TICKET} processing`,
      `remove-label issue #${TICKET} processing`,
      `comment issue #${TICKET} ${buildUnitTimeoutMarker(1)}`,
    ]);

    engine.drain.request();
    await loop;
  });

  test("the run that reaches K is the record that says quarantined", async () => {
    const { engine, writes, records } = claimingEngine({ state: "open", priorMarkers: 2 });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the run to be recorded");

    expect(records[0]).toMatchObject({ outcome: "unproductive", quarantined: true });
    expect(writes).toEqual([
      `add-label issue #${TICKET} processing`,
      `remove-label issue #${TICKET} processing`,
      `comment issue #${TICKET} ${buildUnitTimeoutMarker(3)}`,
      `add-label issue #${TICKET} ${PHOEBE_QUARANTINE_LABEL}`,
      `comment issue #${TICKET} ` +
        buildQuarantineComment({
          kind: "tickets",
          id: TICKET,
          k: 3,
          baseline: BASELINE,
          cause: "unproductive",
        }),
    ]);

    engine.drain.request();
    await loop;
  });

  test("a ticket the run closed is completed, and its claim is left alone", async () => {
    const { engine, writes, records } = claimingEngine({ state: "closed", priorMarkers: 0 });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the run to be recorded");

    expect(records[0]).toMatchObject({ outcome: "completed", quarantined: false });
    expect(writes).toEqual([`add-label issue #${TICKET} processing`]);

    engine.drain.request();
    await loop;
  });
});

describe("the idle report prints only on change", () => {
  test("the first idle pass after activity prints; an unchanged one stays silent", async () => {
    const gated = gatedKind({ refs: [1] });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 1 });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1"]);

    const idleLines = (): string[] =>
      engine.lines.filter((line) => line.includes("No work this cycle — idle."));

    // The unit finishes, and the pass that finds nothing left says so.
    await gated.release("u:1");
    await settle();
    expect(idleLines()).toHaveLength(1);

    // Two more quiet passes say nothing: the state has not changed.
    engine.drain.tick();
    await settle();
    engine.drain.tick();
    await settle();
    expect(idleLines()).toHaveLength(1);

    // Work, then quiet again — and the same report is due once more.
    gated.offer(2);
    engine.drain.tick();
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);
    await gated.release("u:2");
    await settle();
    expect(idleLines()).toHaveLength(2);

    engine.drain.request();
    await loop;
  });

  test("a changed skip set prints again", async () => {
    const reason = { text: "waiting on the reporter" };
    const kind: LoadedCustomKind = {
      name: "digest",
      options: undefined,
      definition: {
        name: "digest",
        oneShotEligible: true,
        promptFile: "prompts/digest.md",
        workspace: "scratch",
        report: { noun: "digest(s)", describe: () => "digest" },
        fetch: () => Promise.resolve({}),
        select: () => ({ unit: null, skipped: [{ reason: reason.text, count: 1 }], total: 0 }),
        run: () => Promise.resolve(),
      } as AnyWorkKindDefinition,
    };
    const engine = concurrentEngine({ kinds: [{ kind }], concurrency: 1 });
    const loop = engine.loop();
    await settle();

    const skips = (): string[] => engine.lines.filter((line) => line.includes("digest(s) skipped"));
    expect(skips()).toHaveLength(1);

    engine.drain.tick();
    await settle();
    expect(skips()).toHaveLength(1);

    // The kind's own words changed, so the report is worth printing again.
    reason.text = "the reporter answered";
    engine.drain.tick();
    await settle();
    expect(skips()).toHaveLength(2);
    expect(skips().at(-1)).toContain("1 digest(s) skipped (the reporter answered).");

    engine.drain.request();
    await loop;
  });
});
