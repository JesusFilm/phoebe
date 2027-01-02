import type { ContainerOutage } from "./contracts/container-outage.ts";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  asBranchRef,
  asPrNumber,
  asSha,
  type BranchRef,
  type PrNumber,
  type Sha,
} from "./branded.ts";
import { resolveConfig, type NoticeEvent, type PhoebeUserConfig } from "./config-schema.ts";
import type { NoticeTransport } from "./notice.ts";
import type { GitRunner } from "./git-model.ts";
import { createOriginHub, type OriginHub } from "./origin-hub.ts";
import { claudeSessionProject } from "./providers/session-store.ts";
import { featureBranch, type IssueGraphNode } from "./feature-branch.ts";
import { CLOSES_SECTION_START } from "./feature-closes.ts";
import type { GitHubClient, PauseThread, QuarantinedUnit } from "./github-client.ts";
import type { PauseThreadComment } from "./paused-github.ts";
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
  buildUnitTimeoutComment,
  buildUnitTimeoutMarker,
  parseUnitTimeoutMarker,
  buildUnstickComment,
  PHOEBE_QUARANTINE_LABEL,
} from "./quarantine.ts";
import { BLOCKED_MARKER, buildBlockedComment } from "./blocked.ts";
import type { UnitToolGitHub } from "./mcp/unit-github.ts";
import type { UnitToolDefinition, UnitToolPause } from "./mcp/unit-tool.ts";
import type { ExecutionBackend, UnitCommand, UnitProcess } from "./execution-backend.ts";
import { createLocalBackend } from "./local-backend.ts";
import { createEngine, type EngineOptions, type EngineRunOptions } from "./main.ts";
import type { DrainSignal } from "./drain.ts";
import { GitHubRateLimitError } from "./gh-error.ts";
import { CredentialRefreshBlockedError, type CredentialClient } from "./credential-client.ts";
import type { SlotClient } from "./slot-client.ts";
import type { ProxyClient, ProxyMintRequest } from "./credential-proxy-client.ts";
import type { ReportClient } from "./report-client.ts";
import { createManualRunInbox, MANUAL_RUN, type ManualRunInbox } from "./manual-run.ts";
import { createWakeListener, WAKE, type WakeListener } from "./wake.ts";
import type { PausedVerbAsk, PausedVerbResult, PausedVerbServer } from "./paused-verbs.ts";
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
  WorkKindAnswer,
  WorkKindCtx,
  WorkKindRunCtx,
  WorkKindRunResult,
  WorkspaceMode,
  WorkUnitGitHubTarget,
} from "./work-kinds/definition.ts";
import { buildRegistry, type LoadedCustomKind } from "./work-kinds/registry.ts";
import type { AcpScript } from "./providers/scripted-acp-agent.ts";
import type { AgentChild, SpawnAgent } from "./providers/types.ts";
import {
  abandonedRecord,
  promptShaOf,
  type RecordUnit,
  type UnitRecordInput,
} from "./unit-record.ts";
import { RunTimeoutError, type DeadlineTimers } from "./run-timeout.ts";
import { derivePaths } from "./paths.ts";
import type { PrDescription } from "./mcp/shared-tools.ts";
import {
  PAUSE_OVERTIME_MS,
  pausedStatePath,
  readPausedState,
  recordPausedAnswer,
  writePausedState,
  type PausedUnitState,
} from "./paused-unit.ts";
import { noUsage } from "./providers/usage.ts";
import { SESSION_USAGE_MAX_MS } from "./providers/agent-process.ts";

const PHOEBE_LOGIN = "phoebe-bot";

const unproductiveComment = (count: number, k = 3) =>
  buildUnitTimeoutComment({ count, k, cause: "unproductive" });

const timeoutComment = (count: number, k = 3) =>
  buildUnitTimeoutComment({ count, k, cause: "timeout" });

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

type SentNotice = {
  url: string;
  headers: Headers;
  body: Record<string, unknown> & { event: string; deliveryId: string };
};

type NoticeReceiver = {
  sent: SentNotice[];
  events: () => string[];
  config: Partial<PhoebeUserConfig>;
  env: NodeJS.ProcessEnv;
  transport: NoticeTransport;
};

const NOTICE_URL = "https://hooks.example.test/in/url-path-token";

function unreadableUnits(): UnitToolGitHub {
  const refuse = (): never => {
    throw new Error("this test reads no unit from GitHub");
  };
  return {
    issue: refuse,
    pull: refuse,
    comments: refuse,
    checkRuns: refuse,
    checkRunLog: refuse,
    postComment: refuse,
    editIssueBody: refuse,
    closeIssue: refuse,
    createIssue: refuse,
    addLabels: refuse,
    retitlePull: refuse,
    reviewThreads: refuse,
    replyToReviewThread: refuse,
    resolveReviewThread: refuse,
    checkJob: refuse,
    rerunFailedJobs: refuse,
  };
}

function rejectedOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error));
  });
}

function noticeReceiver(
  opts: {
    events?: readonly NoticeEvent[];
    declared?: boolean;
    timeoutMs?: number;
    answer?: () => Promise<Response>;
  } = {},
): NoticeReceiver {
  const sent: SentNotice[] = [];
  const answer = opts.answer ?? (async () => new Response(null, { status: 202 }));
  return {
    sent,
    events: () => sent.map((notice) => notice.body.event),
    config:
      opts.declared === false
        ? {}
        : { notice: opts.events !== undefined ? { events: opts.events } : {} },
    env: { PHOEBE_NOTICE_URL: NOTICE_URL },
    transport: {
      retryDelaysMs: [1, 1],
      closeGraceMs: 50,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      fetchFn: async (url, init) => {
        sent.push({
          url: String(url),
          headers: new Headers(init!.headers),
          body: JSON.parse(String(init!.body)) as SentNotice["body"],
        });
        return Promise.race([answer(), rejectedOnAbort(init!.signal!)]);
      },
    },
  };
}

const DEPLOYMENT = "fleet";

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

function commentRefused(): Error {
  const stderr =
    "GraphQL: Commenting is disabled on issues with more than 2500 comments (addComment)";
  return Object.assign(new Error(`Command failed: gh issue comment 7\n${stderr}`), { stderr });
}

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

type PrFixture = {
  number: number;
  issueNumber: number;
  headRefName?: BranchRef;
  baseRefName?: BranchRef;
  authorLogin?: string | null;
  mergeable?: string;
  mergeStateStatus?: string;
  headSha?: Sha;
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

const RED_CI: WorkflowRunItem[] = [
  { workflowName: "CI", status: "completed", conclusion: "failure" },
];

function humanThread(createdAt: string): ReviewThread {
  return {
    isResolved: false,
    isOutdated: false,
    comments: [{ createdAt, authorLogin: "a-reviewer" }],
  };
}

function ghostThread(createdAt: string): ReviewThread {
  return {
    isResolved: false,
    isOutdated: false,
    comments: [{ createdAt, authorLogin: null }],
  };
}

type CycleResult = {
  lines: string[];
  gitCalls: string[][];
  events: UnitRef[];
  records: UnitRecordInput[];
};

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

function parseLeases(porcelain: string): Map<string, string> {
  const leases = new Map<string, string>();
  let dir: string | null = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) dir = line.slice("worktree ".length);
    else if (dir !== null && line.startsWith("locked ")) leases.set(dir, line.slice(7));
  }
  return leases;
}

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
  tree: { files?: Record<string, string>; materialize?: boolean } = {},
): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const leases = parseLeases(worktreeList);
  const files = tree.files ?? {};
  const pathOf = (spec: string): string => spec.slice(spec.indexOf(":") + 1);
  const git: GitRunner = (args) => {
    calls.push([...args]);
    if (args[0] === "fetch") return "";
    if (args[0] === "push") return "";
    if (args[0] === "ls-tree") {
      const dir = pathOf(args.at(-1) ?? "");
      const prefix = dir === "" ? "" : `${dir}/`;
      const entries = new Map<string, string>();
      for (const path of Object.keys(files).filter((each) => each.startsWith(prefix))) {
        const [name, ...rest] = path.slice(prefix.length).split("/");
        entries.set(name!, rest.length > 0 ? "040000 tree" : "100644 blob");
      }
      return [...entries].map(([name, kind]) => `${kind} 0000\t${name}\0`).join("");
    }
    if (args[0] === "show") {
      const text = files[pathOf(args[1] ?? "")];
      if (text === undefined) throw new Error(`stubGit: no file at \`${args.join(" ")}\``);
      return text;
    }
    if (args[0] === "rev-list") {
      const branch = (args[2] ?? "").split("..")[0]?.replace(/^origin\//, "") ?? "";
      return `${behind[branch] ?? 0}\n`;
    }
    if (args[0] === "worktree") {
      if (args[1] === "list") return renderWorktrees(leases);
      if (args[1] === "add" && tree.materialize === true) {
        mkdirSync(String(args[4]), { recursive: true });
      }
      if (args[1] === "lock") leases.set(String(args[4]), String(args[3]));
      if (args[1] === "unlock") leases.delete(String(args[2]));
      return "";
    }
    if (args[0] === "status") return dirtyPaths.map((path) => ` M ${path}`).join("\n");
    if (args[0] === "for-each-ref") {
      const refname = args[2] ?? "";
      const branch = refname.replace(/^refs\/remotes\/origin\//, "");
      if (gone.includes(branch)) return "";
      const found = shas[branch];
      if (!found) throw new Error(`stubGit: no sha declared for \`git ${args.join(" ")}\``);
      return `${refname} ${found}\n`;
    }
    throw new Error(`stubGit: unexpected \`git ${args.join(" ")}\``);
  };
  return { git, calls };
}

function backendRunningGitWith(git: GitRunner): ExecutionBackend {
  const local = createLocalBackend();
  const startGit = ({ args, cwd }: UnitCommand): UnitProcess => {
    const events = new EventEmitter();
    const stderr = new EventEmitter();
    queueMicrotask(() => {
      let code = 0;
      try {
        events.emit("data", git([...args], { cwd, stdio: "pipe" }));
      } catch (error) {
        stderr.emit("data", String(error));
        code = 1;
      }
      events.emit("close", code, null);
    });
    return {
      stdin: { write: () => {}, end: () => {}, on: () => {} },
      stdout: { on: (event, listener) => events.on(event, listener), destroy: () => {} },
      stderr: { on: (event, listener) => stderr.on(event, listener), destroy: () => {} },
      on: (event, listener) => events.on(event, listener),
      kill: () => true,
    };
  };
  return {
    openUnit: async (place) => {
      const execution = await local.openUnit(place);
      return {
        ...execution,
        start: (command) => (command.file === "git" ? startGit(command) : execution.start(command)),
      };
    },
  };
}

async function runCycle(opts: {
  github: GitHubStubOverrides;
  config?: Partial<PhoebeUserConfig>;
  shas?: Record<string, Sha>;
  env?: NodeJS.ProcessEnv;
  run?: Partial<EngineRunOptions>;
  customKinds?: LoadedCustomKind[];
  inContainer?: boolean;
  behind?: Record<string, number>;
  dataBase?: string;
  dirtyPaths?: readonly string[];
  worktreeList?: string;
  gone?: readonly string[];
  pipeline?: string;
  deployment?: string | null;
  spawnAgent?: SpawnAgent;
  forgetInherited?: () => void;
  records?: UnitRecordInput[];
  gitCalls?: string[][];
  files?: Record<string, string>;
  materializeWorktrees?: boolean;
  proxyClient?: ProxyClient;
  notices?: NoticeReceiver;
}): Promise<CycleResult> {
  const { git: stub, calls: gitCalls } = stubGit(
    opts.shas ?? {},
    opts.behind ?? {},
    opts.dirtyPaths ?? [],
    opts.worktreeList ?? "",
    opts.gone ?? [],
    {
      ...(opts.files !== undefined ? { files: opts.files } : {}),
      ...(opts.materializeWorktrees !== undefined
        ? { materialize: opts.materializeWorktrees }
        : {}),
    },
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
    { ...minimalUser(), ...opts.notices?.config, ...opts.config },
    opts.dataBase !== undefined ? { dataBase: opts.dataBase } : {},
  );
  const engine = createEngine({
    config,
    ...(opts.notices !== undefined
      ? { noticeTransport: opts.notices.transport, unitToolGitHub: unreadableUnits() }
      : {}),
    ...(opts.pipeline !== undefined ? { pipeline: opts.pipeline } : {}),
    ...(opts.deployment === null ? {} : { deployment: opts.deployment ?? DEPLOYMENT }),
    ...(opts.spawnAgent !== undefined ? { spawnAgent: opts.spawnAgent } : {}),
    registry: buildRegistry(config, opts.customKinds ?? []),
    env: { ...opts.notices?.env, ...opts.env },
    ...(opts.inContainer !== undefined ? { inContainer: opts.inContainer } : {}),
    github: stubGitHub(opts.github),
    git,
    executionBackend: backendRunningGitWith(git),
    clock: { sleep: () => Promise.resolve(), now: () => new Date("2026-08-19T00:00:00Z") },
    drain: {
      requested: false,
      wait: () => Promise.reject(new Error("drain.wait: a dry cycle must not poll")),
      dispose: () => {},
    },
    slotClient: null,
    credentialClient: null,
    ...(opts.proxyClient !== undefined ? { proxyClient: opts.proxyClient } : {}),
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

function selection(result: CycleResult): string | undefined {
  return result.lines.find((line) => line.startsWith("[fleet:acme/widget:work] Would execute:"));
}

describe("the stub's declared surface", () => {
  test("a method the test did not stub throws, naming itself", async () => {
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

describe("issue bodies survive every work order", () => {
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

describe("the idle report follows workOrder", () => {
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

describe("the un-stick sweep", () => {
  const LABELLED_AT = "2026-01-01T00:00:00Z";
  const ESCALATED_AT = "2026-01-01T00:00:01Z";

  function sweepCycle(github: GitHubStubOverrides, config?: Partial<PhoebeUserConfig>) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"], ...config },
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  function quarantined(id: number, baseline: string, currentBaseline: string): QuarantinedUnit {
    return {
      target: { objectType: "issue", id },
      currentBaseline,
      comments: [{ body: buildQuarantineBaselineMarker(baseline), createdAt: ESCALATED_AT }],
    };
  }

  function writeRecorder(): { writes: string[]; overrides: GitHubStubOverrides } {
    const writes: string[] = [];
    return {
      writes,
      overrides: {
        quarantineLabelledAt: () => LABELLED_AT,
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
      `comment issue #7 ${buildUnstickComment().split("\n")[0]}`,
      "remove-label issue #7",
    ]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Un-quarantined issue #7 — its content advanced past the quarantine baseline.",
    );
  });

  test("a unit whose content has not moved keeps its label", async () => {
    const result = await sweepCycle({
      listQuarantinedIssues: () => [quarantined(7, "body:same", "body:same")],
      listQuarantinedPrs: () => [],
    });

    expect(result.lines).toContain(`${TAG} ${RUN_ONCE_NOTHING_MESSAGE}`);
  });

  test("a unit whose thread refuses comments keeps its label, so the old baseline can't free it every pass", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      postUnitComment: () => {
        throw commentRefused();
      },
      listQuarantinedIssues: () => [quarantined(7, "body:old", "body:new")],
      listQuarantinedPrs: () => [],
    });

    expect(writes).toEqual([]);
    expect(result.lines.join("\n")).toContain("Could not un-quarantine issue #7");
  });

  test.each([false, true])(
    "a label removal that failed is retried without a second comment (tenant disabled: %s)",
    async (disabled) => {
      const { writes, overrides } = writeRecorder();
      const unit = quarantined(7, "body:old", "body:new");
      const github: GitHubStubOverrides = {
        ...overrides,
        postUnitComment: (_target, body) => {
          writes.push("comment");
          unit.comments.push({ body, createdAt: "2026-01-02T00:00:00Z" });
        },
        listQuarantinedIssues: () => [unit],
        listQuarantinedPrs: () => [],
      };
      await sweepCycle(
        {
          ...github,
          removeQuarantineLabel: () => {
            throw new Error("gh: Bad Gateway (HTTP 502)");
          },
        },
        { disabled },
      );
      expect(writes).toEqual(["comment"]);

      await sweepCycle(github, { disabled });
      expect(writes).toEqual(["comment", "remove-label issue #7"]);
    },
  );

  test("a label newer than the baseline is left for a person", async () => {
    const { writes, overrides } = writeRecorder();
    await sweepCycle({
      ...overrides,
      quarantineLabelledAt: () => "2026-01-03T00:00:00Z",
      listQuarantinedIssues: () => [quarantined(7, "body:old", "body:new")],
      listQuarantinedPrs: () => [],
    });

    expect(writes).toEqual([]);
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
      `comment issue #7 ${buildUnstickComment().split("\n")[0]}`,
      "remove-label issue #7",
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

describe("keeping the feature branch current with the default branch", () => {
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

describe("the feature-closes sweep", () => {
  function sweepCycle(github: GitHubStubOverrides) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"] },
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  type MemberFixture = { issueNumber: number; labels: string[] };

  function claimedMember(issueNumber: number): MemberFixture {
    return { issueNumber, labels: ["ready-for-agent", "processing"] };
  }

  function landedMember(issueNumber: number): MemberFixture {
    return { issueNumber, labels: ["ready-for-agent", "merged-to-feature"] };
  }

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

    expect(writes).toEqual([
      "add-label issue #381 merged-to-feature",
      "remove-label issue #381 processing",
    ]);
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
    const second = labelWriteRecorder();
    await sweepCycle({
      ...featureWorld({ body: bodies[0]!, mergedMembers: [landedMember(381)], bodies }),
      ...second.overrides,
    });

    expect(bodies).toHaveLength(1);
    expect(second.writes).toEqual([]);
  });

  test("a member whose Closes line a human wrote is still marked landed", async () => {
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

describe("the member lifecycle", () => {
  const FEATURE = 341;
  const MEMBER = 381;
  const MEMBER_PR = 400;
  const INTEGRATION_PR = 99;

  function member(labels: readonly string[]): Issue {
    return anIssue(MEMBER, { labels: [...labels], body: `Part of #${FEATURE}.` });
  }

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

  function integrationPr(body: string): GitHubStubOverrides {
    return {
      listFeatureIntegrationPrs: () => [
        { number: asPrNumber(INTEGRATION_PR), featureIssueNumber: FEATURE, body, labels: [] },
      ],
    };
  }

  test("claimed: the member is mid-run, and nothing is written about it", async () => {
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
    const result = await cycle({
      listFeatureIntegrationPrs: () => [],
      listReadyIssues: () => [],
      listLabeledIssues: () => [],
      listMergedMemberPrs: () => {
        throw new Error("a retired feature must not be enumerated");
      },
    });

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
    expect(result.gitCalls.map((args) => args[0])).toEqual(["fetch", "for-each-ref"]);
    expect(result.events).toEqual([]);
    expect(result.records).toEqual([]);
  });
});

describe("the stranded-unit sweep", () => {
  function sweepCycle(
    github: GitHubStubOverrides,
    config?: Partial<PhoebeUserConfig>,
    notices?: NoticeReceiver,
  ) {
    return runCycle({
      env: { GH_TOKEN: "a-token" },
      config: { workOrder: ["issues"], ...config },
      ...(notices !== undefined ? { notices } : {}),
      github: { listReadyIssues: () => [], ...github },
      run: { runOnce: true, dryRun: false },
    });
  }

  function claimed(number: number, extraLabels: string[] = []): Issue {
    return anIssue(number, { labels: ["processing", "ready-for-agent", ...extraLabels] });
  }

  function writeRecorder(): { writes: string[]; overrides: GitHubStubOverrides } {
    const { writes, overrides } = labelWriteRecorder();
    return {
      writes,
      overrides: {
        ...overrides,
        resolveLogin: () => PHOEBE_LOGIN,
        issueLabels: () => ["processing", "ready-for-agent"],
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
      `comment issue #7 ${unproductiveComment(1)}`,
    ]);
    expect(result.lines).toContain(
      "[fleet:acme/widget:work] Re-armed issue #7 — stranded with no PR.",
    );
  });

  test("a claim the listing still shows after its unit settled is not counted again", async () => {
    const { writes, overrides } = writeRecorder();
    const result = await sweepCycle({
      ...overrides,
      listLabeledIssues: () => [claimed(7)],
      issueLabels: () => ["ready-for-agent"],
      blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    });

    expect(writes).toEqual([]);
    expect(result.lines.join("\n")).not.toContain("Re-armed issue #7");
  });

  describe("a comment that can't be posted", () => {
    function strikesSoFar(n: number): GitHubStubOverrides["issueTimeoutInputs"] {
      return () => ({
        comments:
          n === 0
            ? []
            : [
                {
                  body: buildUnitTimeoutMarker(n),
                  createdAt: "2026-01-01T00:00:00Z",
                  authorLogin: PHOEBE_LOGIN,
                },
              ],
        extraActivityAt: null,
        baseline: "body:aabbcc",
      });
    }

    async function sweepWithFailingComment(strikes: number, failure: Error) {
      const { writes, overrides } = writeRecorder();
      const result = await sweepCycle(
        {
          ...overrides,
          issueTimeoutInputs: strikesSoFar(strikes),
          postUnitComment: () => {
            throw failure;
          },
          listLabeledIssues: () => [claimed(7)],
          blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        },
        { maxUnproductiveRuns: 3 },
      );
      return { writes, log: result.lines.join("\n") };
    }

    test("quarantines the ticket when GitHub refuses it, whatever the count was", async () => {
      const { writes, log } = await sweepWithFailingComment(0, commentRefused());

      expect(writes).toEqual([
        "remove-label issue #7 processing",
        `unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`,
      ]);
      expect(log).toContain("Commenting is disabled on issues with more than 2500 comments");
      expect(log).toContain("It stays quarantined until someone removes the label.");
    });

    test("does not hold back a quarantine the count had already reached", async () => {
      const { writes } = await sweepWithFailingComment(2, new Error("gh timed out"));

      expect(writes).toContain(`unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`);
    });

    test("quarantines nothing below K when the failure could pass", async () => {
      const { writes, log } = await sweepWithFailingComment(
        0,
        Object.assign(new Error("gh failed"), { stderr: "gh: Bad Gateway (HTTP 502)" }),
      );

      expect(writes).toEqual(["remove-label issue #7 processing"]);
      expect(log).toContain("Could not re-arm issue #7");
    });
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

    expect(writes).toContain(`comment issue #7 ${unproductiveComment(3)}`);
  });

  test("its comment names the settings the next run steps up to (#1170)", async () => {
    const { writes, overrides } = writeRecorder();
    await sweepCycle(
      {
        ...overrides,
        listLabeledIssues: () => [claimed(7)],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
      },
      { workKinds: { issues: { stepUps: [{ effort: "high" }] } } },
    );
    expect(writes.at(-1)).toContain("The next run uses claude-sonnet-5-6 at high effort.");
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

    expect(writes).toContain(`comment issue #7 ${unproductiveComment(1)}`);
    expect(writes).not.toContain(`unit-label issue #7 ${PHOEBE_QUARANTINE_LABEL}`);
  });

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

    test("sends one blocked notice with the marker comment's words (#1200)", async () => {
      const { overrides } = writeRecorder();
      const receiver = noticeReceiver();
      const url = "https://github.com/acme/widget/issues/7#issuecomment-1";
      const inputs = blockedInputs()();
      overrides.issueTimeoutInputs = () => ({
        ...inputs,
        comments: inputs.comments.map((comment) => ({ ...comment, url })),
      });
      await sweepCycle(
        {
          ...overrides,
          listLabeledIssues: () => [claimed(7)],
          blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        },
        {},
        receiver,
      );

      expect(receiver.sent).toHaveLength(1);
      expect(receiver.sent[0]!.body).toMatchObject({
        event: "blocked",
        ref: "issue:7",
        reason: "The Question needs a product decision.",
        commentUrl: url,
      });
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

describe("a custom kind in the walk", () => {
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

function silentAgent(): SpawnAgent {
  return () => {
    const closers: ((code: number) => void)[] = [];
    queueMicrotask(() => {
      for (const close of closers) close(0);
    });
    return {
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      stdin: { write: () => {}, end: () => {} },
      on: (event: string, listener: (...args: never[]) => void) => {
        if (event === "close") closers.push(listener as (code: number) => void);
      },
    } as AgentChild;
  };
}

function tenantRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-workspace-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("the run workspace", () => {
  type WorkspaceSighting = {
    mode: string;
    dir: string;
    exists: boolean;
    entries: string[];
    scratch?: string;
    scratchEntries?: string[];
  };

  function workspaceKind(opts: {
    readsDir: boolean;
    mode?: WorkspaceMode;
    writesScratch?: boolean;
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
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "t" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });
    return { result, seen };
  }

  const worktreeMutations = (calls: readonly string[][]): string[][] =>
    calls.filter((args) => args[0] === "worktree" && args[1] !== "list");

  test("a run that never reads the dir builds no worktree", async () => {
    const { result, seen } = await executeNudge({ readsDir: false });

    expect(result.events).toEqual([
      { kind: "nudge", id: "pr:44" },
      { kind: "nudge", id: "pr:44" },
    ]);
    expect(seen).toEqual([]);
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
    expect(result.events).toHaveLength(2);
  });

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

describe("the run deadline signal", () => {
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

describe("what an agent's own lines carry", () => {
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

  function agentKind(
    promptFile: string,
    runOpts: Parameters<WorkKindRunCtx["agent"]["run"]>[0] = {},
    legacyAgentGitHubToken?: boolean,
  ): LoadedCustomKind {
    const definition: AnyWorkKindDefinition = {
      name: "nudge",
      oneShotEligible: true,
      promptFile,
      workspace: "scratch",
      ...(legacyAgentGitHubToken !== undefined ? { legacyAgentGitHubToken } : {}),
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

  async function agentLines(
    pipeline?: string,
    opts: {
      spawnAgent?: SpawnAgent;
      runOpts?: Parameters<typeof agentKind>[1];
      kindGitHubToken?: boolean;
      config?: Partial<PhoebeUserConfig>;
    } = {},
  ): Promise<string[]> {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, "Nudge PR {{DEFAULT_BRANCH}}.");
    const result = await runCycle({
      config: { workOrder: ["nudge"], ...opts.config },
      customKinds: [agentKind(promptFile, opts.runOpts, opts.kindGitHubToken)],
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
    const stopping = new AbortController();
    const spawnAgent: SpawnAgent = (file, args, spawnOpts) => {
      queueMicrotask(() => stopping.abort());
      return {
        ...chatty(file, args, spawnOpts),
        kill: (signal) => {
          killed.push(signal ?? "");
          return true;
        },
      };
    };
    await agentLines(undefined, { spawnAgent, runOpts: { signal: stopping.signal } });
    expect(killed).toEqual(["SIGTERM"]);
  });

  async function agentChildEnv(
    opts: { kindGitHubToken?: boolean; config?: Partial<PhoebeUserConfig> } = {},
  ): Promise<Record<string, string>> {
    const envs: Record<string, string>[] = [];
    const chatty = chattyAgent();
    const spawnAgent: SpawnAgent = (file, args, spawnOpts) => {
      envs.push(spawnOpts.env);
      return chatty(file, args, spawnOpts);
    };
    await agentLines(undefined, { spawnAgent, ...opts });
    expect(envs).toHaveLength(1);
    return envs[0] ?? {};
  }

  test("the agent child gets no GH_TOKEN by default (#1140)", async () => {
    expect(await agentChildEnv()).not.toHaveProperty("GH_TOKEN");
  });

  test("legacyAgentGitHubToken in the config hands the agent GH_TOKEN (#1140)", async () => {
    const env = await agentChildEnv({ config: { legacyAgentGitHubToken: true } });
    expect(env["GH_TOKEN"]).toBe("t");
  });

  test("a prompt's ! expansion still sees GH_TOKEN while the agent does not (#1140)", async () => {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, 'Token seen: !`printf "%s" "${GH_TOKEN:-none}"`.');
    const seen: { env: Record<string, string>; input: string }[] = [];
    const chatty = chattyAgent();
    const spawnAgent: SpawnAgent = (file, args, spawnOpts) => {
      const child = chatty(file, args, spawnOpts);
      const record = { env: spawnOpts.env, input: args.join(" ") };
      seen.push(record);
      return {
        ...child,
        stdin: {
          write: (chunk: string) => {
            record.input += String(chunk);
          },
          end: () => {},
        },
      };
    };
    await runCycle({
      config: { workOrder: ["nudge"] },
      customKinds: [agentKind(promptFile)],
      dataBase,
      spawnAgent,
      github: {
        ...prWorld([{ number: 44, issueNumber: 4 }]),
        resolveLogin: () => PHOEBE_LOGIN,
        newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
      },
      env: { GH_TOKEN: "minted-token", PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      inContainer: true,
      run: { runOnce: true, dryRun: false },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.input).toContain("Token seen: minted-token.");
    expect(seen[0]?.env).not.toHaveProperty("GH_TOKEN");
  });

  test("a kind that declares legacyAgentGitHubToken hands its agent GH_TOKEN (#1140)", async () => {
    expect((await agentChildEnv({ kindGitHubToken: true }))["GH_TOKEN"]).toBe("t");
    expect(await agentChildEnv({ kindGitHubToken: false })).not.toHaveProperty("GH_TOKEN");
  });
});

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
    } catch {}

    const adds = gitCalls.filter((args) => args[0] === "worktree" && args[1] === "add");
    expect(adds).toHaveLength(1);
    expect(adds[0]?.slice(0, 4)).toEqual(["worktree", "add", "-B", branch]);
    expect(adds[0]?.at(-1)).toBe(`origin/${branch}`);
  });
});

describe("an issue run's worktree", () => {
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
    } catch {}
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

describe("the unit history", () => {
  const PROMPT = "Nudge PR {{DEFAULT_BRANCH}}.";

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
        kill: () => true,
      };
    };
  }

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

  async function unitRecords(opts: {
    agent: SpawnAgent;
    env?: NodeJS.ProcessEnv;
    config?: Partial<PhoebeUserConfig>;
    after?: () => void | WorkKindRunResult;
    github?: GitHubStubOverrides;
    prompt?: string;
    proxyClient?: ProxyClient;
  }): Promise<{ records: UnitRecordInput[]; error: unknown }> {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "nudge-prompt.md");
    writeFileSync(promptFile, opts.prompt ?? PROMPT);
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
        ...(opts.proxyClient !== undefined ? { proxyClient: opts.proxyClient } : {}),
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

  test("a supervised Claude run holds a proxy token, not its key, and revokes it when it ends", async () => {
    const minted: ProxyMintRequest[] = [];
    const revoked: string[] = [];
    const proxyClient: ProxyClient = {
      mint: async (request) => {
        minted.push(request);
        return { token: "phoebe-proxy-run-token", baseUrl: "http://127.0.0.1:4100" };
      },
      revoke: (token) => revoked.push(token),
    };
    const spawnedEnv: Record<string, string>[] = [];
    const { records, error } = await unitRecords({
      agent: (file, args, opts) => {
        spawnedEnv.push(opts.env);
        return scriptedAgent([resultLine], 0)(file, args, opts);
      },
      env: { ANTHROPIC_API_KEY: "sk-real-test-key" },
      proxyClient,
    });

    expect(error).toBeUndefined();
    expect(minted).toEqual([
      expect.objectContaining({
        provider: "claude",
        unit: "nudge pr:44",
        credential: "sk-real-test-key",
      }),
    ]);
    expect(spawnedEnv).toHaveLength(1);
    expect(Object.values(spawnedEnv[0]!)).not.toContain("sk-real-test-key");
    expect(spawnedEnv[0]).toMatchObject({
      ANTHROPIC_API_KEY: "phoebe-proxy-run-token",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:4100/anthropic",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(revoked).toEqual(["phoebe-proxy-run-token"]);
    expect(records[0]?.agentRuns[0]?.costBasis).toBe("api");
  });

  function groupAlive(pid: number): boolean {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test("a unit's budget stops a prompt command that ignores SIGTERM and runs no later block", async () => {
    const markers = mkdtempSync(join(tmpdir(), "phoebe-prompt-markers-"));
    const first = join(markers, "first");
    const second = join(markers, "second");
    const spawned: string[] = [];
    const begun = Date.now();
    try {
      const { records, error } = await unitRecords({
        agent: (file, args, opts) => {
          spawned.push(file);
          return scriptedAgent([resultLine], 0)(file, args, opts);
        },
        env: { ANTHROPIC_API_KEY: "sk-test", PHOEBE_RUN_TIMEOUT_MS: "300" },
        prompt: `Nudge.\n!\`echo $$ > ${first}; trap '' TERM; sleep 60\`\n!\`touch ${second}\`\n`,
        github: {
          prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
          postUnitComment: () => {},
        },
      });

      expect(error).toBeInstanceOf(RunTimeoutError);
      expect(records[0]).toMatchObject({ outcome: "timed-out", agentRuns: [] });
      expect(Date.now() - begun).toBeLessThan(15_000);
      expect(existsSync(first)).toBe(true);
      expect(existsSync(second)).toBe(false);
      expect(spawned).toEqual([]);
      const shell = Number(readFileSync(first, "utf8"));
      await expect.poll(() => groupAlive(shell), { timeout: 10_000 }).toBe(false);
    } finally {
      rmSync(markers, { recursive: true, force: true });
    }
  }, 30_000);

  test("a unit its budget kills keeps the usage that survived, marked incomplete", async () => {
    const { records, error } = await unitRecords({
      agent: scriptedAgent([toolLine], null),
      env: { ANTHROPIC_API_KEY: "sk-test", PHOEBE_RUN_TIMEOUT_MS: "300" },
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

  const killedBy = (agent: string) => ({
    env: { PHOEBE_AGENT: agent, PHOEBE_RUN_TIMEOUT_MS: "300" },
    github: {
      prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
      postUnitComment: () => undefined,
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

  test("an OpenCode run records the usage its session's export reports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-opencode-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const model = "anthropic/claude-sonnet-5-6";
    const options = [
      { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
    ];
    const script: AcpScript = {
      log: join(dir, "received.jsonl"),
      options,
      updates: [
        { sessionUpdate: "tool_call", toolCallId: "c", title: "bash" },
        { sessionUpdate: "usage_update", cost: { amount: 0.5, currency: "USD" } },
      ],
      prompt: { stopReason: "end_turn", usage: { inputTokens: 92, outputTokens: 12 } },
    };
    const exported = JSON.stringify({
      info: {
        cost: 0.75,
        tokens: { input: 300, output: 40, reasoning: 5, cache: { read: 60, write: 7 } },
      },
      messages: [{ info: { role: "assistant", modelID: "claude-sonnet-5-6" }, parts: [] }],
    });
    const agentEnvs: Record<string, string>[] = [];
    const { records } = await unitRecords({
      agent: (_file, args, { env }) => {
        agentEnvs.push(env);
        if (args[0] === "export") {
          const print = "process.stdout.write(process.argv[1])";
          return spawn(process.execPath, ["-e", print, exported], { stdio: "pipe" });
        }
        const agent = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");
        return spawn(process.execPath, [agent, JSON.stringify(script)], { stdio: "pipe" });
      },
      env: { PHOEBE_AGENT: "opencode", ANTHROPIC_API_KEY: "sk-one", CURSOR_API_KEY: "other" },
    });

    expect(agentEnvs[0]).toMatchObject({ ANTHROPIC_API_KEY: "sk-one" });
    expect(agentEnvs[0]).not.toHaveProperty("CURSOR_API_KEY");
    expect(agentEnvs).toHaveLength(2);
    expect(agentEnvs[1]).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(records[0]).toMatchObject({ provider: "opencode", model });
    expect(records[0]?.agentRuns[0]).toMatchObject({
      exitCode: 0,
      inputTokens: 300,
      outputTokens: 40,
      costUsd: 0.75,
      turns: 1,
      costBasis: "api",
      usageComplete: true,
      toolCalls: { bash: 1 },
    });
  });

  test.each([
    { login: true, key: undefined, costBasis: "subscription-estimate" },
    { login: true, key: "a-key", costBasis: "subscription-estimate" },
    { login: false, key: "a-key", costBasis: "api" },
  ])("a Grok run's cost basis follows the login file: %o", async ({ login, key, costBasis }) => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-grok-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    if (login) {
      mkdirSync(join(home, ".grok"));
      writeFileSync(join(home, ".grok", "auth.json"), "{}");
    }
    const model = "grok-4.7";
    const script: AcpScript = {
      log: join(home, "received.jsonl"),
      options: [
        { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
      ],
      prompt: {
        stopReason: "end_turn",
        _meta: { usage: { outputTokens: 451, costUsdTicks: 595000000 } },
      },
    };
    const { records } = await unitRecords({
      agent: () => {
        const agent = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");
        return spawn(process.execPath, [agent, JSON.stringify(script)], { stdio: "pipe" });
      },
      env: {
        PHOEBE_AGENT: "grok",
        HOME: home,
        ...(key === undefined ? {} : { XAI_API_KEY: key }),
      },
    });

    expect(records[0]).toMatchObject({ provider: "grok", model });
    expect(records[0]?.agentRuns[0]).toMatchObject({
      exitCode: 0,
      outputTokens: 451,
      costUsd: 0.0595,
      costBasis,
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

  test("a pipeline that schedules no issue kind lists no claimed issue", async () => {
    const result = await sweepCycle({
      config: { workOrder: ["conflicts"] },
      github: {
        openPrs: () => [],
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
        issueLabels: () => ["processing"],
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
        issueLabels: () => ["processing"],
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
        issueLabels: () => ["processing"],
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
          ctx.workspace.dir;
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

type GatedKind = {
  kind: LoadedCustomKind;
  started: string[];
  release(ref: string, error?: Error): Promise<void>;
  offer(id: number): void;
};

function gatedKind(opts: {
  refs: readonly number[];
  ignoresInFlight?: boolean;
  target?: (id: number) => WorkUnitGitHubTarget;
  name?: string;
  workspace?: WorkspaceMode;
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

function concurrentEngine(opts: {
  kinds: readonly { kind: LoadedCustomKind }[];
  concurrency: number;
  workOrder?: readonly string[];
  github?: GitHubStubOverrides;
  credentialClient?: CredentialClient;
  slotClient?: SlotClient;
  reportClient?: ReportClient;
  dataBase?: string;
  git?: (base: GitRunner) => GitRunner;
  env?: NodeJS.ProcessEnv;
  inherited?: StatusSnapshot;
  manualRuns?: ManualRunInbox;
  spendHold?: SpendHoldState;
  wakes?: WakeListener;
  pausedVerbs?: PausedVerbServer;
  recordUnit?: RecordUnit;
  now?: () => Date;
  originHub?: OriginHub;
  spawnAgent?: SpawnAgent;
  unitToolGitHub?: UnitToolGitHub;
  deadlineTimers?: DeadlineTimers;
  config?: Partial<PhoebeUserConfig>;
  notices?: NoticeReceiver | undefined;
  runner?: EngineOptions["runner"];
  runOnce?: boolean;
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
      ...opts.notices?.config,
      ...opts.config,
    },
    opts.dataBase !== undefined ? { dataBase: opts.dataBase } : {},
  );
  const env: NodeJS.ProcessEnv = { GH_TOKEN: "t0", ...opts.notices?.env, ...opts.env };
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
  const git = opts.git ? opts.git(stubGit({}).git) : stubGit({}).git;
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
    git,
    executionBackend: backendRunningGitWith(git),
    clock: {
      sleep: () => Promise.resolve(),
      now: opts.now ?? (() => new Date("2026-08-19T00:00:00Z")),
    },
    ...(opts.originHub !== undefined ? { originHub: opts.originHub } : {}),
    ...(opts.spawnAgent !== undefined ? { spawnAgent: opts.spawnAgent } : {}),
    unitToolGitHub: opts.unitToolGitHub ?? unreadableUnits(),
    ...(opts.deadlineTimers !== undefined ? { deadlineTimers: opts.deadlineTimers } : {}),
    ...(opts.notices !== undefined ? { noticeTransport: opts.notices.transport } : {}),
    drain,
    runner: opts.runner ?? null,
    slotClient: opts.slotClient ?? null,
    credentialClient: opts.credentialClient ?? null,
    reportClient: opts.reportClient ?? null,
    manualRuns: opts.manualRuns ?? null,
    spendHold: opts.spendHold ?? null,
    wakes: opts.wakes ?? null,
    pausedVerbs: opts.pausedVerbs ?? null,
    emitUnitEvent: createEmitUnitEvent(snapshotWriter),
    forgetInherited: createForgetInherited(snapshotWriter, (abandoned) =>
      opts.recordUnit?.(abandonedRecord(abandoned)),
    ),
    ...(opts.recordUnit !== undefined ? { recordUnit: opts.recordUnit } : {}),
    run: {
      runOnce: opts.runOnce ?? false,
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
      onTestFinished(restore);
      try {
        await engine.runLoop();
      } finally {
        restore();
      }
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

describe("the deployment report's rail", () => {
  test("every completed pass is reported, carrying this pipeline's cadence", async () => {
    const gated = gatedKind({ refs: [1] });
    const passes: number[] = [];
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      reportClient: {
        pass: (pollIntervalMs) => passes.push(pollIntervalMs),
        snapshot: () => {},
        record: () => {},
        container: () => {},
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
    expect(inbox.take("gated")).toBeNull();

    await gated.release("u:1");
    engine.drain.request();
    await loop;
  });
});

describe("wakes (#1133)", () => {
  function countingKind(onFetch: (passes: number) => void = () => {}): {
    kind: LoadedCustomKind;
    passes: () => number;
  } {
    const gated = gatedKind({ refs: [] });
    const definition = gated.kind.definition;
    let passes = 0;
    return {
      passes: () => passes,
      kind: {
        ...gated.kind,
        definition: {
          ...definition,
          fetch: (ctx) => {
            passes += 1;
            onFetch(passes);
            return definition.fetch(ctx);
          },
        },
      },
    };
  }

  function wakeChannel(): { channel: EventEmitter; wakes: WakeListener } {
    const channel = new EventEmitter();
    const wakes = createWakeListener({ on: (event, listener) => channel.on(event, listener) })!;
    return { channel, wakes };
  }

  test("a wake ends the idle wait at once, without the poll timer", async () => {
    const { channel, wakes } = wakeChannel();
    const counting = countingKind();
    const engine = concurrentEngine({ kinds: [{ kind: counting.kind }], concurrency: 1, wakes });
    const loop = engine.loop();
    await settle();
    expect(counting.passes()).toBe(1);

    channel.emit("message", { type: WAKE });
    await settle();
    expect(counting.passes()).toBe(2);

    await settle();
    expect(counting.passes()).toBe(2);

    engine.drain.request();
    await loop;
  });

  test("wakes that land mid-pass latch once: one more pass, then the wait", async () => {
    const { channel, wakes } = wakeChannel();
    const counting = countingKind((passes) => {
      if (passes !== 1) return;
      channel.emit("message", { type: WAKE });
      channel.emit("message", { type: WAKE });
      channel.emit("message", { type: WAKE });
    });
    const engine = concurrentEngine({ kinds: [{ kind: counting.kind }], concurrency: 1, wakes });
    const loop = engine.loop();
    await settle();
    await settle();
    expect(counting.passes()).toBe(2);

    engine.drain.request();
    await loop;
  });

  test("anything else on the channel is not a wake", async () => {
    const { channel, wakes } = wakeChannel();
    const counting = countingKind();
    const engine = concurrentEngine({ kinds: [{ kind: counting.kind }], concurrency: 1, wakes });
    const loop = engine.loop();
    await settle();
    channel.emit("message", { type: "wake-up" });
    channel.emit("message", "wake");
    await settle();
    expect(counting.passes()).toBe(1);

    engine.drain.request();
    await loop;
  });
});

describe("a used-up GitHub rate limit", () => {
  function limitedKind(opts: { refs: readonly number[]; failOn: (pass: number) => Error | null }) {
    const gated = gatedKind({ refs: opts.refs });
    const definition = gated.kind.definition;
    let passes = 0;
    return {
      gated,
      passes: () => passes,
      kind: {
        ...gated.kind,
        definition: {
          ...definition,
          fetch: (ctx) => {
            passes += 1;
            const error = opts.failOn(passes);
            return error === null ? definition.fetch(ctx) : Promise.reject(error);
          },
        } as AnyWorkKindDefinition,
      },
    };
  }

  function rateLimited(): GitHubRateLimitError {
    return new GitHubRateLimitError({
      kind: "rate-limit",
      resource: "graphql",
      resetAt: new Date("2026-08-19T00:03:28Z"),
    });
  }

  test("the pipeline waits and then works, instead of exiting", async () => {
    const limited = limitedKind({
      refs: [1],
      failOn: (pass) => (pass === 1 ? rateLimited() : null),
    });
    const engine = concurrentEngine({ kinds: [limited], concurrency: 1 });
    const loop = engine.loop();
    await settle();
    expect(limited.passes()).toBe(1);
    expect(limited.gated.started).toEqual([]);
    expect(engine.lines.join("\n")).toContain("trying again in 1s");

    engine.drain.tick();
    await settle();
    expect(limited.gated.started).toEqual(["u:1"]);

    engine.drain.request();
    await limited.gated.release("u:1");
    await loop;
  });

  test("a unit already running is kept, and a drain ends the wait", async () => {
    const limited = limitedKind({
      refs: [1],
      failOn: (pass) => (pass === 2 ? rateLimited() : null),
    });
    const engine = concurrentEngine({ kinds: [limited], concurrency: 2 });
    let ended = false;
    const loop = engine.loop().then(() => {
      ended = true;
    });
    await waitUntil(() => {
      if (limited.passes() === 2) return true;
      engine.drain.tick();
      return false;
    }, "the rate-limited pass");
    await settle();
    expect(limited.passes()).toBe(2);
    expect(limited.gated.started).toEqual(["u:1"]);

    engine.drain.request();
    await settle();
    expect(ended).toBe(false);

    await limited.gated.release("u:1");
    await loop;
    expect(ended).toBe(true);
  });

  test("any other failed fetch still ends the pipeline", async () => {
    const broken = limitedKind({ refs: [], failOn: () => new Error("bad kind") });
    const engine = concurrentEngine({ kinds: [broken], concurrency: 1 });
    await expect(engine.loop()).rejects.toThrow("bad kind");
  });
});

describe("a tenant with a container of its own (#1307)", () => {
  test("starts no unit, and says so once", async () => {
    const gated = gatedKind({ refs: [1] });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      config: { container: { dockerfile: "Dockerfile" } },
    });
    const loop = engine.loop();
    await settle();
    gated.offer(2);
    await settle();
    expect(gated.started).toEqual([]);
    const said = engine.lines.filter((line) => line.includes("this tenant starts no units"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Remove `container` from phoebe.config.ts");
    engine.drain.request();
    await loop;
  });

  test("reports the missing key even while no App token can be had", async () => {
    const reported: (ContainerOutage | null)[] = [];
    const engine = concurrentEngine({
      kinds: [gatedKind({ refs: [1] })],
      concurrency: 1,
      config: { container: { dockerfile: "Dockerfile" } },
      env: { GH_TOKEN: "" },
      reportClient: {
        pass: () => {},
        snapshot: () => {},
        record: () => {},
        container: (outage) => reported.push(outage),
      },
    });
    const loop = engine.loop();
    await settle();
    expect(reported).toMatchObject([{ reason: "key" }]);
    expect(engine.lines.join("\n")).toContain("App mode active");
    engine.drain.request();
    await loop;
  });

  test("a one-shot run fails when its container does not answer", async () => {
    const gated = gatedKind({ refs: [1] });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      config: { container: { dockerfile: "Dockerfile" } },
      runner: { connect: () => Promise.reject(new Error("no answer")) },
      runOnce: true,
    });
    await expect(engine.loop()).rejects.toThrow("no connection to the tenant's container");
    expect(gated.started).toEqual([]);
    expect(engine.lines.join("\n")).toContain("no answer");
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
    await gated.release("u:1");
    await settle();
    expect(gated.started).toEqual(["u:1"]);
    const said = engine.lines.filter((line) => line.includes("Spend ceiling reached"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("`spend.ceiling.usd24h`");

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
    lastErrorAt: null,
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
        container: () => {},
      },
    });
    const loop = engine.loop();
    await settle();

    expect(engine.status()?.currentUnits).toEqual([]);
    expect(reported.at(-1)?.currentUnits).toEqual([]);
    expect(engine.status()?.lastError).toBe("push rejected");
    expect(
      engine.lines.filter((line) => line.includes("dropped conflicts pr:565 from status.json")),
    ).toHaveLength(1);

    engine.drain.request();
    await loop;
  });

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

    expect(engine.status()?.currentUnits.map((current) => current.unit.id)).toEqual(["u:1"]);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
    expect(engine.status()?.currentUnits).toEqual([]);
  });

  test("a dry run leaves the snapshot alone", async () => {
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
    let calls = 0;
    await runCycle({
      config: { workOrder: ["issues"] },
      github: {
        listReadyIssues: () => [],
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

    await gated.release("u:1", new Error("push rejected"));
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);
    expect(engine.status()?.lastError).toBe("push rejected");

    engine.drain.request();
    await gated.release("u:2");
    await loop;
  });

  test("a settle that lands while a sibling admission is blocked still wakes the pass", async () => {
    const gated = gatedKind({ refs: [1, 2] });
    const grants: Array<() => void> = [];
    let acquires = 0;
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      slotClient: {
        acquire: () => {
          acquires += 1;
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

    expect(gated.started).toEqual(["u:1", "u:2", "u:3"]);

    engine.drain.request();
    await gated.release("u:2");
    await gated.release("u:3");
    await loop;
  });

  test("a settle latched with nothing left in flight wakes the idle pass", async () => {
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

    holdLeases = true;
    engine.drain.tick();
    await settle();
    expect(held).toHaveLength(1);
    await gated.release("u:1");
    await settle();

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
      workOrder: ["gated", "issues"],
      github: {
        listReadyIssues: () => [],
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
          if (leases >= 4) return Promise.reject(new CredentialRefreshBlockedError());
          return Promise.resolve(`t${leases}`);
        },
      },
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1"]);

    gated.offer(2);
    engine.drain.tick();
    await settle();

    expect(gated.started).toEqual(["u:1"]);
    expect(engine.env["GH_TOKEN"]).toBe("t3");
    expect(slots).toEqual({ acquired: 2, released: 1 });

    engine.drain.request();
    await gated.release("u:1");
    await loop;
    expect(slots).toEqual({ acquired: 2, released: 2 });
  });

  test("a unit that waited for its slot starts on a token leased after the grant", async () => {
    let grant = (): void => {};
    let newest = "before-the-wait";
    const tokens: Array<string | undefined> = [];
    const gated = gatedKind({ refs: [1], onRun: () => void tokens.push(engine.env["GH_TOKEN"]) });
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      slotClient: {
        acquire: () => new Promise<void>((resolve) => (grant = resolve)),
        release: () => {},
      },
      credentialClient: { requestLease: () => Promise.resolve(newest) },
    });
    const loop = engine.loop();
    await settle();
    expect(engine.env["GH_TOKEN"]).toBe("before-the-wait");

    newest = "after-the-grant";
    grant();
    await settle();
    expect(gated.started).toEqual(["u:1"]);
    expect(tokens).toEqual(["after-the-grant"]);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
  });
});

describe("per-unit isolation under concurrency", () => {
  test("two units of one pipeline never both hold a worktree; the second is skipped", async () => {
    const gated = gatedKind({
      refs: [1, 2],
      workspace: "worktree",
      onRun: (_ref, ctx) => void ctx.workspace.dir,
    });
    const engine = concurrentEngine({ kinds: [gated], concurrency: 2 });
    const loop = engine.loop();
    await settle();

    expect(gated.started).toEqual(["u:1", "u:2"]);
    expect(
      engine.lines.some(
        (line) => line.includes("Skipped gated u:2") && line.includes("work#gated:u%3A1"),
      ),
    ).toBe(true);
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

    const afterLease = worktreeCalls.slice(
      worktreeCalls.findIndex((args) => args[1] === "lock") + 1,
    );
    expect(afterLease.filter((args) => args[1] === "remove" || args[1] === "unlock")).toEqual([]);

    engine.drain.request();
    await gated.release("u:1");
    await loop;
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

function hangingKind(opts: { name?: string; ref?: string; honoursQuarantine?: boolean } = {}): {
  kind: LoadedCustomKind;
  started: string[];
  seen: string[][];
  state: {
    revision: string | undefined;
    target: WorkUnitGitHubTarget | undefined;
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
        run: (unit: { ref: string }) => {
          started.push(unit.ref);
          return new Promise<void>(() => {});
        },
      } as AnyWorkKindDefinition,
    },
  };
}

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function quarantineEnv(k: number): NodeJS.ProcessEnv {
  return { PHOEBE_RUN_TIMEOUT_MS: "1", PHOEBE_MAX_UNPRODUCTIVE_RUNS: String(k) };
}

describe("the failure hold", () => {
  const MINUTE = 60_000;

  function heldEngine(refs: readonly number[]) {
    const gated = gatedKind({ refs, target: (id) => ({ objectType: "issue", id }) });
    let now = new Date("2026-12-01T00:18:00Z").getTime();
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 1,
      now: () => new Date(now),
    });
    return {
      gated,
      engine,
      advance: (ms: number) => {
        now += ms;
      },
      at: (offsetMs: number) => new Date(new Date("2026-12-01T00:18:00Z").getTime() + offsetMs),
    };
  }

  async function settleWith(gated: GatedKind, ref: string, error?: Error): Promise<void> {
    await gated.release(ref, error);
    await settle();
  }

  async function nextPass(engine: ReturnType<typeof concurrentEngine>): Promise<void> {
    engine.drain.tick();
    await settle();
  }

  const holdLines = (engine: ReturnType<typeof concurrentEngine>): string[] =>
    engine.lines.filter((line) => line.includes("failed in a row"));

  test("three failures on different targets admit nothing for 5 minutes, then the pass resumes", async () => {
    const { gated, engine, advance, at } = heldEngine([1, 2, 3, 4]);
    const loop = engine.loop();
    await settle();

    await settleWith(gated, "u:1", new Error("Could not resolve host: github.com"));
    await settleWith(gated, "u:2", new Error("Could not resolve host: github.com"));
    await settleWith(gated, "u:3", new Error("Could not resolve host: github.com"));
    expect(gated.started).toEqual(["u:1", "u:2", "u:3"]);
    expect(holdLines(engine)).toEqual([
      expect.stringContaining(
        `gated u:1, gated u:2, gated u:3 failed in a row on different targets. ` +
          `Admitting no unit for 5 min, until ${at(5 * MINUTE).toISOString()}.`,
      ),
    ]);

    advance(5 * MINUTE - 1);
    await nextPass(engine);
    expect(gated.started).toEqual(["u:1", "u:2", "u:3"]);

    advance(1);
    await nextPass(engine);
    expect(gated.started).toEqual(["u:1", "u:2", "u:3", "u:4"]);

    engine.drain.request();
    await gated.release("u:4");
    await loop;
  });

  test("the next hold with no success between lasts 10 minutes", async () => {
    const { gated, engine, advance } = heldEngine([1, 2, 3, 4, 5, 6, 7]);
    const loop = engine.loop();
    await settle();

    for (const ref of ["u:1", "u:2", "u:3"]) await settleWith(gated, ref, new Error("down"));
    advance(5 * MINUTE);
    await nextPass(engine);
    for (const ref of ["u:4", "u:5", "u:6"]) await settleWith(gated, ref, new Error("down"));
    expect(holdLines(engine)[1]).toContain("Admitting no unit for 10 min");

    advance(10 * MINUTE - 1);
    await nextPass(engine);
    expect(gated.started).toHaveLength(6);
    advance(1);
    await nextPass(engine);
    expect(gated.started).toHaveLength(7);

    engine.drain.request();
    await gated.release("u:7");
    await loop;
  });

  test("a completed unit resets the streak and the hold length", async () => {
    const { gated, engine, advance } = heldEngine([1, 2, 3, 4, 5, 6, 7, 8]);
    const loop = engine.loop();
    await settle();

    for (const ref of ["u:1", "u:2", "u:3"]) await settleWith(gated, ref, new Error("down"));
    advance(5 * MINUTE);
    await nextPass(engine);
    await settleWith(gated, "u:4", new Error("down"));
    await settleWith(gated, "u:5", new Error("down"));
    await settleWith(gated, "u:6");
    expect(holdLines(engine)).toHaveLength(1);

    for (const ref of ["u:7", "u:8"]) await settleWith(gated, ref, new Error("down"));
    expect(holdLines(engine)).toHaveLength(1);
    gated.offer(9);
    await nextPass(engine);
    await settleWith(gated, "u:9", new Error("down"));
    expect(holdLines(engine)).toHaveLength(2);
    expect(holdLines(engine)[1]).toContain("gated u:7, gated u:8, gated u:9");
    expect(holdLines(engine)[1]).toContain("Admitting no unit for 5 min");

    engine.drain.request();
    await loop;
  });

  test("a unit already in flight when the hold starts finishes as usual", async () => {
    const gated = gatedKind({
      refs: [1, 2, 3, 4, 5],
      target: (id) => ({ objectType: "issue", id }),
    });
    const records: UnitRecordInput[] = [];
    const engine = concurrentEngine({
      kinds: [gated],
      concurrency: 2,
      recordUnit: (record) => records.push(record),
    });
    const loop = engine.loop();
    await settle();
    expect(gated.started).toEqual(["u:1", "u:2"]);

    await settleWith(gated, "u:1", new Error("down"));
    await settleWith(gated, "u:3", new Error("down"));
    await settleWith(gated, "u:4", new Error("down"));
    expect(holdLines(engine)).toHaveLength(1);
    expect(gated.started).toEqual(["u:1", "u:2", "u:3", "u:4"]);

    await settleWith(gated, "u:2");
    await nextPass(engine);
    expect(records.map((record) => [record.unit.id, record.outcome])).toEqual([
      ["u:1", "failed"],
      ["u:3", "failed"],
      ["u:4", "failed"],
      ["u:2", "completed"],
    ]);
    expect(gated.started).toEqual(["u:1", "u:2", "u:3", "u:4"]);

    engine.drain.request();
    await loop;
  });
});

describe("the in-memory quarantine for units with no GitHub target", () => {
  test("K timeouts put the ref in ctx.quarantined, and the next pick is dropped", async () => {
    const hanging = hangingKind();
    const engine = concurrentEngine({ kinds: [hanging], concurrency: 1, env: quarantineEnv(2) });
    const loop = engine.loop();

    await waitUntil(
      () => engine.lines.some((line) => line.includes("quarantined in memory — dropped")),
      "the quarantined pick to be dropped",
    );

    expect(hanging.started).toEqual(["thread:1", "thread:1"]);
    expect(hanging.seen.at(-1)).toEqual(["thread:1"]);
    expect(
      engine.lines.some((line) =>
        line.includes("1 opaque thread(s) skipped (quarantined in memory)."),
      ),
    ).toBe(true);

    engine.drain.request();
    await loop;
  });

  test("sends one quarantined notice with no unit in it, only the ref (#1200)", async () => {
    const hanging = hangingKind();
    const receiver = noticeReceiver();
    const engine = concurrentEngine({
      kinds: [hanging],
      concurrency: 1,
      env: quarantineEnv(2),
      notices: receiver,
    });
    const loop = engine.loop();
    await waitUntil(
      () => engine.lines.some((line) => line.includes("quarantined in memory — dropped")),
      "the quarantined pick to be dropped",
    );
    engine.drain.request();
    await loop;

    expect(receiver.sent).toHaveLength(1);
    expect(receiver.sent[0]!.body).toMatchObject({
      event: "quarantined",
      kind: "opaque",
      ref: "thread:1",
      unit: null,
      commentUrl: null,
    });
    expect(receiver.sent[0]!.body["reason"]).toContain("2 times in a row");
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

    hanging.state.revision = "ts:2";
    engine.drain.tick();
    await waitUntil(() => drops() === 2, "the re-admitted unit to reach K again");

    expect(hanging.started).toHaveLength(4);
    expect(engine.lines.filter((line) => line.includes("timed out 1×"))).toHaveLength(2);

    engine.drain.request();
    await loop;
  });

  test("a ref that gains a GitHub target hands over to the label path at one", async () => {
    const hanging = hangingKind();
    hanging.state.offers = 2;
    const posted: { id: number; body: string }[] = [];
    const engine = concurrentEngine({
      kinds: [hanging],
      concurrency: 1,
      env: quarantineEnv(5),
      github: {
        prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "sha:abc" }),
        postUnitComment: (target, body) => {
          posted.push({ id: target.id, body });
          return undefined;
        },
      },
    });
    const loop = engine.loop();

    await waitUntil(() => hanging.started.length === 2, "the timeouts with no target");

    hanging.state.target = { objectType: "pr", id: 7 };
    hanging.state.offers = 1;
    engine.drain.tick();
    await waitUntil(() => posted.length > 0, "the first timeout marker");

    expect(posted[0]).toEqual({ id: 7, body: timeoutComment(1, 5) });
    expect(hanging.seen.every((refs) => refs.length === 0)).toBe(true);

    engine.drain.request();
    await loop;
  });
});

describe("a unit that throws before any agent run", () => {
  const FEATURE = 341;
  const MEMBER = 381;
  const BASELINE = "body:aabbcc";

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

  test("releases its claim with no counter comment, and never quarantines the ticket", async () => {
    const writes: string[] = [];
    const records: UnitRecordInput[] = [];
    let claimed = false;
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
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: BASELINE }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment issue #${target.id} ${body}`);
        },
        listReadyIssues: () => [anIssue(MEMBER, { labels: ["ready-for-agent"] })],
        issueGraphNode: (issueNumber) =>
          issueNumber === MEMBER
            ? graphNode(MEMBER, { parentNumber: FEATURE })
            : graphNode(issueNumber, { labels: ["phoebe:feature"] }),
        featureIntegrationPr: () => null,
        createFeatureBranch: () => {
          throw new Error("feature scaffolding exploded");
        },
      },
    });
    const loop = engine.loop();

    for (let run = 1; run <= 4; run++) {
      await waitUntil(() => records.length === run, `run ${run} to be recorded`);
      await settle();
      expect(records).toHaveLength(run);
      engine.drain.tick();
    }

    const claim = `add-label issue #${MEMBER} processing`;
    const release = `remove-label issue #${MEMBER} processing`;
    expect(writes).toEqual([claim, release, claim, release, claim, release, claim, release]);
    expect(records.map((record) => [record.outcome, record.quarantined])).toEqual([
      ["failed", false],
      ["failed", false],
      ["failed", false],
      ["failed", false],
    ]);
    expect(records[0]?.detail).toBe("feature scaffolding exploded");
    expect(
      engine.lines.filter((line) =>
        line.includes(`Released issue #${MEMBER} without counting a run`),
      ),
    ).toHaveLength(4);
    expect(engine.lines.some((line) => line.includes("failed in a row"))).toBe(false);

    engine.drain.request();
    await loop;
  });
});

describe("the 2026-12-01 DNS outage, replayed", () => {
  const TICKETS = [1014, 1015, 1016, 1017];
  const FETCH_ERROR =
    "Command failed: git fetch origin (exit 128)\n" +
    "fatal: unable to access 'https://github.com/JesusFilm/phoebe.git/': " +
    "Could not resolve host: github.com";

  function unreachableOrigin(): OriginHub {
    const hub: OriginHub = new Proxy({} as OriginHub, {
      get: (_target, method) => {
        if (method === "withOutput") return () => hub;
        if (method === "fetch") {
          return () => {
            throw new Error(FETCH_ERROR);
          };
        }
        return () => {
          throw new Error(`the origin hub's ${String(method)} was not expected`);
        };
      },
    });
    return hub;
  }

  test("every unit failing in git fetch origin quarantines none of the four tickets", async () => {
    const writes: string[] = [];
    const records: UnitRecordInput[] = [];
    const claimed = new Set<number>();
    const labelsOf = (n: number): string[] =>
      claimed.has(n) ? ["ready-for-agent", "processing"] : ["ready-for-agent"];
    const engine = concurrentEngine({
      kinds: [],
      concurrency: 2,
      workOrder: ["issues"],
      recordUnit: (record) => records.push(record),
      originHub: unreachableOrigin(),
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        addIssueLabel: (issueNumber, label) => {
          writes.push(`add-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed.add(issueNumber);
        },
        removeIssueLabel: (issueNumber, label) => {
          writes.push(`remove-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed.delete(issueNumber);
        },
        createLabel: () => {},
        listLabeledIssues: () =>
          TICKETS.filter((n) => claimed.has(n)).map((n) => anIssue(n, { labels: labelsOf(n) })),
        issueState: () => ({ state: "open", stateReason: null, closedAt: null }),
        issueLabels: labelsOf,
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "body:00" }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment ${target.objectType} #${target.id} ${body}`);
        },
        listReadyIssues: () => TICKETS.map((n) => anIssue(n, { labels: labelsOf(n) })),
        issueGraphNode: (n) => ({
          number: n,
          title: `Ticket ${n}`,
          labels: [],
          body: "",
          closed: false,
          parentNumber: null,
        }),
      },
    });
    const loop = engine.loop();

    for (let pass = 0; pass < 6; pass++) {
      await settle();
      engine.drain.tick();
    }
    await settle();

    expect(records.map((record) => record.unit.id)).toEqual(Array(7).fill("issue:1014"));
    expect(records.every((record) => record.outcome === "failed")).toBe(true);
    expect(records.every((record) => record.quarantined === false)).toBe(true);
    expect(records[0]?.detail).toBe(FETCH_ERROR);
    expect(writes.filter((write) => write.startsWith("comment"))).toEqual([]);
    expect(writes.filter((write) => write.includes(PHOEBE_QUARANTINE_LABEL))).toEqual([]);
    expect(claimed.size).toBe(0);
    expect(engine.lines.filter((line) => line.includes("issueGraphNode"))).toEqual([]);
    expect(engine.lines.filter((line) => line.includes("failed in a row"))).toEqual([]);

    engine.drain.request();
    await loop;
  });
});

describe("an issue-keyed run that ends with its claim on and no PR", () => {
  const TICKET = 12;
  const BASELINE = "body:aabbcc";

  function claimingEngine(opts: {
    state: "open" | "closed";
    priorMarkers: number;
    agentThenThrow?: { promptFile: string; spawnAgent: SpawnAgent; dataBase: string };
    agent?: {
      promptFile: string;
      spawnAgent: SpawnAgent;
      dataBase: string;
      kindTools?: readonly UnitToolDefinition[];
      runTools?: readonly UnitToolDefinition[];
    };
    unitToolGitHub?: UnitToolGitHub;
    notices?: NoticeReceiver;
  }) {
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
        promptFile:
          opts.agentThenThrow?.promptFile ?? opts.agent?.promptFile ?? "prompts/tickets.md",
        workspace: "scratch",
        unitKey: "issue",
        unitLabel: "tickets",
        ...(opts.agent?.kindTools !== undefined ? { mcpTools: opts.agent.kindTools } : {}),
        report: { noun: "ticket(s)", describe: (unit: { ref: string }) => unit.ref },
        fetch: () => Promise.resolve({}),
        select: () => ({
          unit: offered
            ? { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } }
            : null,
          skipped: [],
          total: offered ? 1 : 0,
        }),
        run: async (_unit: unknown, ctx: WorkKindRunCtx) => {
          offered = false;
          ctx.github.addIssueLabel(TICKET, "processing");
          if (opts.agent !== undefined) {
            await ctx.agent.run(
              opts.agent.runTools !== undefined ? { mcpTools: opts.agent.runTools } : {},
            );
            return;
          }
          if (opts.agentThenThrow === undefined) return;
          await ctx.agent.run();
          throw new Error("push rejected");
        },
      } as AnyWorkKindDefinition,
    };
    const engine = concurrentEngine({
      kinds: [{ kind }],
      concurrency: 1,
      notices: opts.notices,
      recordUnit: (record) => records.push(record),
      ...(opts.agentThenThrow !== undefined
        ? { spawnAgent: opts.agentThenThrow.spawnAgent, dataBase: opts.agentThenThrow.dataBase }
        : {}),
      ...(opts.agent !== undefined
        ? { spawnAgent: opts.agent.spawnAgent, dataBase: opts.agent.dataBase }
        : {}),
      ...(opts.unitToolGitHub !== undefined ? { unitToolGitHub: opts.unitToolGitHub } : {}),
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
          return `https://github.com/acme/widget/issues/${target.id}#issuecomment-${writes.length}`;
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
      `comment issue #${TICKET} ${unproductiveComment(1)}`,
    ]);

    engine.drain.request();
    await loop;
  });

  test("a quarantine sends one notice with the escalation comment, and a count does not (#1200)", async () => {
    for (const priorMarkers of [0, 2]) {
      const receiver = noticeReceiver();
      const { engine, writes, records } = claimingEngine({
        state: "open",
        priorMarkers,
        notices: receiver,
      });
      const loop = engine.loop();
      await waitUntil(() => records.length === 1, "the run to be recorded");
      engine.drain.request();
      await loop;

      if (priorMarkers === 0) {
        expect(receiver.sent).toEqual([]);
        continue;
      }
      expect(receiver.sent).toHaveLength(1);
      const { body } = receiver.sent[0]!;
      expect(body).toMatchObject({
        event: "quarantined",
        kind: "tickets",
        ref: `issue:${TICKET}`,
        unit: { type: "issue", number: TICKET },
        commentUrl: `https://github.com/acme/widget/issues/${TICKET}#issuecomment-${writes.length}`,
      });
      expect(body["reason"]).not.toContain("<!--");
      expect(writes.at(-1)).toContain(body["reason"]);
    }
  });

  test("the run that reaches K is the record that says quarantined", async () => {
    const { engine, writes, records } = claimingEngine({ state: "open", priorMarkers: 2 });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the run to be recorded");

    expect(records[0]).toMatchObject({ outcome: "unproductive", quarantined: true });
    expect(writes).toEqual([
      `add-label issue #${TICKET} processing`,
      `remove-label issue #${TICKET} processing`,
      `comment issue #${TICKET} ${unproductiveComment(3)}`,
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

  test("a run that throws after its agent ran is still counted toward quarantine", async () => {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "tickets-prompt.md");
    writeFileSync(promptFile, "Work the ticket.");
    const { engine, writes, records } = claimingEngine({
      state: "open",
      priorMarkers: 0,
      agentThenThrow: { promptFile, spawnAgent: silentAgent(), dataBase },
    });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the run to be recorded");

    expect(records[0]).toMatchObject({
      outcome: "failed",
      quarantined: false,
      detail: "push rejected",
    });
    expect(records[0]?.agentRuns).toHaveLength(1);
    expect(writes).toEqual([
      `add-label issue #${TICKET} processing`,
      `remove-label issue #${TICKET} processing`,
      `comment issue #${TICKET} ${unproductiveComment(1)}`,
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

  describe("an agent run's engine-hosted unit tools", () => {
    const TICKET = 12;

    type McpSight = { url: string; token: string; tools: string[]; replies: unknown[] };

    async function rpc(url: string, token: string, id: number, method: string, params?: unknown) {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      });
      return {
        status: response.status,
        body: response.status === 200 ? await response.json() : null,
      };
    }

    function mcpAgent(opts: {
      calls?: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>;
      init?: object;
      sights: McpSight[];
    }): SpawnAgent {
      return (_file, args, spawnOpts) => {
        const listeners = new Map<string, ((...a: never[]) => void)[]>();
        const on = (key: string, l: (...a: never[]) => void): void => {
          listeners.set(key, [...(listeners.get(key) ?? []), l]);
        };
        const emit = (key: string, ...a: unknown[]): void => {
          for (const l of listeners.get(key) ?? []) (l as (...x: unknown[]) => void)(...a);
        };
        const config = JSON.parse(
          readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"),
        ) as {
          mcpServers: { phoebe: { url: string } };
        };
        const sight: McpSight = {
          url: config.mcpServers.phoebe.url,
          token: spawnOpts.env["PHOEBE_MCP_TOKEN"]!,
          tools: [],
          replies: [],
        };
        opts.sights.push(sight);
        void (async () => {
          await Promise.resolve();
          if (opts.init !== undefined) {
            emit("stdout:data", Buffer.from(`${JSON.stringify(opts.init)}\n`));
            await new Promise((resolve) => setTimeout(resolve, 10));
            emit("child:close", 143);
            return;
          }
          const list = await rpc(sight.url, sight.token, 1, "tools/list");
          sight.tools = (
            list.body as { result: { tools: Array<{ name: string }> } }
          ).result.tools.map((tool) => tool.name);
          for (const [i, call] of (opts.calls ?? []).entries()) {
            const reply = await rpc(sight.url, sight.token, i + 2, "tools/call", call);
            sight.replies.push(reply.body);
          }
          emit("child:close", 0);
        })();
        return {
          stdout: { on: (event, l) => on(`stdout:${event}`, l as never) },
          stderr: { on: (event, l) => on(`stderr:${event}`, l as never) },
          stdin: { write: () => {}, end: () => {} },
          on: (event: string, l: (...a: never[]) => void) => on(`child:${event}`, l),
          kill: () => true,
        } as AgentChild;
      };
    }

    function toolGitHub(): { github: UnitToolGitHub; posted: string[] } {
      const posted: string[] = [];
      const unused = (): never => {
        throw new Error("not in this test");
      };
      return {
        posted,
        github: {
          issue: unused,
          pull: unused,
          comments: unused,
          checkRuns: unused,
          checkRunLog: unused,
          postComment: async (number, body) => {
            posted.push(`#${number} ${body}`);
            return `https://github.com/acme/widget/issues/${number}#issuecomment-${posted.length}`;
          },
          editIssueBody: unused,
          closeIssue: unused,
          createIssue: unused,
          addLabels: unused,
          retitlePull: unused,
          reviewThreads: unused,
          replyToReviewThread: unused,
          resolveReviewThread: unused,
          checkJob: unused,
          rerunFailedJobs: unused,
        },
      };
    }

    function promptIn(dataBase: string): string {
      const promptFile = join(dataBase, "tickets-prompt.md");
      writeFileSync(promptFile, "Work the ticket.");
      return promptFile;
    }

    test("mark_blocked parks the ticket with no marker in its comments, and the token dies with the run", async () => {
      const dataBase = tenantRoot();
      const sights: McpSight[] = [];
      const { github, posted } = toolGitHub();
      const receiver = noticeReceiver();
      const { engine, writes, records } = claimingEngine({
        state: "open",
        priorMarkers: 0,
        notices: receiver,
        unitToolGitHub: github,
        agent: {
          promptFile: promptIn(dataBase),
          dataBase,
          spawnAgent: mcpAgent({
            sights,
            calls: [{ name: "mark_blocked", arguments: { reason: "Pick the API." } }],
          }),
        },
      });
      const loop = engine.loop();
      await waitUntil(() => records.length === 1, "the run to be recorded");

      expect(sights[0]!.tools).toEqual(["get_unit", "get_thread", "mark_blocked"]);
      expect(posted).toEqual([`#${TICKET} Pick the API.\n\n${BLOCKED_MARKER}`]);
      expect(writes).toEqual([
        `add-label issue #${TICKET} processing`,
        `add-label issue #${TICKET} phoebe:blocked`,
        `remove-label issue #${TICKET} processing`,
        `comment issue #${TICKET} ${buildBlockedComment()}`,
      ]);
      expect(engine.lines.join("\n")).toContain(
        `Labelled issue #${TICKET} phoebe:blocked — its run called mark_blocked.`,
      );
      expect(engine.lines.join("\n")).toContain('[mcp] mark_blocked {"reason":"Pick the API."}');
      expect((await rpc(sights[0]!.url, sights[0]!.token, 9, "tools/list")).status).toBe(401);

      engine.drain.request();
      await loop;
      expect(
        receiver.sent.map(({ body }) => [body.event, body["reason"], body["commentUrl"]]),
      ).toEqual([
        [
          "blocked",
          "Pick the API.",
          `https://github.com/acme/widget/issues/${TICKET}#issuecomment-1`,
        ],
      ]);
    });

    test("a custom kind's tools and its run's tools are served beside the shared ones, bound to the unit", async () => {
      const dataBase = tenantRoot();
      const sights: McpSight[] = [];
      const seen: unknown[] = [];
      const tool = (name: string): UnitToolDefinition => ({
        name,
        description: `The ${name} tool.`,
        inputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
        handler: (args, ctx) => {
          seen.push({
            name,
            args,
            kind: ctx.kind,
            ref: ctx.ref,
            target: ctx.target,
            token: ctx.env["GH_TOKEN"],
          });
          return `${name} done`;
        },
      });
      const { engine, records } = claimingEngine({
        state: "closed",
        priorMarkers: 0,
        agent: {
          promptFile: promptIn(dataBase),
          dataBase,
          kindTools: [tool("post_digest")],
          runTools: [tool("send_page")],
          spawnAgent: mcpAgent({
            sights,
            calls: [
              { name: "post_digest", arguments: { n: 1 } },
              { name: "send_page", arguments: { n: 2 } },
            ],
          }),
        },
      });
      const loop = engine.loop();
      await waitUntil(() => records.length === 1, "the run to be recorded");

      expect(sights[0]!.tools).toEqual([
        "get_unit",
        "get_thread",
        "mark_blocked",
        "post_digest",
        "send_page",
      ]);
      const target = { objectType: "issue", id: TICKET };
      expect(seen).toEqual([
        {
          name: "post_digest",
          args: { n: 1 },
          kind: "tickets",
          ref: `issue:${TICKET}`,
          target,
          token: "t0",
        },
        {
          name: "send_page",
          args: { n: 2 },
          kind: "tickets",
          ref: `issue:${TICKET}`,
          target,
          token: "t0",
        },
      ]);
      expect(sights[0]!.replies[1]).toMatchObject({
        result: { content: [{ type: "text", text: "send_page done" }] },
      });

      engine.drain.request();
      await loop;
    });

    test("a run tool that shadows a shared one fails the unit before any agent starts", async () => {
      const dataBase = tenantRoot();
      const sights: McpSight[] = [];
      const { engine, records } = claimingEngine({
        state: "open",
        priorMarkers: 0,
        agent: {
          promptFile: promptIn(dataBase),
          dataBase,
          runTools: [
            {
              name: "get_unit",
              description: "Mine.",
              inputSchema: { type: "object" },
              handler: () => "",
            },
          ],
          spawnAgent: mcpAgent({ sights }),
        },
      });
      const loop = engine.loop();
      await waitUntil(() => records.length === 1, "the run to be recorded");

      expect(sights).toEqual([]);
      expect(records[0]).toMatchObject({ outcome: "failed", agentRuns: [] });
      expect(records[0]!.detail).toMatch(/already taken/);

      engine.drain.request();
      await loop;
    });

    test("an agent whose phoebe server failed to connect is a setup failure that releases the claim uncounted", async () => {
      const dataBase = tenantRoot();
      const sights: McpSight[] = [];
      const { engine, writes, records } = claimingEngine({
        state: "open",
        priorMarkers: 0,
        agent: {
          promptFile: promptIn(dataBase),
          dataBase,
          spawnAgent: mcpAgent({
            sights,
            init: {
              type: "system",
              subtype: "init",
              session_id: "s",
              mcp_servers: [{ name: "phoebe", status: "failed" }],
            },
          }),
        },
      });
      const loop = engine.loop();
      await waitUntil(() => records.length === 1, "the run to be recorded");

      expect(records[0]).toMatchObject({ outcome: "failed", quarantined: false, agentRuns: [] });
      expect(records[0]!.detail).toMatch(/"phoebe" did not connect/);
      expect(writes).toEqual([
        `add-label issue #${TICKET} processing`,
        `remove-label issue #${TICKET} processing`,
      ]);

      engine.drain.request();
      await loop;
    });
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

    await gated.release("u:1");
    await settle();
    expect(idleLines()).toHaveLength(1);

    engine.drain.tick();
    await settle();
    engine.drain.tick();
    await settle();
    expect(idleLines()).toHaveLength(1);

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

    reason.text = "the reporter answered";
    engine.drain.tick();
    await settle();
    expect(skips()).toHaveLength(2);
    expect(skips().at(-1)).toContain("1 digest(s) skipped (the reporter answered).");

    engine.drain.request();
    await loop;
  });
});

function callSetPrDescription(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  description: PrDescription,
): Promise<unknown> {
  const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8")) as {
    mcpServers: { phoebe: { url: string } };
  };
  return fetch(config.mcpServers.phoebe.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env["PHOEBE_MCP_TOKEN"]!}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "set_pr_description", arguments: description },
    }),
  });
}

describe("PR titles under the repository's title rule", () => {
  const COMMITLINT = {
    "commitlint.config.js": "module.exports = { extends: ['@vidavidorra/commitlint-config'] }\n",
  };
  const TINYPOOL_MARKER =
    "<!-- phoebe-dependencies bundle=npm%3Asecurity%3Atinypool fingerprint=9e3e659e684a -->";

  function quietAgent(): SpawnAgent {
    return () => {
      const listeners = new Map<string, ((...args: never[]) => void)[]>();
      const on = (key: string, listener: (...args: never[]) => void): void => {
        listeners.set(key, [...(listeners.get(key) ?? []), listener]);
      };
      const child: AgentChild = {
        stdout: { on: (event, l) => on(`stdout:${event}`, l as never) },
        stderr: { on: (event, l) => on(`stderr:${event}`, l as never) },
        stdin: { write: () => {}, end: () => {} },
        on: (event: string, l) => on(`child:${event}`, l as never),
      };
      queueMicrotask(() => {
        for (const listener of listeners.get("child:close") ?? []) {
          (listener as (code: number) => void)(0);
        }
      });
      return child;
    };
  }

  describe("the title sweep", () => {
    function titleCycle(github: GitHubStubOverrides, files: Record<string, string>) {
      return runCycle({
        env: { GH_TOKEN: "a-token" },
        config: { workOrder: ["checks"] },
        shas: { main: MAIN_HEAD },
        files,
        github: {
          openPrs: () => [],
          listQuarantinedPrs: () => [],
          resolveLogin: () => PHOEBE_LOGIN,
          newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
          ...github,
        },
        run: { runOnce: true, dryRun: false },
      });
    }

    test("retitles Phoebe's PR whose title breaks the commitlint rule, and leaves a passing one", async () => {
      const writes: string[] = [];
      const result = await titleCycle(
        {
          listOwnOpenPrs: () => [
            {
              number: asPrNumber(10670),
              title: "Phoebe: security override for tinypool (npm)",
              headRefName: issueBranch(10655),
              body: `Closes #10655\n\n${TINYPOOL_MARKER}`,
            },
            {
              number: asPrNumber(10659),
              title: "chore(deps): update npm security dependencies (fast-xml-parser)",
              headRefName: issueBranch(10648),
              body: "Closes #10648",
            },
          ],
          retitlePr: (prNumber, title) => {
            writes.push(`${prNumber} ${title}`);
          },
        },
        COMMITLINT,
      );

      expect(writes).toEqual(["10670 fix(deps): security override for tinypool (npm)"]);
      expect(result.lines).toContain(
        `${TAG} Retitled PR #10670 from "Phoebe: security override for tinypool (npm)" to ` +
          `"fix(deps): security override for tinypool (npm)", the title rule in commitlint.config.js.`,
      );
    });

    test("lists no PR in a repository with no title rule", async () => {
      let listed = false;
      await titleCycle(
        {
          recentMergedPrTitles: () => ["Add a widget", "Phoebe: fix the widget"],
          listOwnOpenPrs: () => {
            listed = true;
            return [];
          },
        },
        { "README.md": "# widget\n" },
      );

      expect(listed).toBe(false);
    });
  });

  describe("an issue run's PR", () => {
    function describingAgent(description: { title: string; body: string }): SpawnAgent {
      return (file, args, spawnOpts) => {
        const child = quietAgent()(file, args, spawnOpts);
        const close = child.on.bind(child);
        const called = callSetPrDescription(args, spawnOpts.env, description);
        let onClose: ((code: number) => void) | null = null;
        void called.then(() => onClose?.(0));
        return {
          ...child,
          on: (event: string, listener: (...a: never[]) => void) => {
            if (event === "close") onClose = listener as (code: number) => void;
            else close(event as never, listener as never);
            return child;
          },
        } as AgentChild;
      };
    }

    async function issueRun(opts: {
      files: Record<string, string>;
      agentOpened: { number: number; title: string } | null;
      openBeforeRun?: boolean;
      description?: { title: string; body: string };
    }): Promise<{
      created: string[];
      retitled: string[];
      prompts: string[];
      opened: Array<{ title: string; body: string; base: string }>;
      writes: string[];
      lines: string[];
    }> {
      const dataBase = tenantRoot();
      const promptFile = join(dataBase, "issue-prompt.md");
      writeFileSync(promptFile, "Work #{{ISSUE_NUMBER}}.\n{{PR_TITLE_RULES}}\n");
      const created: string[] = [];
      const retitled: string[] = [];
      const prompts: string[] = [];
      const opened: Array<{ title: string; body: string; base: string }> = [];
      const writes: string[] = [];
      let finds = 0;
      const agent =
        opts.description === undefined ? quietAgent() : describingAgent(opts.description);
      const result = await runCycle({
        config: {
          workOrder: ["issues"],
          installCommand: "true",
          creditIssueAuthor: false,
          promptFiles: { issue: promptFile },
        },
        dataBase,
        files: opts.files,
        materializeWorktrees: true,
        shas: {
          main: MAIN_HEAD,
          ...(opts.openBeforeRun === true ? { [issueBranch(7)]: sha("bb") } : {}),
        },
        behind: { main: 1 },
        spawnAgent: (file, args, spawnOpts) => {
          const child = agent(file, args, spawnOpts);
          return {
            ...child,
            stdin: {
              write: (chunk: string) => {
                prompts.push(String(chunk));
                return true;
              },
              end: () => {},
            },
          };
        },
        github: {
          listReadyIssues: () => [anIssue(7, { title: "Fix the widget crash on save" })],
          issueLabels: () => ["ready-for-agent"],
          addIssueLabel: () => {},
          removeIssueLabel: () => {},
          findIssuePr: () => {
            finds += 1;
            return (finds === 1 && opts.openBeforeRun !== true) || opts.agentOpened === null
              ? null
              : asPrNumber(opts.agentOpened.number);
          },
          createPr: (pr) => {
            created.push(pr.title);
          },
          createPullRequest: (pr) => {
            opened.push({ title: pr.title, body: pr.body, base: pr.base });
            return asPrNumber(71);
          },
          postUnitComment: (target, body) => {
            writes.push(`comment ${target.objectType} #${target.id} ${body}`);
          },
          prBody: () => "Closes #7\n\nFirst pass.",
          updatePrBody: (prNumber, body) => {
            writes.push(`body #${prNumber} ${body}`);
          },
          prTitle: () => opts.agentOpened?.title ?? "",
          retitlePr: (prNumber, title) => {
            retitled.push(`${prNumber} ${title}`);
          },
          postPrComment: () => {},
          recentMergedPrTitles: () => [],
          resolveLogin: () => PHOEBE_LOGIN,
          newestUnitMarkerAuthor: () => PHOEBE_LOGIN,
        },
        env: { GH_TOKEN: "t" },
        inContainer: true,
        run: { runOnce: true, dryRun: false },
      });
      return { created, retitled, prompts, opened, writes, lines: result.lines };
    }

    test("is opened under a conventional title when the repository lints titles", async () => {
      const { created } = await issueRun({ files: COMMITLINT, agentOpened: null });
      expect(created).toEqual(["fix: fix the widget crash on save"]);
    });

    test("keeps the Phoebe title when the repository has no rule", async () => {
      const { created } = await issueRun({
        files: { "README.md": "# widget\n" },
        agentOpened: null,
      });
      expect(created).toEqual(["Phoebe: Fix the widget crash on save (#7)"]);
    });

    test("the agent's prompt carries the repository's title rules", async () => {
      const { prompts } = await issueRun({ files: COMMITLINT, agentOpened: null });
      expect(prompts.join("\n")).toContain("checks PR titles against Conventional Commits");
    });

    test("an agent-opened PR with a Phoebe title is retitled to the rule", async () => {
      const { created, retitled } = await issueRun({
        files: COMMITLINT,
        agentOpened: { number: 70, title: "Phoebe: Fix the widget crash on save" },
      });
      expect(created).toEqual([]);
      expect(retitled).toEqual(["70 fix: fix the widget crash on save"]);
    });

    test("a run that makes no commits still retitles the PR already open for the issue", async () => {
      const { created, retitled } = await issueRun({
        files: COMMITLINT,
        agentOpened: { number: 70, title: "Phoebe: Fix the widget crash on save" },
        openBeforeRun: true,
      });
      expect(created).toEqual([]);
      expect(retitled).toEqual(["70 fix: fix the widget crash on save"]);
    });

    test("set_pr_description opens the PR with the agent's words and links it from the issue", async () => {
      const { created, opened, writes, lines } = await issueRun({
        files: COMMITLINT,
        agentOpened: null,
        description: { title: "fix(widget): stop the crash on save", body: "Guarded the save." },
      });
      expect(created).toEqual([]);
      expect(opened).toEqual([
        {
          title: "fix(widget): stop the crash on save",
          body: "Closes #7\n\nGuarded the save.",
          base: "main",
        },
      ]);
      expect(writes).toEqual(["comment issue #7 Addressed by Phoebe: #71"]);
      expect(lines.join("\n")).toContain("[mcp] set_pr_description");
    });

    test("an agent title that breaks the rule gives way to the engine's", async () => {
      const { opened } = await issueRun({
        files: COMMITLINT,
        agentOpened: null,
        description: { title: "Stop the crash", body: "Closes #7" },
      });
      expect(opened.map((pr) => [pr.title, pr.body])).toEqual([
        ["fix: fix the widget crash on save", "Closes #7"],
      ]);
    });

    test("set_pr_description on an issue whose PR is open rewrites that PR's body", async () => {
      const { opened, writes, retitled } = await issueRun({
        files: { "README.md": "# widget\n" },
        agentOpened: { number: 70, title: "Phoebe: Fix the widget crash on save" },
        openBeforeRun: true,
        description: { title: "Stop the crash on save", body: "Second pass." },
      });
      expect(opened).toEqual([]);
      expect(writes).toEqual(["body #70 Closes #7\n\nSecond pass."]);
      expect(retitled).toEqual(["70 Stop the crash on save"]);
    });

    test("an agent-opened PR whose title passes is left alone", async () => {
      const { retitled } = await issueRun({
        files: COMMITLINT,
        agentOpened: { number: 70, title: "fix(widget): stop the crash on save" },
      });
      expect(retitled).toEqual([]);
    });
  });
});

describe("the review tour in an issue run's PR", () => {
  const git: GitRunner = (args, gitOpts) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
      encoding: "utf8",
      stdio: "pipe",
      ...(gitOpts?.cwd ? { cwd: gitOpts.cwd } : {}),
    }) as unknown as string;

  const describingAgent = (
    files: Record<string, string>,
    description: PrDescription,
    committed: string[],
    whileRunning: () => void,
  ): SpawnAgent => {
    return (_file, args, spawnOpts) => {
      const closing: ((code: number) => void)[] = [];
      const commit = (): void => {
        if (Object.keys(files).length === 0) return;
        const cwd = String(spawnOpts.cwd);
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(join(cwd, path, ".."), { recursive: true });
          writeFileSync(join(cwd, path), text);
        }
        git(["add", "-A"], { cwd });
        git(["commit", "--quiet", "-m", "agent work"], { cwd });
        committed.push(git(["rev-parse", "HEAD"], { cwd }).trim());
      };
      queueMicrotask(() => {
        commit();
        whileRunning();
        void callSetPrDescription(args, spawnOpts.env, description).then(() =>
          closing.forEach((close) => close(0)),
        );
      });
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        stdin: { write: () => {}, end: () => {} },
        on: (event: string, listener: (...a: never[]) => void) => {
          if (event === "close") closing.push(listener as (code: number) => void);
        },
      } as unknown as AgentChild;
    };
  };

  async function tourRun(opts: {
    description: PrDescription;
    files?: Record<string, string>;
    credit?: boolean;
    openPr?: { base: string };
    blocker?: { files: Record<string, string>; stacking?: "unavailable" };
    pushedMeanwhile?: Record<string, string>;
    branchHeadFails?: boolean;
  }) {
    const dataBase = tenantRoot();
    const paths = derivePaths(minimalUser().repoSlug, dataBase);
    const origin = join(dataBase, "origin.git");
    const seed = join(dataBase, "seed");
    const commitOn = (branch: string, files: Record<string, string>): void => {
      git(["checkout", "--quiet", "-B", branch], { cwd: seed });
      for (const [path, text] of Object.entries(files)) writeFileSync(join(seed, path), text);
      git(["add", "-A"], { cwd: seed });
      git(["commit", "--quiet", "-m", branch], { cwd: seed });
      git(["push", "--quiet", "origin", `HEAD:${branch}`], { cwd: seed });
    };
    git(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    git(["clone", "--quiet", origin, seed]);
    commitOn("main", { "README.md": "hello\n" });
    if (opts.blocker !== undefined) commitOn(issueBranch(3), opts.blocker.files);
    if (opts.openPr !== undefined) commitOn(issueBranch(7), { "first.txt": "1\n2\n" });
    mkdirSync(join(dataBase, minimalUser().repoSlug), { recursive: true });
    git(["clone", "--quiet", origin, paths.repoDir]);

    const promptFile = join(dataBase, "issue-prompt.md");
    writeFileSync(promptFile, "Work #{{ISSUE_NUMBER}}.");
    const userConfig = {
      installCommand: "true",
      creditIssueAuthor: opts.credit ?? false,
      promptFiles: { issue: promptFile },
    };
    const config = resolveConfig({ ...minimalUser(), ...userConfig }, { dataBase });
    const bodies: string[] = [];
    const committed: string[] = [];
    const records: UnitRecordInput[] = [];
    let ready = [
      anIssue(7, {
        title: "Fix the widget",
        ...(opts.blocker !== undefined ? { body: "Blocked by #3" } : {}),
      }),
    ];
    const openPr = opts.openPr;
    let createdPr: PrNumber | null = null;
    let prBase = openPr?.base ?? "main";
    const hub = createOriginHub(config, true, git);
    const failingHead = (from: OriginHub): OriginHub => ({
      ...from,
      branchHead: (branch) => {
        if (branch === issueBranch(7)) throw new Error("ls-remote timed out");
        return from.branchHead(branch);
      },
      withOutput: (echo) => failingHead(from.withOutput(echo)),
    });
    const originHub = opts.branchHeadFails ? failingHead(hub) : hub;
    const engine = concurrentEngine({
      kinds: [],
      workOrder: ["issues"],
      concurrency: 1,
      dataBase,
      config: userConfig,
      git: () => git,
      originHub,
      spawnAgent: describingAgent(opts.files ?? {}, opts.description, committed, () => {
        if (opts.pushedMeanwhile !== undefined) commitOn(issueBranch(7), opts.pushedMeanwhile);
      }),
      recordUnit: (record) => records.push(record),
      github: {
        listReadyIssues: () => ready,
        blockerPrState: (issueNumber) => ({
          hasOpenPr: issueNumber === 3,
          openPrNumber: asPrNumber(30),
          hasMergedPr: false,
        }),
        issueLabels: () => ["ready-for-agent"],
        addIssueLabel: () => {
          ready = [];
        },
        removeIssueLabel: () => {},
        findIssuePr: () => (openPr === undefined ? createdPr : asPrNumber(70)),
        currentMergeInfo: () => ({ baseRefName: asBranchRef(prBase) }) as never,
        createPullRequest: (pr) => {
          bodies.push(pr.body);
          prBase = pr.base;
          createdPr = asPrNumber(71);
          return createdPr;
        },
        retargetPr: (_prNumber, base) => {
          prBase = base;
        },
        updatePrBody: (_prNumber, body) => {
          bodies.push(body);
        },
        prBody: () => bodies.at(-1) ?? "",
        prTitle: () => "Fix the widget",
        retitlePr: () => {},
        postPrComment: () => {},
        prCommentBodies: () => [],
        postUnitComment: () => {},
        stackPrOnto: () =>
          (opts.blocker?.stacking === "unavailable"
            ? { stacked: false, reason: "stacks are off" }
            : { stacked: true, stackNumber: 1 }) as never,
        recentMergedPrTitles: () => [],
        issueAuthorLogin: () => "octocat",
        lookupUser: () => ({ login: "octocat", id: 583231, type: "User" }) as never,
      },
    });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the unit to finish");
    engine.drain.request();
    await loop;
    expect(records[0]).toMatchObject({ outcome: "completed" });
    expect(bodies).toHaveLength(opts.blocker?.stacking === "unavailable" ? 2 : 1);
    const pushed = git(["rev-parse", issueBranch(7)], { cwd: origin }).trim();
    const body = bodies.at(-1)!;
    return {
      bodies,
      body,
      committed,
      pushed,
      links: [...body.matchAll(/^\d+\. .*\/blob\/(\w+)\/(\S+)\?plain=1(#L\d+)\): (.+)$/gm)].map(
        (m) => m.slice(1),
      ),
      dropped: engine.lines.filter((line) => line.includes("Dropped review tour stop")),
      lines: engine.lines,
    };
  }

  test("links the stops in order at the pushed commit, after the engine credits the issue's author", async () => {
    const { body, committed, pushed, links, dropped } = await tourRun({
      credit: true,
      files: { "src/a.ts": "1\n2\n3\n", "src/b.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7\n\nGuarded the save.",
        tour: [
          { path: "src/b.ts", line: 1, note: "The guard." },
          { path: "src/a.ts", line: 3, note: "Three tries." },
          { path: "src/a.ts", line: 1, note: "No lock." },
        ],
      },
    });
    expect(pushed).not.toBe(committed[0]);
    expect(links).toEqual([
      [pushed, "src/b.ts", "#L1", "The guard."],
      [pushed, "src/a.ts", "#L3", "Three tries."],
      [pushed, "src/a.ts", "#L1", "No lock."],
    ]);
    expect(body).toMatch(/^Closes #7\n\nGuarded the save\.\n\n## Review tour\n/);
    expect(body).toContain(`[\`${pushed.slice(0, 7)}\`]`);
    expect(dropped).toEqual([]);
  });

  test("drops the stops that do not hold up, logs each reason, and renders no empty section", async () => {
    const { body, dropped } = await tourRun({
      files: { "a.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [
          { path: "README.md", line: 1, note: "Untouched." },
          { path: "a.ts", line: 2, note: "Past the end." },
        ],
      },
    });
    expect(body).toBe("Closes #7");
    expect(dropped.map((line) => line.split("Dropped review tour stop ")[1])).toEqual([
      "README.md:1: the pull request does not change that file.",
      "a.ts:2: the file has 1 line(s).",
    ]);
  });

  test("on a stacked pull request, the blocker's own changes are not this one's", async () => {
    const { links, dropped } = await tourRun({
      blocker: { files: { "blocker.txt": "1\n" } },
      files: { "a.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [
          { path: "blocker.txt", line: 1, note: "The blocker's." },
          { path: "a.ts", line: 1, note: "Ours." },
        ],
      },
    });
    expect(links.map(([, path]) => path)).toEqual(["a.ts"]);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain("blocker.txt:1: the pull request does not change that file");
  });

  test("rebuilds the tour against the default branch when stacking falls back and retargets the PR", async () => {
    const { bodies, links, dropped } = await tourRun({
      blocker: { files: { "README.md": "changed\n" }, stacking: "unavailable" },
      files: { "README.md": "hello\n", "own.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [
          { path: "README.md", line: 1, note: "Restored." },
          { path: "own.ts", line: 1, note: "Ours." },
        ],
      },
    });
    expect(bodies[0]).toContain("README.md:1");
    expect(links.map(([, path]) => path)).toEqual(["own.ts"]);
    expect(dropped).toEqual([
      expect.stringContaining("README.md:1: the pull request does not change that file"),
    ]);
  });

  test("opens the PR without a tour when reading the branch head on origin fails", async () => {
    const { body, lines } = await tourRun({
      branchHeadFails: true,
      files: { "a.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [{ path: "a.ts", line: 1, note: "Ours." }],
      },
    });
    expect(body).toBe("Closes #7");
    expect(lines).toContainEqual(expect.stringContaining("ls-remote timed out"));
  });

  test("a later run's tour covers the whole open PR, at the branch head on origin when it adds no commits", async () => {
    const { committed, pushed, links } = await tourRun({
      openPr: { base: "main" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [{ path: "first.txt", line: 2, note: "From the first run." }],
      },
    });
    expect(committed).toEqual([]);
    expect(links).toEqual([[pushed, "first.txt", "#L2", "From the first run."]]);
  });

  test("a run with no commits links the head someone pushed while it ran", async () => {
    const { pushed, links } = await tourRun({
      openPr: { base: "main" },
      pushedMeanwhile: { "second.txt": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [{ path: "second.txt", line: 1, note: "Theirs." }],
      },
    });
    expect(links).toEqual([[pushed, "second.txt", "#L1", "Theirs."]]);
  });

  test("a later run judges changes against the base the open PR has now", async () => {
    const { links } = await tourRun({
      openPr: { base: issueBranch(3) },
      blocker: { files: { "blocker.txt": "1\n" } },
      files: { "a.ts": "1\n" },
      description: {
        title: "Fix the widget",
        body: "Closes #7",
        tour: [
          { path: "blocker.txt", line: 1, note: "The blocker's." },
          { path: "a.ts", line: 1, note: "Ours." },
        ],
      },
    });
    expect(links.map(([, path]) => path)).toEqual(["a.ts"]);
  });

  test("a later description with no tour writes a body without the section", async () => {
    const { body } = await tourRun({
      openPr: { base: "main" },
      files: { "a.ts": "1\n" },
      description: { title: "Fix the widget", body: "Closes #7\n\nSecond pass." },
    });
    expect(body).toBe("Closes #7\n\nSecond pass.");
  });
});

describe("a PR unit whose push throws after its agent ran (#1025)", () => {
  const PR = 10662;
  const HEAD = "b7d6b34";
  const PUSH_ERROR = "Command failed: git push origin phoebe/issue-10649 (exit 1)";

  function pushFailingEngine(opts: {
    agentRuns: boolean;
    github?: boolean;
    refusesComments?: boolean;
    notices?: NoticeReceiver;
  }) {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "fixer-prompt.md");
    writeFileSync(promptFile, "Fix the PR.");
    const writes: string[] = [];
    const comments: { body: string; createdAt: string; authorLogin: string | null }[] = [];
    const records: UnitRecordInput[] = [];
    const labels = new Set<string>();
    let runs = 0;
    const kind: LoadedCustomKind = {
      name: "fixer",
      options: undefined,
      definition: {
        name: "fixer",
        oneShotEligible: true,
        promptFile,
        workspace: "scratch",
        report: { noun: "PR(s)", describe: (unit: { ref: string }) => `fixer ${unit.ref}` },
        fetch: () => Promise.resolve({}),
        select: (_gathered: unknown, ctx) => {
          const held = labels.has(PHOEBE_QUARANTINE_LABEL) || ctx.quarantined.has(`pr:${PR}`);
          return {
            unit:
              held || runs >= 3 || ctx.inFlight.has(`pr:${PR}`)
                ? null
                : {
                    ref: `pr:${PR}`,
                    ...(opts.github === false ? {} : { github: { objectType: "pr", id: PR } }),
                  },
            skipped: held ? [{ reason: "quarantined", count: 1 }] : [],
            total: 1,
          };
        },
        run: async (_unit: unknown, ctx: WorkKindRunCtx) => {
          runs += 1;
          if (opts.agentRuns) await ctx.agent.run();
          throw new Error(PUSH_ERROR);
        },
      } as AnyWorkKindDefinition,
    };
    const engine = concurrentEngine({
      kinds: [{ kind }],
      concurrency: 1,
      dataBase,
      spawnAgent: silentAgent(),
      notices: opts.notices,
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" },
      recordUnit: (record) => records.push(record),
      github: {
        prTimeoutInputs: () => ({
          comments: [...comments],
          extraActivityAt: "2026-12-01T00:00:00Z",
          baseline: HEAD,
        }),
        addUnitLabel: (target, label) => {
          labels.add(label);
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          if (opts.refusesComments) throw commentRefused();
          comments.push({
            body,
            createdAt: `2026-12-01T01:1${comments.length}:00Z`,
            authorLogin: PHOEBE_LOGIN,
          });
          writes.push(`comment ${target.objectType} #${target.id} ${body}`);
        },
      },
    });
    return { engine, writes, records, runs: () => runs };
  }

  const failedComment = (count: number) =>
    buildUnitTimeoutComment({ count, k: 2, cause: "failed" });

  test("is quarantined after one failure when its PR refuses the comment that counts it", async () => {
    const receiver = noticeReceiver();
    const { engine, writes, records, runs } = pushFailingEngine({
      agentRuns: true,
      refusesComments: true,
      notices: receiver,
    });
    const loop = engine.loop();
    await waitUntil(() => records.length === 1, "the failed run");
    engine.drain.tick();
    await settle();

    expect(runs()).toBe(1);
    expect(records[0]?.quarantined).toBe(true);
    expect(writes).toEqual([`add-label pr #${PR} ${PHOEBE_QUARANTINE_LABEL}`]);

    engine.drain.request();
    await loop;
    expect(receiver.sent).toHaveLength(1);
    expect(receiver.sent[0]!.body).toMatchObject({
      event: "quarantined",
      unit: { type: "pr", number: PR, url: `https://github.com/acme/widget/pull/${PR}` },
      commentUrl: null,
    });
    expect(receiver.sent[0]!.body["reason"]).toContain("GitHub refuses comments");
  });

  test("a receiver that never answers changes neither the outcomes nor the count (#1200)", async () => {
    const receiver = noticeReceiver({ answer: () => new Promise(() => {}), timeoutMs: 60_000 });
    const { engine, writes, records, runs } = pushFailingEngine({
      agentRuns: true,
      notices: receiver,
    });
    const loop = engine.loop();
    await waitUntil(() => receiver.sent.length === 1, "the notice to be tried");

    expect(runs()).toBe(2);
    expect(records.map((record) => [record.outcome, record.quarantined])).toEqual([
      ["failed", false],
      ["failed", true],
    ]);
    expect(writes).toContain(`add-label pr #${PR} ${PHOEBE_QUARANTINE_LABEL}`);
    expect(writes).toHaveLength(4);

    engine.drain.request();
    await loop;
  });

  test("counts each failure, quarantines at K, and is not picked again", async () => {
    const { engine, writes, records, runs } = pushFailingEngine({ agentRuns: true });
    const loop = engine.loop();
    await waitUntil(() => records.length === 2, "two failed runs");
    engine.drain.tick();
    await settle();
    engine.drain.tick();
    await settle();

    expect(runs()).toBe(2);
    expect(records.map((record) => [record.outcome, record.quarantined, record.detail])).toEqual([
      ["failed", false, PUSH_ERROR],
      ["failed", true, PUSH_ERROR],
    ]);
    expect(writes).toEqual([
      `comment pr #${PR} ${failedComment(1)}`,
      `comment pr #${PR} ${failedComment(2)}`,
      `add-label pr #${PR} ${PHOEBE_QUARANTINE_LABEL}`,
      `comment pr #${PR} ` +
        buildQuarantineComment({ kind: "fixer", id: PR, k: 2, baseline: HEAD, cause: "failed" }),
    ]);
    expect(engine.lines.some((line) => line.includes("fixer pr:10662 failed — 1 of 2"))).toBe(true);
    expect(
      engine.lines.some((line) =>
        line.includes(
          `fixer pr:${PR} failed 2× in a row, so PR #${PR} is labelled ` +
            `${PHOEBE_QUARANTINE_LABEL} and will not be retried. It is eligible again once a ` +
            `new commit moves its head past ${HEAD}, or once someone removes the label.`,
        ),
      ),
    ).toBe(true);

    engine.drain.request();
    await loop;
  });

  test("a failure before any agent ran is not counted", async () => {
    const { engine, writes, records } = pushFailingEngine({ agentRuns: false });
    const loop = engine.loop();
    await waitUntil(() => records.length === 3, "three failed runs");

    expect(records.every((record) => !record.quarantined)).toBe(true);
    expect(writes).toEqual([]);

    engine.drain.request();
    await loop;
  });

  test("with no GitHub target, K failures quarantine it in memory", async () => {
    const { engine, writes, records, runs } = pushFailingEngine({
      agentRuns: true,
      github: false,
    });
    const loop = engine.loop();
    await waitUntil(() => records.length === 2, "two failed runs");
    engine.drain.tick();
    await settle();

    expect(runs()).toBe(2);
    expect(records.map((record) => record.quarantined)).toEqual([false, true]);
    expect(writes).toEqual([]);
    expect(
      engine.lines.some((line) =>
        line.includes(`fixer pr:${PR} failed 2× — the unit carries no GitHub target`),
      ),
    ).toBe(true);

    engine.drain.request();
    await loop;
  });
});

describe("a unit's step-ups after bad runs (#1170)", () => {
  const ID = 77;
  const FIRST = "claude-sonnet-5-6";
  const STEP_UPS = [
    { model: "claude-opus-5-6" },
    { model: "claude-opus-5-6", effort: "high" },
  ] as const;
  type End = "throw" | "return" | "hang";

  function steppingEngine(opts: {
    target: "pr" | "issue" | "none";
    ends: readonly End[];
    declared?: "block" | "definition" | "nowhere";
    env?: NodeJS.ProcessEnv;
    priorMarker?: number;
    beforeRun?: (
      run: number,
      thread: { say: (author: string) => void; commit: () => void },
    ) => void;
    readFails?: boolean;
  }) {
    const dataBase = tenantRoot();
    const promptFile = join(dataBase, "stepper-prompt.md");
    writeFileSync(promptFile, "Work the unit.");
    const declared = opts.declared ?? "block";
    const comments: { body: string; createdAt: string; authorLogin: string | null }[] = [];
    let minute = 0;
    let headAt = "2026-01-01T00:00:00Z";
    const now = (): string => `2026-12-01T01:${String(++minute).padStart(2, "0")}:00Z`;
    const say = (authorLogin: string, body = "Try again."): void => {
      comments.push({ body, createdAt: now(), authorLogin });
    };
    if (opts.priorMarker !== undefined) {
      say(PHOEBE_LOGIN, buildUnitTimeoutMarker(opts.priorMarker));
    }
    const records: UnitRecordInput[] = [];
    const spawned: string[] = [];
    let reads = 0;
    let runs = 0;
    let claimed = false;
    const github =
      opts.target === "none" ? {} : { github: { objectType: opts.target, id: ID } as const };
    const readThread = () => {
      reads += 1;
      if (opts.readFails === true) throw new Error("GitHub is down");
      return { comments: [...comments], extraActivityAt: headAt, baseline: "b" };
    };
    const definition = {
      name: "stepper",
      oneShotEligible: true,
      promptFile,
      workspace: "scratch",
      ...(opts.target === "issue" ? { unitKey: "issue", unitLabel: "stepper" } : {}),
      ...(declared === "definition" ? { model: FIRST, stepUps: STEP_UPS } : {}),
      report: { noun: "unit(s)", describe: (unit: { ref: string }) => `stepper ${unit.ref}` },
      fetch: () => Promise.resolve({}),
      select: (_gathered: unknown, ctx: WorkKindCtx) => ({
        unit:
          runs < opts.ends.length && !ctx.inFlight.has("u:1") && !ctx.quarantined.has("u:1")
            ? { ref: "u:1", ...github }
            : null,
        skipped: [],
        total: 1,
      }),
      run: async (_unit: unknown, ctx: WorkKindRunCtx) => {
        const end = opts.ends[runs]!;
        runs += 1;
        claimed = true;
        await ctx.agent.run();
        if (end === "throw") throw new Error("push rejected");
        if (end === "hang") await new Promise<void>(() => {});
      },
    } as unknown as AnyWorkKindDefinition;
    const agent = silentAgent();
    const engine = concurrentEngine({
      kinds: [{ kind: { name: "stepper", options: undefined, definition } }],
      concurrency: 1,
      dataBase,
      config: {
        workKinds: {
          stepper: {
            path: "./stepper.ts",
            ...(declared === "definition" ? {} : { model: FIRST }),
            ...(declared === "block" ? { stepUps: STEP_UPS } : {}),
          },
        },
      },
      spawnAgent: (file, args, spawnOpts) => {
        const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "-");
        spawned.push(`${flag("--model")} ${flag("--effort")}`);
        return agent(file, args, spawnOpts);
      },
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "4", ...opts.env },
      recordUnit: (record) => {
        records.push(record);
        opts.beforeRun?.(runs + 1, {
          say,
          commit: () => {
            headAt = now();
          },
        });
      },
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        listLabeledIssues: () => [],
        issueState: () => ({ state: "open", stateReason: null, closedAt: null }),
        issueLabels: () => (claimed ? ["stepper", "processing"] : ["stepper"]),
        removeIssueLabel: () => {
          claimed = false;
        },
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        prTimeoutInputs: readThread,
        issueTimeoutInputs: readThread,
        addUnitLabel: () => {},
        postUnitComment: (_target, body) => {
          say(PHOEBE_LOGIN, body);
          return undefined;
        },
      },
    });
    const finish = async (): Promise<void> => {
      const loop = engine.loop();
      for (let done = 1; done <= opts.ends.length; done++) {
        await waitUntil(() => records.length >= done, `run ${done} to be recorded`);
        engine.drain.tick();
      }
      engine.drain.request();
      await loop;
    };
    return { engine, finish, records, spawned, comments, reads: () => reads };
  }

  const usedBy = (records: readonly UnitRecordInput[]) =>
    records.map(({ model, effort, stepUp }) => [model, effort, stepUp]);

  const CLIMB = [
    [FIRST, null, undefined],
    ["claude-opus-5-6", null, 1],
    ["claude-opus-5-6", "high", 2],
  ];

  test("each failed run on a PR moves its next run one entry on, and its comment says so", async () => {
    const h = steppingEngine({ target: "pr", ends: ["throw", "throw", "throw"] });
    await h.finish();

    expect(h.spawned).toEqual([`${FIRST} -`, "claude-opus-5-6 -", "claude-opus-5-6 high"]);
    expect(usedBy(h.records)).toEqual(CLIMB);
    expect(h.records[0]).not.toHaveProperty("stepUp");
    expect(h.comments.map(({ body }) => body.split("\n")[0])).toEqual([
      "Phoebe's run on this PR failed, 1 of 4 in a row before quarantine. " +
        "The next run uses claude-opus-5-6.",
      "Phoebe's run on this PR failed, 2 of 4 in a row before quarantine. " +
        "The next run uses claude-opus-5-6 at high effort.",
      "Phoebe's run on this PR failed, 3 of 4 in a row before quarantine.",
    ]);
  });

  test("a timed-out run on a PR counts the same", async () => {
    const h = steppingEngine({
      target: "pr",
      ends: ["hang", "hang", "hang"],
      env: { PHOEBE_RUN_TIMEOUT_MS: "50" },
    });
    await h.finish();
    expect(h.records.map((record) => record.outcome)).toEqual([
      "timed-out",
      "timed-out",
      "timed-out",
    ]);
    expect(usedBy(h.records)).toEqual(CLIMB);
  });

  test("an unproductive run on an issue counts the same", async () => {
    const h = steppingEngine({ target: "issue", ends: ["return", "return", "return"] });
    await h.finish();
    expect(h.records.map((record) => record.outcome)).toEqual([
      "unproductive",
      "unproductive",
      "unproductive",
    ]);
    expect(usedBy(h.records)).toEqual(CLIMB);
    expect(h.comments[0]!.body).toContain("The next run uses claude-opus-5-6.");
  });

  test("a unit with no GitHub target steps up from its in-memory count", async () => {
    const h = steppingEngine({ target: "none", ends: ["throw", "throw", "throw"] });
    await h.finish();
    expect(usedBy(h.records)).toEqual(CLIMB);
    expect(h.reads()).toBe(0);
  });

  test("an inline definition's own step-ups apply", async () => {
    const h = steppingEngine({
      target: "none",
      ends: ["throw", "throw", "throw"],
      declared: "definition",
    });
    await h.finish();
    expect(usedBy(h.records)).toEqual(CLIMB);
  });

  test("a comment from someone else, or a new commit, puts the unit back on its first-run settings", async () => {
    for (const reset of ["comment", "commit"]) {
      const h = steppingEngine({
        target: "pr",
        ends: ["throw", "throw"],
        beforeRun: (run, thread) => {
          if (run !== 2) return;
          if (reset === "comment") thread.say("octo");
          else thread.commit();
        },
      });
      await h.finish();
      expect(usedBy(h.records), reset).toEqual([CLIMB[0], CLIMB[0]]);
    }
  });

  test("a kind with no step-ups reads no comments before a run", async () => {
    const h = steppingEngine({ target: "pr", ends: ["throw", "throw"], declared: "nowhere" });
    await h.finish();
    expect(usedBy(h.records)).toEqual([CLIMB[0], CLIMB[0]]);
    expect(h.reads()).toBe(2);
    expect(h.comments.some(({ body }) => body.includes("The next run uses"))).toBe(false);
  });

  test("the count that quarantines names no next run", async () => {
    const h = steppingEngine({
      target: "pr",
      ends: ["throw"],
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" },
      priorMarker: 1,
    });
    await h.finish();
    expect(h.records[0]).toMatchObject({ quarantined: true, stepUp: 1 });
    expect(h.comments.some(({ body }) => body.includes("The next run uses"))).toBe(false);
  });

  test("a count that cannot be read leaves the run on the first-run settings, and says so", async () => {
    const h = steppingEngine({ target: "pr", ends: ["return"], priorMarker: 1, readFails: true });
    await h.finish();
    expect(usedBy(h.records)).toEqual([CLIMB[0]]);
    expect(h.engine.lines.join("\n")).toContain(
      "Could not count the bad runs behind stepper u:1, so it runs on stepper's first-run settings",
    );
  });

  test("the snapshot names the step-up, so an abandoned run's record can", async () => {
    const h = steppingEngine({
      target: "pr",
      ends: ["hang"],
      priorMarker: 1,
      env: { PHOEBE_RUN_TIMEOUT_MS: "300" },
    });
    const finished = h.finish();
    await waitUntil(() => h.spawned.length === 1, "the agent to start");
    const [current] = h.engine.status()!.currentUnits;
    expect(current).toMatchObject({ model: "claude-opus-5-6", stepUp: 1 });
    expect(abandonedRecord(current!)).toMatchObject({ outcome: "abandoned", stepUp: 1 });
    await finished;
  });
});

describe("a pausable unit's question for a person (#1139)", () => {
  const TICKET = 12;
  const UNIT = { kind: "tickets", id: `issue:${TICKET}` };

  type Turn = {
    writes?: Record<string, string>;
    sessionId?: string | null;
    calls?: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>;
    costUsd?: number;
    inputTokens?: number;
    exitCode?: number;
    beforeExit?: () => void | Promise<void>;
    stream?: readonly unknown[];
  };

  type Spawn = {
    file: string;
    args: readonly string[];
    env: Record<string, string>;
    prompt: string;
    cwd: string;
    files: Record<string, string>;
    tools: string[];
    replies: Array<{ isError?: boolean; content: Array<{ text: string }> }>;
    signals: string[];
  };

  async function rpc(url: string, token: string, id: number, method: string, params?: unknown) {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    });
    return (await response.json()) as { result: Record<string, unknown> };
  }

  function mcpUrlOf(args: readonly string[], env: Record<string, string>): string {
    const at = args.indexOf("--mcp-config");
    const file = at === -1 ? join(env["HOME"]!, ".cursor", "mcp.json") : args[at + 1]!;
    const config = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: { phoebe: { url: string } };
    };
    return config.mcpServers.phoebe.url;
  }

  function scriptedAgent(turns: Turn[], spawns: Spawn[]): SpawnAgent {
    return (file, args, spawnOpts) => {
      const turn = turns[spawns.length] ?? {};
      const events = new EventEmitter();
      const spawn: Spawn = {
        file,
        args,
        env: spawnOpts.env,
        prompt: "",
        cwd: spawnOpts.cwd,
        files: Object.fromEntries(
          readdirSync(spawnOpts.cwd, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => [entry.name, readFileSync(join(spawnOpts.cwd, entry.name), "utf8")]),
        ),
        tools: [],
        replies: [],
        signals: [],
      };
      spawns.push(spawn);
      const line = (value: unknown): void => {
        events.emit("stdout", Buffer.from(`${JSON.stringify(value)}\n`));
      };
      for (const [name, content] of Object.entries(turn.writes ?? {})) {
        writeFileSync(join(spawnOpts.cwd, name), content);
      }
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (turn.stream !== undefined) {
          for (const value of turn.stream) line(value);
          events.emit("close", turn.exitCode ?? 0);
          return;
        }
        if (turn.sessionId !== null) {
          line({
            type: "system",
            subtype: "init",
            session_id: turn.sessionId ?? "sess-1",
            mcp_servers: [{ name: "phoebe", status: "connected" }],
          });
        }
        const token = spawnOpts.env["PHOEBE_MCP_TOKEN"];
        if (token !== undefined) {
          const url = mcpUrlOf(args, spawnOpts.env);
          const list = await rpc(url, token, 1, "tools/list");
          spawn.tools = (list.result["tools"] as Array<{ name: string }>).map((t) => t.name);
          for (const [i, call] of (turn.calls ?? []).entries()) {
            const reply = await rpc(url, token, i + 2, "tools/call", call);
            spawn.replies.push(reply.result as Spawn["replies"][number]);
          }
        }
        line({
          type: "result",
          result: "done",
          total_cost_usd: turn.costUsd ?? 0.1,
          modelUsage: { m: { inputTokens: turn.inputTokens ?? 100, outputTokens: 10 } },
        });
        await turn.beforeExit?.();
        events.emit("close", turn.exitCode ?? 0);
      })();
      return {
        stdout: { on: (_event, listener) => events.on("stdout", listener) },
        stderr: { on: () => {} },
        stdin: {
          write: (data: string) => {
            spawn.prompt += data;
          },
          end: () => {},
        },
        on: (event: string, listener: (...a: unknown[]) => void) => events.on(event, listener),
        kill: (signal?: NodeJS.Signals) => {
          spawn.signals.push(signal ?? "SIGTERM");
          return true;
        },
      } as AgentChild;
    };
  }

  function harness(opts: {
    turns: Turn[];
    offered?: boolean;
    pausable?: boolean;
    env?: NodeJS.ProcessEnv;
    issueOpen?: boolean;
    hasPr?: boolean;
    keepOffering?: boolean;
    workspace?: "scratch" | "worktree";
    dataBase?: string;
    originHub?: OriginHub;
    git?: GitRunner;
    siblings?: LoadedCustomKind[];
    github?: GitHubStubOverrides;
    branchPrs?: GitHubClient["branchPrs"];
    deadlineTimers?: DeadlineTimers;
    definition?: Partial<AnyWorkKindDefinition>;
    notices?: NoticeReceiver;
    unitTools?: Partial<UnitToolGitHub>;
    spawnAgent?: SpawnAgent;
  }) {
    const dataBase = opts.dataBase ?? tenantRoot();
    const stateDir = derivePaths(minimalUser().repoSlug, dataBase).stateDir;
    const promptFile = join(dataBase, "tickets-prompt.md");
    writeFileSync(promptFile, "Work the ticket.");
    const writes: string[] = [];
    const posted: string[] = [];
    const records: UnitRecordInput[] = [];
    const spawns: Spawn[] = [];
    const runs: unknown[] = [];
    const sawPaused: string[][] = [];
    const slots = { acquired: 0, released: 0 };
    const notInThisTest = (): never => {
      throw new Error("not in this test");
    };
    const thread: PauseThread = {
      state: "open",
      labels: ["tickets", "phoebe:paused"],
      comments: [],
    };
    const threadReads: string[] = [];
    let offered = opts.offered ?? true;
    let claimed = false;
    const kind: LoadedCustomKind = {
      name: "tickets",
      options: undefined,
      definition: {
        name: "tickets",
        oneShotEligible: true,
        pausable: opts.pausable ?? true,
        promptFile,
        workspace: opts.workspace ?? "scratch",
        unitKey: "issue",
        unitLabel: "tickets",
        report: { noun: "ticket(s)", describe: (unit: { ref: string }) => unit.ref },
        fetch: () => Promise.resolve({}),
        select: (_gathered: unknown, ctx: WorkKindCtx) => {
          sawPaused.push([...(ctx.paused ?? [])]);
          const ref = `issue:${TICKET}`;
          const unit =
            offered && !ctx.paused?.has(ref)
              ? { ref, github: { objectType: "issue", id: TICKET }, note: "from select" }
              : null;
          return { unit, skipped: [], total: unit ? 1 : 0 };
        },
        run: async (unit: unknown, ctx: WorkKindRunCtx) => {
          offered = opts.keepOffering ?? false;
          runs.push(unit);
          ctx.github.addIssueLabel(TICKET, "processing");
          await ctx.agent.run();
        },
        ...opts.definition,
      } as AnyWorkKindDefinition,
    };
    const engine = concurrentEngine({
      kinds: [{ kind }, ...(opts.siblings ?? []).map((sibling) => ({ kind: sibling }))],
      concurrency: 1,
      dataBase,
      notices: opts.notices,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      recordUnit: (record) => records.push(record),
      spawnAgent: opts.spawnAgent ?? scriptedAgent(opts.turns, spawns),
      ...(opts.originHub !== undefined ? { originHub: opts.originHub } : {}),
      ...(opts.git !== undefined ? { git: () => opts.git! } : {}),
      ...(opts.deadlineTimers !== undefined ? { deadlineTimers: opts.deadlineTimers } : {}),
      slotClient: {
        acquire: async () => {
          slots.acquired += 1;
        },
        release: () => {
          slots.released += 1;
        },
      },
      unitToolGitHub: {
        issue: async () => {
          throw new Error("not in this test");
        },
        pull: async () => {
          throw new Error("not in this test");
        },
        comments: async () => [],
        checkRuns: async () => [],
        checkRunLog: async () => "",
        postComment: async (number, body) => {
          posted.push(`#${number} ${body}`);
        },
        editIssueBody: notInThisTest,
        closeIssue: notInThisTest,
        createIssue: notInThisTest,
        addLabels: notInThisTest,
        retitlePull: notInThisTest,
        reviewThreads: notInThisTest,
        replyToReviewThread: notInThisTest,
        resolveReviewThread: notInThisTest,
        checkJob: notInThisTest,
        rerunFailedJobs: notInThisTest,
        ...opts.unitTools,
      },
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        createLabel: () => {},
        addIssueLabel: (issueNumber, label) => {
          writes.push(`add-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = true;
        },
        removeIssueLabel: (issueNumber, label) => {
          writes.push(`remove-label issue #${issueNumber} ${label}`);
          if (label === "processing") claimed = false;
        },
        listLabeledIssues: () => [],
        issueState: () => ({
          state: opts.issueOpen === false ? "closed" : "open",
          stateReason: null,
          closedAt: null,
        }),
        issueLabels: () => (claimed ? ["tickets", "processing"] : ["tickets"]),
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: opts.hasPr ?? true }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment ${target.objectType} #${target.id} ${body}`);
        },
        removeUnitLabel: (target, label) => {
          writes.push(`remove-label ${target.objectType} #${target.id} ${label}`);
        },
        pauseThread: (target, since) => {
          threadReads.push(`${target.objectType} #${target.id} since ${since}`);
          return thread;
        },
        unitTitle: () => "Add the widget",
        ...(opts.branchPrs !== undefined ? { branchPrs: opts.branchPrs } : {}),
        ...opts.github,
      },
    });
    return {
      engine,
      stateDir,
      writes,
      posted,
      records,
      spawns,
      runs,
      sawPaused,
      slots,
      thread,
      threadReads,
    };
  }

  function pausedOn(stateDir: string, overrides: Partial<PausedUnitState> = {}): PausedUnitState {
    const state: PausedUnitState = {
      v: 1,
      pipeline: "work",
      unit: UNIT,
      payload: { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } },
      target: { objectType: "issue", id: TICKET },
      baseBranch: "main",
      baseSha: null,
      checkpoint: null,
      question: {
        id: "q1",
        question: "REST or gRPC?",
        context: null,
        choices: [],
        allowFreeform: true,
      },
      askedAt: "2026-08-18T00:00:00.000Z",
      questionCount: 1,
      provider: "claude",
      model: "claude-sonnet-5-5",
      sessionId: "sess-1",
      priorUsageTotals: null,
      channel: {},
      answer: { text: "REST.", answeredAt: "2026-08-18T12:00:00.000Z", by: "octo" },
      ...overrides,
    };
    writePausedState(stateDir, state);
    return state;
  }

  const ASK = {
    name: "ask_human",
    arguments: { question: "REST or gRPC?", choices: ["REST", "gRPC"] },
  };

  function siblingKind(opts: {
    name: string;
    ref: string;
    honorsPaused: boolean;
    offering: () => boolean;
    target?: { objectType: "issue" | "pr"; id: number };
  }) {
    const saw: string[][] = [];
    const ran: unknown[] = [];
    let offers = 0;
    const kind: LoadedCustomKind = {
      name: opts.name,
      options: undefined,
      definition: {
        name: opts.name,
        oneShotEligible: true,
        promptFile: "unused.md",
        workspace: "scratch",
        unitKey: "issue",
        unitLabel: opts.name,
        report: { noun: "unit(s)", describe: (unit: { ref: string }) => unit.ref },
        fetch: () => Promise.resolve({}),
        select: (_gathered: unknown, ctx: WorkKindCtx) => {
          saw.push([...(ctx.paused ?? [])]);
          const offered =
            offers === 0 && opts.offering() && !(opts.honorsPaused && ctx.paused?.has(opts.ref));
          if (offered) offers += 1;
          const unit = offered
            ? { ref: opts.ref, github: opts.target ?? { objectType: "issue", id: TICKET } }
            : null;
          return { unit, skipped: [], total: unit ? 1 : 0 };
        },
        run: async (unit: unknown) => {
          ran.push(unit);
        },
      } as AnyWorkKindDefinition,
    };
    return { kind, saw, ran };
  }

  test("another kind does not pick up a paused unit's issue while it waits for an answer", async () => {
    let offering = false;
    const honoring = siblingKind({
      name: "research",
      ref: `issue:${TICKET}`,
      honorsPaused: true,
      offering: () => offering,
    });
    const ignoring = siblingKind({
      name: "triage",
      ref: `triage:${TICKET}`,
      honorsPaused: false,
      offering: () => offering,
    });
    const h = harness({
      turns: [{ sessionId: "sess-1", calls: [ASK] }],
      siblings: [honoring.kind, ignoring.kind],
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the paused segment to be recorded");
    expect(h.records[0]).toMatchObject({ outcome: "paused" });

    offering = true;
    const asked = ignoring.saw.length;
    h.engine.drain.tick();
    await waitUntil(() => ignoring.saw.length > asked, "the siblings to be asked again");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(honoring.saw.at(-1)).toContain(`issue:${TICKET}`);
    expect(ignoring.saw.at(-1)).toContain(`issue:${TICKET}`);
    expect(honoring.ran).toEqual([]);
    expect(ignoring.ran).toEqual([]);
    expect(h.records).toHaveLength(1);

    h.engine.drain.request();
    await loop;
  });

  test("ask_human locks the run's tools, saves the session, releases the claim and the slot, and the unit is not picked again", async () => {
    const home = tenantRoot();
    const h = harness({
      keepOffering: true,
      env: { HOME: home },
      turns: [{ sessionId: "sess-1", calls: [ASK, { name: "get_unit", arguments: {} }] }],
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the paused segment to be recorded");

    const [spawn] = h.spawns;
    expect(spawn!.tools).toEqual(["get_unit", "get_thread", "mark_blocked", "ask_human"]);
    expect(spawn!.replies[0]!.content[0]!.text).toBe(
      "Question recorded; stopping run to wait for human answer.",
    );
    expect(spawn!.replies[1]).toMatchObject({ isError: true });
    expect(spawn!.signals).toEqual(["SIGTERM"]);
    const sessions = join(h.stateDir, "work", "sessions", "claude");
    const project = claudeSessionProject(sessions);
    expect(spawn!.env["CLAUDE_CONFIG_DIR"]).toBeUndefined();
    expect(spawn!.env["CLAUDE_CODE_PROJECT_DIR_NAME"]).toBe(project);
    expect(readlinkSync(join(home, ".claude", "projects", project))).toBe(
      join(sessions, "projects", project),
    );

    expect(h.records[0]).toMatchObject({
      unit: UNIT,
      outcome: "paused",
      quarantined: false,
      detail: "asked: REST or gRPC?",
    });
    expect(h.records[0]!.agentRuns).toHaveLength(1);
    expect(h.writes.slice(0, 3)).toEqual([
      `add-label issue #${TICKET} processing`,
      `remove-label issue #${TICKET} processing`,
      `add-label issue #${TICKET} phoebe:paused`,
    ]);
    expect(h.writes).toHaveLength(4);
    const asked = h.writes[3]!;
    expect(asked.startsWith(`comment issue #${TICKET} **Phoebe has a question** (1 of 3).`)).toBe(
      true,
    );
    expect(asked).toContain("> REST or gRPC?\n\n1. REST\n2. gRPC");
    expect(asked).toContain("within 7d (by 2026-08-26T00:00:00.000Z)");
    expect(h.slots).toEqual({ acquired: 1, released: 1 });
    expect(h.engine.status()?.currentUnits).toEqual([]);

    const saved = readPausedState(h.stateDir, "work", UNIT);
    expect(saved).toMatchObject({
      unit: UNIT,
      payload: { ref: `issue:${TICKET}`, note: "from select" },
      target: { objectType: "issue", id: TICKET },
      checkpoint: null,
      question: { question: "REST or gRPC?", choices: ["REST", "gRPC"], allowFreeform: true },
      questionCount: 1,
      provider: "claude",
      sessionId: "sess-1",
      priorUsageTotals: { costUsd: 0.1, inputTokens: 100 },
      answer: null,
      expiresAt: "2026-08-26T00:00:00.000Z",
      maxQuestionsPerUnit: 3,
      targetTitle: "Add the widget",
    });
    expect(asked.endsWith(`<!-- phoebe-paused id=${saved!.question.id} -->`)).toBe(true);
    expect(saved!.channel).toEqual({
      github: { questionId: saved!.question.id, postedAt: "2026-08-19T00:00:00.000Z" },
    });

    h.engine.drain.tick();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.spawns).toHaveLength(1);
    expect(h.sawPaused.at(-1)).toEqual([`issue:${TICKET}`]);

    h.engine.drain.request();
    await loop;
  });

  test("an answer resumes the saved session first, meters only the resumed run, and clears the paused state", async () => {
    const h = harness({
      offered: false,
      turns: [{ sessionId: "sess-1", costUsd: 0.75, inputTokens: 350 }],
    });
    pausedOn(h.stateDir, {
      payload: { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } },
      priorUsageTotals: { ...noUsage(), costUsd: 0.5, inputTokens: 300, usageComplete: true },
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");

    const [spawn] = h.spawns;
    expect(spawn!.args).toContain("--resume");
    expect(spawn!.args[spawn!.args.indexOf("--resume") + 1]).toBe("sess-1");
    expect(spawn!.prompt).toContain("You asked: REST or gRPC?");
    expect(spawn!.prompt).toContain("The answer from octo:\n\nREST.");
    expect(h.runs).toEqual([
      { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } },
    ]);
    expect(h.engine.lines.join("\n")).toContain(
      `Resuming tickets issue:${TICKET} — question q1 was answered.`,
    );

    expect(h.records[0]).toMatchObject({ outcome: "completed" });
    expect(h.records[0]!.agentRuns[0]!.costUsd).toBeCloseTo(0.25);
    expect(h.records[0]!.agentRuns[0]!.inputTokens).toBe(50);
    expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();

    h.engine.drain.request();
    await loop;
  });

  test("a resumed pi run reads its session from the engine's folder and keeps its own usage whole (#1251)", async () => {
    const usage = { input: 4, output: 7, cost: { total: 0.25 } };
    const h = harness({
      offered: false,
      env: { ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "stray" },
      turns: [
        {
          stream: [
            { type: "session", id: "sess-1" },
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                usage,
                stopReason: "stop",
              },
            },
            { type: "agent_settled", aborted: false },
          ],
        },
      ],
    });
    pausedOn(h.stateDir, {
      provider: "pi",
      model: "anthropic/claude-sonnet-5-6",
      priorUsageTotals: { ...noUsage(), costUsd: 0.5, inputTokens: 300, usageComplete: true },
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");

    const { file, args, env } = h.spawns[0]!;
    expect(file).toBe("pi");
    expect(args[args.indexOf("--session") + 1]).toBe("sess-1");
    expect(env["PI_CODING_AGENT_SESSION_DIR"]).toBe(join(h.stateDir, "work", "sessions", "pi"));
    expect(env["ANTHROPIC_API_KEY"]).toBe("k");
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(h.records[0]).toMatchObject({ outcome: "completed", provider: "pi" });
    expect(h.records[0]!.agentRuns).toMatchObject([
      { costUsd: 0.25, costBasis: "api", inputTokens: 4, outputTokens: 7, usageComplete: true },
    ]);

    h.engine.drain.request();
    await loop;
  });

  const OPENCODE_MODEL = "anthropic/claude-sonnet-5-6";

  type OpencodeCommand = { send: (message: unknown) => void; close: (code: number) => void };

  function opencodeAgent(opts: {
    onPrompt: (reply: (result: unknown) => void, ask: () => void) => void;
    onExport: (command: OpencodeCommand) => void;
  }) {
    const spawned: { args: readonly string[]; env: Record<string, string> }[] = [];
    const spawnAgent: SpawnAgent = (_file, args, { env }) => {
      spawned.push({ args, env });
      const events = new EventEmitter();
      const send = (message: unknown): void => {
        events.emit("stdout", `${JSON.stringify(message)}\n`);
      };
      const close = (code: number): void => void events.emit("close", code);
      let mcpUrl = "";
      return {
        stdout: { on: (_event, listener) => events.on("stdout", listener) },
        stderr: { on: () => {} },
        stdin: {
          write: (data: string) => {
            const { id, method, params } = JSON.parse(data) as {
              id: number;
              method: string;
              params: { mcpServers?: { url: string }[] };
            };
            mcpUrl = params.mcpServers?.[0]?.url ?? mcpUrl;
            const reply = (result: unknown): void => void setImmediate(() => send({ id, result }));
            if (method === "session/prompt") {
              const ask = (): void =>
                void rpc(mcpUrl, env["PHOEBE_MCP_TOKEN"]!, 1, "tools/call", ASK);
              return opts.onPrompt(reply, ask);
            }
            reply({
              protocolVersion: 1,
              sessionId: "sess-1",
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { resume: {} },
              },
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: OPENCODE_MODEL,
                  options: [{ value: OPENCODE_MODEL }],
                },
              ],
            });
          },
          end: () => {
            setImmediate(() => (args[0] === "export" ? opts.onExport({ send, close }) : close(0)));
          },
        },
        on: (event: string, listener: (...a: unknown[]) => void) => events.on(event, listener),
        kill: () => events.emit("close", null),
      } as AgentChild;
    };
    return { spawned, spawnAgent };
  }

  test("a resumed OpenCode run that is stopped to ask again saves the export's totals, and records what it added to the earlier ones (#1270)", async () => {
    const { spawned, spawnAgent } = opencodeAgent({
      onPrompt: (_reply, ask) => ask(),
      onExport: ({ send, close }) => {
        send({
          info: {
            cost: 0.75,
            tokens: { input: 350, output: 40, reasoning: 0, cache: { read: 60, write: 7 } },
          },
          messages: [1, 2, 3].map(() => ({ info: { role: "assistant", modelID: "m" }, parts: [] })),
        });
        close(0);
      },
    });
    const h = harness({
      offered: false,
      turns: [],
      env: { ANTHROPIC_API_KEY: "k" },
      spawnAgent,
    });
    pausedOn(h.stateDir, {
      provider: "opencode",
      model: OPENCODE_MODEL,
      priorUsageTotals: {
        ...noUsage(),
        inputTokens: 300,
        costUsd: 0.5,
        turns: 2,
        usageComplete: true,
      },
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the second pause to be recorded");

    const database = join(h.stateDir, "work", "sessions", "opencode", "opencode.db");
    expect(spawned.map(({ args }) => args)).toEqual([["acp"], ["export", "sess-1"]]);
    expect(spawned.map(({ env }) => env["OPENCODE_DB"])).toEqual([database, database]);
    expect(h.records[0]).toMatchObject({ outcome: "paused", provider: "opencode" });
    expect(h.records[0]!.agentRuns).toMatchObject([
      { costUsd: 0.25, inputTokens: 50, turns: 1, usageComplete: false },
    ]);
    expect(readPausedState(h.stateDir, "work", UNIT)!.priorUsageTotals).toMatchObject({
      costUsd: 0.75,
      inputTokens: 350,
      turns: 3,
      usageComplete: false,
    });

    h.engine.drain.request();
    await loop;
  });

  test("a budget that runs out while the export is read gives that time back, and a failed export leaves the unit completed (#1270)", async () => {
    const armed: Array<{ fire: () => void; ms: number }> = [];
    const exporting: OpencodeCommand[] = [];
    const { spawnAgent } = opencodeAgent({
      onPrompt: (reply) => reply({ stopReason: "end_turn", usage: { inputTokens: 5 } }),
      onExport: (command) => void exporting.push(command),
    });
    const h = harness({
      turns: [],
      env: { ANTHROPIC_API_KEY: "k", PHOEBE_AGENT: "opencode", PHOEBE_MODEL: OPENCODE_MODEL },
      spawnAgent,
      deadlineTimers: {
        setTimer: (fire, ms) => armed.push({ fire, ms }),
        clearTimer: () => {},
      },
    });
    const loop = h.engine.loop();
    await waitUntil(() => exporting.length === 1, "the export to start");

    armed[0]!.fire();
    expect(armed.map(({ ms }) => ms).slice(1)).toEqual([SESSION_USAGE_MAX_MS]);
    await settle();
    expect(h.records).toEqual([]);
    exporting[0]!.close(1);
    await waitUntil(() => h.records.length === 1, "the unit to be recorded");

    expect(h.records[0]).toMatchObject({ outcome: "completed", quarantined: false });
    expect(h.records[0]!.agentRuns).toMatchObject([
      { exitCode: 0, inputTokens: 5, usageComplete: false },
    ]);

    h.engine.drain.request();
    await loop;
  });

  test("a unit resumes on the settings it paused on, whatever its count or the config says by then (#1170)", async () => {
    const h = harness({
      offered: false,
      turns: [{ sessionId: "sess-1", calls: [ASK] }],
      env: { PHOEBE_AGENT: "codex", PHOEBE_MODEL: "gpt-other", PHOEBE_EFFORT: "low" },
    });
    pausedOn(h.stateDir, { model: "claude-opus-5-6", effort: "high", stepUp: 2 });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");

    const { file, args } = h.spawns[0]!;
    expect(file).toBe("claude");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-6");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args).toContain("--resume");
    const settings = { provider: "claude", model: "claude-opus-5-6", effort: "high", stepUp: 2 };
    expect(h.records[0]).toMatchObject({ outcome: "paused", ...settings });
    expect(readPausedState(h.stateDir, "work", UNIT)).toMatchObject(settings);

    h.engine.drain.request();
    await loop;
  });

  test("a session the CLI cannot resume falls back to a fresh run seeded with the question and the answer", async () => {
    const h = harness({
      offered: false,
      turns: [{ sessionId: null, exitCode: 1 }, { sessionId: "sess-2" }],
    });
    pausedOn(h.stateDir);
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the continuation to be recorded");

    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[0]!.args).toContain("--resume");
    expect(h.spawns[1]!.args).not.toContain("--resume");
    expect(h.spawns[1]!.prompt.startsWith("Work the ticket.\n\n## Continuing paused work")).toBe(
      true,
    );
    expect(h.spawns[1]!.prompt).toContain("REST.");
    expect(h.records[0]).toMatchObject({ outcome: "completed" });
    expect(h.records[0]!.agentRuns).toHaveLength(2);
    expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();

    h.engine.drain.request();
    await loop;
  });

  test("a resumed unit that asks again is paused again with its count carried", async () => {
    const h = harness({ offered: false, turns: [{ sessionId: "sess-1", calls: [ASK] }] });
    pausedOn(h.stateDir, { channel: { comment: 7 } });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the second pause to be recorded");

    expect(h.records[0]).toMatchObject({ outcome: "paused" });
    expect(readPausedState(h.stateDir, "work", UNIT)).toMatchObject({
      questionCount: 2,
      answer: null,
      channel: { comment: 7 },
    });

    h.engine.drain.request();
    await loop;
  });

  test("asking past maxQuestionsPerUnit posts the question, parks the ticket blocked and drops the paused state", async () => {
    const h = harness({
      offered: false,
      hasPr: false,
      turns: [{ sessionId: "sess-1", calls: [ASK] }],
    });
    pausedOn(h.stateDir, { questionCount: 3 });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the capped segment to be recorded");

    expect(h.spawns[0]!.replies[0]!.content[0]!.text).toMatch(/already asked 3 questions/);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toContain("> REST or gRPC?");
    expect(h.posted[0]!.endsWith(BLOCKED_MARKER)).toBe(true);
    expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:blocked`);
    expect(h.records[0]!.outcome).not.toBe("paused");
    expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();

    h.engine.drain.request();
    await loop;
  });

  test("a question unanswered past maxPauseAge parks the ticket blocked and drops the paused state", async () => {
    const h = harness({ offered: false, turns: [] });
    pausedOn(h.stateDir, { askedAt: "2026-08-11T00:00:00.000Z", answer: null });
    const loop = h.engine.loop();
    await waitUntil(
      () => readPausedState(h.stateDir, "work", UNIT) === null,
      "the expired pause to be dropped",
    );

    expect(h.spawns).toEqual([]);
    expect(h.records).toEqual([]);
    const comment = h.writes.find((write) => write.startsWith(`comment issue #${TICKET}`));
    expect(comment).toContain("nobody answered within 7d");
    expect(comment!.endsWith(BLOCKED_MARKER)).toBe(true);
    expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:blocked`);

    h.engine.drain.request();
    await loop;
  });

  test("an answered unit whose issue was closed is dropped, not resumed", async () => {
    const h = harness({ offered: false, turns: [], issueOpen: false });
    pausedOn(h.stateDir);
    const loop = h.engine.loop();
    await waitUntil(
      () => readPausedState(h.stateDir, "work", UNIT) === null,
      "the closed unit to be dropped",
    );
    expect(h.spawns).toEqual([]);

    h.engine.drain.request();
    await loop;
  });

  test("while an issue waits, no kind starts on the open PR from its branch", async () => {
    const realGit: GitRunner = (args, gitOpts) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
        encoding: "utf8",
        stdio: "pipe",
        ...(gitOpts?.cwd ? { cwd: gitOpts.cwd } : {}),
      }) as unknown as string;
    const dataBase = tenantRoot();
    const paths = derivePaths(minimalUser().repoSlug, dataBase);
    const origin = join(dataBase, "origin.git");
    const seed = join(dataBase, "seed");
    realGit(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    realGit(["clone", "--quiet", origin, seed]);
    writeFileSync(join(seed, "README.md"), "hello\n");
    realGit(["add", "-A"], { cwd: seed });
    realGit(["commit", "--quiet", "-m", "base"], { cwd: seed });
    realGit(["push", "--quiet", "origin", "HEAD:main"], { cwd: seed });
    mkdirSync(join(dataBase, minimalUser().repoSlug), { recursive: true });
    realGit(["clone", "--quiet", origin, paths.repoDir]);
    const config = resolveConfig(minimalUser(), { dataBase });
    const looked: string[][] = [];
    let offering = false;
    const pr = { objectType: "pr", id: 9 } as const;
    const honoring = siblingKind({
      name: "checks",
      ref: "pr:9",
      honorsPaused: true,
      offering: () => offering,
      target: pr,
    });
    const ignoring = siblingKind({
      name: "fixes",
      ref: "fix:9",
      honorsPaused: false,
      offering: () => offering,
      target: pr,
    });

    const h = harness({
      dataBase,
      workspace: "worktree",
      git: realGit,
      originHub: createOriginHub(config, true, realGit),
      turns: [{ writes: { "notes.txt": "draft\n" }, sessionId: "sess-1", calls: [ASK] }],
      siblings: [honoring.kind, ignoring.kind],
      branchPrs: (branches) => {
        looked.push([...branches]);
        return new Map([
          [
            branches[0]!,
            [
              { number: asPrNumber(9), createdAt: "2026-08-02T00:00:00Z", closedAt: null },
              {
                number: asPrNumber(8),
                createdAt: "2026-08-01T00:00:00Z",
                closedAt: "2026-08-01T12:00:00Z",
              },
            ],
          ],
        ]);
      },
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the paused segment to be recorded");

    expect(looked).toEqual([["phoebe/workspace"]]);
    expect(readPausedState(h.stateDir, "work", UNIT)!.linkedTargets).toEqual([pr]);

    offering = true;
    const asked = ignoring.saw.length;
    h.engine.drain.tick();
    await waitUntil(() => ignoring.saw.length > asked, "the siblings to be asked again");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(honoring.saw.at(-1)).toContain("pr:9");
    expect(honoring.ran).toEqual([]);
    expect(ignoring.ran).toEqual([]);

    h.engine.drain.request();
    await loop;
  });

  test("a worktree's uncommitted work survives the pause on a private ref and comes back on resume, with a note that main moved", async () => {
    const realGit: GitRunner = (args, gitOpts) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
        encoding: "utf8",
        stdio: "pipe",
        ...(gitOpts?.cwd ? { cwd: gitOpts.cwd } : {}),
      }) as unknown as string;
    const dataBase = tenantRoot();
    const paths = derivePaths(minimalUser().repoSlug, dataBase);
    const origin = join(dataBase, "origin.git");
    const seed = join(dataBase, "seed");
    realGit(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    realGit(["clone", "--quiet", origin, seed]);
    writeFileSync(join(seed, "README.md"), "hello\n");
    realGit(["add", "-A"], { cwd: seed });
    realGit(["commit", "--quiet", "-m", "base"], { cwd: seed });
    realGit(["push", "--quiet", "origin", "HEAD:main"], { cwd: seed });
    mkdirSync(join(dataBase, minimalUser().repoSlug), { recursive: true });
    realGit(["clone", "--quiet", origin, paths.repoDir]);
    const config = resolveConfig(minimalUser(), { dataBase });

    const h = harness({
      dataBase,
      workspace: "worktree",
      git: realGit,
      originHub: createOriginHub(config, true, realGit),
      turns: [
        { writes: { "notes.txt": "draft\n" }, sessionId: "sess-1", calls: [ASK] },
        { sessionId: "sess-1" },
      ],
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the paused segment to be recorded");

    const saved = readPausedState(h.stateDir, "work", UNIT)!;
    expect(saved.checkpoint).toMatchObject({
      ref: "refs/phoebe/paused/work/tickets/issue%3A12",
      wip: true,
      branch: "phoebe/workspace",
    });
    expect(realGit(["show", `${saved.checkpoint!.ref}:notes.txt`], { cwd: paths.repoDir })).toBe(
      "draft\n",
    );
    expect(existsSync(h.spawns[0]!.cwd)).toBe(false);

    writeFileSync(join(seed, "README.md"), "moved\n");
    realGit(["commit", "--quiet", "-am", "move main"], { cwd: seed });
    realGit(["push", "--quiet", "origin", "HEAD:main"], { cwd: seed });
    recordPausedAnswer(h.stateDir, "work", UNIT, {
      text: "REST.",
      answeredAt: "2026-08-19T00:00:00.000Z",
      by: null,
    });
    h.engine.drain.tick();
    await waitUntil(() => h.records.length === 2, "the resumed segment to be recorded");

    expect(h.spawns[1]!.files["notes.txt"]).toBe("draft\n");
    expect(h.spawns[1]!.files["README.md"]).toBe("hello\n");
    expect(h.spawns[1]!.prompt).toMatch(/`origin\/main` moved from [0-9a-f]{12} to [0-9a-f]{12}/);
    expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
    expect(() =>
      realGit(["rev-parse", "--verify", "--quiet", saved.checkpoint!.ref], {
        cwd: paths.repoDir,
      }),
    ).toThrow();

    h.engine.drain.request();
    await loop;
  });

  test("a deadline that fires while an accepted question stops the CLI waits for the pause: the unit is paused, not timed out, and its work is on the checkpoint ref", async () => {
    const realGit: GitRunner = (args, gitOpts) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
        encoding: "utf8",
        stdio: "pipe",
        ...(gitOpts?.cwd ? { cwd: gitOpts.cwd } : {}),
      }) as unknown as string;
    const dataBase = tenantRoot();
    const paths = derivePaths(minimalUser().repoSlug, dataBase);
    const origin = join(dataBase, "origin.git");
    const seed = join(dataBase, "seed");
    realGit(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    realGit(["clone", "--quiet", origin, seed]);
    writeFileSync(join(seed, "README.md"), "hello\n");
    realGit(["add", "-A"], { cwd: seed });
    realGit(["commit", "--quiet", "-m", "base"], { cwd: seed });
    realGit(["push", "--quiet", "origin", "HEAD:main"], { cwd: seed });
    mkdirSync(join(dataBase, minimalUser().repoSlug), { recursive: true });
    realGit(["clone", "--quiet", origin, paths.repoDir]);
    const config = resolveConfig(minimalUser(), { dataBase });

    const armed: Array<{ fire: () => void; ms: number }> = [];
    let exit = (): void => {};
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    const h = harness({
      dataBase,
      workspace: "worktree",
      git: realGit,
      originHub: createOriginHub(config, true, realGit),
      deadlineTimers: {
        setTimer: (fire, ms) => armed.push({ fire, ms }),
        clearTimer: () => {},
      },
      turns: [
        {
          writes: { "notes.txt": "draft\n" },
          sessionId: "sess-1",
          calls: [ASK],
          beforeExit: () => exited,
        },
      ],
    });
    const loop = h.engine.loop();
    await waitUntil(() => h.spawns[0]?.replies.length === 1, "ask_human to be accepted");
    await waitUntil(() => h.spawns[0]!.signals.length === 1, "the CLI to be told to stop");

    expect(armed).toHaveLength(1);
    armed[0]!.fire();
    expect(armed.map((timer) => timer.ms).slice(1)).toEqual([PAUSE_OVERTIME_MS]);
    await settle();
    expect(h.records).toEqual([]);
    exit();
    await waitUntil(() => h.records.length === 1, "the paused segment to be recorded");

    expect(h.records[0]).toMatchObject({ outcome: "paused", quarantined: false });
    expect(h.engine.lines.join("\n")).toContain("ran out of its budget while stopping to ask");
    expect(h.engine.lines.join("\n")).not.toContain("budget exceeded");
    const saved = readPausedState(h.stateDir, "work", UNIT)!;
    expect(saved.question.question).toBe("REST or gRPC?");
    expect(realGit(["show", `${saved.checkpoint!.ref}:notes.txt`], { cwd: paths.repoDir })).toBe(
      "draft\n",
    );

    h.engine.drain.request();
    await loop;
  });

  test("an answered unit whose paused state cannot be deleted after its resumed run is not resumed again, and is cleared once it can be", async () => {
    const stateDirOf = (stateDir: string): string =>
      dirname(pausedStatePath(stateDir, "work", UNIT));
    let locked: string | null = null;
    const h = harness({
      offered: false,
      turns: [
        {
          sessionId: "sess-1",
          beforeExit: () => {
            locked = stateDirOf(h.stateDir);
            chmodSync(locked, 0o555);
          },
        },
      ],
    });
    onTestFinished(() => {
      if (locked !== null) chmodSync(locked, 0o755);
    });
    pausedOn(h.stateDir);
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");
    expect(h.records[0]).toMatchObject({ outcome: "completed" });

    const cannotDelete = (): number =>
      h.engine.lines.filter((line) => line.includes("Could not delete the paused state")).length;
    await waitUntil(() => cannotDelete() >= 2, "the next pass to try the delete again");
    const tried = cannotDelete();
    h.engine.drain.tick();
    await waitUntil(() => cannotDelete() > tried, "another pass to try the delete again");
    await settle();
    expect(h.spawns).toHaveLength(1);
    expect(h.records).toHaveLength(1);

    chmodSync(locked!, 0o755);
    h.engine.drain.tick();
    await waitUntil(
      () => readPausedState(h.stateDir, "work", UNIT) === null,
      "the consumed state to be cleared",
    );
    expect(h.engine.lines.join("\n")).toContain(
      `Cleared tickets issue:${TICKET}'s answered question q1 — the run that took the answer has ended.`,
    );
    expect(h.spawns).toHaveLength(1);

    h.engine.drain.request();
    await loop;
  });

  describe("a pause a kind's own tool asks for (#1181)", () => {
    const PLAN = { tickets: [{ title: "Add the widget", blockedBy: [] }], revision: 2 };
    const PROPOSE = { name: "propose_plan", arguments: {} };

    function proposing(
      pause: UnitToolPause["pause"] = {
        question: "REST or gRPC?",
        choices: ["REST", "gRPC"],
        data: PLAN,
      },
    ): Partial<AnyWorkKindDefinition> {
      return {
        mcpTools: [
          {
            name: "propose_plan",
            description: "Propose the plan to a person.",
            inputSchema: { type: "object" },
            handler: () => ({ pause }),
          },
        ],
      };
    }

    async function pauseWith(opts: Parameters<typeof harness>[0]) {
      const h = harness(opts);
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the first segment to be recorded");
      h.engine.drain.request();
      await loop;
      return h;
    }

    test("leaves the comment, the label and the paused record ask_human leaves", async () => {
      const asked = await pauseWith({ turns: [{ calls: [ASK] }] });
      const proposed = await pauseWith({ turns: [{ calls: [PROPOSE] }], definition: proposing() });

      const seen = (h: typeof asked) => {
        const { question, kindPause, ...rest } = readPausedState(h.stateDir, "work", UNIT)!;
        const withoutId = (text: string) => text.replaceAll(question.id, "<id>");
        return {
          kindPause,
          same: {
            writes: h.writes.map(withoutId),
            state: withoutId(JSON.stringify({ ...rest, question })),
            reply: h.spawns[0]!.replies[0],
            signals: h.spawns[0]!.signals,
            record: { outcome: h.records[0]!.outcome, detail: h.records[0]!.detail },
          },
        };
      };
      expect(seen(proposed).same).toEqual(seen(asked).same);
      expect(seen(proposed).same.record.outcome).toBe("paused");
      expect(seen(asked).kindPause).toBeUndefined();
      expect(seen(proposed).kindPause).toEqual({ tool: "propose_plan", data: PLAN });
    });

    test("after a restart the kind's handler gets the data its tool kept, and settles the unit with no agent run", async () => {
      const dataBase = tenantRoot();
      await pauseWith({ dataBase, turns: [{ calls: [PROPOSE] }], definition: proposing() });

      const heard: Array<{ unit: unknown; answered: WorkKindAnswer; consumed: boolean }> = [];
      const h = harness({
        dataBase,
        offered: false,
        turns: [],
        definition: {
          ...proposing(),
          onAnswer: (unit, answered, ctx) => {
            const consumedAt = readPausedState(h.stateDir, "work", UNIT)?.consumedAt;
            heard.push({ unit, answered, consumed: consumedAt !== undefined });
            ctx.github.addSubIssue(TICKET, 13);
            return { outcome: "settled", summary: "1 ticket filed (#13)" };
          },
        },
        github: { addSubIssue: (parent, child) => h.writes.push(`sub-issue #${parent} #${child}`) },
      });
      recordPausedAnswer(h.stateDir, "work", UNIT, {
        text: "Choice 1: REST\n\n1",
        answeredAt: "2026-08-19T00:00:00.000Z",
        by: "octo",
      });
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the settled unit to be recorded");

      expect(heard).toEqual([
        {
          unit: {
            ref: `issue:${TICKET}`,
            github: { objectType: "issue", id: TICKET },
            note: "from select",
          },
          answered: {
            tool: "propose_plan",
            data: PLAN,
            answer: {
              text: "Choice 1: REST\n\n1",
              answeredAt: "2026-08-19T00:00:00.000Z",
              by: "octo",
            },
            choice: "REST",
          },
          consumed: false,
        },
      ]);
      expect(h.writes).toContain(`sub-issue #${TICKET} #13`);
      expect(h.records[0]).toMatchObject({
        unit: UNIT,
        outcome: "completed",
        detail: "1 ticket filed (#13)",
        agentRuns: [],
      });
      expect(h.spawns).toEqual([]);
      expect(h.runs).toEqual([]);
      expect(h.slots).toEqual({ acquired: 1, released: 1 });
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();

      h.engine.drain.request();
      await loop;
    });

    test("a handler that returns resume hands the answer to the saved session", async () => {
      const h = harness({
        offered: false,
        turns: [{ sessionId: "sess-1" }],
        definition: { onAnswer: () => Promise.resolve({ outcome: "resume" }) },
      });
      pausedOn(h.stateDir, { kindPause: { tool: "propose_plan", data: PLAN } });
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");

      const [spawn] = h.spawns;
      expect(spawn!.args[spawn!.args.indexOf("--resume") + 1]).toBe("sess-1");
      expect(spawn!.prompt).toContain("the question you asked with propose_plan.");
      expect(spawn!.prompt).toContain("The answer from octo:\n\nREST.");
      expect(h.records[0]).toMatchObject({ outcome: "completed" });
      expect(h.records[0]!.agentRuns).toHaveLength(1);
      expect(h.slots).toEqual({ acquired: 1, released: 1 });
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();

      h.engine.drain.request();
      await loop;
    });

    test("a handler that outlives the run budget is stopped and counts toward maxUnproductiveRuns", async () => {
      const armed: Array<() => void> = [];
      let signal: AbortSignal | null = null;
      const h = harness({
        offered: false,
        turns: [],
        env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "1" },
        deadlineTimers: { setTimer: (fire) => armed.push(fire), clearTimer: () => {} },
        definition: {
          onAnswer: (_unit, _answered, ctx) => {
            signal = ctx.signal;
            return new Promise(() => {});
          },
        },
      });
      pausedOn(h.stateDir, { kindPause: { tool: "propose_plan", data: PLAN } });
      const loop = h.engine.loop();
      await waitUntil(() => armed.length === 1, "the handler's deadline to be armed");
      armed[0]!();
      await waitUntil(() => h.records.length === 1, "the failure to be recorded");
      expect(signal!.aborted).toBe(true);
      expect(h.records[0]!.outcome).toBe("failed");
      expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:blocked`);
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      h.engine.drain.request();
      await loop;
    });

    test("without a handler, the answer goes to the agent", async () => {
      const h = harness({ offered: false, turns: [{}], definition: proposing() });
      pausedOn(h.stateDir, { kindPause: { tool: "propose_plan" } });
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");
      expect(h.spawns[0]!.args).toContain("--resume");
      h.engine.drain.request();
      await loop;
    });

    test("an answer to ask_human resumes the agent and never reaches the handler", async () => {
      let heard = 0;
      const h = harness({
        offered: false,
        turns: [{}],
        definition: {
          ...proposing(),
          onAnswer: () => {
            heard += 1;
            return { outcome: "settled" };
          },
        },
      });
      pausedOn(h.stateDir);
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");
      expect(heard).toBe(0);
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.prompt).toContain("the question you asked with ask_human.");
      h.engine.drain.request();
      await loop;
    });

    test("counts with the unit's ask_human questions toward maxQuestionsPerUnit", async () => {
      const second = harness({
        offered: false,
        turns: [{ calls: [PROPOSE] }],
        definition: proposing(),
      });
      pausedOn(second.stateDir, { questionCount: 1 });
      const secondLoop = second.engine.loop();
      await waitUntil(() => second.records.length === 1, "the second question to pause the unit");
      expect(readPausedState(second.stateDir, "work", UNIT)).toMatchObject({
        questionCount: 2,
        kindPause: { tool: "propose_plan" },
      });
      second.engine.drain.request();
      await secondLoop;

      const over = harness({
        offered: false,
        turns: [{ calls: [PROPOSE] }],
        definition: proposing(),
      });
      pausedOn(over.stateDir, { questionCount: 3 });
      const overLoop = over.engine.loop();
      await waitUntil(() => over.records.length === 1, "the run past the limit to settle");
      expect(over.posted[0]).toContain("already asked 3 questions");
      expect(over.records[0]!.outcome).not.toBe("paused");
      expect(readPausedState(over.stateDir, "work", UNIT)).toBeNull();
      over.engine.drain.request();
      await overLoop;
    });

    test("lapses after maxPauseAge without reaching the handler", async () => {
      const h = harness({
        offered: false,
        turns: [],
        definition: {
          onAnswer: () => {
            throw new Error("nobody answered");
          },
        },
      });
      pausedOn(h.stateDir, {
        kindPause: { tool: "propose_plan", data: PLAN },
        askedAt: "2026-08-01T00:00:00.000Z",
        answer: null,
      });
      const loop = h.engine.loop();
      await waitUntil(
        () => readPausedState(h.stateDir, "work", UNIT) === null,
        "the lapsed question to be dropped",
      );
      expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:blocked`);
      expect(h.records).toEqual([]);
      h.engine.drain.request();
      await loop;
    });

    test("fails the call, saying why, in a run that is not offered ask_human", async () => {
      const notPausable = await pauseWith({
        pausable: false,
        turns: [{ calls: [PROPOSE, { name: "get_unit", arguments: {} }] }],
        definition: proposing(),
      });
      const cursor = await pauseWith({
        turns: [{ calls: [PROPOSE] }],
        env: { PHOEBE_AGENT: "cursor", HOME: tenantRoot() },
        definition: proposing(),
      });
      for (const [h, why] of [
        [notPausable, "the tickets kind is not pausable"],
        [cursor, "cursor cannot resume a session"],
      ] as const) {
        expect(h.spawns[0]!.replies[0]).toEqual({
          content: [{ type: "text", text: `propose_plan refused: the unit cannot pause: ${why}` }],
          isError: true,
        });
        expect(h.records[0]!.outcome).toBe("completed");
        expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      }
      expect(notPausable.spawns[0]!.replies[1]!.content[0]!.text).not.toContain("is stopping");
    });

    test("gives a tool's handler the three link calls", async () => {
      const h = harness({
        turns: [{ calls: [{ name: "link", arguments: {} }] }],
        definition: {
          mcpTools: [
            {
              name: "link",
              description: "Link the tickets.",
              inputSchema: { type: "object" },
              handler: (_args, ctx) => {
                ctx.github.addSubIssue(TICKET, 13);
                ctx.github.addBlockedBy(14, 13);
                return JSON.stringify(ctx.github.listSubIssues(TICKET));
              },
            },
          ],
        },
        github: {
          addSubIssue: (parent, child) => h.writes.push(`sub-issue #${parent} #${child}`),
          addBlockedBy: (issue, blocker) => h.writes.push(`blocked #${issue} by #${blocker}`),
          listSubIssues: () => [{ number: 13, title: "Add the widget", state: "open" }],
        },
      });
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the run to settle");
      expect(h.writes).toEqual(
        expect.arrayContaining([`sub-issue #${TICKET} #13`, "blocked #14 by #13"]),
      );
      expect(h.spawns[0]!.replies[0]!.content[0]!.text).toBe(
        '[{"number":13,"title":"Add the widget","state":"open"}]',
      );
      h.engine.drain.request();
      await loop;
    });
  });

  describe("notices (#1200)", () => {
    const QUESTION_URL = `https://github.com/acme/widget/issues/${TICKET}#issuecomment-1`;
    const ISSUE_FACTS = {
      number: TICKET,
      title: "Add the widget",
      body: "",
      state: "open",
      author: "ada",
      assignees: ["grace"],
      labels: ["tickets"],
      url: `https://github.com/acme/widget/issues/${TICKET}`,
      isPullRequest: false,
    };

    async function run(h: ReturnType<typeof harness>, until: () => boolean): Promise<void> {
      const loop = h.engine.loop();
      await waitUntil(until, "the engine to get there");
      await settle();
      h.engine.drain.request();
      await loop;
    }

    test("a pause sends the question, the unit and the comment, once the label and comment are up", async () => {
      const receiver = noticeReceiver();
      const order: string[] = [];
      const h = harness({
        turns: [{ calls: [ASK] }],
        notices: receiver,
        unitTools: { issue: async () => ISSUE_FACTS },
        github: {
          addUnitLabel: (_target, label) => {
            order.push(`${label} after ${receiver.sent.length} notices`);
          },
          postUnitComment: () => {
            order.push(`comment after ${receiver.sent.length} notices`);
            return QUESTION_URL;
          },
        },
      });
      await run(h, () => receiver.sent.length === 1);

      expect(order).toEqual(["phoebe:paused after 0 notices", "comment after 0 notices"]);
      expect(receiver.sent).toHaveLength(1);
      const { url, headers, body } = receiver.sent[0]!;
      const { question } = readPausedState(h.stateDir, "work", UNIT)!;
      expect(url).toBe(NOTICE_URL);
      expect(body).toEqual({
        v: 1,
        event: "paused",
        deliveryId: headers.get("x-phoebe-delivery"),
        at: "2026-08-19T00:00:00.000Z",
        repo: "acme/widget",
        kind: "tickets",
        ref: `issue:${TICKET}`,
        unit: {
          type: "issue",
          number: TICKET,
          title: "Add the widget",
          url: `https://github.com/acme/widget/issues/${TICKET}`,
          author: "ada",
          assignees: ["grace"],
        },
        commentUrl: QUESTION_URL,
        question: {
          id: question.id,
          text: "REST or gRPC?",
          context: null,
          choices: ["REST", "gRPC"],
          allowFreeform: true,
        },
      });
      expect(h.engine.lines.join("\n")).not.toContain("url-path-token");
      expect(JSON.stringify(h.spawns.map((spawn) => spawn.env))).not.toContain("url-path-token");
    });

    test("without the block nothing is sent, whatever the variables hold", async () => {
      const receiver = noticeReceiver({ declared: false });
      const h = harness({ turns: [{ calls: [ASK] }], notices: receiver });
      await run(h, () => h.records.length === 1);
      expect(receiver.sent).toEqual([]);
    });

    test("a URL that is not https sends nothing and says so without printing it", async () => {
      const receiver = noticeReceiver();
      const starting = captureConsole();
      onTestFinished(starting.restore);
      const h = harness({
        turns: [{ calls: [ASK] }],
        notices: receiver,
        env: { PHOEBE_NOTICE_URL: "http://hooks.example.test/url-path-token" },
      });
      starting.restore();
      await run(h, () => h.records.length === 1);
      expect(receiver.sent).toEqual([]);
      const lines = [...starting.lines, ...h.engine.lines];
      const said = lines.filter((line) => line.includes("PHOEBE_NOTICE_URL"));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("is not an https URL");
      expect(lines.join("\n")).not.toContain("url-path-token");
    });

    test("a unit that asks twice sends two notices, and resuming it sends none", async () => {
      const receiver = noticeReceiver();
      const h = harness({
        turns: [{ calls: [ASK] }, { calls: [ASK] }],
        notices: receiver,
      });
      const loop = h.engine.loop();
      await waitUntil(() => receiver.sent.length === 1, "the first notice");
      await waitUntil(() => h.records.length === 1, "the first pause");
      writePausedState(h.stateDir, {
        ...readPausedState(h.stateDir, "work", UNIT)!,
        answer: { text: "REST.", answeredAt: "2026-08-19T00:00:00.000Z", by: "ada" },
      });
      h.engine.drain.tick();
      await waitUntil(() => h.records.length === 2, "the second pause");
      await waitUntil(() => receiver.sent.length === 2, "the second notice");
      h.engine.drain.request();
      await loop;

      expect(receiver.events()).toEqual(["paused", "paused"]);
      expect(new Set(receiver.sent.map(({ body }) => body.deliveryId)).size).toBe(2);
      const ids = receiver.sent.map(({ body }) => (body["question"] as { id: string }).id);
      expect(new Set(ids).size).toBe(2);
    });

    test("a question GitHub refuses is still sent, once, with no comment link", async () => {
      const receiver = noticeReceiver();
      let refusals = 0;
      const h = harness({
        turns: [{ calls: [ASK] }],
        notices: receiver,
        github: {
          postUnitComment: () => {
            if (refusals === 2) return QUESTION_URL;
            refusals += 1;
            throw new Error("HTTP 502");
          },
        },
      });
      const loop = h.engine.loop();
      const announced = (): boolean =>
        readPausedState(h.stateDir, "work", UNIT)?.channel["github"] !== undefined;
      for (let pass = 0; pass < 50 && !announced(); pass++) {
        h.engine.drain.tick();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(announced()).toBe(true);
      h.engine.drain.request();
      await loop;

      expect(refusals).toBe(2);
      expect(receiver.sent.map(({ body }) => [body.event, body["commentUrl"]])).toEqual([
        ["paused", null],
      ]);
    });

    test("asking too often, waiting too long and a blocked PR each send one blocked notice", async () => {
      const capped = noticeReceiver();
      const cappedRun = harness({
        offered: false,
        hasPr: false,
        turns: [{ calls: [ASK] }],
        notices: capped,
        unitTools: { postComment: async () => QUESTION_URL },
      });
      pausedOn(cappedRun.stateDir, { questionCount: 3 });
      await run(cappedRun, () => cappedRun.records.length === 1);
      expect(capped.events()).toEqual(["blocked"]);
      expect(capped.sent[0]!.body["reason"]).toContain("> REST or gRPC?");
      expect(capped.sent[0]!.body["reason"]).not.toContain("<!--");
      expect(capped.sent[0]!.body["commentUrl"]).toBe(QUESTION_URL);

      const expired = noticeReceiver();
      const expiredRun = harness({
        offered: false,
        turns: [],
        notices: expired,
        github: { postUnitComment: () => QUESTION_URL },
      });
      pausedOn(expiredRun.stateDir, { askedAt: "2026-08-11T00:00:00.000Z", answer: null });
      await run(expiredRun, () => readPausedState(expiredRun.stateDir, "work", UNIT) === null);
      expect(expired.events()).toEqual(["blocked"]);
      expect(expired.sent[0]!.body["reason"]).toContain("nobody answered within 7d");
      expect(expired.sent[0]!.body["commentUrl"]).toBe(QUESTION_URL);

      const blockedPr = noticeReceiver();
      const prRun = harness({
        offered: false,
        turns: [{ calls: [ASK] }],
        notices: blockedPr,
        unitTools: { postComment: async () => "https://github.com/acme/widget/pull/9#c1" },
        github: { observedPrs: () => [{ number: 9, state: "open" }] as never },
        definition: { run: (_unit: unknown, ctx: WorkKindRunCtx) => ctx.agent.run() },
      });
      pausedOn(prRun.stateDir, {
        unit: { kind: "tickets", id: "pr:9" },
        payload: { ref: "pr:9", github: { objectType: "pr", id: 9 } },
        target: { objectType: "pr", id: 9 },
        questionCount: 3,
      });
      await run(prRun, () => prRun.records.length === 1);
      expect(prRun.writes).toContain("add-label pr #9 phoebe:blocked");
      expect(blockedPr.sent).toHaveLength(1);
      expect(blockedPr.sent[0]!.body).toMatchObject({
        event: "blocked",
        ref: "pr:9",
        unit: { type: "pr", number: 9 },
        commentUrl: "https://github.com/acme/widget/pull/9#c1",
      });
    });

    test("an event the block leaves out sends nothing", async () => {
      const receiver = noticeReceiver({ events: ["paused"] });
      const h = harness({ offered: false, turns: [], notices: receiver });
      pausedOn(h.stateDir, { askedAt: "2026-08-11T00:00:00.000Z", answer: null });
      await run(h, () => readPausedState(h.stateDir, "work", UNIT) === null);
      expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:blocked`);
      expect(receiver.sent).toEqual([]);

      const asked = harness({ turns: [{ calls: [ASK] }], notices: receiver });
      await run(asked, () => receiver.sent.length === 1);
      expect(receiver.events()).toEqual(["paused"]);
    });

    test("a receiver that never answers does not hold up the pause", async () => {
      const receiver = noticeReceiver({ timeoutMs: 40, answer: () => new Promise(() => {}) });
      const h = harness({ turns: [{ calls: [ASK] }], notices: receiver });
      const loop = h.engine.loop();
      await waitUntil(() => receiver.sent.length === 1, "the first try");
      expect(h.writes).toContain(`add-label issue #${TICKET} phoebe:paused`);
      await waitUntil(() => h.records.length === 1, "the pause to be recorded");
      expect(h.records[0]).toMatchObject({ outcome: "paused", quarantined: false });
      const failed = (): string[] =>
        h.engine.lines.filter((line) => line.includes("Could not send the paused notice"));
      await waitUntil(() => failed().length === 1, "the failure to be logged");
      h.engine.drain.request();
      await loop;

      expect(receiver.sent).toHaveLength(3);
      expect(failed()).toHaveLength(1);
      expect(failed()[0]).toContain(`for tickets issue:${TICKET}`);
      expect(failed()[0]).toContain("no answer within 0.04 s (3 tries)");
      expect(h.engine.lines.join("\n")).not.toContain("hooks.example.test");
    });
  });

  test("no ask_human on a kind that is not pausable, or on a provider that cannot resume a session", async () => {
    const off = harness({ pausable: false, turns: [{}] });
    const offLoop = off.engine.loop();
    await waitUntil(() => off.records.length === 1, "the unpausable run to settle");
    expect(off.spawns[0]!.tools).not.toContain("ask_human");
    expect(off.spawns[0]!.env["CLAUDE_CONFIG_DIR"]).toBeUndefined();
    off.engine.drain.request();
    await offLoop;

    const cursor = harness({ turns: [{}], env: { PHOEBE_AGENT: "cursor", HOME: tenantRoot() } });
    const cursorLoop = cursor.engine.loop();
    await waitUntil(() => cursor.records.length === 1, "the cursor run to settle");
    expect(cursor.spawns[0]!.file).toBe("agent");
    expect(cursor.spawns[0]!.tools).toEqual(["get_unit", "get_thread", "mark_blocked"]);
    cursor.engine.drain.request();
    await cursorLoop;
  });

  test("an Antigravity unit is offered the unit tools without ask_human", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-antigravity-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, "received.jsonl");
    const model = "gemini-3.1-pro";
    const script: AcpScript = {
      log,
      authMethods: ["gemini-api-key"],
      options: [
        { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
      ],
      prompt: "hang",
    };
    const spawned: { file: string; stop: () => void }[] = [];
    const h = harness({
      turns: [],
      env: { PHOEBE_AGENT: "antigravity", GEMINI_API_KEY: "a-key", HOME: tenantRoot() },
      spawnAgent: (file) => {
        const agent = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");
        const child = spawn(process.execPath, [agent, JSON.stringify(script)], { stdio: "pipe" });
        spawned.push({ file, stop: () => void child.kill("SIGKILL") });
        return child;
      },
    });
    const loop = h.engine.loop();
    const received = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    await waitUntil(() => received().includes('"session/prompt"'), "the session to be prompted");

    const opened = received()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: unknown })
      .find(({ method }) => method === "session/new")!;
    const [server] = (
      opened.params as { mcpServers: { url: string; headers: { value: string }[] }[] }
    ).mcpServers;
    const token = server!.headers[0]!.value.replace("Bearer ", "");
    const { result } = await rpc(server!.url, token, 1, "tools/list");
    expect((result["tools"] as { name: string }[]).map(({ name }) => name)).toEqual([
      "get_unit",
      "get_thread",
      "mark_blocked",
    ]);
    expect(spawned.map(({ file }) => file)).toEqual(["agy"]);

    spawned[0]!.stop();
    await waitUntil(() => h.records.length === 1, "the antigravity run to settle");
    expect(h.records[0]).toMatchObject({ provider: "antigravity", model });
    h.engine.drain.request();
    await loop;
  });

  test("a Grok unit is offered ask_human, on sessions the engine keeps and the one login file", async () => {
    const home = tenantRoot();
    const log = join(home, "received.jsonl");
    const model = "grok-4.7";
    const script: AcpScript = {
      log,
      options: [
        { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
      ],
      prompt: "hang",
    };
    const spawned: { file: string; env: Record<string, string>; stop: () => void }[] = [];
    const h = harness({
      turns: [],
      env: { PHOEBE_AGENT: "grok", HOME: home },
      spawnAgent: (file, _args, { env }) => {
        const agent = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");
        const child = spawn(process.execPath, [agent, JSON.stringify(script)], { stdio: "pipe" });
        spawned.push({ file, env, stop: () => void child.kill("SIGKILL") });
        return child;
      },
    });
    const loop = h.engine.loop();
    const received = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    await waitUntil(() => received().includes('"session/prompt"'), "the session to be prompted");

    const { url } = received()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: unknown })
      .flatMap(({ method, params }) =>
        method === "session/new" ? (params as { mcpServers: { url: string }[] }).mcpServers : [],
      )[0]!;
    const { file, env, stop } = spawned[0]!;
    const { result } = await rpc(url, env["PHOEBE_MCP_TOKEN"]!, 1, "tools/list");
    expect((result["tools"] as { name: string }[]).map(({ name }) => name)).toContain("ask_human");
    expect(file).toBe("grok");
    expect(env).toMatchObject({
      GROK_HOME: join(h.stateDir, "work", "sessions", "grok"),
      GROK_AUTH_PATH: join(home, ".grok", "auth.json"),
      GROK_DISABLE_AUTOUPDATER: "1",
    });

    stop();
    await waitUntil(() => h.records.length === 1, "the grok run to settle");
    h.engine.drain.request();
    await loop;
  });
});

describe("answering a paused unit over GitHub comments (#1141)", () => {
  const TICKET = 12;
  const UNIT = { kind: "tickets", id: `issue:${TICKET}` };
  const POSTED_AT = "2026-08-18T00:00:00.000Z";
  const CHECKPOINT_REF = "refs/phoebe/paused/work/tickets/issue%3A12";

  type Reply = Partial<PauseThreadComment> & { id: number };

  function reply(overrides: Reply): PauseThreadComment {
    return {
      body: `reply ${overrides.id}`,
      createdAt: "2026-08-18T06:00:00Z",
      authorLogin: "ada",
      authorAssociation: "COLLABORATOR",
      authorIsBot: false,
      ...overrides,
    };
  }

  const QUESTION_COMMENT = reply({
    id: 100,
    body: `**Phoebe has a question**\n\n<!-- phoebe-paused id=q1 -->`,
    createdAt: "2026-08-18T00:00:05Z",
    authorLogin: PHOEBE_LOGIN,
    authorAssociation: "OWNER",
  });

  type Turn = { exitCode?: number };

  function harness(
    opts: {
      offered?: boolean;
      turns?: Turn[];
      definition?: Partial<AnyWorkKindDefinition>;
      github?: GitHubStubOverrides;
      notices?: NoticeReceiver;
    } = {},
  ) {
    const dataBase = tenantRoot();
    const stateDir = derivePaths(minimalUser().repoSlug, dataBase).stateDir;
    const promptFile = join(dataBase, "tickets-prompt.md");
    writeFileSync(promptFile, "Work the ticket.");
    const writes: string[] = [];
    const threadReads: string[] = [];
    let verbHandler: ((ask: PausedVerbAsk) => PausedVerbResult) | null = null;
    const pausedVerbs: PausedVerbServer = {
      serve: (handle) => {
        verbHandler = handle;
        return () => {};
      },
      dispose: () => {},
    };
    const verb = (ask: PausedVerbAsk): PausedVerbResult => verbHandler!(ask);
    const unreadable: { error: Error | null } = { error: null };
    const records: UnitRecordInput[] = [];
    const spawns: Array<{ args: readonly string[]; prompt: string }> = [];
    const thread: PauseThread = {
      state: "open",
      labels: ["tickets", "phoebe:paused"],
      comments: [QUESTION_COMMENT],
    };
    let offered = opts.offered ?? false;
    const kind: LoadedCustomKind = {
      name: "tickets",
      options: undefined,
      definition: {
        name: "tickets",
        oneShotEligible: true,
        pausable: true,
        promptFile,
        workspace: "scratch",
        unitKey: "issue",
        unitLabel: "tickets",
        report: { noun: "ticket(s)", describe: (unit: { ref: string }) => unit.ref },
        fetch: () => Promise.resolve({}),
        select: (_gathered: unknown, ctx: WorkKindCtx) => {
          const ref = `issue:${TICKET}`;
          const unit =
            offered && !ctx.paused?.has(ref)
              ? { ref, github: { objectType: "issue", id: TICKET } }
              : null;
          return { unit, skipped: [], total: unit ? 1 : 0 };
        },
        run: async (_unit: unknown, ctx: WorkKindRunCtx) => {
          offered = false;
          await ctx.agent.run();
        },
        ...opts.definition,
      } as AnyWorkKindDefinition,
    };
    const notInThisTest = (): never => {
      throw new Error("not in this test");
    };
    const git = stubGit({});
    const spawnAgent: SpawnAgent = (_file, args) => {
      const turn = opts.turns?.[spawns.length] ?? {};
      const spawn = { args, prompt: "" };
      spawns.push(spawn);
      const events = new EventEmitter();
      setTimeout(() => {
        events.emit(
          "stdout",
          Buffer.from(
            `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}\n` +
              `${JSON.stringify({ type: "result", result: "done", total_cost_usd: 0 })}\n`,
          ),
        );
        events.emit("close", turn.exitCode ?? 0);
      }, 1);
      return {
        stdout: { on: (_event, listener) => events.on("stdout", listener) },
        stderr: { on: () => {} },
        stdin: {
          write: (data: string) => {
            spawn.prompt += data;
          },
          end: () => {},
        },
        on: (event: string, listener: (...a: unknown[]) => void) => events.on(event, listener),
        kill: () => true,
      } as AgentChild;
    };
    const engine = concurrentEngine({
      kinds: [{ kind }],
      concurrency: 1,
      dataBase,
      notices: opts.notices,
      pausedVerbs,
      recordUnit: (record) => records.push(record),
      spawnAgent,
      git: () => git.git,
      unitToolGitHub: {
        issue: async () => {
          throw new Error("not in this test");
        },
        pull: async () => {
          throw new Error("not in this test");
        },
        comments: async () => [],
        checkRuns: async () => [],
        checkRunLog: async () => "",
        postComment: async () => {},
        editIssueBody: notInThisTest,
        closeIssue: notInThisTest,
        createIssue: notInThisTest,
        addLabels: notInThisTest,
        retitlePull: notInThisTest,
        reviewThreads: notInThisTest,
        replyToReviewThread: notInThisTest,
        resolveReviewThread: notInThisTest,
        checkJob: notInThisTest,
        rerunFailedJobs: notInThisTest,
      },
      github: {
        listQuarantinedIssues: () => [],
        listNativelyStackedPrs: () => [],
        listFeatureIntegrationPrs: () => [],
        listLabeledIssues: () => [],
        createLabel: () => {},
        addIssueLabel: () => {},
        removeIssueLabel: () => {},
        issueLabels: () => ["tickets"],
        issueState: () => ({ state: "open", stateReason: null, closedAt: null }),
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: true }),
        issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
        addUnitLabel: (target, label) => {
          writes.push(`add-label ${target.objectType} #${target.id} ${label}`);
        },
        removeUnitLabel: (target, label) => {
          writes.push(`remove-label ${target.objectType} #${target.id} ${label}`);
        },
        postUnitComment: (target, body) => {
          writes.push(`comment ${target.objectType} #${target.id} ${body}`);
        },
        pauseThread: (target, since) => {
          threadReads.push(`${target.objectType} #${target.id} since ${since}`);
          if (unreadable.error !== null) throw unreadable.error;
          return thread;
        },
        ...opts.github,
      },
    });
    return {
      engine,
      stateDir,
      writes,
      unreadable,
      threadReads,
      records,
      spawns,
      thread,
      gitCalls: git.calls,
      verb,
    };
  }

  function pausedOn(stateDir: string, overrides: Partial<PausedUnitState> = {}): void {
    writePausedState(stateDir, {
      v: 1,
      pipeline: "work",
      unit: UNIT,
      payload: { ref: `issue:${TICKET}`, github: { objectType: "issue", id: TICKET } },
      target: { objectType: "issue", id: TICKET },
      baseBranch: "main",
      baseSha: null,
      checkpoint: {
        ref: CHECKPOINT_REF,
        sha: "c0ffee",
        head: "c0ffee",
        wip: false,
        branch: null,
      },
      question: {
        id: "q1",
        question: "REST or gRPC?",
        context: null,
        choices: ["REST", "gRPC"],
        allowFreeform: true,
      },
      askedAt: POSTED_AT,
      questionCount: 1,
      provider: "claude",
      model: "claude-sonnet-5-5",
      sessionId: "sess-1",
      priorUsageTotals: null,
      channel: { github: { questionId: "q1", postedAt: POSTED_AT } },
      answer: null,
      ...overrides,
    });
  }

  function droppedCheckpoint(gitCalls: readonly string[][]): boolean {
    return gitCalls.some(
      (args) => args[0] === "update-ref" && args[1] === "-d" && args[2] === CHECKPOINT_REF,
    );
  }

  test("a collaborator's reply after the question comment takes the label off and resumes the session with it on the same pass", async () => {
    const receiver = noticeReceiver();
    const h = harness({ notices: receiver });
    pausedOn(h.stateDir);
    h.thread.comments.push(reply({ id: 1, body: "1 — the clients already speak it." }));
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");

    expect(h.threadReads[0]).toBe(`issue #${TICKET} since ${POSTED_AT}`);
    expect(h.writes).toEqual([`remove-label issue #${TICKET} phoebe:paused`]);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.args[h.spawns[0]!.args.indexOf("--resume") + 1]).toBe("sess-1");
    expect(h.spawns[0]!.prompt).toContain(
      "The answer from ada:\n\nChoice 1: REST\n\n1 — the clients already speak it.",
    );
    expect(h.records[0]).toMatchObject({ outcome: "completed" });
    expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
    expect(h.engine.lines.join("\n")).toContain(
      "ada answered question q1 on issue #12 (comment 1)",
    );

    h.engine.drain.request();
    await loop;
    expect(receiver.sent).toEqual([]);
  });

  test("strangers, bots, Phoebe itself and comments older than the question leave the unit paused, and each is logged once", async () => {
    const h = harness();
    pausedOn(h.stateDir);
    h.thread.comments.unshift(
      reply({ id: 1, createdAt: "2026-08-17T23:00:00Z", body: "Edited after the question." }),
    );
    h.thread.comments.push(
      reply({ id: 2, authorLogin: "drive-by", authorAssociation: "NONE", body: "1" }),
      reply({ id: 3, authorLogin: "renovate[bot]", authorAssociation: "NONE" }),
      reply({ id: 4, authorLogin: "helper", authorIsBot: true }),
      reply({ id: 5, authorLogin: PHOEBE_LOGIN, authorAssociation: "OWNER" }),
    );
    const loop = h.engine.loop();
    await waitUntil(() => h.threadReads.length >= 1, "the first answer scan");
    await waitUntil(() => {
      h.engine.drain.tick();
      return h.threadReads.length >= 2;
    }, "a second answer scan");

    expect(h.spawns).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(readPausedState(h.stateDir, "work", UNIT)).toMatchObject({ answer: null });
    expect(droppedCheckpoint(h.gitCalls)).toBe(false);
    const ignored = h.engine.lines.filter((line) => line.includes("Ignored comment"));
    expect(ignored.map((line) => /Ignored comment (\d+)/.exec(line)![1])).toEqual([
      "2",
      "3",
      "4",
      "5",
    ]);

    h.engine.drain.request();
    await loop;
  });

  test("closing the issue before an answer drops the paused state and the checkpoint ref without resuming", async () => {
    const receiver = noticeReceiver();
    const h = harness({ notices: receiver });
    pausedOn(h.stateDir);
    h.thread.state = "closed";
    const loop = h.engine.loop();
    await waitUntil(
      () => readPausedState(h.stateDir, "work", UNIT) === null,
      "the closed unit to be dropped",
    );

    expect(droppedCheckpoint(h.gitCalls)).toBe(true);
    expect(h.spawns).toEqual([]);
    expect(h.writes).toEqual([`remove-label issue #${TICKET} phoebe:paused`]);
    expect(h.engine.lines.join("\n")).toContain("issue #12 was closed before question q1");

    h.engine.drain.request();
    await loop;
    expect(receiver.sent).toEqual([]);
  });

  test("taking phoebe:paused off by hand drops the paused work, and the ticket goes back to selection as a fresh run", async () => {
    const receiver = noticeReceiver();
    const h = harness({ offered: true, turns: [{}], notices: receiver });
    pausedOn(h.stateDir);
    h.thread.labels = ["tickets"];
    const loop = h.engine.loop();
    await waitUntil(() => h.records.length === 1, "the fresh run to be recorded");

    expect(droppedCheckpoint(h.gitCalls)).toBe(true);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.args).not.toContain("--resume");
    expect(h.spawns[0]!.prompt).not.toContain("REST or gRPC?");
    expect(h.engine.lines.join("\n")).toContain(
      "phoebe:paused was removed from issue #12 before question q1",
    );

    h.engine.drain.request();
    await loop;
    expect(receiver.sent).toEqual([]);
  });

  describe("an answer to a kind's own question (#1181)", () => {
    const KIND_PAUSE = { kindPause: { tool: "propose_plan", data: { revision: 2 } } };

    test("a handler that settles ends the unit with no agent run, the label off, and no paused state or checkpoint ref", async () => {
      const choices: Array<string | null> = [];
      const h = harness({
        definition: {
          onAnswer: (_unit, { choice }) => {
            choices.push(choice);
            return { outcome: "settled", summary: "filed" };
          },
        },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      h.thread.comments.push(reply({ id: 1, body: "2" }));
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the settled unit to be recorded");

      expect(choices).toEqual(["gRPC"]);
      expect(h.records[0]).toMatchObject({ outcome: "completed", detail: "filed" });
      expect(h.spawns).toEqual([]);
      expect(new Set(h.writes)).toEqual(new Set([`remove-label issue #${TICKET} phoebe:paused`]));
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      expect(droppedCheckpoint(h.gitCalls)).toBe(true);
      h.engine.drain.request();
      await loop;
    });

    test("an answer given through the verb phoebe answer and the deployment API share reaches the handler", async () => {
      const heard: WorkKindAnswer[] = [];
      const h = harness({
        definition: {
          onAnswer: (_unit, answered) => {
            heard.push(answered);
            return { outcome: "settled" };
          },
        },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      expect(
        h.verb({ verb: "answer", questionId: "q1", text: "rest", by: "device:laptop" }).outcome,
      ).toBe("answered");
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the settled unit to be recorded");
      expect(heard).toEqual([
        {
          tool: "propose_plan",
          data: { revision: 2 },
          answer: { text: "rest", answeredAt: "2026-08-19T00:00:00.000Z", by: "device:laptop" },
          choice: "REST",
        },
      ]);
      h.engine.drain.request();
      await loop;
    });

    test("cancelling a kind's question drops the unit without calling the handler", () => {
      const h = harness({
        definition: {
          onAnswer: () => {
            throw new Error("cancelled questions have no answer");
          },
        },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      expect(h.verb({ verb: "cancel", questionId: "q1", by: "shell" }).outcome).toBe("cancelled");
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
    });

    test("a handler that throws hears the same answer each pass, and the third throw in a row parks the issue with the error", async () => {
      const heard: WorkKindAnswer[] = [];
      const receiver = noticeReceiver();
      const h = harness({
        notices: receiver,
        definition: {
          onAnswer: (_unit, answered) => {
            heard.push(structuredClone(answered));
            (answered.data as { revision: number }).revision += 1;
            throw new Error(`GitHub said 502 (try ${heard.length}) ghp_${"a".repeat(36)}`);
          },
        },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      h.thread.comments.push(reply({ id: 1, body: "1" }));
      const loop = h.engine.loop();
      for (const failures of [1, 2]) {
        await waitUntil(() => h.records.length === failures, `failure ${failures}`);
        await settle();
        expect(h.records).toHaveLength(failures);
        expect(h.records.at(-1)!.outcome).toBe("failed");
        expect(readPausedState(h.stateDir, "work", UNIT)).toMatchObject({
          answer: { by: "ada" },
          kindPause: { data: { revision: 2 }, failures: { count: failures } },
        });
        expect(droppedCheckpoint(h.gitCalls)).toBe(false);
        expect(h.writes).toHaveLength(1);
        h.engine.drain.tick();
      }
      await waitUntil(() => h.records.length === 3, "the third failure");

      expect(heard).toHaveLength(3);
      expect(heard[1]).toEqual(heard[0]);
      expect(heard[2]).toEqual(heard[0]);
      expect(h.spawns).toEqual([]);
      expect(h.writes[1]).toBe(`add-label issue #${TICKET} phoebe:blocked`);
      expect(h.writes[2]).toContain("failed 3 times in a row");
      expect(h.writes[2]).toContain("GitHub said 502 (try 3) [redacted]");
      expect(h.writes.slice(3)).toEqual([`remove-label issue #${TICKET} phoebe:paused`]);
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      expect(droppedCheckpoint(h.gitCalls)).toBe(true);
      h.engine.drain.request();
      await loop;
      expect(receiver.events()).toEqual(["blocked"]);
      const reason = receiver.sent[0]!.body["reason"];
      expect(reason).toContain("failed 3 times in a row");
      expect(h.writes[2]).toContain(reason);
    });

    test("a settle takes off a phoebe:paused label the answer could not", async () => {
      const removed: string[] = [];
      const h = harness({
        definition: { onAnswer: () => ({ outcome: "settled" }) },
        github: {
          removeUnitLabel: (_target, label) => {
            removed.push(label);
            if (removed.length === 1) throw new Error("HTTP 502");
          },
        },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      h.thread.comments.push(reply({ id: 1, body: "1" }));
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the settled unit to be recorded");
      expect(removed).toEqual(["phoebe:paused", "phoebe:paused"]);
      h.engine.drain.request();
      await loop;
    });

    test("a park GitHub refuses is tried again next pass, without calling the handler again", async () => {
      let calls = 0;
      let refusing = true;
      const parked: string[] = [];
      const receiver = noticeReceiver();
      const h = harness({
        notices: receiver,
        definition: {
          onAnswer: () => {
            calls += 1;
            throw new Error("still down");
          },
        },
        github: {
          postUnitComment: (_target, body) => {
            if (refusing) throw new Error("HTTP 502");
            parked.push(body);
          },
        },
      });
      pausedOn(h.stateDir, {
        kindPause: { ...KIND_PAUSE.kindPause, failures: { count: 2, error: "down" } },
        answer: { text: "REST.", answeredAt: "2026-08-18T12:00:00.000Z", by: "octo" },
      });
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the park that failed");
      await settle();
      expect(readPausedState(h.stateDir, "work", UNIT)).toMatchObject({
        kindPause: { failures: { count: 3, error: "still down" } },
      });
      refusing = false;
      h.engine.drain.tick();
      await waitUntil(
        () => readPausedState(h.stateDir, "work", UNIT) === null,
        "the park that worked",
      );
      expect(calls).toBe(1);
      expect(h.records).toHaveLength(1);
      expect(parked).toHaveLength(1);
      expect(parked[0]).toContain("failed 3 times in a row");
      expect(parked[0]).toContain("still down");
      h.engine.drain.request();
      await loop;
      expect(receiver.sent.map(({ body }) => [body.event, body["commentUrl"]])).toEqual([
        ["blocked", null],
      ]);
    });

    test("a handler that returns neither outcome counts as a failure", async () => {
      const h = harness({
        definition: { onAnswer: () => undefined as unknown as { outcome: "resume" } },
      });
      pausedOn(h.stateDir, KIND_PAUSE);
      h.thread.comments.push(reply({ id: 1 }));
      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the failure");
      expect(h.records[0]).toMatchObject({
        outcome: "failed",
        detail: expect.stringContaining("`onAnswer` must return"),
      });
      expect(readPausedState(h.stateDir, "work", UNIT)?.answer).not.toBeNull();
      h.engine.drain.request();
      await loop;
    });
  });

  describe("answering and cancelling outside GitHub (#1142)", () => {
    const ANSWER: PausedVerbAsk = {
      verb: "answer",
      questionId: "q1",
      text: "2",
      by: "device:laptop",
    };

    test("the question id a paused notice carries is the one that answers it (#1200)", async () => {
      const receiver = noticeReceiver();
      const h = harness({ turns: [{}], notices: receiver });
      pausedOn(h.stateDir, { channel: {} });
      const loop = h.engine.loop();
      await waitUntil(() => receiver.sent.length === 1, "the paused notice");
      const { id } = receiver.sent[0]!.body["question"] as { id: string };

      expect(h.verb({ ...ANSWER, questionId: id })).toMatchObject({ outcome: "answered" });
      h.engine.drain.tick();
      await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");
      h.engine.drain.request();
      await loop;
      expect(receiver.events()).toEqual(["paused"]);
    });

    test("an answer is recorded, mirrored to the issue, unlabels it, and the unit resumes with it", async () => {
      const h = harness({ turns: [{}] });
      pausedOn(h.stateDir);

      expect(h.verb(ANSWER)).toEqual({
        outcome: "answered",
        detail: `answer to question q1 recorded and noted on issue #${TICKET}`,
      });
      expect(h.threadReads).toEqual([`issue #${TICKET} since ${POSTED_AT}`]);
      expect(h.writes).toHaveLength(2);
      const [audit, unlabel] = h.writes;
      expect(audit).toContain(`comment issue #${TICKET} **Answered** by device:laptop`);
      expect(audit).toContain("> REST or gRPC?\n\n> Choice 2: gRPC\n> \n> 2");
      expect(audit!.endsWith("<!-- phoebe-paused-answered id=q1 -->")).toBe(true);
      expect(unlabel).toBe(`remove-label issue #${TICKET} phoebe:paused`);
      expect(readPausedState(h.stateDir, "work", UNIT)?.answer).toEqual({
        text: "Choice 2: gRPC\n\n2",
        answeredAt: "2026-08-19T00:00:00.000Z",
        by: "device:laptop",
      });

      expect(h.verb({ ...ANSWER, text: "REST" })).toEqual({
        outcome: "conflict",
        detail: "question q1 was already answered by device:laptop at 2026-08-19T00:00:00.000Z",
      });
      expect(h.verb({ verb: "cancel", questionId: "q1", by: "shell" })).toEqual({
        outcome: "conflict",
        detail: `question q1 was answered and tickets issue:${TICKET} is resuming`,
      });

      const loop = h.engine.loop();
      await waitUntil(() => h.records.length === 1, "the resumed segment to be recorded");
      expect(h.spawns[0]!.prompt).toContain("The answer from device:laptop:\n\nChoice 2: gRPC");
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      h.engine.drain.request();
      await loop;
    });

    test("an answer or a cancel through an agent session says so on the issue (#1199)", () => {
      for (const ask of [
        { ...ANSWER, agentSession: "laptop" },
        {
          verb: "cancel" as const,
          questionId: "q1",
          by: "device:laptop",
          agentSession: "laptop",
        },
      ]) {
        const h = harness();
        pausedOn(h.stateDir);
        h.verb(ask);
        expect(h.writes[0]).toContain('through the agent session "laptop"');
      }
    });

    test("a reply already on GitHub wins: the answer is refused with the reply named, and the reply is recorded", () => {
      const h = harness();
      pausedOn(h.stateDir);
      h.thread.comments.push(
        reply({
          id: 7,
          body: "REST, please.",
          url: "https://github.com/acme/widget/issues/12#issuecomment-7",
        }),
      );

      expect(h.verb(ANSWER)).toEqual({
        outcome: "conflict",
        detail: `ada answered question q1 on issue #${TICKET} first`,
        winner: {
          commentId: 7,
          url: "https://github.com/acme/widget/issues/12#issuecomment-7",
          author: "ada",
          createdAt: "2026-08-18T06:00:00Z",
          body: "REST, please.",
        },
      });
      expect(h.writes).toEqual([`remove-label issue #${TICKET} phoebe:paused`]);
      expect(readPausedState(h.stateDir, "work", UNIT)?.answer).toEqual({
        text: "REST, please.",
        answeredAt: "2026-08-18T06:00:00Z",
        by: "ada",
      });
    });

    test("GitHub it cannot read leaves the question open, since an earlier reply might be there", () => {
      const h = harness();
      pausedOn(h.stateDir);
      h.unreadable.error = new Error("HTTP 502");
      expect(h.verb(ANSWER)).toEqual({
        outcome: "unavailable",
        detail: `issue #${TICKET} could not be read to check for an answer there first: HTTP 502`,
      });
      expect(readPausedState(h.stateDir, "work", UNIT)?.answer).toBeNull();
      expect(h.writes).toEqual([]);
    });

    test("cancelling unlabels the issue, says so there, and drops the state and the checkpoint ref", () => {
      const receiver = noticeReceiver();
      const h = harness({ notices: receiver });
      pausedOn(h.stateDir);

      expect(h.verb({ verb: "cancel", questionId: "q1", by: "shell" })).toEqual({
        outcome: "cancelled",
        detail: `dropped the paused work on tickets issue:${TICKET}`,
      });
      expect(h.writes).toHaveLength(2);
      expect(h.writes[0]).toContain(`comment issue #${TICKET} **Cancelled** by shell`);
      expect(h.writes[0]!.endsWith("<!-- phoebe-paused-cancelled id=q1 -->")).toBe(true);
      expect(h.writes[1]).toBe(`remove-label issue #${TICKET} phoebe:paused`);
      expect(readPausedState(h.stateDir, "work", UNIT)).toBeNull();
      expect(droppedCheckpoint(h.gitCalls)).toBe(true);
      expect(receiver.sent).toEqual([]);
    });

    test("a question no unit waits on is not found, and an empty answer is refused", () => {
      const h = harness();
      expect(h.verb({ ...ANSWER, questionId: "nope" })).toEqual({
        outcome: "not-found",
        detail: "no unit on work waits on question nope",
      });
      expect(h.verb({ verb: "cancel", questionId: "nope", by: "shell" }).outcome).toBe("not-found");
      pausedOn(h.stateDir);
      expect(h.verb({ ...ANSWER, text: "  " })).toEqual({
        outcome: "refused",
        detail: "the answer is empty",
      });
      expect(h.writes).toEqual([]);
    });
  });
});
