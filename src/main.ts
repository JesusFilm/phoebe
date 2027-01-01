import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { MCP_SERVER_NAME } from "./mcp/protocol.ts";
import {
  MCP_TOKEN_ENV,
  redactSecretText,
  startMcpServer,
  type McpHost,
  type McpSession,
} from "./mcp/server.ts";
import {
  emptyUnitToolOutcome,
  ASK_HUMAN_TOOL_NAME,
  SHARED_UNIT_TOOL_NAMES,
  kindPauseRecorder,
  readUnitTools,
  sharedUnitTools,
  type AskHumanAllowance,
  type PrDescription,
  type UnitToolOutcome,
} from "./mcp/shared-tools.ts";
import { kindUnitToolNames, kindUnitTools, type KindToolPolicy } from "./mcp/kind-tools.ts";
import { createAsyncGh, createUnitToolGitHub, type UnitToolGitHub } from "./mcp/unit-github.ts";
import {
  answerObjectionsTool,
  reportObjectionsTool,
  WITHHELD_FROM_FIX_RUN,
} from "./mcp/pre-review-tools.ts";
import {
  validateUnitTools,
  type ServedUnitTool,
  type UnitToolDefinition,
} from "./mcp/unit-tool.ts";
import {
  answered,
  objectionsPrompt,
  PRE_REVIEW_OVERTIME_MS,
  preReviewResult,
  preReviewSectionOf,
  shippedPreReviewPrompt,
  withPreReviewSection,
  type Objection,
  type ObjectionAnswer,
  type PreReviewReport,
} from "./pre-review.ts";
import { openCloneCheckout, type CheckoutRequest, type UnitCheckout } from "./unit-checkouts.ts";
import { createUnitClones, type UnitClone, type UnitClones } from "./unit-clones.ts";
import { createCloneHub, FETCH_TIMEOUT_MS, type CloneHub } from "./clone-hub.ts";
import { createCloneLeases } from "./clone-lease.ts";
import { acrossCheckouts, envInContainer, inTenantContainer } from "./container-execution.ts";
import { connectToRunner, type CloneExecution, type RunnerConnection } from "./runner/connect.ts";
import {
  AgentOutOfMemoryError,
  killsBetween,
  memoryKillsOf,
  memoryLimitSentence,
  watchAgent,
  type MemoryLosses,
} from "./container-memory.ts";
import { takeRunnerAddress } from "./runner-session.ts";
import { packSession, SESSION_COPY_MS, unpackSession } from "./container-session.ts";
import type { MemoryKills } from "./runner/protocol.ts";
import { keepConnected, type KeptConnection, type RunnerSource } from "./runner/keep-connected.ts";
import {
  LOSSES_BEFORE_QUARANTINE,
  lostUnitsPathFor,
  openLostUnits,
  type LostUnit,
} from "./lost-units.ts";
import { restoreWorktree, snapshotWorktree, type WorktreeSnapshot } from "./worktree-snapshot.ts";
import {
  ASK_HUMAN_STOP_GRACE_MS,
  baseDriftNote,
  checkpointRefFor,
  checkpointWorktree,
  answerFailedComment,
  chosenChoice,
  consumePausedState,
  continuationPrompt,
  deleteCheckpointRef,
  deletePausedState,
  findPausedByQuestion,
  isGitWorktree,
  listPausedStates,
  newQuestionId,
  PAUSE_OVERTIME_MS,
  pauseExpired,
  pauseExpiredComment,
  pausedAnswerText,
  pausedSessionPath,
  recordPausedAnswer,
  readPausedState,
  restoreCheckpoint,
  resumePrompt,
  sessionsDirFor,
  submoduleWork,
  submoduleWorkMessage,
  unconsumePausedState,
  withAnswerFailure,
  withoutAnswerFailures,
  worktreeDiffSummary,
  writePausedSession,
  writePausedState,
  type AskedQuestion,
  type KindPause,
  type PausedAnswer,
  type PausedCheckpoint,
  type PausedUnitState,
} from "./paused-unit.ts";
import {
  answerFromReply,
  githubChannelOf,
  pausedAnsweredComment,
  pausedCancelledComment,
  pausedQuestionComment,
  PHOEBE_PAUSED,
  PHOEBE_PAUSED_LABEL,
  scanPauseReplies,
  type PausedGitHubChannel,
} from "./paused-github.ts";
import { parseDurationMs } from "./duration.ts";
import type { AgentRunRecord, AgentRunRole, AgentRunUsage } from "./contracts/unit-record.ts";
import {
  DEFAULT_PIPELINE_NAME,
  noticeEnvKeys,
  workKindOverride,
  type NoticeEvent,
  type PhoebeConfig,
} from "./config-schema.ts";
import {
  createNoticeSender,
  noticeQuestion,
  noticeReason,
  type NoticeMessage,
  type NoticeTransport,
} from "./notice.ts";
import {
  preReviewOf,
  selectPreReviewer,
  selectProviderForKind,
  stepUpsOf,
  type KindDefinitionDefaults,
  type PreReviewSelection,
  type ProviderSelection,
} from "./provider-selection.ts";
import { assertProviderKeysPresent, loginFileProbe } from "./provider-key.ts";
import { parsePipelineName, declaredPipeline, resolvePollIntervalMs } from "./pipeline.ts";
import { detectAppCredentials, mintInstallationToken } from "./gh-app.ts";
import { GitHubRateLimitError, isCommentRefusedError, rateLimitWaitMs } from "./gh-error.ts";
import { asBranchRef, asPrNumber, asSha, type BranchRef, type PrNumber } from "./branded.ts";
import {
  createGitHubClient,
  type FeatureIntegrationPr,
  type GitHubClient,
  type OwnOpenPr,
  type PauseThread,
  type QuarantinedUnit,
  type StackedPhoebePr,
  type UnitTarget,
} from "./github-client.ts";
import { whyOutOfDate } from "./image-record.ts";
import { buildAgentEnv, providerKeyNames } from "./agent-env.ts";
import { buildCheckoutGitEnv, buildInstallCommandEnv, buildPromptShellEnv } from "./shell-env.ts";
import { installDrainSignal, type DrainSignal } from "./drain.ts";
import {
  BrokerDisconnectedError,
  CredentialLeaseTimedOutError,
  CredentialRefreshBlockedError,
  type CredentialClient,
} from "./credential-client.ts";
import type { SlotClient } from "./slot-client.ts";
import type { ReportClient } from "./report-client.ts";
import type { ManualRunInbox } from "./manual-run.ts";
import type { SpendHoldState } from "./spend-hold.ts";
import type { WakeListener } from "./wake.ts";
import type { PausedVerbAsk, PausedVerbResult, PausedVerbServer } from "./paused-verbs.ts";
import { createEngineIpc, processChannel } from "./engine-ipc.ts";
import { mergeOrderPlan } from "./merge-order.ts";
import { agentCredential, type AgentCredential } from "./agent-credential.ts";
import { openAgentRelay, type AgentRelay } from "./agent-relay.ts";
import type { ProxyClient } from "./credential-proxy-client.ts";
import { createFailureStreak, type FailureHold } from "./failure-hold.ts";
import { describeSpendHold } from "./spend.ts";
import {
  RunTimeoutError,
  resolveRunTimeoutMs,
  resolveRunTimeoutMsForKind,
  runWithDeadline,
  type DeadlineTimers,
} from "./run-timeout.ts";
import {
  createEmitUnitEvent,
  createEngineLog,
  createForgetInherited,
  createNoteContainer,
  deploymentNameFrom,
  statusPathFor,
  type EmitUnitEvent,
  type EngineLog,
  type SnapshotWriterDeps,
  type StatusSnapshot,
  type UnitEvent,
  type UnitRef,
} from "./unit-event.ts";
import {
  badRunsInARow,
  buildQuarantineComment,
  buildUnitTimeoutComment,
  buildUnstickComment,
  decideAutoUnstick,
  decideTimeoutRecord,
  describeLosses,
  latestTimeoutMarker,
  loginMismatchWarning,
  PHOEBE_QUARANTINE_LABEL,
  resolveMaxUnproductiveRuns,
  type SettingsChange,
} from "./quarantine.ts";
import { join } from "node:path";
import {
  EXECUTION_REFUSED_MESSAGE,
  executionDecision,
  isInsideContainer,
} from "./execution-gate.ts";
import { defaultGit, withOutputPrefix, type GitRunner } from "./git-model.ts";
import {
  appendTrailerToCommits,
  checkoutGit,
  commitCount,
  dirtyFileCount,
  readCheckoutHead,
  type CheckoutGit,
  type CheckoutPlace,
} from "./checkout-git.ts";
import {
  branchHeadOnOrigin,
  breakOwnLeases,
  createOriginHub,
  ensureOriginClone,
  requiresOriginClone,
  type OriginHub,
} from "./origin-hub.ts";
import { formatLeaseReason, WorktreeLeasedError } from "./worktree-lease.ts";
import { engineOwned, kindCheckoutDir, unitDir, unitOwner } from "./unit-scope.ts";
import { prefixedWriter, runCommandPrefixed } from "./prefixed-output.ts";
import { withCloneLock } from "./clone-lock.ts";
import { READONLY_WORKTREES_SEGMENT } from "./paths.ts";
import { sweepScope, type SweepScope } from "./sweep-scope.ts";
import { watchForOutage } from "./container-outage.ts";
import { CONTAINER_HAS_NO_KEY, CONTAINER_IS_STOPPING } from "./tenant-container.ts";
import { PROVIDERS } from "./providers/providers.ts";
import { resolveIssueCoAuthorTrailer } from "./co-author.ts";
import { McpSetupError } from "./providers/run-agent.ts";
import { runTrackedAgent } from "./tracked-agent-run.ts";
import type { AgentRunResult } from "./providers/types.ts";
import { costBasisFor } from "./providers/usage.ts";
import {
  abandonedRecord,
  agentRunRecord,
  completedDetail,
  createRecordUnit,
  promptShaOf,
  readEngineCommit,
  unitsPathFor,
  sessionTotals,
  usageReadingMs,
  type AgentRunTrack,
  type RecordUnit,
} from "./unit-record.ts";
import type { UnitRecord, UnitRecordOutcome } from "./contracts/unit-record.ts";
import { moduleDirOf } from "./package-resource.ts";
import type { Provider, SpawnAgent } from "./providers/types.ts";
import {
  assertPromptFilesExist,
  buildDefaultPromptArgs,
  loadPromptTemplate as loadPromptTemplateFromRoot,
  renderPrompt,
  type PromptShell,
} from "./prompt.ts";
import { ghNotAvailable, REFUSE_GH, withGitHubPromptArgs } from "./prompt-github.ts";
import { runPromptShell } from "./prompt-shell.ts";
import type {
  AgentExecution,
  ExecutionBackend,
  StartProcess,
  UnitExecution,
  UnitPlace,
} from "./execution-backend.ts";
import { createLocalBackend } from "./local-backend.ts";
import { AGENT_STOP_MAX_MS, spawnThrough } from "./providers/agent-process.ts";
import {
  addressedByPhoebeComment,
  buildDescribedPrBody,
  buildInitialPrBody,
  followUpPrComment,
  isLandedMember,
  issueBranch,
  parseIssueNumberFromBranch,
  stackedPrComment,
  RUN_ONCE_NOTHING_MESSAGE,
  validateWorkOrder,
  type BlockerPrState,
  type Issue,
  type StackedOn,
} from "./orchestrator.ts";
import { featureBranch, resolveFeature, type Feature } from "./feature-branch.ts";
import { checkTourStops, type ReviewTour, type TourStop } from "./review-tour.ts";
import { riskLineOf } from "./risk-grade.ts";
import { createRiskGrader, type KnownInputs, type UnitRisk } from "./risk-grader.ts";
import {
  COMMITLINT_TIMEOUT_MS,
  cachedTitleConvention,
  commitlintTitle,
  dependencyGroupOf,
  intentFromTitle,
  prTitle,
  retitleFor,
  titleProblems,
  type TitleConvention,
} from "./pr-title.ts";
import {
  memberIssueNumber,
  membersToMark,
  withClosesSection,
  type MergedMemberIssue,
} from "./feature-closes.ts";
import {
  addLabelCreatingIfMissing,
  addUnitLabelCreatingIfMissing,
  mergedLabelOf,
  quarantineLabelOf,
} from "./labels.ts";
import {
  BLOCKED_MARKER,
  buildBlockedComment,
  liveBlockedComment,
  PHOEBE_BLOCKED,
  PHOEBE_BLOCKED_LABEL,
} from "./blocked.ts";
import {
  createWorkSource,
  withFreshMergeInfo,
  type Clock,
  type GatheredCycle,
  type WorkSource,
} from "./cycle-work-source.ts";
import type {
  AgentHelpers,
  AgentWorkflowOutcome,
  KindCheckout,
  WorkKindCtx,
  WorkKindRunCtx,
  WorkKindRunResult,
  WorkKindAnswerResult,
  WorkspaceHandle,
  WorkspaceMode,
  WorkUnitGitHubTarget,
  WorkUnitShape,
} from "./work-kinds/definition.ts";
import {
  assertDeclaredEnvPresent,
  declaredEnvKeys,
  missingDeclaredEnv,
  type DeclaringKind,
} from "./work-kinds/declared-env.ts";
import { assertKindsFitContainer } from "./work-kinds/container-kinds.ts";
import { kindExecution } from "./work-kinds/kind-execution.ts";
import { buildRegistry, type WorkKindRegistry } from "./work-kinds/registry.ts";
import {
  NONE_WORKABLE,
  oneShotWorkKinds,
  registeredKind,
  selectWorkUnits,
  type PickedWorkUnit,
  type WorkUnitSkip,
} from "./work-kinds/walk.ts";

type CredentialArm = "pat" | "app";

const MERGE_TIMEOUT_MS = 120_000;
const SHELL_COMMAND_TIMEOUT_MS = 600_000;
const MOST_TITLE_CHECKS_PER_UNIT = 3;
const TITLE_CHECK_OVERTIME_MS = MOST_TITLE_CHECKS_PER_UNIT * COMMITLINT_TIMEOUT_MS;
const MERGED_TITLE_SAMPLE = 20;

type CleanMergeOutcome = "pushed" | "conflicted" | "failed";

function runShellCommand(
  start: StartProcess,
  command: string,
  cwd: string,
  parentEnv: NodeJS.ProcessEnv,
  providerKeys: readonly string[],
  declaredKeys: readonly string[],
  echo: (line: string) => void,
  signal: AbortSignal,
): Promise<void> {
  return runCommandPrefixed({
    start,
    command,
    cwd,
    env: buildInstallCommandEnv(parentEnv, providerKeys, declaredKeys),
    timeoutMs: SHELL_COMMAND_TIMEOUT_MS,
    echo,
    signal,
  });
}

function promptShell(
  start: StartProcess,
  cwd: string,
  parentEnv: NodeJS.ProcessEnv,
  providerKeys: readonly string[],
  declaredKeys: readonly string[],
): PromptShell {
  return (command, signal) =>
    runPromptShell({
      start,
      command,
      cwd,
      env: buildPromptShellEnv(parentEnv, providerKeys, declaredKeys),
      timeoutMs: SHELL_COMMAND_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
}

function tokenlessPromptShell(
  start: StartProcess,
  cwd: string,
  env: () => NodeJS.ProcessEnv,
): PromptShell {
  return async (command, signal) => {
    try {
      return await runPromptShell({
        start,
        command,
        prelude: REFUSE_GH,
        cwd,
        env: env(),
        timeoutMs: SHELL_COMMAND_TIMEOUT_MS,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      const hint = signal?.aborted === true ? null : ghNotAvailable(command);
      if (hint === null) throw error;
      throw new Error(`${errorText(error)}\n${hint}`, { cause: error });
    }
  };
}

function loadPromptTemplate(relativePath: string): string {
  return loadPromptTemplateFromRoot(relativePath, process.cwd());
}

function unitRefOf(picked: PickedWorkUnit): UnitRef {
  return { kind: picked.kind, id: picked.unit.ref };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const notInContainer = (what: string): Error =>
  new Error(
    `${what} is not available in a tenant's own container yet. Set \`disabled: true\` in this ` +
      `kind's block, or remove \`container\` from phoebe.config.ts.`,
  );

class UnitPausedError extends Error {
  constructor(question: string) {
    super(`paused to ask a person: ${question}`);
    this.name = "UnitPausedError";
  }
}

type PendingPause = {
  question: AskedQuestion;
  kindPause: KindPause | null;
  sessionId: string | null;
  checkpoint: PausedCheckpoint | null;
  container: { clone: string | null; session: Buffer | null } | null;
  priorUsageTotals: AgentRunUsage | null;
  provider: Provider["name"];
  model: string;
  effort: string | null;
  stepUp: number | undefined;
  baseBranch: string;
  baseSha: string | null;
};

type ImplementerRun = {
  provider: Provider;
  model: string;
  effort: string | undefined;
  agentEnv: Record<string, string>;
  promptSha: string;
  sessionId: string | null;
  usageTotals: AgentRunUsage;
  renderPrompt: (signal: AbortSignal) => Promise<string>;
};

type MergeArguments = [
  execution: AgentExecution,
  branch: BranchRef,
  mergedBlockerPrNumbers: readonly PrNumber[],
  baseBranch?: string,
];

type TenantContainer = {
  readonly connection: RunnerConnection;
  readonly clones: UnitClones;
};

const STOPPED_UNIT_MAX_MS = 5 * 60_000;

type PreReviewDuty = { role: AgentRunRole; tool: ServedUnitTool };

const SESSION_DIR_IN_CLONE = join(".git", "phoebe-session");

const DEFAULT_MAX_PAUSE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const defaultClock: Clock = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
};

/** The flags and interval one run of the loop is shaped by. */
export type EngineRunOptions = {
  /** Work at most one unit of the first one-shot-eligible kind, then return. */
  runOnce: boolean;
  /** Select and report only: nothing executes and nothing is written to GitHub. */
  dryRun: boolean;
  /** How long an idle cycle waits before polling again. */
  pollIntervalMs: number;
  /**
   * How many units this pipeline may hold in flight at once (#422) — the pipeline's
   * declared `concurrency`. Defaults to 1, which is the serial loop; `runOnce`
   * pins it there whatever the pipeline says.
   */
  concurrency?: number;
};

export type EngineOptions = {
  /** This tenant's resolved config — passed in, never read from a module-level holder. */
  config: PhoebeConfig;
  /**
   * Which pipeline this engine is (#415/#418). It is the process's identity
   * on disk and in the logs: the stdout tag's third segment, the `state/`
   * subdirectory its snapshot lives in, and the owner stamped on every worktree
   * lease it takes. Defaults to the reserved `work` pipeline, which is what an
   * engine built before pipelines existed already was.
   */
  pipeline?: string;
  /**
   * The deployment's name, the stdout tag's first segment (#686): the one the
   * bootstrapper handed down as `PHOEBE_DEPLOYMENT_NAME`, read once by the CLI.
   * Defaults to this tenant's `repoSlug`, which is what `deploymentName` calls
   * a solo deployment and what an engine with no bootstrapper calls itself.
   */
  deployment?: string;
  /**
   * The assembled work-kind registry (#303): built-ins plus this tenant's
   * custom kinds. Defaults to built-ins only — the CLI path assembles the full
   * registry (custom kind modules load asynchronously) and passes it in.
   */
  registry?: WorkKindRegistry;
  /**
   * The engine's environment. Pass the live `process.env` in production: the
   * loop rewrites `GH_TOKEN` on it in place at each credential lease, and the
   * `gh` client and the agent children read it back out.
   */
  env: NodeJS.ProcessEnv;
  /** Defaults to a `gh`-backed client; a cycle test hands in a double instead. */
  github?: GitHubClient;
  /**
   * Defaults to the real `git` subprocess runner (src/git-model.ts). A cycle
   * test hands in a stub so the two failure watermarks are substitutable
   * without touching git paths directly. Ignored when `originHub` is given.
   */
  git?: GitRunner;
  /**
   * The origin hub for this tenant. Defaults to one built from `config` and
   * `git`. A caller that has already constructed the hub (e.g. to ensure the
   * clone before handing off) passes it here to avoid a second construction.
   */
  originHub?: OriginHub;
  /** Defaults to real time. */
  clock?: Clock;
  /** The timers each unit's wall-clock deadline runs on. Defaults to real time. */
  deadlineTimers?: DeadlineTimers;
  /**
   * Whether this process may execute work units — the container-marker check
   * (src/execution-gate.ts), which is also what decides whether the origin hub
   * works a private clone or the host repo. Defaults to reading the real
   * marker; a cycle test overrides it to drive an executing run on the host.
   */
  inContainer?: boolean;
  /** The SIGTERM drain: finish the unit in flight, start no new one. */
  drain: DrainSignal;
  /** The bootstrapper's concurrency broker (#59), or null when unbrokered. */
  slotClient: SlotClient | null;
  /** The bootstrapper's credential lease (#211/#205), or null when unbrokered. */
  credentialClient: CredentialClient | null;
  /**
   * The bootstrapper's loopback credential proxy (#1137), or null when nothing
   * is supervising this engine. A run whose provider can use it holds a
   * per-run token instead of its real key.
   */
  proxyClient?: ProxyClient | null;
  /**
   * The deployment report's rail (#532), or null when nothing is supervising
   * this engine. The loop tells it about each completed pass; the unit-event
   * chokepoint tells it about each `status.json` write.
   */
  reportClient?: ReportClient | null;
  /**
   * Manual runs the bootstrapper forwards (#937), or null when nothing is
   * supervising this engine. A kind takes its ask through
   * `ctx.takeManualRun`, and an arrival ends the wait for the next pass.
   */
  manualRuns?: ManualRunInbox | null;
  /**
   * The spend hold the bootstrapper sends (#990), or null when nothing is
   * supervising this engine. While it holds, a pass admits no unit; a release
   * ends the wait for the next pass.
   */
  spendHold?: SpendHoldState | null;
  /**
   * The bootstrapper's wakes (#1133), or null when nothing is supervising this
   * engine. A wake ends the idle wait at once; one that lands mid-pass is
   * latched, so the next wait is skipped, and any more before then add nothing.
   */
  wakes?: WakeListener | null;
  /**
   * The bootstrapper's asks to answer or cancel a paused unit (#1142), or null
   * when nothing is supervising this engine.
   */
  pausedVerbs?: PausedVerbServer | null;
  /**
   * Where this tenant's unit work runs (ADR 0009). The engine opens one
   * execution per work unit. Defaults to the engine's own container.
   */
  executionBackend?: ExecutionBackend;
  /**
   * How to reach the runner in this tenant's own container. With it, every unit
   * of a tenant with a `container` block runs there, and the engine connects
   * again by itself when the runner goes away. Such a tenant starts no units
   * while there is no connection, or when this is not given.
   */
  runner?: RunnerSource | null;
  /**
   * How an agent child is spawned. Defaults to the unit's execution. A cycle
   * test hands in a fake so what the engine puts on an agent's lines — its
   * tenant, its pipeline, its unit — is assertable without an agent CLI on the
   * box.
   */
  spawnAgent?: SpawnAgent;
  /**
   * The GitHub reads and writes behind the shared unit tools. Defaults to
   * async `gh` calls against this tenant's repository; a cycle test hands in
   * a double.
   */
  unitToolGitHub?: UnitToolGitHub;
  /** How notices are posted (#1200). Defaults to real requests; a cycle test hands in a double. */
  noticeTransport?: NoticeTransport;
  /** Per-unit observability (#73): the tagged log line and the status snapshot. */
  emitUnitEvent: EmitUnitEvent;
  /**
   * The snapshot writer's boot-time half (#670): drop the in-flight claims this
   * pipeline's snapshot inherited from a process that is gone. Called once,
   * before the first pass. Unset leaves the snapshot as it was found.
   */
  forgetInherited?: () => void;
  /**
   * Told on every pass why the tenant's own container is out of date, or null
   * when it is not known to be or the tenant has none.
   */
  noteContainer?: (outOfDate: string | null) => void;
  /**
   * The pipeline's unit history (#926): one record per unit that completed,
   * failed or timed out, written after its settling event. Unset writes none.
   */
  recordUnit?: RecordUnit;
  /**
   * How this engine runs. Held here rather than passed to `runLoop` so a caller
   * has one mechanism to learn instead of two.
   */
  run: EngineRunOptions;
};

/** One constructed engine. */
export type Engine = {
  runLoop: () => Promise<void>;
};

/**
 * Build one engine: bind this tenant's config, environment and collaborators,
 * and return the loop that runs against them. Everything the loop reaches for
 * is resolved here, which is what makes a cycle testable: no argv, and no
 * environment but the `env` it is handed — which reaches the `gh` client, the
 * agent children and the toolchain shells alike. What it does still read from
 * the ambient process is the pair that locates the working tree: the container
 * marker (unless `inContainer` is given) and `process.cwd()` (the host repo dir
 * and the prompt root).
 */
export function createEngine(options: EngineOptions): Engine {
  const { config, env, drain, slotClient, credentialClient, emitUnitEvent } = options;
  const reportClient = options.reportClient ?? null;
  const manualRuns = options.manualRuns ?? null;
  const spendHold = options.spendHold ?? null;
  const proxyClient = options.proxyClient ?? null;
  const wakes = options.wakes ?? null;
  const pausedVerbs = options.pausedVerbs ?? null;
  const { runOnce, dryRun, pollIntervalMs } = options.run;
  const concurrency = runOnce ? 1 : Math.max(1, Math.floor(options.run.concurrency ?? 1));
  const pipeline = options.pipeline ?? DEFAULT_PIPELINE_NAME;
  const deployment = options.deployment ?? config.repoSlug;
  const log: EngineLog = createEngineLog(deployment, config.repoSlug, pipeline);
  const registry = options.registry ?? buildRegistry(config);
  const git = options.git ?? defaultGit;
  const clock = options.clock ?? defaultClock;
  const runner = config.container === undefined ? null : (options.runner ?? null);
  const backend = options.executionBackend ?? createLocalBackend();
  const github = options.github ?? createGitHubClient({ config, env, tag: log.tag });

  const startupGhToken: string | undefined = env["GH_TOKEN"];

  function resolveArm(): CredentialArm {
    return startupGhToken ? "pat" : "app";
  }

  let lastLoggedArm: CredentialArm | null = null;

  function logArmIfChanged(arm: CredentialArm): void {
    if (arm !== lastLoggedArm) {
      log.say(`Credential arm: ${arm}.`);
      lastLoggedArm = arm;
    }
  }

  const runTimeoutMsFor = (kind: string): number =>
    resolveRunTimeoutMsForKind({
      kind,
      env,
      workKinds: config.workKinds,
      configValue: config.runTimeoutMs,
    });
  const credentialBudgetMs =
    Math.max(
      ...[...registry.keys()].map(runTimeoutMsFor),
      resolveRunTimeoutMs(env, config.runTimeoutMs),
    ) +
    10 * 60 * 1000;

  const prBase = config.defaultBranch;

  const inContainer = options.inContainer ?? isInsideContainer();
  const gitHubToken = (): string | undefined => env["GH_TOKEN"];
  const hubRepoDir = inContainer ? config.paths.repoDir : process.cwd();
  const hub =
    options.originHub ??
    createOriginHub(config, inContainer, git, {
      warn: (line) => log.warn(line),
      token: gitHubToken,
    });
  const placeOf = (execution: AgentExecution, dir: string): CheckoutPlace => ({
    start: execution.start,
    dir,
    env: () => buildCheckoutGitEnv(env, providerKeyNames(config.providerEnv), childHiddenEnv),
  });
  const gitIn = (execution: AgentExecution, dir: string): CheckoutGit =>
    checkoutGit(placeOf(execution, dir));

  const unitCommandEnv = (): NodeJS.ProcessEnv =>
    buildInstallCommandEnv(env, providerKeyNames(config.providerEnv), childHiddenEnv);

  const tokenlessGitIn = (execution: AgentExecution, dir: string): CheckoutGit =>
    checkoutGit({ start: execution.start, dir, env: unitCommandEnv });

  const promptShellIn = ({ start }: AgentExecution, dir: string): PromptShell =>
    runner === null
      ? promptShell(start, dir, env, providerKeyNames(config.providerEnv), childHiddenEnv)
      : tokenlessPromptShell(start, dir, unitCommandEnv);

  const cloneHub = (runGit: GitRunner): CloneHub =>
    createCloneHub({ repoDir: hubRepoDir, token: gitHubToken, git: runGit });
  const cloneLeases = createCloneLeases(config.paths.stateDir);
  const ownContainer = runner !== null;
  let container: TenantContainer | null = null;
  let isLeavingRunner = false;
  let reclaimDue = false;
  const containerOutage = watchForOutage({
    onChange: (outage) => reportClient?.container(outage),
    now: () => clock.now().getTime(),
  });
  const stoppedUnits = new Set<Promise<void>>();
  const heldCheckouts = new Set<string>();

  function containerOver(runnerConnection: RunnerConnection): TenantContainer {
    const connection = inContainerOf(runnerConnection);
    const clones = createUnitClones({
      connection,
      hub: cloneHub(git),
      leases: cloneLeases,
      repoUrl: config.repoUrl,
      report: (line) => log.warn(line),
    });
    return { connection, clones };
  }

  function stayConnected(source: RunnerSource) {
    let lastRefusal: string | null = null;
    return keepConnected(source, {
      onConnected: (connection) => {
        container = containerOver(connection);
        containerOutage.up(connection.start);
        lastRefusal = null;
        reclaimDue = usesRepoWorkspace;
        log.say("Connected to the runner in this tenant's container.");
        announceSettled();
        void connection.stopping.then(() => leaveRunner(connection));
      },
      onLost: (why) => {
        container = null;
        containerOutage.down(why);
        if (isLeavingRunner) log.say("Left the runner. Starting no units until it is back.");
        else log.warn(`${why.message} Starting no units until it is back.`);
        isLeavingRunner = false;
      },
      onRefused: (why) => {
        const { fix } = containerOutage.down(why);
        const refusal = errorText(why);
        if (refusal === lastRefusal) return;
        lastRefusal = refusal;
        log.warn(
          `${refusal} Starting no units, and trying again until the container can be used. ${fix}`,
        );
      },
    });
  }

  async function leaveRunner(connection: RunnerConnection): Promise<void> {
    if (container?.connection.lost !== connection.lost) return;
    container = null;
    isLeavingRunner = true;
    log.say(
      `The runner is stopping. Starting no new units, and leaving it once the ` +
        `${inFlight.size} in flight are done.`,
    );
    noteContainer();
    await settleInFlight();
    await stoppedUnitsClosed();
    await connection.close();
  }

  function containerOutOfDate(): string | null {
    if (isLeavingRunner) return CONTAINER_IS_STOPPING;
    const record = container?.connection.madeFrom ?? null;
    if (record === null || config.container === undefined) return null;
    const { container: field, defaultBranch } = config;
    try {
      return whyOutOfDate(record, {
        container: field,
        defaultBranch,
        blobAt: (path) => hub.blobAt(`origin/${defaultBranch}`, path),
      });
    } catch (error) {
      log.warn(`Could not tell whether the container is out of date — ${errorText(error)}`);
      return null;
    }
  }

  function noteContainer(): void {
    if (inContainer && !dryRun) options.noteContainer?.(containerOutOfDate());
  }

  async function runnerIsGone(scope: UnitScope): Promise<boolean> {
    if (!ownContainer) return false;
    return scope.container === null || !(await scope.container.connection.isThere());
  }

  function inContainerOf(connection: RunnerConnection): RunnerConnection {
    const fit = <E extends AgentExecution>(execution: E): E => inTenantContainer(execution, env);
    const fitClone = (clone: CloneExecution): CloneExecution => ({
      ...clone,
      execution: fit(clone.execution),
    });
    return {
      ...connection,
      openUnit: async (place) => fit(await connection.openUnit(place)),
      openNewClone: async (place, id) => fitClone(await connection.openNewClone(place, id)),
      openKeptClone: async (place, id) => fitClone(await connection.openKeptClone(place, id)),
    };
  }

  const riskGrader = createRiskGrader({ config, env, github });

  const titleConvention: () => TitleConvention = cachedTitleConvention({
    head: () => hub.branchHead(asBranchRef(config.defaultBranch)),
    files: () => hub.filesAt(`origin/${config.defaultBranch}`),
    recentTitles: () => github.recentMergedPrTitles(MERGED_TITLE_SAMPLE),
  });

  type UnitScope = {
    ref: UnitRef;
    owner: string;
    leaseReason: string;
    echo: (line: string) => void;
    hub: OriginHub;
    folders: Set<string>;
    place: UnitPlace;
    container: TenantContainer | null;
    checkouts: Map<string, AgentExecution>;
    clones: Map<string, UnitClone>;
    sessionDir: string | null;
    checkoutsMade: number;
    kindCheckouts: Set<() => Promise<void>>;
    agentRuns: (AgentRunTrack | AgentRunRecord)[];
    head: { branch: string | null; sha: string | null } | null;
    toolOutcome: UnitToolOutcome;
    pausable: boolean;
    settings: () => ProviderSelection;
    resume: PausedUnitState | null;
    resumeTaken: boolean;
    restored: boolean;
    restoreFailed: boolean;
    checkpointFailed: boolean;
    pause: PendingPause | null;
    preReview: PreReviewReport | null;
    preReviewBudget: AbortController | null;
    budgetSpent: boolean;
    checkingTitle: boolean;
    risk: UnitRisk | null;
    memoryKills: number;
  };

  function unitScope(
    ref: UnitRef,
    opts: {
      settings: () => ProviderSelection;
      pausable: boolean;
      resume: PausedUnitState | null;
      workspace: WorkspaceMode;
    },
  ): UnitScope {
    const owner = unitOwner(pipeline, ref);
    const echo = prefixedWriter(`${log.tag}[${ref.kind} ${ref.id}]`, (line) => console.log(line));
    const unitHub = hub.withOutput(echo);
    return {
      ref,
      owner,
      leaseReason: formatLeaseReason({ owner, pid: process.pid }),
      echo,
      hub: unitHub,
      folders: new Set(),
      place: { unit: ref, workspace: opts.workspace },
      container,
      checkouts: new Map(),
      clones: new Map(),
      sessionDir: null,
      checkoutsMade: 0,
      kindCheckouts: new Set(),
      agentRuns: [],
      head: null,
      toolOutcome: emptyUnitToolOutcome(),
      pausable: opts.pausable,
      settings: opts.settings,
      resume: opts.resume,
      resumeTaken: false,
      restored: false,
      restoreFailed: false,
      checkpointFailed: false,
      pause: null,
      preReview: null,
      preReviewBudget: null,
      budgetSpent: false,
      checkingTitle: false,
      risk: riskGrader?.forUnit({ hub: unitHub, log: echo }) ?? null,
      memoryKills: 0,
    };
  }

  const pausingAllowed = !runOnce && !dryRun;
  const pauseOvertimeMs =
    PAUSE_OVERTIME_MS + (ownContainer ? FETCH_TIMEOUT_MS + SESSION_COPY_MS : 0);
  const maxPauseAgeMs = parseDurationMs(config.maxPauseAge) ?? DEFAULT_MAX_PAUSE_AGE_MS;
  const pausedUnits = new Map<string, { unit: UnitRef; targets: WorkUnitGitHubTarget[] }>();

  function markPaused(state: Pick<PausedUnitState, "unit" | "target" | "linkedTargets">): void {
    pausedUnits.set(inFlightKey(state.unit), {
      unit: state.unit,
      targets: [...(state.target !== null ? [state.target] : []), ...(state.linkedTargets ?? [])],
    });
  }

  function pausedRefsOf(kind: string): string[] {
    const refs = new Set<string>();
    for (const paused of pausedUnits.values()) {
      if (paused.unit.kind === kind) refs.add(paused.unit.id);
      for (const target of paused.targets) refs.add(`${target.objectType}:${target.id}`);
    }
    return [...refs];
  }

  function targetPaused(target: UnitTarget): boolean {
    for (const paused of pausedUnits.values()) {
      if (paused.targets.some((t) => t.objectType === target.objectType && t.id === target.id)) {
        return true;
      }
    }
    return false;
  }

  function openPrsOnBranch(branch: string): WorkUnitGitHubTarget[] {
    try {
      return (github.branchPrs([branch]).get(branch) ?? [])
        .filter((pr) => pr.closedAt === null)
        .map((pr) => ({ objectType: "pr", id: Number(pr.number) }));
    } catch (error) {
      log.warn(
        `Could not list the open PRs on ${branch} to hold them while its unit waits — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  function unitPausable(picked: PickedWorkUnit): boolean {
    if (!pausingAllowed) return false;
    const declared = workKindOverride(config.workKinds, picked.kind)?.pausable;
    return declared ?? picked.definition.pausable === true;
  }

  function whyNoAskHuman(scope: UnitScope, provider: Provider): string | null {
    if (!pausingAllowed) return "a --run-once engine never keeps paused units";
    if (!scope.pausable) return `the ${scope.ref.kind} kind is not pausable`;
    if (!provider.capabilities.sessionResume) return `${provider.name} cannot resume a session`;
    if (provider.capabilities.mcpInjection === "none") return `${provider.name} has no unit tools`;
    return null;
  }

  function baseShaOf(branch: string): string | null {
    try {
      return hub.branchHead(asBranchRef(branch));
    } catch {
      return null;
    }
  }

  function settingsAfter(
    kind: string,
    definitionDefaults: KindDefinitionDefaults,
    badRuns: number,
  ): ProviderSelection {
    return selectProviderForKind({ kind, env, config, definitionDefaults, badRuns });
  }

  function badRunsBehind(picked: PickedWorkUnit): number {
    const { kind, definition, unit } = picked;
    if (stepUpsOf({ kind, config, definitionDefaults: definition }).length === 0) return 0;
    const target = unit.github;
    if (target === undefined) {
      const entry = memoryTimeoutsFor(kind).get(unit.ref);
      return entry !== undefined && entry.revision === unit.revision ? entry.count : 0;
    }
    try {
      const phoebeLogin = github.resolveLogin(env["PHOEBE_GH_LOGIN"]);
      const { comments, extraActivityAt } =
        target.objectType === "pr"
          ? github.prTimeoutInputs(asPrNumber(target.id))
          : github.issueTimeoutInputs(target.id);
      return badRunsInARow({ comments, phoebeLogin, extraActivityAt, k: maxUnproductiveRuns() });
    } catch (error) {
      log.warn(
        `Could not count the bad runs behind ${describeUnit(picked)}, so it runs on ${kind}'s ` +
          `first-run settings — ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }

  function unitSettings(
    picked: PickedWorkUnit,
    resume: PausedUnitState | null,
  ): () => ProviderSelection {
    if (resume !== null && Object.hasOwn(PROVIDERS, resume.provider)) {
      return () => pausedSettings(picked, resume);
    }
    const badRuns = badRunsBehind(picked);
    return () => settingsAfter(picked.kind, picked.definition, badRuns);
  }

  function pausedSettings(picked: PickedWorkUnit, paused: PausedUnitState): ProviderSelection {
    const { provider, model, stepUp } = paused;
    if (paused.effort === undefined) {
      const configured = settingsAfter(picked.kind, picked.definition, 0);
      return {
        provider,
        model,
        effort: configured.provider === provider ? configured.effort : undefined,
      };
    }
    return {
      provider,
      model,
      effort: paused.effort ?? undefined,
      ...(stepUp !== undefined ? { stepUp } : {}),
    };
  }

  function runsOn(
    settings: () => ProviderSelection,
  ): Partial<Pick<UnitEvent, "provider" | "model" | "effort" | "stepUp">> {
    try {
      const { effort, ...rest } = settings();
      return { ...rest, ...(effort !== undefined ? { effort } : {}) };
    } catch {
      return {};
    }
  }

  function settingsChange(
    ran: () => ProviderSelection,
    next: () => ProviderSelection,
  ): { settings?: SettingsChange } {
    try {
      return { settings: { ran: ran(), next: next() } };
    } catch {
      return {};
    }
  }

  const workOrder = validateWorkOrder(config.workOrder, [...registry.keys()]);

  const scope: SweepScope = sweepScope(workOrder, registry, config.readyLabel);

  const usesRepoWorkspace = requiresOriginClone(
    workOrder,
    (kind) => registeredKind(registry, kind).definition.workspace,
  );

  const scheduledKinds = (kinds: readonly string[] = workOrder): DeclaringKind[] =>
    kinds.map((kind) => ({ name: kind, definition: registeredKind(registry, kind).definition }));

  const childHiddenEnv = [...declaredEnvKeys(scheduledKinds()), ...noticeEnvKeys(config.notice)];

  const loggedMissingEnv = new Set<string>();
  const schedulableKinds = (kinds: readonly string[]): readonly string[] => {
    const missing = missingDeclaredEnv(scheduledKinds(kinds), env);
    if (missing.length === 0) return kinds;
    for (const { kind, key } of missing) {
      if (loggedMissingEnv.has(`${kind}\0${key}`)) continue;
      loggedMissingEnv.add(`${kind}\0${key}`);
      log.warn(
        `Work kind "${kind}" declares ${key}, which this pipeline's env does not ` +
          `hold — the kind stays off until the key is set. Every other kind keeps running.`,
      );
    }
    const off = new Set(missing.map((m) => m.kind));
    return kinds.filter((kind) => !off.has(kind));
  };

  type MemoryTimeoutEntry = {
    count: number;
    revision: string | undefined;
  };

  const memoryTimeouts = new Map<string, Map<string, MemoryTimeoutEntry>>();

  function memoryTimeoutsFor(kind: string): Map<string, MemoryTimeoutEntry> {
    const existing = memoryTimeouts.get(kind);
    if (existing) return existing;
    const fresh = new Map<string, MemoryTimeoutEntry>();
    memoryTimeouts.set(kind, fresh);
    return fresh;
  }

  function maxUnproductiveRuns(): number {
    return resolveMaxUnproductiveRuns(env, config.maxUnproductiveRuns);
  }

  function quarantinedRefs(kind: string): ReadonlySet<string> {
    const k = maxUnproductiveRuns();
    const refs = new Set<string>();
    for (const [ref, entry] of memoryTimeoutsFor(kind)) {
      if (entry.count >= k) refs.add(ref);
    }
    return refs;
  }

  function refuseQuarantinedPick(kind: string, unit: WorkUnitShape): boolean {
    const counts = memoryTimeoutsFor(kind);
    const entry = counts.get(unit.ref);
    if (!entry) return false;
    if (unit.github !== undefined || entry.revision !== unit.revision) {
      counts.delete(unit.ref);
      return false;
    }
    return entry.count >= maxUnproductiveRuns();
  }

  function recordQuarantineStrike(
    picked: PickedWorkUnit,
    scope: UnitScope,
    emit: EmitUnitEvent,
    cause: "timeout" | "failed",
  ): boolean {
    const ref = unitRefOf(picked);
    const what = cause === "timeout" ? "timed out" : "failed";
    const ghTarget: WorkUnitGitHubTarget | undefined = picked.unit.github;
    if (!ghTarget) {
      const counts = memoryTimeoutsFor(ref.kind);
      const previous = counts.get(ref.id);
      const revision = picked.unit.revision;
      const limit = maxUnproductiveRuns();
      const carried = previous !== undefined && previous.revision === revision ? previous.count : 0;
      const count = carried + 1;
      counts.set(ref.id, { count, revision });
      const quarantined = count >= limit;
      const until =
        revision === undefined
          ? `until this process restarts`
          : `until a pick of it carries a different revision than "${revision}"`;
      log.warn(
        `${ref.kind} ${ref.id} ${what} ${count}× — the unit carries no GitHub ` +
          `target, so there is no escalation surface; counting in memory only.` +
          (quarantined ? ` It is quarantined in memory from now on, ${until}.` : ""),
      );
      if (quarantined && carried < limit) {
        sendNotice(ref, null, null, {
          event: "quarantined",
          reason:
            `The \`${ref.kind}\` work on ${ref.id} ${what} ${count} times in a row. Phoebe ` +
            `quarantined it in memory and will not retry it ${until}.`,
        });
      }
      return quarantined;
    }
    const target: UnitTarget = ghTarget;
    if (target.objectType === "issue") return false;
    try {
      const login = github.resolveLogin(env["PHOEBE_GH_LOGIN"]);
      const k = resolveMaxUnproductiveRuns(env, config.maxUnproductiveRuns);
      const inputs = github.prTimeoutInputs(asPrNumber(target.id));
      const { count, quarantine } = decideTimeoutRecord({
        comments: inputs.comments,
        phoebeLogin: login,
        extraActivityAt: inputs.extraActivityAt,
        k,
      });
      const strike = postStrike({
        ref,
        target,
        quarantine,
        comment: buildUnitTimeoutComment({
          count,
          k,
          cause,
          ...(quarantine
            ? {}
            : settingsChange(scope.settings, () =>
                settingsAfter(picked.kind, picked.definition, count),
              )),
        }),
        escalation: buildQuarantineComment({
          kind: ref.kind,
          id: target.id,
          k: count,
          baseline: inputs.baseline,
          cause,
        }),
      });
      if (strike !== "counted") {
        emit({
          unit: ref,
          event: "quarantined",
          detail:
            `${what} ${strike === "uncountable" ? "and could not be counted" : `${count}×`} — ` +
            `labelled ${PHOEBE_QUARANTINE_LABEL}`,
        });
      }
      if (strike === "uncountable") return true;
      log.warn(
        quarantine
          ? `${describeUnit(picked)} ${what} ${count}× in a row, so PR #${target.id} is ` +
              `labelled ${PHOEBE_QUARANTINE_LABEL} and will not be retried. It is eligible ` +
              `again once a new commit moves its head past ${inputs.baseline}, or once ` +
              `someone removes the label.`
          : `${describeUnit(picked)} ${what} — ${count} of ${k} in a row before PR ` +
              `#${target.id} is quarantined.`,
      );
      return quarantine;
    } catch (error) {
      log.fail(
        `Could not record ${cause === "timeout" ? "timeout" : "failure"} toward quarantine ` +
          `for ${ref.kind} ${ref.id} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  function postStrike(opts: {
    ref: UnitRef;
    target: UnitTarget;
    quarantine: boolean;
    comment: string;
    escalation: string;
  }): "counted" | "quarantined" | "uncountable" {
    const { ref, target, quarantine } = opts;
    let uncounted: unknown = null;
    try {
      github.postUnitComment(target, opts.comment);
    } catch (error) {
      if (!quarantine && !isCommentRefusedError(error)) throw error;
      uncounted = error;
    }
    if (!quarantine && uncounted === null) return "counted";
    labelQuarantined(target);
    if (uncounted !== null && isCommentRefusedError(uncounted)) {
      log.warn(
        `Labelled ${describeUnitTarget(target)} ${PHOEBE_QUARANTINE_LABEL} without a comment, ` +
          `because GitHub refused one and its runs can't be counted without it — ` +
          `${errorText(uncounted)}. It stays quarantined until someone removes the label.`,
      );
      sendNotice(ref, target, null, {
        event: "quarantined",
        reason:
          `GitHub refuses comments on ${describeUnitTarget(target)}, so Phoebe cannot count the ` +
          `runs that go wrong on it. Phoebe quarantined it after the last one, and it stays ` +
          `quarantined until someone removes the \`${PHOEBE_QUARANTINE_LABEL}\` label.`,
      });
      return "uncountable";
    }
    explainQuarantine(ref, target, opts.escalation);
    return "quarantined";
  }

  function labelQuarantined(target: UnitTarget): void {
    addUnitLabelCreatingIfMissing(github, target, quarantineLabelOf(), (line) => log.say(line));
  }

  function explainQuarantine(ref: UnitRef, target: UnitTarget, escalation: string): void {
    let commentUrl: string | undefined;
    try {
      commentUrl = github.postUnitComment(target, escalation);
    } catch (error) {
      log.warn(
        `Labelled ${describeUnitTarget(target)} ${PHOEBE_QUARANTINE_LABEL}, but could not post ` +
          `the comment that explains it — ${errorText(error)}. It stays quarantined until ` +
          `someone removes the label.`,
      );
    }
    sendNotice(ref, target, commentUrl, {
      event: "quarantined",
      reason: noticeReason(escalation),
    });
  }

  function describeUnitTarget(target: UnitTarget): string {
    return `${target.objectType === "issue" ? "issue" : "PR"} #${target.id}`;
  }

  type UnstickReason = "content-advanced" | "tenant-disabled";

  const UNSTICK_WORDING: Record<UnstickReason, { sweepName: string; because: string }> = {
    "content-advanced": {
      sweepName: "auto-un-stick",
      because: "its content advanced past the quarantine baseline.",
    },
    "tenant-disabled": {
      sweepName: "disabled-tenant",
      because: "tenant is disabled; cleared so it starts fresh when re-enabled.",
    },
  };

  function sweepQuarantine(reason: UnstickReason): void {
    const { sweepName, because } = UNSTICK_WORDING[reason];
    if (!scope.issues && !scope.prs) return;
    let quarantined: QuarantinedUnit[];
    try {
      quarantined = [
        ...(scope.issues ? github.listQuarantinedIssues() : []),
        ...(scope.prs ? github.listQuarantinedPrs() : []),
      ];
    } catch (error) {
      log.fail(
        `Could not list quarantined units for the ${sweepName} sweep — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const unit of quarantined) {
      if (targetInFlight(unit.target)) continue;
      const label = describeUnitTarget(unit.target);
      try {
        const decision = decideAutoUnstick({
          comments: unit.comments,
          currentBaseline: unit.currentBaseline,
          labelledAt: () => github.quarantineLabelledAt(unit.target),
        });
        if (decision === "hold" && reason === "content-advanced") continue;
        if (decision !== "finish") github.postUnitComment(unit.target, buildUnstickComment());
        github.removeQuarantineLabel(unit.target);
        log.say(`Un-quarantined ${label} — ${because}`);
      } catch (error) {
        log.fail(
          `Could not un-quarantine ${label} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  function featureForIssue(issueNumber: number): Feature | null | undefined {
    let unreadable = false;
    const feature = resolveFeature(issueNumber, {
      issueGraphNode: (n) => {
        try {
          return github.issueGraphNode(n);
        } catch (error) {
          unreadable = true;
          log.warn(
            `Could not read feature membership at #${n} — ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      },
      featureIntegrationPr: (n) => {
        try {
          return { pr: github.featureIntegrationPr(n) };
        } catch (error) {
          unreadable = true;
          log.warn(
            `Could not read the integration PR for feature #${n} — ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      },
    });
    return feature ?? (unreadable ? undefined : null);
  }

  function sweepStaleNativeStacks(): void {
    if (!scope.issues) return;
    let stackedPrs: StackedPhoebePr[];
    try {
      stackedPrs = github.listNativelyStackedPrs();
    } catch (error) {
      log.fail(
        `Could not list natively stacked PRs for the stale-stack sweep — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const pr of stackedPrs) {
      if (targetInFlight({ objectType: "pr", id: pr.number })) continue;
      const blockerIssueNumber = parseIssueNumberFromBranch(pr.baseRefName);
      if (blockerIssueNumber === null) continue;
      let blockerState: BlockerPrState;
      try {
        blockerState = github.blockerPrState(blockerIssueNumber);
      } catch (error) {
        log.fail(
          `Could not read blocker state for #${blockerIssueNumber} (stale-stack sweep) — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!blockerState.blockerCompleted) continue;
      try {
        const outcome = github.unstackPr(pr.number);
        if (!outcome.unstacked) {
          if (outcome.reason !== "not-in-stack") {
            log.fail(`Could not unstack PR #${pr.number} — ${outcome.reason}`);
            continue;
          }
        } else {
          log.say(
            `PR #${pr.number} removed from stack #${outcome.stackNumber} — ` +
              `blocker #${blockerIssueNumber} completed without merging its PR.`,
          );
        }
        const stackedIssueNumber = parseIssueNumberFromBranch(pr.headRefName);
        const feature = stackedIssueNumber === null ? null : featureForIssue(stackedIssueNumber);
        if (feature === undefined) {
          log.warn(
            `Could not determine feature membership for PR #${pr.number} — ` +
              `leaving its base unchanged until the next sweep.`,
          );
          continue;
        }
        const target = feature ? feature.branch : prBase;
        github.retargetPr(pr.number, target);
        log.say(`PR #${pr.number} retargeted onto ${target}.`);
      } catch (error) {
        log.fail(
          `Could not unstack or retarget PR #${pr.number} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  function sweepPrTitles(): void {
    if (!scope.prs) return;
    const convention = titleConvention();
    if (convention.style === "free") return;
    let prs: OwnOpenPr[];
    try {
      prs = github.listOwnOpenPrs();
    } catch (error) {
      log.fail(
        `Could not list Phoebe's open PRs for the title sweep — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const pr of prs) {
      if (targetInFlight({ objectType: "pr", id: pr.number })) continue;
      const title = retitleFor(convention, pr, config.branchPrefix);
      if (title === null) continue;
      try {
        github.retitlePr(pr.number, title);
        log.say(
          `Retitled PR #${pr.number} from "${pr.title}" to "${title}", the title rule in ` +
            `${convention.sources.join(", ")}.`,
        );
      } catch (error) {
        log.fail(
          `Could not retitle PR #${pr.number} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  type TitleCheck = {
    convention: TitleConvention;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    signal: AbortSignal;
  };

  async function titlePasses(check: TitleCheck, title: string): Promise<boolean> {
    const { convention, scope } = check;
    scope.checkingTitle = true;
    try {
      const verdict = await commitlintTitle(
        check.execution.start,
        convention,
        check.worktreeDir,
        title,
        unitCommandEnv(),
      );
      check.signal.throwIfAborted();
      return verdict === null ? titleProblems(convention, title).length === 0 : verdict.ok;
    } finally {
      scope.checkingTitle = false;
    }
  }

  async function issuePrTitle(opts: {
    check: TitleCheck;
    issueNumber: number;
    issueTitle: string;
    dependencyGroup: string | null;
  }): Promise<string> {
    const { convention, scope } = opts.check;
    const title = prTitle(
      convention,
      intentFromTitle(opts.issueTitle, { dependencyGroup: opts.dependencyGroup }),
      `Phoebe: ${opts.issueTitle} (#${opts.issueNumber})`,
    );
    if (convention.style === "conventional" && !(await titlePasses(opts.check, title))) {
      scope.echo(
        `The PR title "${title}" breaks the title rule in ` +
          `${convention.sources.join(", ")}; opening the PR with it anyway.`,
      );
    }
    return title;
  }

  async function passingDescribedTitle(check: TitleCheck, title: string): Promise<string | null> {
    const { convention, scope } = check;
    if (convention.style === "free" || (await titlePasses(check, title))) return title;
    scope.echo(
      `The agent's PR title "${title}" breaks the title rule in ` +
        `${convention.sources.join(", ")}; using the engine's title instead.`,
    );
    return null;
  }

  async function conformPrTitle(opts: {
    check: TitleCheck;
    prNumber: PrNumber;
    dependencyGroup: string | null;
  }): Promise<void> {
    const { convention, scope } = opts.check;
    if (convention.style === "free") return;
    try {
      const current = github.prTitle(opts.prNumber);
      if (await titlePasses(opts.check, current)) return;
      const next = prTitle(
        convention,
        intentFromTitle(current, { dependencyGroup: opts.dependencyGroup }),
        current,
      );
      if (next === current || !(await titlePasses(opts.check, next))) {
        scope.echo(
          `PR #${opts.prNumber}'s title "${current}" breaks the title rule in ` +
            `${convention.sources.join(", ")}, and no rewrite passes it; leaving it.`,
        );
        return;
      }
      github.retitlePr(opts.prNumber, next);
      scope.echo(`Retitled PR #${opts.prNumber} from "${current}" to "${next}".`);
    } catch (error) {
      if (opts.check.signal.aborted) throw error;
      scope.echo(
        `Could not check PR #${opts.prNumber}'s title — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function sweepFeatureCloses(): void {
    if (!scope.issues) return;
    let integrationPrs: FeatureIntegrationPr[];
    try {
      integrationPrs = github.listFeatureIntegrationPrs();
    } catch (error) {
      log.fail(
        `Could not list integration PRs for the feature-closes sweep — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const integrationPr of integrationPrs) {
      if (targetInFlight({ objectType: "pr", id: integrationPr.number })) continue;
      let closes: number[];
      try {
        const members = github.listMergedMemberPrs(integrationPr.featureIssueNumber);
        closes = members
          .map(memberIssueNumber)
          .filter((issueNumber): issueNumber is number => issueNumber !== null);
        const update = withClosesSection(integrationPr.body, closes);
        if (update) {
          github.updatePrBody(integrationPr.number, update.body);
          log.say(
            `Integration PR #${integrationPr.number} now closes ` +
              `${update.added.map((n) => `#${n}`).join(", ")} — ` +
              `merged into ${featureBranch(integrationPr.featureIssueNumber)}.`,
          );
        }
      } catch (error) {
        log.fail(
          `Could not maintain the Closes list on integration PR ` +
            `#${integrationPr.number} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      markLandedMembers(closes, integrationPr.featureIssueNumber);
    }
  }

  function markLandedMembers(
    memberIssueNumbers: readonly number[],
    featureIssueNumber: number,
  ): void {
    const members: MergedMemberIssue[] = [];
    for (const issueNumber of memberIssueNumbers) {
      try {
        members.push({ issueNumber, labels: github.issueLabels(issueNumber) });
      } catch (error) {
        log.fail(
          `Could not read the labels of member #${issueNumber} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const member of membersToMark(members, config.mergedLabel)) {
      const claimed = member.labels.includes(config.processingLabel);
      try {
        addLabelCreatingIfMissing(github, member.issueNumber, mergedLabelOf(config), (line) =>
          log.say(line),
        );
        if (claimed) {
          github.removeIssueLabel(member.issueNumber, config.processingLabel);
        }
        log.say(
          `Member #${member.issueNumber} landed on ${featureBranch(featureIssueNumber)} — ` +
            `${config.mergedLabel} added` +
            `${claimed ? `, ${config.processingLabel} removed` : ""}.`,
        );
      } catch (error) {
        log.fail(
          `Could not mark member #${member.issueNumber} as landed — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  function sweepStrandedUnits(): void {
    if (!scope.issues) return;
    let claimed: Issue[];
    try {
      claimed = github.listLabeledIssues(config.processingLabel);
    } catch (error) {
      log.fail(
        `Could not list claimed issues for the stranded-unit sweep — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const issue of claimed) {
      const owner = scope.issueOwner(issue.labels);
      if (owner === null) continue;
      if (targetInFlight({ objectType: "issue", id: issue.number })) continue;
      if (targetPaused({ objectType: "issue", id: issue.number })) continue;
      if (lostAndUnsettled(issue.number)) continue;
      if (isLandedMember(issue, config.mergedLabel)) continue;
      settleStrandedClaim(issue.number, owner.kind, "the stranded-unit sweep");
    }
  }

  function lostAndUnsettled(issueNumber: number): boolean {
    return lostUnits
      .unsettled()
      .some(({ target }) => target?.objectType === "issue" && target.id === issueNumber);
  }

  function stillClaimed(issueNumber: number): boolean {
    try {
      return github.issueLabels(issueNumber).includes(config.processingLabel);
    } catch (error) {
      log.fail(
        `Could not confirm issue #${issueNumber} is still claimed for the stranded-unit sweep — ` +
          `${errorText(error)}`,
      );
      return false;
    }
  }

  type ClaimSettlement = "left" | "blocked" | { rearmed: true; quarantined: boolean };

  function settleStrandedClaim(
    issueNumber: number,
    kind: string,
    where: string,
    scope?: UnitScope,
  ): ClaimSettlement {
    const label = `issue #${issueNumber}`;
    let hasPr: boolean;
    try {
      const state = github.blockerPrState(issueNumber);
      hasPr = state.hasOpenPr || state.hasMergedPr;
    } catch (error) {
      log.fail(
        `Could not check PR state for ${label} in ${where} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return "left";
    }
    if (hasPr) return "left";
    if (scope === undefined && !stillClaimed(issueNumber)) return "left";
    let settled: ClaimSettlement = "left";
    try {
      const ref: UnitRef = scope?.ref ?? { kind, id: `issue:${issueNumber}` };
      const target: UnitTarget = { objectType: "issue", id: issueNumber };
      const markBlocked = (
        why: string,
        said: { reason: string; commentUrl?: string },
      ): ClaimSettlement => {
        addLabelCreatingIfMissing(github, issueNumber, PHOEBE_BLOCKED, (line) => log.say(line));
        github.removeIssueLabel(issueNumber, config.processingLabel);
        settled = "blocked";
        try {
          github.postUnitComment(target, buildBlockedComment());
        } finally {
          sendBlockedNotice(ref, target, said);
        }
        log.say(`Labelled ${label} ${PHOEBE_BLOCKED_LABEL} — ${why}.`);
        return settled;
      };
      const reported = scope?.toolOutcome.blocked ?? null;
      if (reported !== null) return markBlocked("its run called mark_blocked", reported);
      const login = github.resolveLogin(env["PHOEBE_GH_LOGIN"]);
      const inputs = github.issueTimeoutInputs(issueNumber);
      const blockedComment = liveBlockedComment(inputs.comments, login);
      if (blockedComment !== null) {
        return markBlocked("its run says it needs a human", {
          reason: blockedComment.body,
          ...(blockedComment.url !== undefined ? { commentUrl: blockedComment.url } : {}),
        });
      }
      github.removeIssueLabel(issueNumber, config.processingLabel);
      settled = { rearmed: true, quarantined: false };
      const k = resolveMaxUnproductiveRuns(env, config.maxUnproductiveRuns);
      const { count, quarantine } = decideTimeoutRecord({
        comments: inputs.comments,
        phoebeLogin: login,
        extraActivityAt: inputs.extraActivityAt,
        k,
      });
      const settingsAt = (badRuns: number): ProviderSelection =>
        settingsAfter(kind, registeredKind(registry, kind).definition, badRuns);
      const strike = postStrike({
        ref,
        target,
        quarantine,
        comment: buildUnitTimeoutComment({
          count,
          k,
          cause: "unproductive",
          ...(quarantine
            ? {}
            : settingsChange(scope?.settings ?? (() => settingsAt(count - 1)), () =>
                settingsAt(count),
              )),
        }),
        escalation: buildQuarantineComment({
          kind,
          id: issueNumber,
          k: count,
          baseline: inputs.baseline,
          cause: "unproductive",
        }),
      });
      settled = { rearmed: true, quarantined: strike !== "counted" };
      log.say(`Re-armed ${label} — stranded with no PR.`);
    } catch (error) {
      log.fail(
        `Could not re-arm ${label} in ${where} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return settled;
  }

  function claimOf(kind: string, target: WorkUnitGitHubTarget | null): number | null {
    const unitKey = registry.get(kind)?.definition.unitKey;
    if (unitKey !== "issue" || target?.objectType !== "issue") return null;
    if (github.issueState(target.id).state !== "open") return null;
    const labels = github.issueLabels(target.id);
    if (!labels.includes(config.processingLabel)) return null;
    if (isLandedMember({ labels }, config.mergedLabel)) return null;
    return scope.issueOwner(labels)?.kind === kind ? target.id : null;
  }

  function claimedIssueNumber(picked: PickedWorkUnit): number | null {
    const target = picked.unit.github;
    if (target === undefined) return null;
    try {
      return claimOf(picked.kind, target);
    } catch (error) {
      log.warn(
        `Could not read issue #${target.id} to settle its claim — ` +
          `${error instanceof Error ? error.message : String(error)}; ` +
          `the stranded-unit sweep will.`,
      );
      return null;
    }
  }

  const lostUnits = openLostUnits(lostUnitsPathFor(config.paths.stateDir, pipeline), (line) =>
    log.warn(line),
  );

  function settleLostUnit(lost: LostUnit, revision?: string): boolean {
    const { unit, target, count } = lost;
    const name = `${unit.kind} ${unit.id}`;
    const isQuarantined = count >= LOSSES_BEFORE_QUARANTINE;
    try {
      const claimed = claimOf(unit.kind, target);
      if (claimed !== null) github.removeIssueLabel(claimed, config.processingLabel);
      if (!isQuarantined) {
        lostUnits.settle(unit);
        return false;
      }
      quarantineLostUnit(lost, revision);
      lostUnits.forget(unit);
      emitUnitEvent({
        unit,
        event: "quarantined",
        detail: `its runs were cut off ${count}× in a row`,
      });
      return true;
    } catch (error) {
      log.fail(
        `Could not ${isQuarantined ? "quarantine" : "requeue"} ${name} after its run was ` +
          `cut off — ${errorText(error)}; trying again next pass.`,
      );
      return false;
    }
  }

  function quarantineLostUnit(
    { unit, target, count, outOfMemory }: LostUnit,
    revision?: string,
  ): void {
    const name = `${unit.kind} ${unit.id}`;
    if (target === null) {
      memoryTimeoutsFor(unit.kind).set(unit.id, { count: maxUnproductiveRuns(), revision });
      const { what, advice } = describeLosses({
        work: `the \`${unit.kind}\` work on ${unit.id}`,
        k: count,
        outOfMemory,
      });
      const reason =
        `Phoebe quarantined this unit in memory: ${what}. It will not be retried until this ` +
        `process restarts or the unit changes. ${advice}`;
      log.warn(`${name}: ${reason}`);
      return sendNotice(unit, null, null, { event: "quarantined", reason });
    }
    const { baseline } =
      target.objectType === "pr"
        ? github.prTimeoutInputs(asPrNumber(target.id))
        : github.issueTimeoutInputs(target.id);
    labelQuarantined(target);
    explainQuarantine(
      unit,
      target,
      buildQuarantineComment({
        kind: unit.kind,
        id: target.id,
        k: count,
        baseline,
        cause: "lost",
        outOfMemory,
      }),
    );
    log.warn(
      `The runs of ${name} were cut off ${count}× in a row, so ` +
        `${describeUnitTarget(target)} is labelled ${PHOEBE_QUARANTINE_LABEL}.`,
    );
  }

  function sweepLostUnits(): void {
    for (const lost of lostUnits.unsettled()) {
      const { unit } = lost;
      if (refsInFlight(unit.kind).has(unit.id) || !settleLostUnit(lost)) continue;
      const paused = readPausedState(config.paths.stateDir, pipeline, unit);
      if (paused !== null) dropPausedUnit(unit, paused.checkpoint);
    }
  }

  function loseUnit(
    picked: PickedWorkUnit,
    scope: UnitScope,
    memory: AgentOutOfMemoryError | null,
  ): boolean {
    for (const { id } of scope.clones.values()) cloneLeases.discard(id);
    reclaimDue = usesRepoWorkspace;
    const lost = lostUnits.add(scope.ref, picked.unit.github ?? null, memory);
    const isQuarantined = settleLostUnit(lost, picked.unit.revision);
    if (!isQuarantined) {
      log.warn(
        `Lost ${describeUnit(picked)}, because ` +
          (memory === null
            ? "the connection to its runner is gone"
            : "memory ran out and its agent was killed") +
          ` (${lost.count} of ${LOSSES_BEFORE_QUARANTINE} in a row before quarantine). It starts ` +
          (memory === null
            ? "again once the runner is back."
            : `again from scratch. ${memoryLimitSentence(memory.limitBytes)}`),
      );
    }
    return isQuarantined;
  }

  function settleUnitClaim(
    picked: PickedWorkUnit,
    scope: UnitScope,
  ): { quarantined: boolean } | null {
    const issueNumber = claimedIssueNumber(picked);
    if (issueNumber === null) return null;
    const settled = settleStrandedClaim(issueNumber, picked.kind, `settling its unit`, scope);
    return typeof settled === "object" ? { quarantined: settled.quarantined } : null;
  }

  function releaseUntriedClaim(picked: PickedWorkUnit): boolean {
    const issueNumber = claimedIssueNumber(picked);
    if (issueNumber === null) return false;
    try {
      github.removeIssueLabel(issueNumber, config.processingLabel);
      log.say(
        `Released issue #${issueNumber} without counting a run — its unit failed before ` +
          `any agent started.`,
      );
      return true;
    } catch (error) {
      log.fail(
        `Could not release issue #${issueNumber} — ` +
          `${error instanceof Error ? error.message : String(error)}; ` +
          `the stranded-unit sweep will.`,
      );
      return false;
    }
  }

  function issueCoAuthorTrailer(issueNumber: number): string | null {
    return resolveIssueCoAuthorTrailer(issueNumber, {
      issueAuthorLogin: (n) => github.issueAuthorLogin(n),
      lookupUser: (login) => github.lookupUser(login),
    });
  }

  async function stampIssueAuthorCredit(opts: {
    issueNumber: number;
    git: CheckoutGit;
    baseRef: string;
  }): Promise<void> {
    const trailer = issueCoAuthorTrailer(opts.issueNumber);
    if (trailer === null) {
      log.say(`No co-author credit for #${opts.issueNumber} (no creditable author).`);
      return;
    }
    const outcome = await appendTrailerToCommits(opts.git, { baseRef: opts.baseRef, trailer });
    const detail = {
      rewritten: `added "${trailer}"`,
      nothing: "no commits to credit",
      "skipped-merges": "range holds a merge commit; commits left as the agent made them",
      failed: "rewrite failed and was aborted; commits left as the agent made them",
    }[outcome];
    log.say(`Co-author trailer for #${opts.issueNumber}: ${detail}.`);
  }

  function prepareScratchDir(dir: string): string {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function ownWorktreeLease(worktreeDir: string, scope: UnitScope): { locked: boolean } {
    const lease = scope.hub.worktreeLease(worktreeDir);
    if (lease.locked && lease.holder !== scope.owner) {
      throw new WorktreeLeasedError(worktreeDir, lease.holder);
    }
    return lease;
  }

  function releaseWorktree(worktreeDir: string, scope: UnitScope): void {
    const lease = ownWorktreeLease(worktreeDir, scope);
    if (lease.locked) scope.hub.unlockWorktree(worktreeDir);
    if (scope.checkpointFailed) {
      log.say(`Keeping ${worktreeDir}: the pause could not checkpoint its work.`);
      return;
    }
    scope.hub.removeWorktree(worktreeDir);
    scope.folders.delete(worktreeDir);
  }

  function addUnitWorktree(opts: {
    branch: BranchRef;
    baseRef?: string;
    scope: UnitScope;
  }): string {
    const { scope } = opts;
    const worktreeDir = scope.hub.worktreeDirFor(opts.branch);
    releaseWorktree(worktreeDir, scope);
    if (opts.baseRef) {
      scope.hub.addWorktreeForNew({ worktreeDir, branch: opts.branch, baseRef: opts.baseRef });
    } else {
      scope.hub.addWorktreeForExisting({ worktreeDir, branch: opts.branch });
    }
    scope.hub.lockWorktree(worktreeDir, scope.leaseReason);
    scope.folders.add(worktreeDir);
    return worktreeDir;
  }

  function worktreeCheckout(
    { branch, start }: CheckoutRequest,
    scope: UnitScope,
    execution: AgentExecution,
  ): UnitCheckout {
    const dir = addUnitWorktree({
      branch,
      ...(start !== undefined ? { baseRef: start } : {}),
      scope,
    });
    return {
      dir,
      execution,
      bring: () => Promise.resolve(),
      push: (pushed, { withLease = false } = {}) => {
        if (withLease) scope.hub.pushBranchWithLease(dir, pushed);
        else scope.hub.pushBranch(dir, pushed);
        return Promise.resolve();
      },
      release: () => {
        releaseWorktree(dir, scope);
        return Promise.resolve();
      },
    };
  }

  async function cloneCheckout(
    unitClones: UnitClones,
    request: CheckoutRequest,
    scope: UnitScope,
  ): Promise<UnitCheckout> {
    const checkout = await handingBackOnFailure(
      scope,
      checkpointToRestore(scope, request.branch) !== null,
      () =>
        openCloneCheckout(request, {
          ...cloneToRemake(scope, request.branch),
          clones: unitClones,
          place: scope.place,
          owner: scope.owner,
          base: asBranchRef(config.defaultBranch),
          publish: (push) => cloneHub(withOutputPrefix(git, scope.echo)).publish(push),
        }),
    );
    scope.checkouts.set(checkout.dir, checkout.execution);
    if (checkout.clone !== undefined) scope.clones.set(checkout.dir, checkout.clone);
    return {
      ...checkout,
      release: async (how) => {
        scope.checkouts.delete(checkout.dir);
        await checkout.release(how);
      },
    };
  }

  async function openCheckout(
    opts: CheckoutRequest & { scope: UnitScope; execution: AgentExecution },
  ): Promise<UnitCheckout> {
    const { scope, execution, ...request } = opts;
    const checkout =
      scope.container === null
        ? worktreeCheckout(request, scope, execution)
        : await cloneCheckout(scope.container.clones, request, scope);
    try {
      await restorePausedWork(scope, checkout, opts.branch);
    } catch (error) {
      scope.restoreFailed = true;
      await checkout.release({ discard: true });
      throw error;
    }
    return checkout;
  }

  function checkpointToRestore(scope: UnitScope, branch: string | null): PausedCheckpoint | null {
    const checkpoint = scope.resume?.checkpoint ?? null;
    return scope.restored || checkpoint?.branch !== branch ? null : checkpoint;
  }

  async function handingBackOnFailure<T>(
    scope: UnitScope,
    isResuming: boolean,
    open: () => Promise<T>,
  ): Promise<T> {
    try {
      return await open();
    } catch (error) {
      if (isResuming) scope.restoreFailed = true;
      throw error;
    }
  }

  function cloneToRemake(scope: UnitScope, branch: BranchRef | null): { id?: string } {
    const id = scope.resume?.container?.clone ?? null;
    return id === null || scope.resume?.checkpoint?.branch !== branch ? {} : { id };
  }

  async function restorePausedWork(
    scope: UnitScope,
    { dir, execution, bring }: Pick<UnitCheckout, "dir" | "execution" | "bring">,
    branch: string | null,
  ): Promise<void> {
    const checkpoint = checkpointToRestore(scope, branch);
    if (checkpoint === null) return;
    await bring([checkpoint.ref]);
    await restoreCheckpoint(gitIn(execution, dir), checkpoint);
    scope.restored = true;
    scope.restoreFailed = false;
    scope.echo(
      `Restored the paused work on ${branch ?? "a detached checkout"} from ${checkpoint.ref} ` +
        `(${checkpoint.sha.slice(0, 12)}` +
        `${checkpoint.wip ? ", uncommitted files included" : ""}).`,
    );
  }

  let mcpHost: Promise<McpHost> | null = null;
  const kindToolPolicy: KindToolPolicy = {
    readyLabel: config.readyLabel,
    processingLabel: config.processingLabel,
    researchLabel: config.researchLabel,
    prOptOutLabel: config.prOptOutLabel,
    mergedLabel: config.mergedLabel,
    featureLabel: config.featureLabel,
    reviewsSuccessHeading: config.reviewsSuccessHeading,
    blockedByPattern: config.blockedByPattern,
  };
  const unitToolGitHub =
    options.unitToolGitHub ?? createUnitToolGitHub(config.repoSlug, createAsyncGh(env));

  async function openUnitToolSession(
    picked: PickedWorkUnit,
    scope: UnitScope,
    runTools: readonly UnitToolDefinition[],
    askHumanOff: string | null,
    git: CheckoutGit,
    onRunEnding: () => void,
    duty: PreReviewDuty | null,
  ): Promise<McpSession> {
    const kindTools = picked.definition.mcpTools ?? [];
    const askHuman = askHumanOff === null;
    if (askHuman && kindTools.some((tool) => tool.name === ASK_HUMAN_TOOL_NAME)) {
      throw new Error(
        `${picked.kind}: the definition's \`mcpTools\` declares \`${ASK_HUMAN_TOOL_NAME}\`, which ` +
          `the engine offers itself while this kind is pausable.`,
      );
    }
    const extraTools = validateUnitTools(runTools, `${picked.kind}: ctx.agent.run`, [
      ...SHARED_UNIT_TOOL_NAMES,
      ...(askHuman ? [ASK_HUMAN_TOOL_NAME] : []),
      ...kindUnitToolNames(picked.kind),
      ...kindTools.map((tool) => tool.name),
    ]);
    mcpHost ??= startMcpServer();
    const host = await mcpHost;
    const target = picked.unit.github ?? null;
    const allowance: AskHumanAllowance = {
      asked: scope.resume?.questionCount ?? 0,
      max: config.maxQuestionsPerUnit,
      unsavable: async () => {
        if (!(await isGitWorktree(git))) return null;
        const paths = await submoduleWork(git);
        return paths.length > 0 ? submoduleWorkMessage(paths) : null;
      },
    };
    const implementerTools = (): ServedUnitTool[] => [
      ...sharedUnitTools({
        github: unitToolGitHub,
        target,
        outcome: scope.toolOutcome,
        askHuman: askHuman ? allowance : null,
      }),
      ...kindUnitTools({
        kind: picked.kind,
        target,
        github: unitToolGitHub,
        outcome: scope.toolOutcome,
        policy: kindToolPolicy,
      }),
      ...kindTools,
      ...extraTools,
    ];
    const servedTools = (): ServedUnitTool[] => {
      if (duty === null) return implementerTools();
      const others =
        duty.role === "pre-review"
          ? readUnitTools({ github: unitToolGitHub, target })
          : implementerTools().filter((tool) => !WITHHELD_FROM_FIX_RUN.has(tool.name));
      return [...others, duty.tool];
    };
    return host.openSession({
      tools: servedTools(),
      context: {
        repo: config.repoSlug,
        pipeline,
        kind: picked.kind,
        ref: picked.unit.ref,
        target,
        env,
        github: unitGitHub(scope, withFreshMergeInfo(github.forCycle(), github)),
      },
      log: scope.echo,
      pause: kindPauseRecorder({
        github: unitToolGitHub,
        outcome: scope.toolOutcome,
        allowance: askHumanOff === null ? allowance : { notOffered: askHumanOff },
      }),
      onRunEnding,
    });
  }

  const notices =
    config.notice === undefined || dryRun
      ? null
      : createNoticeSender({
          notice: config.notice,
          env,
          repo: config.repoSlug,
          readUnit: (number, signal) => unitToolGitHub.issue(number, signal),
          now: () => clock.now(),
          log: (line) => log.warn(line),
          ...(options.noticeTransport !== undefined ? { transport: options.noticeTransport } : {}),
        });

  function sendNotice(
    unit: UnitRef,
    target: UnitTarget | null,
    commentUrl: string | null | undefined,
    message: NoticeMessage,
  ): void {
    notices?.send({
      kind: unit.kind,
      ref: unit.id,
      target,
      commentUrl: commentUrl ?? null,
      ...message,
    });
  }

  function sendBlockedNotice(
    unit: UnitRef,
    target: UnitTarget,
    said: { reason: string; commentUrl?: string | undefined },
  ): void {
    sendNotice(unit, target, said.commentUrl, {
      event: "blocked",
      reason: noticeReason(said.reason),
    });
  }

  async function closeMcpHost(): Promise<void> {
    if (mcpHost === null) return;
    const host = mcpHost;
    mcpHost = null;
    try {
      await (await host).close();
    } catch {}
  }

  type AgentPass = {
    result: AgentRunResult;
    track: AgentRunTrack;
  };

  async function assertNotOutOfMemory(
    scope: UnitScope,
    agent: {
      readonly wasKilled: boolean;
      readonly before: MemoryKills | null;
      readonly duty: PreReviewDuty | undefined;
    },
  ): Promise<void> {
    if (!agent.wasKilled || agent.duty !== undefined) return;
    const after = await memoryKillsOf(scope.container?.connection);
    if (after === null || killsBetween(agent.before, after) === 0) return;
    const { paused, blocked } = scope.toolOutcome;
    if (paused !== null || blocked !== null) return;
    throw new AgentOutOfMemoryError(after.limitBytes);
  }

  async function runAgentPass(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    provider: Provider;
    model: string;
    effort: string | undefined;
    prompt: string;
    promptSha: string;
    agentEnv: Record<string, string>;
    signal: AbortSignal;
    mcpTools: readonly UnitToolDefinition[];
    askHumanOff: string | null;
    resumeSessionId?: string;
    priorUsage?: AgentRunUsage | null;
    duty?: PreReviewDuty;
  }): Promise<AgentPass> {
    const { provider, scope } = opts;
    const stopper = new AbortController();
    const session =
      provider.capabilities.mcpInjection === "none"
        ? null
        : await openUnitToolSession(
            opts.picked,
            scope,
            opts.mcpTools,
            opts.askHumanOff,
            gitIn(opts.execution, opts.worktreeDir),
            () => {
              void clock.sleep(ASK_HUMAN_STOP_GRACE_MS).then(() => stopper.abort());
            },
            opts.duty ?? null,
          );
    if (session === null) {
      scope.echo(`Provider ${provider.name} cannot take MCP servers; this run has no unit tools.`);
    }
    const unit = `${scope.ref.kind} ${scope.ref.id}`;
    let credential: AgentCredential | null = null;
    let relay: AgentRelay;
    try {
      credential = await agentCredential({
        provider,
        key: config.providerEnv[provider.name],
        env,
        agentEnv: opts.agentEnv,
        providerKeys: providerKeyNames(config.providerEnv),
        client: proxyClient,
        ownContainer: opts.execution.openRelay !== undefined,
        unit,
        log: (line) => log.say(line),
      });
      relay = await openAgentRelay(opts.execution, {
        model: credential.credentialProxy?.baseUrl,
        mcp: session?.url,
      });
    } catch (error) {
      credential?.release();
      session?.close();
      throw error;
    }
    const track: AgentRunTrack = {
      ...(opts.duty !== undefined ? { role: opts.duty.role } : {}),
      startedAt: clock.now(),
      promptSha: opts.promptSha,
      costBasis: costBasisFor(
        provider.name,
        opts.agentEnv,
        !ownContainer && loginFileProbe(opts.agentEnv["HOME"])(provider.name) === true,
      ),
      meter: provider.meterUsage(),
      endedAt: null,
      exitCode: null,
      ...(opts.priorUsage != null
        ? { priorUsage: opts.priorUsage, repeatedOnResume: provider.repeatedOnResume }
        : {}),
    };
    scope.agentRuns.push(track);
    const spawnAgent = options.spawnAgent ?? spawnThrough(relay.start);
    const agent = watchAgent(spawnAgent);
    const memoryBefore = await memoryKillsOf(scope.container?.connection);
    const checkMemory = (): Promise<void> =>
      assertNotOutOfMemory(scope, {
        wasKilled: agent.wasKilled(),
        before: memoryBefore,
        duty: opts.duty,
      });
    try {
      const result = await runTrackedAgent({
        track,
        now: () => clock.now(),
        provider,
        model: opts.model,
        effort: opts.effort,
        prompt: opts.prompt,
        cwd: opts.worktreeDir,
        env:
          session === null ? credential.env : { ...credential.env, [MCP_TOKEN_ENV]: session.token },
        keyVariable: config.providerEnv[provider.name],
        ...(credential.credentialProxy !== undefined
          ? {
              credentialProxy: {
                ...credential.credentialProxy,
                baseUrl: relay.urlFor("model"),
              },
            }
          : {}),
        ...(session === null
          ? {}
          : {
              mcpServers: [
                {
                  name: MCP_SERVER_NAME,
                  transport: "http",
                  url: relay.urlFor("mcp"),
                  bearerTokenEnvVar: MCP_TOKEN_ENV,
                },
              ],
            }),
        signal: opts.signal,
        stop: stopper.signal,
        deployment,
        tenant: config.repoSlug,
        pipeline,
        unit,
        ...(opts.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
        spawn: ownContainer ? agent.spawn : spawnAgent,
        execution: opts.execution,
      });
      if (result.exitCode !== 0) log.say(`Agent exited with code ${result.exitCode}.`);
      await checkMemory();
      return { result, track };
    } catch (error) {
      if (!(error instanceof AgentOutOfMemoryError)) await checkMemory();
      if (error instanceof McpSetupError) {
        scope.agentRuns.splice(scope.agentRuns.indexOf(track), 1);
      }
      throw error;
    } finally {
      credential.release();
      session?.close();
      await relay.close();
    }
  }

  function agentEnvIn(
    { env: place }: AgentExecution,
    opts: Pick<Parameters<typeof buildAgentEnv>[0], "provider" | "gitHubToken" | "agentEnv">,
  ): Record<string, string> {
    const built = buildAgentEnv({ ...opts, parentEnv: env, providerEnv: config.providerEnv });
    return place === undefined ? built : envInContainer(built, { engine: env, place });
  }

  function whyNoSession(
    resume: PausedUnitState,
    provider: Provider,
    cloneId: string | null,
  ): string | null {
    if (resume.sessionId === null) return "The paused run left no session to resume";
    if (resume.provider !== provider.name || !provider.capabilities.sessionResume) {
      return `The paused session belongs to ${resume.provider}, and this run is on ${provider.name}`;
    }
    if ((resume.container !== undefined) !== ownContainer) {
      return resume.container !== undefined
        ? "The unit paused in the tenant's own container, and this run is in the engine's"
        : "The unit paused in the engine's container, and this run is in the tenant's own";
    }
    const pausedClone = resume.container?.clone ?? null;
    if (pausedClone !== null && pausedClone !== cloneId) {
      return "The paused session's clone could not be made again under its name";
    }
    return null;
  }

  async function bringSessionBack(
    execution: AgentExecution,
    dir: string,
    { pipeline: from, unit }: PausedUnitState,
  ): Promise<string | null> {
    try {
      const packed = readFileSync(pausedSessionPath(config.paths.stateDir, from, unit));
      await unpackSession(execution, dir, packed);
      return null;
    } catch (error) {
      const why = `Could not copy the paused session into the container (${errorText(error)})`;
      log.warn(`${unit.kind} ${unit.id}: ${why}.`);
      return why;
    }
  }

  async function copySessionOut(
    scope: UnitScope,
    execution: AgentExecution,
    dir: string,
  ): Promise<Buffer | null> {
    try {
      return await packSession(execution, dir);
    } catch (error) {
      log.warn(
        `Could not copy the session of ${scope.ref.kind} ${scope.ref.id} out of its container ` +
          `(${errorText(error)}). Once its question is answered, a fresh run takes over its work.`,
      );
      return null;
    }
  }

  async function runAgentInWorktree(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    promptFile: string;
    promptArgs: Record<string, string>;
    signal: AbortSignal;
    mcpTools?: readonly UnitToolDefinition[];
    baseBranch?: string;
  }): Promise<ImplementerRun> {
    const { scope, worktreeDir } = opts;
    const git = gitIn(opts.execution, worktreeDir);
    const { model, effort, stepUp, ...selected } = scope.settings();
    const provider = PROVIDERS[selected.provider];
    const template = loadPromptTemplate(opts.promptFile);
    const renderOriginalPrompt = async (signal: AbortSignal = opts.signal): Promise<string> =>
      await renderPrompt(
        template,
        withGitHubPromptArgs(
          template,
          { ...buildDefaultPromptArgs(config, titleConvention()), ...opts.promptArgs },
          github,
        ),
        promptShellIn(opts.execution, worktreeDir),
        signal,
      );
    const resume = scope.resume !== null && !scope.resumeTaken ? scope.resume : null;
    scope.resumeTaken = true;
    const askHumanOff = whyNoAskHuman(scope, provider);
    const baseAgentEnv = agentEnvIn(opts.execution, {
      provider: provider.name,
      gitHubToken: agentHoldsToken(opts.picked),
      ...(opts.picked.definition.agentEnv !== undefined
        ? { agentEnv: opts.picked.definition.agentEnv }
        : {}),
    });
    const clone = scope.clones.get(worktreeDir);
    const engineSessions = sessionsDirFor(config.paths.stateDir, pipeline, provider.name);
    const sessionDir =
      clone !== undefined ? join(clone.dir, SESSION_DIR_IN_CLONE) : scope.sessionDir;
    let noSession = resume === null ? null : whyNoSession(resume, provider, clone?.id ?? null);
    if (resume !== null && noSession === null && sessionDir !== null) {
      noSession = await bringSessionBack(opts.execution, sessionDir, resume);
    }
    const agentEnv = {
      ...baseAgentEnv,
      ...((askHumanOff === null || resume !== null) && provider.persistSessions !== undefined
        ? await provider.persistSessions(
            sessionDir ?? engineSessions,
            baseAgentEnv,
            opts.execution,
            sessionDir === null ? engineSessions : join(engineSessions, inFlightKey(scope.ref)),
          )
        : {}),
    };
    const pass = (overrides: {
      prompt: string;
      resumeSessionId?: string;
      priorUsage?: AgentRunUsage | null;
    }): Promise<AgentPass> =>
      runAgentPass({
        picked: opts.picked,
        scope,
        execution: opts.execution,
        worktreeDir,
        provider,
        model,
        effort,
        promptSha: promptShaOf(template),
        agentEnv,
        signal: opts.signal,
        mcpTools: opts.mcpTools ?? [],
        askHumanOff,
        ...overrides,
      });

    let last: AgentPass;
    if (resume === null || resume.answer === null) {
      last = await pass({ prompt: await renderOriginalPrompt() });
    } else {
      const { answer, question } = resume;
      const driftNote = baseDriftNote(
        resume.baseBranch,
        resume.baseSha,
        baseShaOf(resume.baseBranch),
      );
      if (driftNote) scope.echo(driftNote);
      let resumed: AgentPass | null = null;
      if (resume.sessionId !== null && noSession === null) {
        scope.echo(`Resuming ${provider.name} session ${resume.sessionId} with the answer.`);
        resumed = await pass({
          prompt: resumePrompt({
            tool: resume.kindPause?.tool ?? ASK_HUMAN_TOOL_NAME,
            question,
            answer,
            driftNote,
          }),
          resumeSessionId: resume.sessionId,
          priorUsage: resume.priorUsageTotals,
        });
        if (
          resumed.result.exitCode !== 0 &&
          resumed.result.sessionId === null &&
          scope.toolOutcome.paused === null
        ) {
          scope.echo(
            `Could not resume session ${resume.sessionId} (exit ${resumed.result.exitCode}); ` +
              `starting a fresh run seeded with the paused work and the answer.`,
          );
          resumed = null;
        }
      } else {
        scope.echo(`${noSession}; starting a fresh run with the answer.`);
      }
      last =
        resumed ??
        (await pass({
          prompt: continuationPrompt({
            prompt: await renderOriginalPrompt(),
            question,
            answer,
            diffSummary: (await isGitWorktree(git))
              ? await worktreeDiffSummary(git)
              : "(this unit's workspace is not a git worktree)",
            driftNote,
          }),
        }));
    }
    scope.head = await readCheckoutHead(tokenlessGitIn(opts.execution, worktreeDir));

    const asked = scope.toolOutcome.paused;
    if (asked === null) {
      return {
        provider,
        model,
        effort,
        agentEnv,
        promptSha: promptShaOf(template),
        sessionId: last.result.sessionId,
        usageTotals: sessionTotals(last.track),
        renderPrompt: renderOriginalPrompt,
      };
    }
    const baseBranch = opts.baseBranch ?? resume?.baseBranch ?? config.defaultBranch;
    let checkpoint: PausedCheckpoint | null = null;
    if ((!ownContainer || clone !== undefined) && (await isGitWorktree(git))) {
      try {
        checkpoint = await checkpointWorktree(git, checkpointRefFor(pipeline, scope.ref));
        await clone?.saveCheckpoint(checkpoint);
      } catch (error) {
        scope.checkpointFailed = true;
        throw error;
      }
    }
    scope.pause = {
      question: asked,
      kindPause: scope.toolOutcome.kindPause,
      sessionId: last.result.sessionId,
      checkpoint,
      container:
        sessionDir === null
          ? null
          : {
              clone: clone?.id ?? null,
              session:
                last.result.sessionId === null
                  ? null
                  : await copySessionOut(scope, opts.execution, sessionDir),
            },
      priorUsageTotals: sessionTotals(last.track),
      provider: provider.name,
      model,
      effort: effort ?? null,
      stepUp,
      baseBranch,
      baseSha: baseShaOf(baseBranch),
    };
    throw new UnitPausedError(asked.question);
  }

  async function runPreReviewer(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    issueNumber: number;
    baseBranch: string;
    selection: PreReviewSelection;
    signal: AbortSignal;
    report: (objections: Objection[]) => void;
  }): Promise<void> {
    const { picked, scope, worktreeDir, issueNumber, selection, signal } = opts;
    const template = loadPromptTemplate(selection.promptFile ?? shippedPreReviewPrompt());
    await runAgentPass({
      picked,
      scope,
      execution: opts.execution,
      worktreeDir,
      provider: PROVIDERS[selection.provider],
      model: selection.model,
      effort: selection.effort,
      prompt: await renderPrompt(
        template,
        withGitHubPromptArgs(
          template,
          {
            ...buildDefaultPromptArgs(config, titleConvention()),
            ISSUE_NUMBER: String(issueNumber),
            PR_BASE: opts.baseBranch,
          },
          github,
        ),
        promptShellIn(opts.execution, worktreeDir),
        signal,
      ),
      promptSha: promptShaOf(template),
      agentEnv: agentEnvIn(opts.execution, {
        provider: selection.provider,
        gitHubToken: false,
      }),
      signal,
      mcpTools: [],
      askHumanOff: "a pre-review never asks a person",
      duty: {
        role: "pre-review",
        tool: reportObjectionsTool({ issueNumber, report: opts.report }),
      },
    });
  }

  async function runObjectionFix(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    issueNumber: number;
    implementer: ImplementerRun;
    objections: readonly Objection[];
    signal: AbortSignal;
    answer: (answers: ObjectionAnswer[]) => void;
  }): Promise<void> {
    const { scope, implementer, objections, issueNumber, signal } = opts;
    const { provider, sessionId } = implementer;
    const attached = objectionsPrompt({ objections, readyCommand: config.readyCommand });
    const pass = (overrides: {
      prompt: string;
      resumeSessionId?: string;
      priorUsage?: AgentRunUsage;
    }): Promise<AgentPass> =>
      runAgentPass({
        picked: opts.picked,
        scope,
        execution: opts.execution,
        worktreeDir: opts.worktreeDir,
        provider,
        model: implementer.model,
        effort: implementer.effort,
        promptSha: implementer.promptSha,
        agentEnv: implementer.agentEnv,
        signal,
        mcpTools: [],
        askHumanOff: "a run that answers a pre-review never asks a person",
        duty: {
          role: "fix",
          tool: answerObjectionsTool({
            issueNumber,
            count: objections.length,
            answer: opts.answer,
          }),
        },
        ...overrides,
      });

    if (provider.capabilities.sessionResume && sessionId !== null) {
      scope.echo(`Resuming ${provider.name} session ${sessionId} with the objections.`);
      let problem: string;
      try {
        const { result } = await pass({
          prompt: attached,
          resumeSessionId: sessionId,
          priorUsage: implementer.usageTotals,
        });
        if (result.exitCode === 0 || result.sessionId !== null) return;
        problem = `exit ${result.exitCode}`;
      } catch (error) {
        problem = errorText(error);
      }
      if (signal.aborted) return;
      scope.echo(
        `Could not resume session ${sessionId} (${problem}); starting a fresh run with the ` +
          `objections attached.`,
      );
    }
    await pass({ prompt: `${await implementer.renderPrompt(signal)}\n\n${attached}` });
  }

  async function preReviewIssue(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    worktreeDir: string;
    issueNumber: number;
    baseBranch: string;
    startSha: string;
    implementer: ImplementerRun;
    signal: AbortSignal;
  }): Promise<PreReviewReport | null> {
    const { picked, scope, worktreeDir } = opts;
    const git = gitIn(opts.execution, worktreeDir);
    const commitsMade = (): Promise<number> => commitCount(git, `${opts.startSha}..HEAD`);
    const selection = selectPreReviewer({
      kind: picked.kind,
      env,
      config,
      definitionDefaults: picked.definition,
    });
    if (selection === null || opts.signal.aborted || (await commitsMade()) === 0) return null;
    if (scope.budgetSpent) {
      scope.echo("Not pre-reviewing: the unit's budget is spent.");
      return null;
    }

    const budget = new AbortController();
    const signal = AbortSignal.any([opts.signal, budget.signal]);
    scope.preReviewBudget = budget;
    const attempt = async (what: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
      } catch (error) {
        scope.echo(`${what} did not finish — ${errorText(error)}.`);
      }
    };
    const reported = (objections: PreReviewReport["objections"]): PreReviewReport => {
      const report = { provider: selection.provider, model: selection.model, objections };
      const { state, ...counts } = preReviewResult(report);
      scope.echo(`Pre-review ${state}: ${JSON.stringify(counts)}.`);
      return report;
    };
    try {
      let committed: WorktreeSnapshot;
      try {
        committed = await snapshotWorktree(placeOf(opts.execution, worktreeDir));
      } catch (error) {
        scope.echo(`Not pre-reviewing: could not record the worktree — ${errorText(error)}.`);
        return reported(null);
      }
      scope.echo(`Pre-reviewing the commits with ${selection.provider} (${selection.model}).`);
      let objections: Objection[] | null = null;
      await attempt("The pre-review", () =>
        runPreReviewer({
          ...opts,
          selection,
          signal,
          report: (given) => {
            objections = given;
          },
        }),
      );
      const putBack = await restoreWorktree(placeOf(opts.execution, worktreeDir), committed);
      if (putBack === "restored") {
        scope.echo("The pre-review changed the worktree or its branch; put both back.");
      } else if (putBack === "partial") {
        scope.echo("The pre-review left files that could not be removed; not running a fix.");
      }
      const raised = objections as Objection[] | null;
      if (raised === null) return reported(null);
      if (raised.length === 0 || signal.aborted || putBack === "partial") {
        return reported(answered(raised, null));
      }

      const { prDescription } = scope.toolOutcome;
      let answers: ObjectionAnswer[] | null = null;
      await attempt("The run that answers the pre-review", () =>
        runObjectionFix({
          ...opts,
          objections: raised,
          signal,
          answer: (given) => {
            answers = given;
          },
        }),
      );
      if (signal.aborted || (await commitsMade()) === 0) {
        await restoreWorktree(placeOf(opts.execution, worktreeDir), committed);
        scope.toolOutcome.prDescription = prDescription;
        scope.echo("Dropped what the run that answers the pre-review left.");
        answers = null;
      }
      return reported(answered(raised, answers));
    } finally {
      scope.preReviewBudget = null;
      scope.head = await readCheckoutHead(git);
    }
  }

  function unitGitHub(scope: UnitScope, client: WorkKindCtx["github"]): WorkKindCtx["github"] {
    return scope.risk?.gradingClient(client) ?? client;
  }

  function agentHoldsToken(picked: PickedWorkUnit): boolean {
    return config.legacyAgentGitHubToken || picked.definition.legacyAgentGitHubToken === true;
  }

  async function cleanMerge(
    scope: UnitScope,
    ...merge: MergeArguments
  ): Promise<CleanMergeOutcome> {
    const outcome = await tryCleanMerge(scope, ...merge);
    if (outcome === "failed" && (await runnerIsGone(scope))) {
      throw new Error("The merge was cut off, because the connection to the runner was lost.");
    }
    return outcome;
  }

  async function tryCleanMerge(
    scope: UnitScope,
    execution: AgentExecution,
    branch: BranchRef,
    mergedBlockerPrNumbers: readonly PrNumber[] = [],
    baseBranch: string = config.defaultBranch,
  ): Promise<CleanMergeOutcome> {
    let checkout: UnitCheckout;
    try {
      checkout = await openCheckout({ branch, refs: [`origin/${baseBranch}`], scope, execution });
    } catch {
      return "failed";
    }
    const git = gitIn(checkout.execution, checkout.dir);
    const discard = (): Promise<void> => checkout.release({ discard: true });

    try {
      await runMergeOrder(scope, checkout, mergedBlockerPrNumbers, baseBranch);
      await checkout.push(branch);
      scope.risk?.regrade({ branch });
      await checkout.release();
      return "pushed";
    } catch {
      try {
        const unmerged = await git(["diff", "--name-only", "--diff-filter=U"], {
          timeoutMs: MERGE_TIMEOUT_MS,
        });
        if (unmerged.trim()) {
          await git(["merge", "--abort"], { timeoutMs: MERGE_TIMEOUT_MS });
          await discard();
          return "conflicted";
        }
      } catch {}
      try {
        await git(["merge", "--abort"], { timeoutMs: MERGE_TIMEOUT_MS });
      } catch {}
      await discard();
      return "failed";
    }
  }

  async function attemptBlockerFirstMerges(
    scope: UnitScope,
    checkout: UnitCheckout,
    mergedBlockerPrNumbers: readonly PrNumber[],
    baseBranch: string = config.defaultBranch,
  ): Promise<void> {
    try {
      await runMergeOrder(scope, checkout, mergedBlockerPrNumbers, baseBranch);
    } catch {}
  }

  async function runMergeOrder(
    scope: UnitScope,
    checkout: UnitCheckout,
    mergedBlockerPrNumbers: readonly PrNumber[],
    baseBranch: string,
  ): Promise<void> {
    const plan = mergeOrderPlan(mergedBlockerPrNumbers, baseBranch);
    scope.hub.fetchForMerge(plan.fetchArgs);
    await checkout.bring(plan.mergeTargets);
    const git = gitIn(checkout.execution, checkout.dir);
    for (const target of plan.mergeTargets) {
      await git(["merge", target], { timeoutMs: MERGE_TIMEOUT_MS });
    }
  }

  async function runAgentWorkflow(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    pr: { prNumber: PrNumber; headRefName: BranchRef };
    promptFile: string;
    promptArgs: Record<string, string>;
    primeBlockerMerges?: readonly PrNumber[];
    baseBranch?: string;
    beforeAgent?: (worktreeDir: string) => void | Promise<void>;
    onResult: (outcome: AgentWorkflowOutcome) => void | Promise<void>;
    signal: AbortSignal;
  }): Promise<void> {
    const branch = opts.pr.headRefName;
    const { scope } = opts;

    scope.hub.fetch();
    const originShaBefore = branchHeadOnOrigin(scope.hub, branch);
    if (originShaBefore === null) {
      scope.echo(`${branch} is gone from origin; the PR was merged or closed since it was picked.`);
      return;
    }

    const checkout = await openCheckout({
      branch,
      refs: opts.baseBranch === undefined ? [] : [`origin/${opts.baseBranch}`],
      scope,
      execution: opts.execution,
    });
    const { dir: worktreeDir, execution } = checkout;
    const git = gitIn(execution, worktreeDir);
    try {
      await runShellCommand(
        execution.start,
        config.installCommand,
        worktreeDir,
        env,
        providerKeyNames(config.providerEnv),
        childHiddenEnv,
        scope.echo,
        opts.signal,
      );
      if (opts.primeBlockerMerges !== undefined) {
        await attemptBlockerFirstMerges(scope, checkout, opts.primeBlockerMerges, opts.baseBranch);
      }
      await opts.beforeAgent?.(worktreeDir);

      await runAgentInWorktree({
        picked: opts.picked,
        scope,
        execution,
        worktreeDir,
        promptFile: opts.promptFile,
        promptArgs: opts.promptArgs,
        signal: opts.signal,
        ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
      });

      scope.hub.fetch();
      const originShaAfter = branchHeadOnOrigin(scope.hub, branch);
      if (originShaAfter === null) {
        scope.echo(
          `${branch} was deleted on origin while the agent ran; the PR was merged or closed. Nothing pushed.`,
        );
        return;
      }
      await checkout.bring([`origin/${branch}`]);
      const localCommitCount = await commitCount(git, `origin/${branch}..HEAD`);
      if (
        localCommitCount === 0 &&
        originShaAfter !== originShaBefore &&
        agentHoldsToken(opts.picked)
      ) {
        scope.risk?.regrade(opts.pr.prNumber);
      }

      const pushes: Promise<void>[] = [];
      await opts.onResult({
        worktreeDir,
        branch,
        originShaBefore,
        originShaAfter,
        localCommitCount,
        push: () => {
          const pushed = checkout.push(branch).then(() => scope.risk?.regrade(opts.pr.prNumber));
          pushes.push(pushed.catch((error: unknown) => scope.echo(errorText(error))));
          return pushed;
        },
        unitTools: scope.toolOutcome,
      });
      await Promise.all(pushes);
    } finally {
      await checkout.release();
    }
  }

  function ensureNativeStack(opts: {
    issueNumber: number;
    existingPr: PrNumber | null;
    stackedOn: StackedOn;
    featureIssueNumber?: number;
  }): PrNumber | null {
    const { blockerIssueNumber, blockerPrNumber } = opts.stackedOn;
    const prNumber = opts.existingPr ?? github.findIssuePr(opts.issueNumber);
    if (prNumber === null) {
      log.say(`No open PR found for #${opts.issueNumber} — skipping stack setup.`);
      return null;
    }
    const outcome = github.stackPrOnto(prNumber, blockerPrNumber);
    if (outcome.stacked) {
      log.say(`PR #${prNumber} stacked on PR #${blockerPrNumber} (stack #${outcome.stackNumber}).`);
      return null;
    }
    log.say(`Native PR stacking unavailable (${outcome.reason}) — using the do-not-merge banner.`);
    const memberBase =
      opts.featureIssueNumber !== undefined ? featureBranch(opts.featureIssueNumber) : null;
    const banner = stackedPrComment(blockerIssueNumber, blockerPrNumber, memberBase ?? prBase);
    if (!github.prCommentBodies(prNumber).includes(banner)) {
      github.postPrComment(prNumber, banner);
    }
    if (memberBase) {
      log.say(
        `PR #${prNumber} belongs to feature branch ${memberBase} — leaving its base on ` +
          `${issueBranch(blockerIssueNumber)} rather than retargeting it onto ${prBase}.`,
      );
      return null;
    }
    github.retargetPr(prNumber, prBase);
    return prNumber;
  }

  function reviewTourAtHead(opts: {
    stops: readonly TourStop[];
    branch: BranchRef;
    existingPr: PrNumber | null;
    intendedPrBase: string;
    scope: UnitScope;
  }): ReviewTour | null {
    const { stops, branch, existingPr, intendedPrBase, scope } = opts;
    try {
      scope.hub.fetch();
    } catch {
      log.say("Fetch failed; checking the review tour against the refs from before the run.");
    }
    let atHead;
    try {
      const commit = branchHeadOnOrigin(scope.hub, branch);
      atHead = commit === null ? null : { commit, files: scope.hub.filesAt(commit) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.say(`Left the review tour out: reading ${branch} on origin failed: ${message}`);
      return null;
    }
    if (atHead === null) {
      log.say(`Left the review tour out: origin has no ${branch} to link it at.`);
      return null;
    }
    const { commit, files } = atHead;
    const { kept, dropped } = checkTourStops(stops, {
      changedFiles: () => {
        const base =
          existingPr === null ? intendedPrBase : github.currentMergeInfo(existingPr).baseRefName;
        return scope.hub.changedFiles(`origin/${base}`, commit);
      },
      files,
    });
    for (const { stop, reason } of dropped) {
      log.say(`Dropped review tour stop ${stop.path}:${stop.line}: ${reason}.`);
    }
    return { stops: kept, commit, repoSlug: config.repoSlug };
  }

  async function runOneIssue(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    execution: AgentExecution;
    issueNumber: number;
    issueTitle: string;
    worktreeBase: string;
    stacked: boolean;
    promptFile: string;
    prBodyTrailer?: string;
    issueBody?: string;
    blockerIssueNumber?: number;
    blockerPrNumber?: PrNumber;
    featureIssueNumber?: number;
    signal: AbortSignal;
  }): Promise<void> {
    const { issueNumber, issueTitle, worktreeBase, stacked, promptFile } = opts;
    const { blockerIssueNumber, blockerPrNumber, featureIssueNumber } = opts;
    const agentBranch = issueBranch(issueNumber);
    const stackedOn: StackedOn | null =
      stacked && blockerIssueNumber !== undefined && blockerPrNumber !== undefined
        ? { blockerIssueNumber, blockerPrNumber }
        : null;
    const intendedPrBase = stackedOn
      ? issueBranch(stackedOn.blockerIssueNumber)
      : featureIssueNumber !== undefined
        ? featureBranch(featureIssueNumber)
        : prBase;

    const { scope } = opts;
    scope.hub.fetch();
    const openPr = github.findIssuePr(issueNumber);
    const prHead = openPr === null ? null : branchHeadOnOrigin(scope.hub, agentBranch);
    const startRef = prHead === null ? worktreeBase : `origin/${agentBranch}`;
    if (openPr !== null && prHead !== null) {
      log.say(
        `PR #${openPr} is open for ${agentBranch} — continuing from its head on origin, ` +
          `not resetting to ${worktreeBase}.`,
      );
    }
    const checkout = await openCheckout({
      branch: agentBranch,
      start: startRef,
      refs: [`origin/${intendedPrBase}`, worktreeBase],
      scope,
      execution: opts.execution,
    });
    const { dir: worktreeDir, execution } = checkout;
    const git = gitIn(execution, worktreeDir);
    try {
      await runShellCommand(
        execution.start,
        config.installCommand,
        worktreeDir,
        env,
        providerKeyNames(config.providerEnv),
        childHiddenEnv,
        scope.echo,
        opts.signal,
      );

      const implementer = await runAgentInWorktree({
        picked: opts.picked,
        scope,
        execution,
        worktreeDir,
        promptFile,
        promptArgs: { ISSUE_NUMBER: String(issueNumber), PR_BASE: intendedPrBase },
        signal: opts.signal,
        baseBranch: intendedPrBase,
      });

      const startSha = prHead ?? worktreeBase;
      const preReview = await preReviewIssue({
        picked: opts.picked,
        scope,
        execution,
        worktreeDir,
        issueNumber,
        baseBranch: intendedPrBase,
        startSha,
        implementer,
        signal: opts.signal,
      });
      scope.preReview = preReview;

      const newCommitsSince = preReview === null ? startRef : startSha;
      const newCommitCount = await commitCount(git, `${newCommitsSince}..HEAD`);
      const check: TitleCheck = {
        convention: titleConvention(),
        scope,
        execution,
        worktreeDir,
        signal: opts.signal,
      };
      const dependencyGroup =
        opts.prBodyTrailer === undefined ? null : dependencyGroupOf(opts.prBodyTrailer);

      const described = scope.toolOutcome.prDescription;
      const describedBodyAtHead = (
        description: PrDescription,
        existingPr: PrNumber | null,
        section: PreReviewReport | string | null,
        risk: string | null,
      ): string => {
        const tour =
          description.tour === undefined
            ? null
            : reviewTourAtHead({
                stops: description.tour,
                branch: agentBranch,
                existingPr,
                intendedPrBase,
                scope,
              });
        return buildDescribedPrBody({
          issueNumber,
          description: description.body,
          ...(stackedOn ? { stacked: stackedOn } : {}),
          ...(tour !== null ? { tour } : {}),
          ...(opts.prBodyTrailer !== undefined ? { trailer: opts.prBodyTrailer } : {}),
          ...(section !== null ? { preReview: section } : {}),
          ...(risk !== null ? { risk } : {}),
        });
      };
      const describedTitle =
        described === null || (newCommitCount === 0 && openPr === null)
          ? null
          : await passingDescribedTitle(check, described.title);
      const showPreReview = (prNumber: PrNumber): void => {
        if (preReview === null) return;
        try {
          const body = github.prBody(prNumber);
          const before = riskLineOf(body) ?? opts.prBodyTrailer;
          github.updatePrBody(prNumber, withPreReviewSection(body, preReview, before));
        } catch (error) {
          log.warn(`Could not write the pre-review on PR #${prNumber} — ${errorText(error)}`);
        }
      };
      const addDescribedLabels = (prNumber: PrNumber): void => {
        for (const label of described?.labels ?? []) {
          try {
            github.addUnitLabel({ objectType: "pr", id: prNumber }, label);
          } catch (error) {
            log.warn(`Could not label PR #${prNumber} "${label}": ${errorText(error)}`);
          }
        }
      };
      const describeOpenPr = (prNumber: PrNumber): void => {
        if (described === null) return showPreReview(prNumber);
        const body = github.prBody(prNumber);
        const section = preReview ?? preReviewSectionOf(body);
        github.updatePrBody(
          prNumber,
          describedBodyAtHead(described, prNumber, section, riskLineOf(body)),
        );
        if (describedTitle !== null) github.retitlePr(prNumber, describedTitle);
        addDescribedLabels(prNumber);
        log.say(`Updated PR #${prNumber} with the agent's description.`);
      };

      const riskInputs: KnownInputs = {
        ...(opts.issueBody !== undefined ? { issueBody: opts.issueBody } : {}),
        ...(opts.prBodyTrailer !== undefined ? { trailer: opts.prBodyTrailer } : {}),
        ...(preReview !== null ? { preReview: preReviewResult(preReview) } : {}),
      };

      if (newCommitCount > 0) {
        if (config.creditIssueAuthor) {
          await stampIssueAuthorCredit({ issueNumber, git, baseRef: newCommitsSince });
        }
        await checkout.push(agentBranch, { withLease: true });
        const existingPr = github.findIssuePr(issueNumber);
        if (existingPr === null) {
          const title =
            describedTitle ??
            (await issuePrTitle({ check, issueNumber, issueTitle, dependencyGroup }));
          const openIssuePr = (risk?: string): PrNumber | null => {
            if (described === null) {
              const prBody = buildInitialPrBody({
                issueNumber,
                commitCount: newCommitCount,
                ...(stackedOn ? { stacked: stackedOn } : {}),
                ...(opts.prBodyTrailer !== undefined ? { trailer: opts.prBodyTrailer } : {}),
                ...(preReview !== null ? { preReview } : {}),
                ...(risk !== undefined ? { risk } : {}),
              });
              github.createPr({
                head: agentBranch,
                base: intendedPrBase,
                title,
                body: prBody,
              });
              return null;
            }
            const prNumber = github.createPullRequest({
              head: agentBranch,
              base: intendedPrBase,
              title,
              body: describedBodyAtHead(described, null, preReview, risk ?? null),
            });
            log.say(`Opened PR #${prNumber} for #${issueNumber} with the agent's description.`);
            addDescribedLabels(prNumber);
            github.postUnitComment(
              { objectType: "issue", id: issueNumber },
              addressedByPhoebeComment(prNumber),
            );
            return prNumber;
          };
          if (scope.risk === null) openIssuePr();
          else {
            scope.risk.openPr(
              { branch: agentBranch, base: intendedPrBase, ...riskInputs },
              openIssuePr,
            );
          }
        } else {
          log.say(`PR #${existingPr} already exists for ${agentBranch} — posting follow-up note.`);
          github.postPrComment(existingPr, followUpPrComment(issueNumber, newCommitCount));
          describeOpenPr(existingPr);
          scope.risk?.regrade(existingPr, riskInputs);
          await conformPrTitle({ check, prNumber: existingPr, dependencyGroup });
        }
        if (stackedOn) {
          const retargeted = ensureNativeStack({
            issueNumber,
            existingPr,
            stackedOn,
            ...(featureIssueNumber !== undefined ? { featureIssueNumber } : {}),
          });
          if (retargeted !== null) {
            if (described?.tour !== undefined) describeOpenPr(retargeted);
            scope.risk?.regrade(retargeted, riskInputs);
          }
        }
      } else {
        log.say("No commits — skipping PR creation.");
        if (openPr !== null) {
          describeOpenPr(openPr);
          if (scope.risk !== null && agentHoldsToken(opts.picked)) {
            const agentPushed = branchHeadOnOrigin(scope.hub, agentBranch) !== prHead;
            const ungraded = riskLineOf(github.prBody(openPr)) === null;
            if (agentPushed || ungraded) scope.risk.regrade(openPr, riskInputs);
          }
          await conformPrTitle({ check, prNumber: openPr, dependencyGroup });
        }
      }
    } finally {
      await checkout.release();
    }
  }

  function createAgentHelpers(
    picked: PickedWorkUnit,
    scope: UnitScope,
    execution: AgentExecution,
    workspaceDir: () => string,
    signal: AbortSignal,
  ): AgentHelpers {
    const defaultPromptFile = picked.definition.promptFile;
    return {
      run: async (opts = {}) => {
        const worktreeDir = opts.worktreeDir ?? workspaceDir();
        await runAgentInWorktree({
          picked,
          scope,
          execution: scope.checkouts.get(worktreeDir) ?? execution,
          worktreeDir,
          promptFile: opts.promptFile ?? defaultPromptFile,
          promptArgs: opts.promptArgs ?? {},
          signal: opts.signal !== undefined ? AbortSignal.any([signal, opts.signal]) : signal,
          ...(opts.mcpTools !== undefined ? { mcpTools: opts.mcpTools } : {}),
        });
      },
      recordRun: (run) => {
        scope.agentRuns.push(run);
      },
      prWorkflow: (opts) =>
        runAgentWorkflow({
          picked,
          scope,
          execution,
          pr: opts.pr,
          promptFile: opts.promptFile ?? defaultPromptFile,
          promptArgs: opts.promptArgs,
          ...(opts.primeBlockerMerges !== undefined
            ? { primeBlockerMerges: opts.primeBlockerMerges }
            : {}),
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
          ...(opts.beforeAgent !== undefined ? { beforeAgent: opts.beforeAgent } : {}),
          onResult: opts.onResult,
          signal,
        }),
      issueWorkflow: (opts) =>
        runOneIssue({
          picked,
          scope,
          execution,
          issueNumber: opts.issueNumber,
          issueTitle: opts.issueTitle,
          worktreeBase: opts.worktreeBase,
          stacked: opts.stacked,
          promptFile: opts.promptFile ?? defaultPromptFile,
          ...(opts.prBodyTrailer !== undefined ? { prBodyTrailer: opts.prBodyTrailer } : {}),
          ...(opts.issueBody !== undefined ? { issueBody: opts.issueBody } : {}),
          ...(opts.blockerIssueNumber !== undefined
            ? { blockerIssueNumber: opts.blockerIssueNumber }
            : {}),
          ...(opts.blockerPrNumber !== undefined ? { blockerPrNumber: opts.blockerPrNumber } : {}),
          ...(opts.featureIssueNumber !== undefined
            ? { featureIssueNumber: opts.featureIssueNumber }
            : {}),
          signal,
        }),
      cleanMerge: (branch, blockerPrNumbers = [], baseBranch) =>
        cleanMerge(scope, execution, branch, blockerPrNumbers, baseBranch),
      withCheckout: (work, opts) => withKindCheckout({ scope, execution, signal, work, ...opts }),
      regradePr: (prNumber) => scope.risk?.regrade(prNumber),
    };
  }

  function prepareDetachedWorktree(
    scope: UnitScope,
    worktreeDir: string,
    branch = config.defaultBranch,
  ): string {
    releaseWorktree(worktreeDir, scope);
    scope.hub.addWorktreeDetached({ worktreeDir, ref: `origin/${branch}` });
    scope.hub.lockWorktree(worktreeDir, scope.leaseReason);
    return worktreeDir;
  }

  function readonlyDirOf(scope: UnitScope): string {
    return unitDir(join(config.paths.worktreesDir, READONLY_WORKTREES_SEGMENT), scope.ref);
  }

  function scratchDirOf(scope: UnitScope): string {
    return unitDir(config.paths.scratchDir, scope.ref);
  }

  type OpenedKindCheckout = {
    readonly checkout: KindCheckout;
    release(): Promise<void>;
  };

  type KindCheckoutRequest = {
    readonly scope: UnitScope;
    readonly execution: AgentExecution;
    readonly signal: AbortSignal;
    readonly branch?: string;
  };

  function worktreeForKind({
    scope,
    execution,
    signal,
    branch,
  }: KindCheckoutRequest): OpenedKindCheckout {
    const nextDir = (): string => {
      scope.checkoutsMade += 1;
      return kindCheckoutDir(readonlyDirOf(scope), scope.checkoutsMade);
    };
    let dir = nextDir();
    while (heldCheckouts.has(dir)) dir = nextDir();
    heldCheckouts.add(dir);
    const scratch = kindCheckoutDir(scratchDirOf(scope), scope.checkoutsMade);
    const remove = (): void => {
      try {
        ownWorktreeLease(dir, scope);
        scope.folders.delete(scratch);
        rmSync(scratch, { recursive: true, force: true });
        releaseWorktree(dir, scope);
      } finally {
        heldCheckouts.delete(dir);
      }
    };
    try {
      prepareDetachedWorktree(scope, dir, branch);
      prepareScratchDir(scratch);
    } catch (error) {
      try {
        remove();
      } catch (left) {
        warnOfLeftCheckout(dir, left);
      }
      throw error;
    }
    scope.folders.add(dir).add(scratch);
    return {
      release: async () => remove(),
      checkout: {
        dir,
        scratch,
        fetch: async () => scope.hub.fetch(),
        push: async (to, { expected, fastForward = false } = {}) => {
          signal.throwIfAborted();
          const pushed = asBranchRef(to);
          if (expected === undefined) {
            if (!fastForward) scope.hub.fetch();
            return scope.hub.pushHead(dir, pushed, { fastForward });
          }
          const git = tokenlessGitIn(execution, dir);
          const commit = asSha((await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim());
          signal.throwIfAborted();
          scope.hub.pushCommit({ commit, branch: pushed, expected });
        },
      },
    };
  }

  async function cloneForKind(
    unitClones: UnitClones,
    { scope, signal, branch = config.defaultBranch }: KindCheckoutRequest,
  ): Promise<OpenedKindCheckout> {
    const start = `origin/${branch}`;
    const clone = await unitClones.open(
      {
        place: scope.place,
        owner: scope.owner,
        branch: null,
        start,
        base: asBranchRef(config.defaultBranch),
        refs: [start],
      },
      { signal },
    );
    const { dir, execution } = clone;
    let scratch: string;
    try {
      scratch = await clone.closingOnAbort(signal, () =>
        execution.openFolder({ temporary: "phoebe-checkout-" }),
      );
    } catch (error) {
      await clone.finish({ discard: true });
      throw error;
    }
    scope.clones.set(dir, clone);
    for (const folder of [dir, scratch]) scope.checkouts.set(folder, execution);
    return {
      release: async () => {
        for (const folder of [dir, scratch]) scope.checkouts.delete(folder);
        try {
          await execution.files.remove(scratch);
        } finally {
          await clone.finish({ discard: !scope.checkpointFailed });
        }
      },
      checkout: {
        dir,
        scratch,
        fetch: async (branches) => {
          scope.hub.fetch();
          await clone.bring(branches.map((name) => `origin/${name}`));
        },
        push: async (to, { expected, fastForward = false } = {}) => {
          signal.throwIfAborted();
          const commit = await clone.fetchHead();
          signal.throwIfAborted();
          const withLease = expected === undefined && !fastForward;
          if (withLease) scope.hub.fetch();
          cloneHub(withOutputPrefix(git, scope.echo)).publish({
            commit,
            branch: asBranchRef(to),
            withLease,
            ...(expected !== undefined ? { expected } : {}),
          });
        },
      },
    };
  }

  function warnOfLeftCheckout(dir: string, error: unknown): void {
    log.warn(`Could not remove the checkout at ${dir} — ${errorText(error)}`);
  }

  async function withKindCheckout<T>(
    opts: KindCheckoutRequest & { work: (checkout: KindCheckout) => Promise<T> },
  ): Promise<T> {
    const { scope, signal, work } = opts;
    signal.throwIfAborted();
    scope.hub.fetch();
    const { checkout, release } =
      scope.container === null
        ? worktreeForKind(opts)
        : await cloneForKind(scope.container.clones, opts);
    let released: Promise<void> | null = null;
    const releaseOnce = (): Promise<void> => {
      released ??= (async () => {
        scope.kindCheckouts.delete(releaseOnce);
        try {
          await release();
        } catch (error) {
          warnOfLeftCheckout(checkout.dir, error);
        }
      })();
      return released;
    };
    scope.kindCheckouts.add(releaseOnce);
    try {
      signal.throwIfAborted();
      return await work(checkout);
    } finally {
      await releaseOnce();
    }
  }

  async function releaseKindCheckouts(
    scope: UnitScope,
    running: Promise<unknown>,
    stoppedByDeadline: boolean,
  ): Promise<void> {
    if (scope.kindCheckouts.size === 0) return;
    const releaseAll = async (): Promise<void> => {
      await Promise.all([...scope.kindCheckouts].map((release) => release()));
    };
    if (!stoppedByDeadline) return await releaseAll();
    const settled = running.then(
      () => {},
      () => {},
    );
    const released = Promise.race([settled, clock.sleep(AGENT_STOP_MAX_MS)]).then(releaseAll);
    reclaimAfterStopped(scope, released);
  }

  function reclaimAfterStopped(scope: UnitScope, cleanedUp: Promise<void>): void {
    const reclaimed = cleanedUp.then(async () => {
      if (await runnerIsGone(scope)) reclaimDue = usesRepoWorkspace;
    });
    stoppedUnits.add(reclaimed);
    void reclaimed.then(() => stoppedUnits.delete(reclaimed));
  }

  async function warnIfReadonlyTreeTouched(scope: UnitScope, git: CheckoutGit): Promise<void> {
    const unit = `${scope.ref.kind} ${scope.ref.id}`;
    try {
      const changed = await dirtyFileCount(git);
      const commits = await commitCount(git, `origin/${config.defaultBranch}..HEAD`);
      if (changed === 0 && commits === 0) return;
      log.warn(
        `${unit}: the readonly workspace was modified ` +
          `(${changed} changed file(s), ${commits} commit(s)) and is being discarded with the ` +
          `unit. A kind that means to publish should build its own worktree through ctx.agent.`,
      );
    } catch (error) {
      log.warn(
        `${unit}: could not inspect the readonly workspace before removing it — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  type ContainerWorkspace = {
    readonly execution: UnitExecution;
    readonly dir: string | null;
    readonly scratch: string;
  };

  async function openInContainer(
    scope: UnitScope,
    { connection, clones }: TenantContainer,
  ): Promise<ContainerWorkspace> {
    const { place } = scope;
    const openReadonly = async (): Promise<{ execution: UnitExecution; dir: string }> => {
      scope.hub.fetch();
      const base = asBranchRef(config.defaultBranch);
      const clone = await clones.open({
        place,
        owner: scope.owner,
        branch: null,
        start: `origin/${base}`,
        base,
        ...cloneToRemake(scope, null),
      });
      try {
        await restorePausedWork(scope, clone, null);
      } catch (error) {
        await clone.finish({ discard: true });
        throw error;
      }
      scope.clones.set(clone.dir, clone);
      const close = async (): Promise<void> =>
        void (await clone.finish({ discard: !scope.checkpointFailed }));
      return { dir: clone.dir, execution: { ...clone.execution, close } };
    };
    const { execution, dir } =
      place.workspace === "readonly"
        ? await openReadonly()
        : { execution: await connection.openUnit(place), dir: null };
    let scratch: string;
    let sessions: string;
    try {
      scratch = await execution.openFolder({ temporary: "phoebe-scratch-" });
      sessions = await execution.openFolder({ temporary: "phoebe-session-" });
    } catch (error) {
      await execution.close();
      throw error;
    }
    scope.sessionDir = sessions;
    return {
      dir: place.workspace === "scratch" ? scratch : dir,
      scratch,
      execution: {
        ...execution,
        close: async () => {
          for (const folder of [scratch, sessions]) {
            try {
              await execution.files.remove(folder);
            } catch (error) {
              log.warn(`Could not remove ${folder} — ${errorText(error)}`);
            }
          }
          await execution.close();
        },
      },
    };
  }

  function lazyWorkspace(
    picked: PickedWorkUnit,
    scope: UnitScope,
    execution: AgentExecution,
    inPlace: ContainerWorkspace | null,
  ): {
    handle: WorkspaceHandle;
    engine: NonNullable<WorkKindRunCtx["engineWorkspace"]>;
    dir: () => string;
    restorePaused: () => Promise<void>;
    inspect: () => Promise<void>;
    remove: () => void;
  } {
    const mode = picked.definition.workspace;
    const branch = asBranchRef(`${config.branchPrefix}workspace`);
    const baseRef = `origin/${config.defaultBranch}`;
    const readonlyDir = readonlyDirOf(scope);
    const scratchDir = scratchDirOf(scope);
    const once = (make: () => string): { read: () => string; made: () => string | null } => {
      let made: string | null = null;
      return { read: () => (made ??= make()), made: () => made };
    };
    let fetched = false;
    const fetchOnce = (): void => {
      if (!fetched) scope.hub.fetch();
      fetched = true;
    };
    const forUnit = (made: string): string => {
      scope.folders.add(made);
      return made;
    };
    const scratch = once(() => forUnit(prepareScratchDir(scratchDir)));
    const readScratch = (): string => inPlace?.scratch ?? scratch.read();
    const engineScratch = once(() => prepareScratchDir(engineOwned(scratchDir)));
    const engineDir = once(() => {
      fetchOnce();
      return prepareDetachedWorktree(scope, engineOwned(readonlyDir));
    });

    let dir: string | null = null;
    const materialize = (): string => {
      if (inPlace !== null) {
        if (inPlace.dir === null) throw notInContainer("ctx.workspace of a `worktree` kind");
        return inPlace.dir;
      }
      if (mode === "scratch") return scratch.read();
      if (dir === null) {
        fetchOnce();
        dir =
          mode === "readonly"
            ? forUnit(prepareDetachedWorktree(scope, readonlyDir))
            : addUnitWorktree({ branch, baseRef, scope });
      }
      return dir;
    };
    return {
      handle: {
        mode,
        get dir(): string {
          return materialize();
        },
        get scratch(): string {
          return readScratch();
        },
      },
      engine: {
        mode: "readonly",
        get dir(): string {
          return engineDir.read();
        },
        get scratch(): string {
          return engineScratch.read();
        },
      },
      dir: materialize,
      restorePaused: async () => {
        if (inPlace !== null || mode !== "worktree") return;
        if (checkpointToRestore(scope, branch) === null) return;
        fetchOnce();
        dir = (await openCheckout({ branch, start: baseRef, refs: [], scope, execution })).dir;
      },
      inspect: async () => {
        const made = inPlace?.dir ?? dir;
        if (mode !== "readonly" || made === null) return;
        await warnIfReadonlyTreeTouched(scope, gitIn(execution, made));
      },
      remove: () => {
        for (const made of [scratch.made(), engineScratch.made()]) {
          if (made !== null) rmSync(made, { recursive: true, force: true });
        }
        for (const made of [dir, engineDir.made()]) {
          if (made !== null) releaseWorktree(made, scope);
        }
      },
    };
  }

  function unitLog(picked: PickedWorkUnit): (message: string) => void {
    return (message) => console.log(`${log.tag}[${picked.kind} ${picked.unit.ref}] ${message}`);
  }

  async function closeOnceWorkSettles(
    scope: UnitScope,
    execution: UnitExecution,
    running: Promise<unknown>,
    stoppedByDeadline: boolean,
  ): Promise<void> {
    const closed = running.then(
      () => execution.close(),
      () => execution.close(),
    );
    if (!stoppedByDeadline) return await closed;
    const settled = closed.catch((error: unknown) => {
      log.warn(`Could not close a stopped unit's execution — ${errorText(error)}`);
    });
    reclaimAfterStopped(scope, settled);
  }

  async function runPickedUnit(
    picked: PickedWorkUnit,
    ctx: WorkKindCtx,
    scope: UnitScope,
  ): Promise<void | WorkKindRunResult> {
    const inPlace = !ownContainer
      ? null
      : await handingBackOnFailure(scope, scope.resume !== null, () => {
          if (scope.container === null) throw new Error("There is no connection to the runner.");
          return openInContainer(scope, scope.container);
        });
    const execution = inPlace?.execution ?? (await backend.openUnit(scope.place));
    const workspace = lazyWorkspace(picked, scope, execution, inPlace);
    let running: Promise<unknown> = Promise.resolve();
    let stoppedByDeadline = false;
    try {
      return await runWithDeadline({
        ms: runTimeoutMsFor(picked.kind),
        ...(options.deadlineTimers !== undefined ? { timers: options.deadlineTimers } : {}),
        overtimeMs: () => {
          if (scope.preReviewBudget !== null) {
            log.say(
              `${describeUnit(picked)} ran out of its budget during its pre-review — opening its ` +
                `pull request from the commits it has.`,
            );
            scope.preReviewBudget.abort();
            return PRE_REVIEW_OVERTIME_MS;
          }
          if (scope.checkingTitle) {
            log.say(
              `${describeUnit(picked)} ran out of its budget while its pull request's title was ` +
                `being checked — waiting up to ${TITLE_CHECK_OVERTIME_MS / 1000}s for that.`,
            );
            return TITLE_CHECK_OVERTIME_MS;
          }
          if (scope.toolOutcome.paused === null) {
            const readingMs = scope.agentRuns
              .map((run) => ("meter" in run ? usageReadingMs(run, clock.now()) : 0))
              .reduce((sum, ms) => sum + ms, 0);
            scope.budgetSpent = readingMs > 0;
            return readingMs;
          }
          log.say(
            `${describeUnit(picked)} ran out of its budget while stopping to ask a person — ` +
              `waiting up to ${pauseOvertimeMs / 1000}s for its pause to be saved.`,
          );
          return pauseOvertimeMs;
        },
        work: (signal) => {
          const runCtx: WorkKindRunCtx = {
            ...ctx,
            github: unitGitHub(scope, ctx.github),
            log: unitLog(picked),
            workspace: workspace.handle,
            engineWorkspace: workspace.engine,
            signal,
            execution: kindExecution({
              execution: acrossCheckouts(execution, scope.checkouts),
              folders: () => scope.folders,
              workspaceDir: workspace.dir,
              env: unitCommandEnv,
              signal,
            }),
            agent: createAgentHelpers(picked, scope, execution, workspace.dir, signal),
          };
          const run = workspace
            .restorePaused()
            .then(() => picked.definition.run(picked.unit, runCtx));
          running = run;
          return run;
        },
      });
    } catch (error) {
      stoppedByDeadline = error instanceof RunTimeoutError;
      throw error;
    } finally {
      await workspace.inspect();
      try {
        await closeOnceWorkSettles(scope, execution, running, stoppedByDeadline);
      } finally {
        await releaseKindCheckouts(scope, running, stoppedByDeadline);
        workspace.remove();
      }
    }
  }

  async function notingMemoryKills<T>(scope: UnitScope, run: () => Promise<T>): Promise<T> {
    const before = await memoryKillsOf(scope.container?.connection);
    try {
      return await run();
    } finally {
      const after = before === null ? null : await memoryKillsOf(scope.container?.connection);
      scope.memoryKills = killsBetween(before, after);
      if (after !== null && scope.memoryKills > 0) {
        scope.echo(
          `Memory ran out in the tenant's container while this unit was running, and ` +
            `${scope.memoryKills} process(es) were killed. ${memoryLimitSentence(after.limitBytes)}`,
        );
      }
    }
  }

  type InFlightUnit = {
    ref: UnitRef;
    target: WorkUnitGitHubTarget | undefined;
    settled: Promise<void>;
  };

  type UnitOutcome = "worked" | "released" | "skipped";

  const inFlight = new Map<string, InFlightUnit>();
  const inFlightRefs = new Map<string, Set<string>>();
  let fatalError: unknown;

  function inFlightKey(ref: UnitRef): string {
    return `${ref.kind} ${ref.id}`;
  }

  function refsInFlight(kind: string): Set<string> {
    const existing = inFlightRefs.get(kind);
    if (existing) return existing;
    const fresh = new Set<string>();
    inFlightRefs.set(kind, fresh);
    return fresh;
  }

  function targetInFlight(target: UnitTarget): boolean {
    for (const unit of inFlight.values()) {
      if (unit.target?.objectType === target.objectType && unit.target.id === target.id) {
        return true;
      }
    }
    return false;
  }

  const settleWakers = new Set<() => void>();
  let pendingWake = false;

  function announceSettled(): void {
    if (settleWakers.size === 0) {
      pendingWake = true;
      return;
    }
    for (const wake of settleWakers) wake();
  }

  manualRuns?.onArrival(announceSettled);
  spendHold?.onRelease(announceSettled);
  wakes?.onWake(announceSettled);

  async function waitForNextPass(): Promise<void> {
    reportClient?.pass(pollIntervalMs);
    if (pendingWake) {
      pendingWake = false;
      return;
    }
    let forget = (): void => {};
    const settled = new Promise<void>((resolve) => {
      const wake = (): void => resolve();
      settleWakers.add(wake);
      forget = () => settleWakers.delete(wake);
    });
    try {
      await Promise.race([drain.wait(pollIntervalMs), settled]);
    } finally {
      forget();
    }
  }

  async function waitOutRateLimit(error: GitHubRateLimitError): Promise<void> {
    const waitMs = rateLimitWaitMs({
      resetAt: error.resetAt,
      now: clock.now(),
      ceilingMs: pollIntervalMs,
    });
    log.warn(
      `${error.message}. Starting no new work; trying again in ${Math.ceil(waitMs / 1000)}s.`,
    );
    reportClient?.pass(pollIntervalMs);
    await drain.wait(waitMs);
  }

  async function settleInFlight(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.all([...inFlight.values()].map((unit) => unit.settled));
    }
  }

  function recordSettledUnit(opts: {
    picked: PickedWorkUnit;
    scope: UnitScope;
    startedAt: Date;
    outcome: UnitRecordOutcome;
    detail: string | null;
    quarantined?: boolean;
  }): void {
    if (opts.outcome !== "lost") lostUnits.forget(opts.scope.ref);
    const { recordUnit } = options;
    if (recordUnit === undefined) return;
    const { picked, scope } = opts;
    const risk = scope.risk?.result() ?? null;
    try {
      const settledAt = clock.now();
      const { provider, model, effort, stepUp } = scope.settings();
      const target = picked.unit.github;
      recordUnit({
        unit: scope.ref,
        outcome: opts.outcome,
        quarantined: opts.quarantined ?? false,
        detail: opts.detail,
        startedAt: opts.startedAt.toISOString(),
        settledAt: settledAt.toISOString(),
        durationMs: Math.max(0, settledAt.getTime() - opts.startedAt.getTime()),
        runBudgetMs: runTimeoutMsFor(picked.kind),
        provider,
        model,
        effort: effort ?? null,
        ...(stepUp !== undefined ? { stepUp } : {}),
        branch: scope.head?.branch ?? null,
        headSha: scope.head?.sha ?? null,
        prNumber: target?.objectType === "pr" ? target.id : null,
        agentRuns: scope.agentRuns.map((run) =>
          "meter" in run ? agentRunRecord(run, settledAt) : run,
        ),
        ...(scope.memoryKills > 0 ? { memoryKills: scope.memoryKills } : {}),
        ...(scope.preReview !== null ? { preReview: preReviewResult(scope.preReview) } : {}),
        ...(risk !== null ? { risk } : {}),
      });
    } catch (error) {
      log.warn(
        `Could not record ${scope.ref.kind} ${scope.ref.id} in its unit history — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function dropPausedUnit(unit: UnitRef, checkpoint: PausedCheckpoint | null): boolean {
    if (checkpoint !== null) deleteCheckpointRef(git, hubRepoDir, checkpoint.ref);
    pausedUnits.delete(inFlightKey(unit));
    try {
      deletePausedState(config.paths.stateDir, pipeline, unit);
      return true;
    } catch (error) {
      log.warn(
        `Could not delete the paused state of ${unit.kind} ${unit.id} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  function handBackPausedUnit(state: PausedUnitState): void {
    try {
      unconsumePausedState(config.paths.stateDir, state);
    } catch (error) {
      log.fail(
        `Could not hand ${state.unit.kind} ${state.unit.id}'s answered question back for ` +
          `another resume — ${error instanceof Error ? error.message : String(error)}; ` +
          `it is dropped rather than resumed twice.`,
      );
    }
  }

  function parkBlockedPr(picked: PickedWorkUnit, scope: UnitScope): void {
    const target = picked.unit.github;
    const { blocked } = scope.toolOutcome;
    if (blocked === null || target?.objectType !== "pr") return;
    try {
      addUnitLabelCreatingIfMissing(github, target, PHOEBE_BLOCKED, (line) => log.say(line));
      log.say(`Labelled PR #${target.id} ${PHOEBE_BLOCKED_LABEL} — its run needs a person.`);
      sendBlockedNotice(scope.ref, target, blocked);
    } catch (error) {
      log.fail(
        `Could not label PR #${target.id} ${PHOEBE_BLOCKED_LABEL} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function releasePausedClaim(picked: PickedWorkUnit): void {
    const issueNumber = claimedIssueNumber(picked);
    if (issueNumber === null) return;
    try {
      github.removeIssueLabel(issueNumber, config.processingLabel);
    } catch (error) {
      log.fail(
        `Could not remove ${config.processingLabel} from paused issue #${issueNumber} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function sessionIsKept({ sessionId, container: pausedIn }: PendingPause, unit: UnitRef): boolean {
    if (sessionId === null) return false;
    if (pausedIn === null) return true;
    if (pausedIn.session === null) return false;
    try {
      writePausedSession(config.paths.stateDir, pipeline, unit, pausedIn.session);
      return true;
    } catch (error) {
      log.warn(
        `Could not save the session of ${unit.kind} ${unit.id} (${errorText(error)}). Once its ` +
          `question is answered, a fresh run takes over its work.`,
      );
      return false;
    }
  }

  function persistPause(picked: PickedWorkUnit, scope: UnitScope): PausedUnitState | null {
    const pause = scope.pause!;
    const target = picked.unit.github ?? null;
    const branch = pause.checkpoint?.branch ?? null;
    const linkedTargets =
      target?.objectType === "issue" && branch !== null ? openPrsOnBranch(branch) : [];
    const state: PausedUnitState = {
      v: 1,
      pipeline,
      unit: scope.ref,
      payload: picked.unit,
      target,
      ...(linkedTargets.length > 0 ? { linkedTargets } : {}),
      baseBranch: pause.baseBranch,
      baseSha: pause.baseSha,
      checkpoint: pause.checkpoint,
      question: { id: newQuestionId(), ...pause.question },
      ...(pause.kindPause !== null ? { kindPause: pause.kindPause } : {}),
      askedAt: clock.now().toISOString(),
      questionCount: (scope.resume?.questionCount ?? 0) + 1,
      provider: pause.provider,
      model: pause.model,
      effort: pause.effort,
      ...(pause.stepUp !== undefined ? { stepUp: pause.stepUp } : {}),
      sessionId: sessionIsKept(pause, scope.ref) ? pause.sessionId : null,
      ...(pause.container !== null ? { container: { clone: pause.container.clone } } : {}),
      priorUsageTotals: pause.priorUsageTotals,
      channel: scope.resume?.channel ?? {},
      answer: null,
      maxQuestionsPerUnit: config.maxQuestionsPerUnit,
    };
    state.expiresAt = new Date(Date.parse(state.askedAt) + maxPauseAgeMs).toISOString();
    try {
      writePausedState(config.paths.stateDir, state);
      return state;
    } catch (error) {
      log.fail(
        `Could not save ${describeUnit(picked)} as paused — ` +
          `${error instanceof Error ? error.message : String(error)}; ` +
          (pause.checkpoint === null
            ? "it had no checkpoint."
            : `its work stays on ${pause.checkpoint.ref}.`),
      );
      return null;
    }
  }

  async function workUnit(
    picked: PickedWorkUnit,
    ctx: WorkKindCtx,
    startedAt: Date,
    settings: () => ProviderSelection,
    resume: PausedUnitState | null,
  ): Promise<UnitOutcome> {
    const ref = unitRefOf(picked);
    const scope = unitScope(ref, {
      settings,
      pausable: unitPausable(picked),
      resume,
      workspace: picked.definition.workspace,
    });
    const record = (
      outcome: UnitRecordOutcome,
      detail: string | null,
      quarantined?: boolean,
    ): void => {
      recordSettledUnit({
        picked,
        scope,
        startedAt,
        outcome,
        detail,
        ...(quarantined !== undefined ? { quarantined } : {}),
      });
      if (outcome !== "paused") countTowardFailureHold(picked, outcome);
    };
    let unrecordedCheckpoint = false;
    const settlePause = (): boolean => {
      if (scope.pause === null) return false;
      const state = persistPause(picked, scope);
      if (state === null) {
        unrecordedCheckpoint = scope.pause.checkpoint !== null;
        scope.pause = null;
        return false;
      }
      markPaused(state);
      releasePausedClaim(picked);
      announcePause(state);
      const detail = `asked: ${state.question.question.replace(/\s+/g, " ")}`;
      emitUnitEvent({ unit: ref, event: "paused", detail });
      record("paused", detail, false);
      log.say(
        `Paused ${describeUnit(picked)} on question ${state.question.id} ` +
          `(${state.questionCount} of ${config.maxQuestionsPerUnit}) — its slot is free until ` +
          `a person answers` +
          (state.checkpoint !== null ? `; its work is on ${state.checkpoint.ref}.` : "."),
      );
      return true;
    };
    let outcome: UnitOutcome = "worked";
    let startsOver = false;
    try {
      const result = await notingMemoryKills(scope, () => runPickedUnit(picked, ctx, scope));
      if (settlePause()) return outcome;
      emitUnitEvent({ unit: ref, event: "completed" });
      parkBlockedPr(picked, scope);
      const claim = settleUnitClaim(picked, scope);
      if (claim === null) {
        record("completed", completedDetail(result));
      } else {
        record("unproductive", completedDetail(result) ?? "ended with no PR", claim.quarantined);
      }
    } catch (error) {
      if (settlePause()) return outcome;
      if (error instanceof WorktreeLeasedError) {
        startsOver = true;
        emitUnitEvent({ unit: ref, event: "skipped", detail: error.message });
        log.say(`Skipped ${describeUnit(picked)} — ${error.message}.`);
        return "skipped";
      }
      const memory = error instanceof AgentOutOfMemoryError ? error : null;
      if (memory !== null || (scope.toolOutcome.blocked === null && (await runnerIsGone(scope)))) {
        const detail =
          memory === null ? `The runner went away: ${errorText(error)}` : memory.message;
        emitUnitEvent({ unit: ref, event: "lost", detail });
        const quarantined = loseUnit(picked, scope, memory);
        startsOver = !quarantined;
        scope.restoreFailed = false;
        record("lost", detail, quarantined);
        if (runOnce) throw error;
        return outcome;
      }
      parkBlockedPr(picked, scope);
      if (error instanceof RunTimeoutError) {
        const detail = `${Math.round(error.elapsedMs / 1000)}s budget exceeded`;
        emitUnitEvent({ unit: ref, event: "timed-out", detail });
        if (scope.agentRuns.length === 0 && claimedIssueNumber(picked) !== null) {
          if (releaseUntriedClaim(picked)) outcome = "released";
          record("failed", detail, false);
        } else {
          const quarantined = recordQuarantineStrike(picked, scope, emitUnitEvent, "timeout");
          const claim = settleUnitClaim(picked, scope);
          record("timed-out", detail, quarantined || (claim?.quarantined ?? false));
        }
      } else {
        const detail = error instanceof Error ? error.message : String(error);
        emitUnitEvent({ unit: ref, event: "failed", detail });
        if (scope.agentRuns.length === 0) {
          if (releaseUntriedClaim(picked)) outcome = "released";
          record("failed", detail, false);
        } else {
          const claim = settleUnitClaim(picked, scope);
          const quarantined =
            claim?.quarantined ?? recordQuarantineStrike(picked, scope, emitUnitEvent, "failed");
          record("failed", detail, quarantined);
        }
      }
      if (runOnce) throw error;
      log.fail(
        `Failed executing ${describeUnit(picked)} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (resume !== null && scope.pause === null) {
        if (startsOver || scope.restoreFailed) handBackPausedUnit(resume);
        else dropPausedUnit(ref, unrecordedCheckpoint ? null : resume.checkpoint);
      }
      slotClient?.release();
    }
    return outcome;
  }

  function kindHearsAnswer(picked: PickedWorkUnit, resume: PausedUnitState): boolean {
    return resume.kindPause !== undefined && picked.definition.onAnswer !== undefined;
  }

  async function askKindAboutAnswer(
    picked: PickedWorkUnit,
    ctx: WorkKindCtx,
    state: PausedUnitState,
  ): Promise<WorkKindAnswerResult> {
    const { payload, answer, kindPause, question } = structuredClone(state);
    const { tool, data } = kindPause!;
    const result: unknown = await runWithDeadline({
      ms: runTimeoutMsFor(picked.kind),
      ...(options.deadlineTimers !== undefined ? { timers: options.deadlineTimers } : {}),
      work: async (signal) =>
        picked.definition.onAnswer!(
          payload,
          { tool, data, answer: answer!, choice: chosenChoice(question, answer!) },
          { ...ctx, log: unitLog(picked), signal },
        ),
    });
    const outcome = (result as Partial<WorkKindAnswerResult> | null | undefined)?.outcome;
    if (outcome !== "settled" && outcome !== "resume") {
      throw new Error(
        `${picked.kind}: \`onAnswer\` must return { outcome: "settled" } or { outcome: "resume" }`,
      );
    }
    return result as WorkKindAnswerResult;
  }

  async function workAnsweredUnit(
    picked: PickedWorkUnit,
    ctx: WorkKindCtx,
    startedAt: Date,
    settings: () => ProviderSelection,
    state: PausedUnitState,
  ): Promise<UnitOutcome> {
    const ref = unitRefOf(picked);
    const settle = (outcome: "completed" | "failed", detail: string | null): void => {
      emitUnitEvent(
        outcome === "failed"
          ? { unit: ref, event: "failed", ...(detail !== null ? { detail } : {}) }
          : { unit: ref, event: "completed" },
      );
      recordSettledUnit({
        picked,
        scope: unitScope(ref, {
          settings,
          pausable: false,
          resume: null,
          workspace: picked.definition.workspace,
        }),
        startedAt,
        outcome,
        detail,
      });
      countTowardFailureHold(picked, outcome);
      slotClient?.release();
    };
    let result: WorkKindAnswerResult;
    let consumed: PausedUnitState;
    try {
      result = await askKindAboutAnswer(picked, ctx, state);
      consumed = consumePausedState(
        config.paths.stateDir,
        withoutAnswerFailures(state),
        clock.now(),
      );
    } catch (error) {
      const detail = errorText(error);
      countAnswerFailure(picked, state, detail);
      settle("failed", detail);
      return "released";
    }
    if (result.outcome === "resume") return workUnit(picked, ctx, startedAt, settings, consumed);
    dropPausedUnit(ref, state.checkpoint);
    if (state.target !== null) unlabelPaused(state.target);
    settle("completed", completedDetail(result));
    log.say(
      `Settled ${describeUnit(picked)} on the answer to question ${state.question.id} without ` +
        `resuming its agent.`,
    );
    return "worked";
  }

  function countAnswerFailure(picked: PickedWorkUnit, state: PausedUnitState, error: string): void {
    const failed = withAnswerFailure(state, error);
    const { count } = failed.kindPause!.failures!;
    log.fail(
      `${describeUnit(picked)} failed on the answer to question ${state.question.id} ` +
        `(${count} of ${maxUnproductiveRuns()} in a row) — ${error}`,
    );
    try {
      writePausedState(config.paths.stateDir, failed);
    } catch (writeError) {
      log.warn(
        `Could not count that failure on ${describeUnit(picked)}'s paused state — ` +
          `${errorText(writeError)}`,
      );
    }
    if (answerGivenUp(failed)) parkFailedAnswer(failed);
  }

  function answerGivenUp(state: PausedUnitState): boolean {
    return (state.kindPause?.failures?.count ?? 0) >= maxUnproductiveRuns();
  }

  function parkFailedAnswer(state: PausedUnitState): void {
    const label = `${state.unit.kind} ${state.unit.id}`;
    const { count, error } = state.kindPause!.failures!;
    const target = state.target;
    if (target !== null) {
      const comment = answerFailedComment({
        question: state.question,
        answer: state.answer!,
        failures: count,
        error: redactSecretText(error),
        marker: BLOCKED_MARKER,
      });
      let labelled = false;
      try {
        addUnitLabelCreatingIfMissing(github, target, PHOEBE_BLOCKED, (line) => log.say(line));
        labelled = true;
        const commentUrl = github.postUnitComment(target, comment);
        sendNoticeOnce(state, commentUrl, { event: "blocked", reason: noticeReason(comment) });
      } catch (parkError) {
        if (labelled) {
          sendNoticeOnce(state, null, { event: "blocked", reason: noticeReason(comment) });
          noteNoticed(state, "blocked");
        }
        log.fail(
          `Could not park ${label} after its answer kept failing — ` +
            `${errorText(parkError)}; trying again next pass.`,
        );
        return;
      }
    }
    dropPausedUnit(state.unit, state.checkpoint);
    if (target !== null) unlabelPaused(target);
    log.say(
      `Dropped the paused work on ${label}` +
        (target !== null
          ? ` and labelled ${describeUnitTarget(target)} ${PHOEBE_BLOCKED_LABEL}.`
          : "."),
    );
  }

  const failureStreak = createFailureStreak();

  function countTowardFailureHold(picked: PickedWorkUnit, outcome: UnitRecordOutcome): void {
    const target = picked.unit.github;
    const hold = failureStreak.settle(
      {
        name: describeUnit(picked),
        target:
          target !== undefined ? describeUnitTarget(target) : `${picked.kind} ${picked.unit.ref}`,
        outcome,
      },
      clock.now(),
    );
    if (hold !== null) log.warn(describeFailureHold(hold));
  }

  function describeFailureHold(hold: FailureHold): string {
    return (
      `${hold.units.join(", ")} failed in a row on different targets. ` +
      `Admitting no unit for ${Math.round(hold.lengthMs / 60_000)} min, ` +
      `until ${hold.until.toISOString()}.`
    );
  }

  function failureHeld(): boolean {
    return failureStreak.current(clock.now()) !== null;
  }

  type Admission = "started" | "refused" | "drain" | "stop";

  async function admit(
    picked: PickedWorkUnit,
    ctx: WorkKindCtx,
    resume: PausedUnitState | null = null,
  ): Promise<Admission> {
    const ref = unitRefOf(picked);
    const target = picked.unit.github;
    if (target) {
      if (targetInFlight(target)) {
        log.say(
          `Not admitting ${describeUnit(picked)} — ` +
            `${describeUnitTarget(target)} is already in flight.`,
        );
        return "refused";
      }
      if (resume === null && targetPaused(target)) {
        log.say(
          `Not admitting ${describeUnit(picked)} — ` +
            `${describeUnitTarget(target)} has a paused unit waiting on an answer.`,
        );
        return "refused";
      }
    } else {
      log.say(`${describeUnit(picked)} declares no GitHub target — admitted with no exclusion.`);
    }

    if (slotClient) {
      emitUnitEvent({ unit: ref, event: "waiting-for-slot" });
      try {
        await slotClient.acquire();
      } catch (error) {
        if (error instanceof BrokerDisconnectedError) {
          log.fail(`${error.message} — stopping this engine.`);
          return "stop";
        }
        throw error;
      }
    }

    if (drain.requested) {
      slotClient?.release();
      log.say("Drain requested before starting the next unit — exiting 0.");
      return "drain";
    }

    if (spendHold?.current() != null || failureHeld() || (ownContainer && container === null)) {
      slotClient?.release();
      return "refused";
    }

    let resumed = resume;
    const kindHears = resume !== null && kindHearsAnswer(picked, resume);
    if (resume !== null && !kindHears) {
      try {
        resumed = consumePausedState(config.paths.stateDir, resume, clock.now());
      } catch (error) {
        slotClient?.release();
        log.fail(
          `Not resuming ${describeUnit(picked)} — could not mark question ` +
            `${resume.question.id} as taken: ` +
            `${error instanceof Error ? error.message : String(error)}; trying again next pass.`,
        );
        return "refused";
      }
    }

    const settings = unitSettings(picked, resumed);
    emitUnitEvent({
      unit: ref,
      event: "started",
      runBudgetMs: runTimeoutMsFor(picked.kind),
      ...runsOn(settings),
    });
    const startedAt = clock.now();
    refsInFlight(ref.kind).add(ref.id);
    const key = inFlightKey(ref);
    let outcome: UnitOutcome = "worked";
    const working = kindHears
      ? workAnsweredUnit(picked, ctx, startedAt, settings, resume)
      : workUnit(picked, ctx, startedAt, settings, resumed);
    const settled = working
      .then((result) => {
        outcome = result;
      })
      .catch((error: unknown) => {
        fatalError ??= error;
      })
      .finally(() => {
        inFlight.delete(key);
        refsInFlight(ref.kind).delete(ref.id);
        if (outcome === "worked") announceSettled();
      });
    inFlight.set(key, { ref, target, settled });
    return "started";
  }

  function selectionExcludes(kind: string): ReadonlySet<string> {
    const paused = pausedRefsOf(kind);
    const running = refsInFlight(kind);
    return paused.length === 0 ? running : new Set([...running, ...paused]);
  }

  function expirePausedUnit(state: PausedUnitState): void {
    const label = `${state.unit.kind} ${state.unit.id}`;
    const target = state.target;
    if (target !== null) {
      try {
        const comment = pauseExpiredComment({
          question: state.question,
          maxPauseAge: config.maxPauseAge,
          marker: BLOCKED_MARKER,
        });
        const earlierUrl = state.channel["expiryCommentUrl"];
        let commentUrl = typeof earlierUrl === "string" ? earlierUrl : undefined;
        if (state.channel["expiryCommentedFor"] !== state.question.id) {
          commentUrl = github.postUnitComment(target, comment);
          writePausedState(config.paths.stateDir, {
            ...state,
            channel: {
              ...state.channel,
              expiryCommentedFor: state.question.id,
              expiryCommentUrl: commentUrl,
            },
          });
        }
        addUnitLabelCreatingIfMissing(github, target, PHOEBE_BLOCKED, (line) => log.say(line));
        sendNoticeOnce(state, commentUrl, { event: "blocked", reason: noticeReason(comment) });
      } catch (error) {
        log.fail(
          `Could not park ${label} after its question went unanswered — ` +
            `${error instanceof Error ? error.message : String(error)}; trying again next pass.`,
        );
        return;
      }
    }
    dropPausedUnit(state.unit, state.checkpoint);
    if (target !== null) unlabelPaused(target);
    log.say(
      `${label} waited past maxPauseAge (${config.maxPauseAge}) for an answer to question ` +
        `${state.question.id} — dropped its paused work` +
        (target !== null
          ? ` and labelled ${describeUnitTarget(target)} ${PHOEBE_BLOCKED_LABEL}.`
          : "."),
    );
  }

  function unlabelPaused(target: UnitTarget): void {
    try {
      github.removeUnitLabel(target, PHOEBE_PAUSED_LABEL);
    } catch (error) {
      log.warn(
        `Could not remove ${PHOEBE_PAUSED_LABEL} from ${describeUnitTarget(target)} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function announcePause(state: PausedUnitState): PausedUnitState {
    const target = state.target;
    if (githubChannelOf(state.channel, state.question.id) !== null) return state;
    const message: NoticeMessage = { event: "paused", question: noticeQuestion(state.question) };
    if (target === null) {
      sendNoticeOnce(state, null, message);
      return state;
    }
    const where = describeUnitTarget(target);
    const posted: PausedGitHubChannel = {
      questionId: state.question.id,
      postedAt: clock.now().toISOString(),
    };
    let commentUrl: string | undefined;
    try {
      addUnitLabelCreatingIfMissing(github, target, PHOEBE_PAUSED, (line) => log.say(line));
      commentUrl = github.postUnitComment(
        target,
        pausedQuestionComment({
          question: state.question,
          questionCount: state.questionCount,
          maxQuestions: config.maxQuestionsPerUnit,
          maxPauseAge: config.maxPauseAge,
          expiresAt: new Date(Date.parse(state.askedAt) + maxPauseAgeMs).toISOString(),
        }),
      );
    } catch (error) {
      log.fail(
        `Could not ask question ${state.question.id} on ${where} — ` +
          `${error instanceof Error ? error.message : String(error)}; trying again next pass.`,
      );
      sendNoticeOnce(state, null, message);
      return noteNoticed(state, "paused");
    }
    sendNoticeOnce(state, commentUrl, message);
    const title = readUnitTitle(target);
    const announced: PausedUnitState = {
      ...state,
      channel: { ...state.channel, github: posted },
      ...(title !== null ? { targetTitle: title } : {}),
    };
    try {
      writePausedState(config.paths.stateDir, announced);
    } catch (error) {
      log.warn(
        `Could not note on ${state.unit.kind} ${state.unit.id}'s paused state that its question ` +
          `is on ${where} — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    log.say(
      `Asked question ${state.question.id} on ${where} and labelled it ${PHOEBE_PAUSED_LABEL}.`,
    );
    return announced;
  }

  const noticedQuestions = new Set<string>();

  function notedNotice(state: PausedUnitState, event: NoticeEvent): boolean {
    return state.channel[`${event}NoticeFor`] === state.question.id;
  }

  function sendNoticeOnce(
    state: PausedUnitState,
    commentUrl: string | null | undefined,
    message: NoticeMessage,
  ): void {
    const key = `${message.event} ${state.question.id}`;
    if (noticedQuestions.has(key) || notedNotice(state, message.event)) return;
    noticedQuestions.add(key);
    sendNotice(state.unit, state.target, commentUrl, message);
  }

  function noteNoticed(state: PausedUnitState, event: NoticeEvent): PausedUnitState {
    if (notices === null || notedNotice(state, event)) return state;
    const noted: PausedUnitState = {
      ...state,
      channel: { ...state.channel, [`${event}NoticeFor`]: state.question.id },
    };
    try {
      writePausedState(config.paths.stateDir, noted);
    } catch (error) {
      log.warn(
        `Could not note on ${state.unit.kind} ${state.unit.id}'s paused state that its ${event} ` +
          `notice was sent, so it may be sent again — ${errorText(error)}`,
      );
    }
    return noted;
  }

  function readUnitTitle(target: UnitTarget): string | null {
    try {
      return github.unitTitle(target);
    } catch {
      return null;
    }
  }

  function cancelPausedUnit(state: PausedUnitState, because: string): void {
    dropPausedUnit(state.unit, state.checkpoint);
    log.say(
      `Dropped paused ${state.unit.kind} ${state.unit.id} without resuming — ${because} ` +
        `before question ${state.question.id} was answered.`,
    );
  }

  const refusedReplies = new Set<number>();

  function pollGitHubAnswer(
    state: PausedUnitState,
    phoebeLogin: () => string | null,
  ): PausedUnitState | null {
    const target = state.target;
    if (target === null || state.answer !== null) return state;
    const announced = githubChannelOf(state.channel, state.question.id);
    if (announced === null) {
      return pauseExpired(state, clock.now(), maxPauseAgeMs) ? state : announcePause(state);
    }
    const login = phoebeLogin();
    if (login === null) return state;
    const where = describeUnitTarget(target);
    let thread: PauseThread;
    try {
      thread = github.pauseThread(target, state.askedAt);
    } catch (error) {
      log.warn(
        `Could not read ${where} for an answer to question ${state.question.id} — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return state;
    }
    if (thread.state !== "open") {
      unlabelPaused(target);
      cancelPausedUnit(state, `${where} was closed`);
      return null;
    }
    const scan = scanPauseReplies({
      comments: thread.comments,
      questionId: state.question.id,
      postedAt: announced.postedAt,
      policy: { phoebeLogin: login, extraAuthors: config.pauseAnswerAuthors },
    });
    for (const { comment, reason } of scan.refused) {
      if (refusedReplies.has(comment.id)) continue;
      refusedReplies.add(comment.id);
      log.say(
        `Ignored comment ${comment.id} on ${where} as an answer to question ` +
          `${state.question.id} — ${reason}.`,
      );
    }
    if (scan.answer !== null) {
      const answer = answerFromReply(state.question, scan.answer);
      if (!recordPausedAnswer(config.paths.stateDir, pipeline, state.unit, answer)) {
        return readPausedState(config.paths.stateDir, pipeline, state.unit);
      }
      unlabelPaused(target);
      log.say(
        `${answer.by ?? "Someone"} answered question ${state.question.id} on ${where} ` +
          `(comment ${scan.answer.id}) — resuming ${state.unit.kind} ${state.unit.id} first.`,
      );
      return { ...state, answer };
    }
    if (!thread.labels.includes(PHOEBE_PAUSED_LABEL)) {
      cancelPausedUnit(state, `${PHOEBE_PAUSED_LABEL} was removed from ${where}`);
      return null;
    }
    return state;
  }

  function findPausedForVerb(questionId: string): PausedUnitState | PausedVerbResult {
    let state: PausedUnitState | null;
    try {
      state = findPausedByQuestion(config.paths.stateDir, pipeline, questionId);
    } catch (error) {
      return {
        outcome: "unavailable",
        detail: `this pipeline's paused units could not be read: ${errorText(error)}`,
      };
    }
    if (state === null) {
      return {
        outcome: "not-found",
        detail: `no unit on ${pipeline} waits on question ${questionId}`,
      };
    }
    return state;
  }

  function earlierAnswer(state: PausedUnitState): PausedVerbResult {
    const answer = state.answer!;
    return {
      outcome: "conflict",
      detail:
        `question ${state.question.id} was already answered` +
        `${answer.by !== null ? ` by ${answer.by}` : ""} at ${answer.answeredAt}`,
    };
  }

  function gitHubAnswerFirst(state: PausedUnitState, target: UnitTarget): PausedVerbResult | null {
    const announced = githubChannelOf(state.channel, state.question.id);
    if (announced === null) return null;
    const where = describeUnitTarget(target);
    let thread: PauseThread;
    try {
      thread = github.pauseThread(target, state.askedAt);
    } catch (error) {
      return {
        outcome: "unavailable",
        detail: `${where} could not be read to check for an answer there first: ${errorText(error)}`,
      };
    }
    if (thread.state !== "open") {
      unlabelPaused(target);
      cancelPausedUnit(state, `${where} was closed`);
      return {
        outcome: "not-found",
        detail: `${where} was closed, so the paused work was dropped`,
      };
    }
    const login = lazyPhoebeLogin()();
    if (login === null) {
      return {
        outcome: "unavailable",
        detail: `Phoebe's GitHub login could not be resolved to check ${where} for an answer`,
      };
    }
    const scan = scanPauseReplies({
      comments: thread.comments,
      questionId: state.question.id,
      postedAt: announced.postedAt,
      policy: { phoebeLogin: login, extraAuthors: config.pauseAnswerAuthors },
    });
    const reply = scan.answer;
    if (reply === null) return null;
    const answer = answerFromReply(state.question, reply);
    if (recordPausedAnswer(config.paths.stateDir, pipeline, state.unit, answer)) {
      unlabelPaused(target);
      log.say(
        `${answer.by ?? "Someone"} answered question ${state.question.id} on ${where} ` +
          `(comment ${reply.id}) before the answer sent outside GitHub — resuming with theirs.`,
      );
    }
    return {
      outcome: "conflict",
      detail: `${reply.authorLogin ?? "someone"} answered question ${state.question.id} on ${where} first`,
      winner: {
        commentId: reply.id,
        url: reply.url ?? null,
        author: reply.authorLogin,
        createdAt: reply.createdAt,
        body: reply.body,
      },
    };
  }

  function answerPausedUnit(ask: Extract<PausedVerbAsk, { verb: "answer" }>): PausedVerbResult {
    const { questionId, text, by, agentSession } = ask;
    if (text.trim() === "") return { outcome: "refused", detail: "the answer is empty" };
    const found = findPausedForVerb(questionId);
    if (!("unit" in found)) return found;
    const state = found;
    if (state.answer !== null) return earlierAnswer(state);
    const target = state.target;
    if (target !== null) {
      const first = gitHubAnswerFirst(state, target);
      if (first !== null) return first;
    }
    const answer: PausedAnswer = {
      text: pausedAnswerText(state.question, text),
      answeredAt: clock.now().toISOString(),
      by,
    };
    if (!recordPausedAnswer(config.paths.stateDir, pipeline, state.unit, answer)) {
      const now = readPausedState(config.paths.stateDir, pipeline, state.unit);
      return now === null || now.answer === null
        ? { outcome: "not-found", detail: `question ${questionId} no longer waits` }
        : earlierAnswer(now);
    }
    let mirrored = "";
    if (target !== null) {
      const where = describeUnitTarget(target);
      try {
        github.postUnitComment(
          target,
          pausedAnsweredComment({
            question: state.question,
            answer,
            ...(agentSession !== undefined ? { agentSession } : {}),
          }),
        );
        mirrored = ` and noted on ${where}`;
      } catch (error) {
        log.warn(
          `Could not note on ${where} that ${by} answered question ${questionId} — ` +
            `${errorText(error)}`,
        );
        mirrored = `; noting it on ${where} failed: ${errorText(error)}`;
      }
      unlabelPaused(target);
    }
    log.say(
      `${by} answered question ${questionId} outside GitHub — resuming ` +
        `${state.unit.kind} ${state.unit.id} on the next pass.`,
    );
    return {
      outcome: "answered",
      detail: `answer to question ${questionId} recorded${mirrored}`,
    };
  }

  function cancelPausedByQuestion(
    ask: Extract<PausedVerbAsk, { verb: "cancel" }>,
  ): PausedVerbResult {
    const { questionId, by, agentSession } = ask;
    const found = findPausedForVerb(questionId);
    if (!("unit" in found)) return found;
    const state = found;
    if (state.answer !== null) {
      return {
        outcome: "conflict",
        detail: `question ${questionId} was answered and ${state.unit.kind} ${state.unit.id} is resuming`,
      };
    }
    const target = state.target;
    if (target !== null) {
      if (githubChannelOf(state.channel, state.question.id) !== null) {
        try {
          github.postUnitComment(
            target,
            pausedCancelledComment({
              question: state.question,
              by,
              ...(agentSession !== undefined ? { agentSession } : {}),
            }),
          );
        } catch (error) {
          log.warn(
            `Could not note on ${describeUnitTarget(target)} that ${by} cancelled question ` +
              `${questionId} — ${errorText(error)}`,
          );
        }
      }
      unlabelPaused(target);
    }
    cancelPausedUnit(state, `${by} cancelled it`);
    return {
      outcome: "cancelled",
      detail: `dropped the paused work on ${state.unit.kind} ${state.unit.id}`,
    };
  }

  pausedVerbs?.serve((ask) => {
    if (!pausingAllowed) {
      return { outcome: "unavailable", detail: "this engine does not keep paused units" };
    }
    return ask.verb === "answer" ? answerPausedUnit(ask) : cancelPausedByQuestion(ask);
  });

  function lazyPhoebeLogin(): () => string | null {
    let resolved: string | null | undefined;
    return () => {
      if (resolved !== undefined) return resolved;
      try {
        resolved = github.resolveLogin(env["PHOEBE_GH_LOGIN"]);
      } catch (error) {
        log.warn(
          `Could not resolve Phoebe's GitHub login, so paused units are not checked for ` +
            `answers this pass — ${error instanceof Error ? error.message : String(error)}`,
        );
        resolved = null;
      }
      return resolved;
    };
  }

  function clearConsumedPause(state: PausedUnitState): void {
    if (refsInFlight(state.unit.kind).has(state.unit.id)) return;
    if (!dropPausedUnit(state.unit, state.checkpoint)) return;
    log.say(
      `Cleared ${state.unit.kind} ${state.unit.id}'s answered question ${state.question.id} — ` +
        `the run that took the answer has ended.`,
    );
  }

  function syncPausedUnits(): PausedUnitState[] {
    let states: PausedUnitState[];
    try {
      states = listPausedStates(config.paths.stateDir, pipeline, (path, error) =>
        log.warn(
          `Skipping unreadable paused unit ${path} — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    } catch (error) {
      log.warn(
        `Could not read this pipeline's paused units — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
    pausedUnits.clear();
    const live: PausedUnitState[] = [];
    const phoebeLogin = lazyPhoebeLogin();
    for (const state of states) {
      if (state.consumedAt !== undefined) {
        if (!dryRun) clearConsumedPause(state);
        continue;
      }
      markPaused(state);
      if (dryRun) {
        live.push(state);
        continue;
      }
      let polled: PausedUnitState | null;
      try {
        polled = pollGitHubAnswer(state, phoebeLogin);
      } catch (error) {
        log.warn(
          `Could not check ${state.unit.kind} ${state.unit.id} for an answer — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        polled = state;
      }
      if (polled === null) continue;
      if (pauseExpired(polled, clock.now(), maxPauseAgeMs)) {
        expirePausedUnit(polled);
        continue;
      }
      if (answerGivenUp(polled) && !refsInFlight(polled.unit.kind).has(polled.unit.id)) {
        parkFailedAnswer(polled);
        continue;
      }
      live.push(polled);
    }
    return live;
  }

  function pausedTargetState(state: PausedUnitState): "open" | "closed" | "unknown" {
    const target = state.target;
    if (target === null) return "open";
    try {
      if (target.objectType === "issue") {
        return github.issueState(target.id).state === "open" ? "open" : "closed";
      }
      const found = github.observedPrs([target.id]).find((pr) => pr.number === target.id);
      if (found === undefined) return "unknown";
      return found.state === "open" ? "open" : "closed";
    } catch {
      return target.objectType === "issue" ? "open" : "unknown";
    }
  }

  function resumableUnits(
    paused: readonly PausedUnitState[],
    kinds: readonly string[],
    room: number,
  ): PausedUnitState[] {
    if (!pausingAllowed || room <= 0) return [];
    const answered = paused
      .filter(
        (state) =>
          state.answer !== null &&
          kinds.includes(state.unit.kind) &&
          !refsInFlight(state.unit.kind).has(state.unit.id) &&
          (state.target === null || !targetInFlight(state.target)),
      )
      .sort((a, b) => a.answer!.answeredAt.localeCompare(b.answer!.answeredAt));
    const picked: PausedUnitState[] = [];
    for (const state of answered) {
      if (picked.length >= room) break;
      const targetState = pausedTargetState(state);
      if (targetState === "unknown") continue;
      if (targetState === "closed") {
        dropPausedUnit(state.unit, state.checkpoint);
        log.say(
          `Dropped paused ${state.unit.kind} ${state.unit.id} — ` +
            `${describeUnitTarget(state.target!)} was closed while it waited.`,
        );
        continue;
      }
      picked.push(state);
    }
    return picked;
  }

  function pickedOf(state: PausedUnitState): PickedWorkUnit {
    return {
      kind: state.unit.kind,
      definition: registeredKind(registry, state.unit.kind).definition,
      unit: state.payload,
    };
  }

  const workSource: WorkSource = createWorkSource({
    tag: log.tag,
    github,
    originHub: hub,
    clock,
    env,
    config,
    registry,
    inFlight: refsInFlight,
    quarantined: quarantinedRefs,
    paused: (kind: string) => new Set(pausedRefsOf(kind)),
    ...(manualRuns !== null ? { takeManualRun: (kind: string) => manualRuns.take(kind) } : {}),
    titleConvention,
    dryRun,
  });

  function kindReported(kind: string, fallback: string, produce: () => string | undefined): string {
    try {
      return produce() ?? fallback;
    } catch (error) {
      log.warn(
        `${kind}: report failed, falling back to the engine's wording — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return fallback;
    }
  }

  function describeUnit(picked: PickedWorkUnit): string {
    return kindReported(picked.kind, `${picked.kind} ${picked.unit.ref}`, () =>
      picked.definition.report.describe(picked.unit),
    );
  }

  function idleSkipLine(skip: WorkUnitSkip, cycle: GatheredCycle): string {
    const { report } = registeredKind(registry, skip.kind).definition;
    if (skip.reason === NONE_WORKABLE) {
      return kindReported(
        skip.kind,
        `${skip.count} ${report.noun} but none workable this cycle.`,
        () =>
          report.idle?.(cycle.record.gathered.get(skip.kind), skip.count, cycle.ctxFor(skip.kind)),
      );
    }
    return `${skip.count} ${report.noun} skipped (${skip.reason}).`;
  }

  let lastIdleReport: string | null = null;

  let lastSpendHoldLine: string | null = null;

  let containerHoldSaid = false;

  function logIdleCycle(cycle: GatheredCycle, skipped: readonly WorkUnitSkip[]): void {
    const lines: string[] = [];
    let explained = false;
    for (const skip of skipped) {
      lines.push(idleSkipLine(skip, cycle));
      if (skip.reason === NONE_WORKABLE) {
        explained = true;
        break;
      }
    }
    if (!explained) {
      lines.push("No work this cycle — idle.");
    }
    const rendered = lines.join("\n");
    if (rendered === lastIdleReport) return;
    lastIdleReport = rendered;
    for (const line of lines) log.say(line);
  }

  async function runLoop(): Promise<void> {
    const runnerLink = runner !== null && inContainer && !dryRun ? stayConnected(runner) : null;
    try {
      await runnerLink?.tried;
      await runPasses();
    } finally {
      void closeRunnerLink(runnerLink);
      await closeMcpHost();
      await notices?.close();
    }
  }

  async function stoppedUnitsClosed(): Promise<void> {
    if (stoppedUnits.size === 0) return;
    const waited = new AbortController();
    const longEnough = sleep(STOPPED_UNIT_MAX_MS, undefined, { signal: waited.signal });
    await Promise.race([Promise.all(stoppedUnits), longEnough]);
    waited.abort();
    await longEnough.catch(() => {});
  }

  async function closeRunnerLink(link: KeptConnection | null): Promise<void> {
    await stoppedUnitsClosed();
    await link?.close();
  }

  async function gatherAndSelect(kinds: readonly string[], limit: number) {
    const cycle = await workSource.gatherCycle(kinds);
    const selection = selectWorkUnits({
      registry,
      kinds: cycle.record.kindsGathered,
      gathered: cycle.record.gathered,
      ctxFor: cycle.ctxFor,
      limit,
      inFlight: selectionExcludes,
      onDropped: (kind, ref) =>
        log.say(
          `${kind} offered ${ref}, which this pipeline is already running — dropped, and ` +
            `${kind} is not asked again this cycle. Its \`select\` is ignoring \`ctx.inFlight\`.`,
        ),
      refuseQuarantined: refuseQuarantinedPick,
      onQuarantineDropped: (kind, ref) =>
        log.say(
          `${kind} offered ${ref}, which timed out ${maxUnproductiveRuns()}× and is ` +
            `quarantined in memory — dropped, and ${kind} is not asked again this cycle. ` +
            `Its \`select\` is ignoring \`ctx.quarantined\`.`,
        ),
    });
    return { cycle, ...selection };
  }

  async function reclaimClones({ clones }: TenantContainer): Promise<void> {
    reclaimDue = false;
    try {
      const { removed, busy } = await clones.reclaim(new Set(Object.keys(config.pipelines)));
      reclaimDue ||= busy.length > 0;
      for (const id of removed) log.say(`Removed unit clone ${id}, which an earlier run left.`);
    } catch (error) {
      log.warn(`Could not go through the unit clones earlier runs left — ${errorText(error)}`);
    }
  }

  async function runPasses(): Promise<void> {
    if (inContainer && !dryRun && usesRepoWorkspace) {
      try {
        const { broken, heldByOthers } = breakOwnLeases(hub, pipeline);
        for (const dir of broken) {
          log.say(`Broke a stale worktree lease on ${dir} — it was this pipeline's own.`);
        }
        for (const held of heldByOthers) {
          log.say(
            `Worktree ${held.dir} is leased by ` +
              `${held.pipeline === null ? "another writer" : `pipeline ${held.pipeline}`} — ` +
              `leaving it alone.`,
          );
        }
      } catch (error) {
        log.warn(
          `Could not read worktree leases at boot — ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (ownContainer && inContainer && !dryRun) {
      try {
        for (const id of cloneLeases.breakOwn(pipeline)) {
          log.say(`Broke a stale lease on unit clone ${id} — it was this pipeline's own.`);
        }
      } catch (error) {
        log.warn(`Could not read the leases on unit clones — ${errorText(error)}`);
      }
    }

    if (inContainer && !dryRun && !runOnce) options.forgetInherited?.();

    try {
      const resolvedLogin = github.resolveLogin(env["PHOEBE_GH_LOGIN"]);
      const historicalAuthor = github.newestUnitMarkerAuthor();
      const warning = loginMismatchWarning(resolvedLogin, historicalAuthor);
      if (warning) {
        log.warn(warning);
      }
    } catch (error) {
      log.warn(
        `Boot-time login identity cross-check failed — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const hasNoContainerKey = config.container !== undefined && runner === null && !dryRun;
    if (hasNoContainerKey) containerOutage.noKey();

    while (true) {
      if (drain.requested) {
        log.say(
          inFlight.size === 0
            ? "Drain requested — starting no new work unit; exiting 0."
            : `Drain requested — starting no new work unit; awaiting ${inFlight.size} ` +
                `in flight, then exiting 0.`,
        );
        break;
      }

      const arm = resolveArm();
      logArmIfChanged(arm);

      let leasedToken: string | null = null;
      if (credentialClient) {
        try {
          leasedToken = await credentialClient.requestLease(credentialBudgetMs);
          if (leasedToken !== null) env["GH_TOKEN"] = leasedToken;
        } catch (error) {
          if (error instanceof BrokerDisconnectedError) {
            log.fail(`${error.message} — stopping this engine.`);
            break;
          }
          if (error instanceof CredentialRefreshBlockedError) {
            log.warn("Credential refresh unavailable — skipping work this cycle.");
            await waitForNextPass();
            continue;
          }
          if (error instanceof CredentialLeaseTimedOutError) {
            log.warn("Credential lease timed out — skipping work this cycle.");
            await waitForNextPass();
            continue;
          }
          throw error;
        }
      }
      if (leasedToken === null && arm === "app" && !dryRun) {
        const creds = detectAppCredentials(env);
        if (!creds) {
          log.fail("App mode active but GH_APP_ID or GH_APP_PRIVATE_KEY is missing.");
          if (runOnce) break;
          await waitForNextPass();
          continue;
        }
        const mintResult = await mintInstallationToken(config.repoSlug, creds);
        if (!mintResult.ok) {
          const statusLabel = mintResult.status !== null ? ` HTTP ${mintResult.status}` : "";
          log.fail(`App mode mint failed${statusLabel}: ${mintResult.reason}`);
          if (runOnce) break;
          await waitForNextPass();
          continue;
        }
        env["GH_TOKEN"] = mintResult.token;
        env["PHOEBE_GH_LOGIN"] = mintResult.botLogin;
        if (!env["GIT_AUTHOR_NAME"]) {
          env["GIT_AUTHOR_NAME"] = mintResult.botName;
          env["GIT_COMMITTER_NAME"] = mintResult.botName;
        }
        if (!env["GIT_AUTHOR_EMAIL"]) {
          env["GIT_AUTHOR_EMAIL"] = mintResult.botEmail;
          env["GIT_COMMITTER_EMAIL"] = mintResult.botEmail;
        }
      }

      if (config.disabled) {
        if (!dryRun) {
          sweepQuarantine("tenant-disabled");
        }
        if (runOnce) {
          log.say(
            "Tenant is disabled — no work will be started (`disabled: true` in phoebe.config.ts).",
          );
          break;
        }
        log.say(
          "Tenant is disabled — no new work will be started this cycle. " +
            "Remove `disabled: true` from phoebe.config.ts to re-enable.",
        );
        await waitForNextPass();
        continue;
      }

      if (!dryRun) {
        sweepLostUnits();
        sweepStrandedUnits();
        sweepQuarantine("content-advanced");
        sweepStaleNativeStacks();
        sweepFeatureCloses();
        sweepPrTitles();
      }

      const paused = syncPausedUnits();
      noteContainer();

      if (hasNoContainerKey) {
        if (!containerHoldSaid) {
          log.warn(CONTAINER_HAS_NO_KEY);
        }
        containerHoldSaid = true;
        if (runOnce) break;
        await waitForNextPass();
        continue;
      }
      if (ownContainer && inContainer && !dryRun) {
        if (container !== null && reclaimDue) await reclaimClones(container);
        if (container === null) {
          if (runOnce) throw new Error("There is no connection to the tenant's container.");
          await waitForNextPass();
          continue;
        }
      }

      const held = spendHold?.current() ?? null;
      if (held !== null) {
        const line =
          `Spend ceiling reached — admitting no unit this cycle: ` +
          `${describeSpendHold(held, pipeline)}.`;
        if (runOnce || dryRun) {
          log.warn(line);
          break;
        }
        if (lastSpendHoldLine !== line) log.warn(line);
        lastSpendHoldLine = line;
        await waitForNextPass();
        continue;
      }
      lastSpendHoldLine = null;

      if (failureHeld()) {
        if (runOnce || dryRun) break;
        await waitForNextPass();
        continue;
      }

      const free = concurrency - inFlight.size;
      if (free <= 0) {
        await waitForNextPass();
        continue;
      }

      const fetchKinds = schedulableKinds(
        runOnce ? oneShotWorkKinds(workOrder, registry) : workOrder,
      );
      const resuming = resumableUnits(paused, fetchKinds, free);
      let selected: Awaited<ReturnType<typeof gatherAndSelect>>;
      try {
        selected = await gatherAndSelect(fetchKinds, free - resuming.length);
      } catch (error) {
        if (runOnce || dryRun || !(error instanceof GitHubRateLimitError)) throw error;
        await waitOutRateLimit(error);
        continue;
      }
      const { cycle, units, skipped } = selected;

      if (units.length === 0 && resuming.length === 0) {
        if (runOnce) {
          log.say(RUN_ONCE_NOTHING_MESSAGE);
        } else if (inFlight.size === 0) {
          logIdleCycle(cycle, skipped);
        }
        if (runOnce || dryRun) break;
        await waitForNextPass();
        continue;
      }

      lastIdleReport = null;

      const decision = executionDecision({ dryRun, inContainer });
      if (decision === "dry-run") {
        for (const picked of units) {
          log.say(`Would execute: ${describeUnit(picked)}.`);
        }
        break;
      }
      if (decision === "refuse") {
        log.fail(EXECUTION_REFUSED_MESSAGE);
        process.exit(1);
      }

      if (drain.requested) {
        log.say("Drain requested before starting the next unit — exiting 0.");
        break;
      }

      if (credentialClient) {
        try {
          const token = await credentialClient.requestLease(credentialBudgetMs);
          if (token !== null) env["GH_TOKEN"] = token;
        } catch (error) {
          if (error instanceof BrokerDisconnectedError) {
            log.fail(`${error.message} — stopping this engine.`);
            break;
          }
          if (error instanceof CredentialRefreshBlockedError) {
            log.warn("Credential refresh unavailable — admitting no unit this cycle.");
            await waitForNextPass();
            continue;
          }
          if (error instanceof CredentialLeaseTimedOutError) {
            log.warn("Credential lease timed out — admitting no unit this cycle.");
            await waitForNextPass();
            continue;
          }
          throw error;
        }
      }

      let stopping = false;
      for (const state of resuming) {
        log.say(
          `Resuming ${state.unit.kind} ${state.unit.id} — question ${state.question.id} was answered.`,
        );
        const admission = await admit(pickedOf(state), cycle.ctxFor(state.unit.kind), state);
        if (admission === "stop" || admission === "drain") {
          stopping = true;
          break;
        }
      }
      for (const picked of stopping ? [] : units) {
        const admission = await admit(picked, cycle.ctxFor(picked.kind));
        if (admission === "stop" || admission === "drain") {
          stopping = true;
          break;
        }
      }
      if (stopping) break;

      if (runOnce) break;
      await waitForNextPass();
    }

    await settleInFlight();
    if (fatalError !== undefined) throw fatalError;
  }

  return { runLoop };
}

/**
 * Build the engine this process's environment describes and run its loop until
 * it exits (persistent mode) or completes one unit (`--run-once`). Called by
 * src/cli.ts with the config it resolved; the CLI passes its argv with
 * `--config <path>` already stripped, so this only sees engine-level flags.
 *
 * This is where the process lives: argv, `process.env` and the IPC channel are
 * read here and handed to `createEngine` as values. The factory reaches for
 * none of them itself, which is what lets a test run a cycle without them.
 */
export async function runEngine(
  config: PhoebeConfig,
  argv: readonly string[] = process.argv.slice(2),
  registry: WorkKindRegistry = buildRegistry(config),
): Promise<void> {
  const runnerAddress = takeRunnerAddress(process.env);
  const workOrder = validateWorkOrder(config.workOrder, [...registry.keys()]);
  assertPromptFilesExist({
    repoSlug: config.repoSlug,
    runtimeRoot: process.cwd(),
    kinds: workOrder.flatMap((kind) => {
      const { definition } = registeredKind(registry, kind);
      const reviewPrompt = preReviewOf({
        kind,
        config,
        definitionDefaults: definition,
      })?.promptFile;
      return [
        { name: kind, promptFile: definition.promptFile },
        ...(reviewPrompt !== undefined
          ? [{ name: `${kind}.preReview`, promptFile: reviewPrompt }]
          : []),
      ];
    }),
  });

  const runOnce = argv.includes("--run-once");
  const dryRun = argv.includes("--dry-run");
  const pipelineName = parsePipelineName(argv);
  assertDeclaredEnvPresent({
    repoSlug: config.repoSlug,
    pipeline: pipelineName,
    kinds: workOrder.map((kind) => ({
      name: kind,
      definition: registeredKind(registry, kind).definition,
    })),
    env: process.env,
  });
  assertKindsFitContainer({
    repoSlug: config.repoSlug,
    pipeline: pipelineName,
    kinds: workOrder.map((kind) => ({
      name: kind,
      definition: registeredKind(registry, kind).definition,
      config,
    })),
  });
  if (!dryRun) {
    assertProviderKeysPresent({
      repoSlug: config.repoSlug,
      pipeline: pipelineName,
      kinds: workOrder.map((kind) => ({
        kind,
        config,
        definitionDefaults: registeredKind(registry, kind).definition,
      })),
      env: process.env,
      loginFile: loginFileProbe(process.env["HOME"]),
    });
  }
  const pipeline = declaredPipeline(config, pipelineName);
  const pollIntervalMs = resolvePollIntervalMs(pipeline, process.env);
  const concurrency = pipeline.concurrency;
  const deployment = deploymentNameFrom(process.env, config.repoSlug);
  const log = createEngineLog(deployment, config.repoSlug, pipelineName);

  console.log(
    runOnce
      ? `${log.tag} Run-once mode (pipeline ${pipelineName}) — will work at most one unit of the first one-shot-eligible kind in WORK_ORDER, then exit.`
      : `${log.tag} Persistent mode (pipeline ${pipelineName}) — up to ${concurrency} unit(s) in flight, idle poll every ${pollIntervalMs}ms. SIGTERM drains: finish what is in flight, then exit 0.`,
  );
  if (dryRun) {
    log.say("Dry-run — selection only, nothing executes.");
  }

  const inContainer = isInsideContainer();
  if (inContainer && !dryRun) {
    const workspaceModeFor = (kind: string): string =>
      registeredKind(registry, kind).definition.workspace;
    if (requiresOriginClone(workOrder, workspaceModeFor)) {
      const scrubbed = withCloneLock(
        config.paths.stateDir,
        () => ensureOriginClone(config, inContainer),
        { log: (line) => log.say(line) },
      );
      if (scrubbed.length > 0) {
        log.say(`Removed an embedded GitHub token from the clone's ${scrubbed.join(", ")}.`);
      }
    } else {
      log.say("No scheduled kind needs a repo workspace — skipping the origin clone.");
    }
  }

  const ipc = createEngineIpc(processChannel(), {
    schedules: (kind) => workOrder.includes(kind),
    log: (line) => log.say(line),
  });
  const {
    slotClient,
    credentialClient,
    proxyClient,
    reportClient,
    manualRuns,
    spendHold,
    wakes,
    pausedVerbs,
  } = ipc;

  const snapshotWriter: SnapshotWriterDeps = {
    deployment,
    tenant: config.repoSlug,
    pipeline: pipelineName,
    statusPath: statusPathFor(config.paths.stateDir, pipelineName),
    ...(reportClient !== null
      ? { onSnapshot: (snapshot: StatusSnapshot) => reportClient.snapshot(snapshot) }
      : {}),
  };
  const emitUnitEvent = createEmitUnitEvent(snapshotWriter);
  const recordUnit = createRecordUnit({
    deployment,
    tenant: config.repoSlug,
    pipeline: pipelineName,
    unitsPath: unitsPathFor(config.paths.stateDir, pipelineName),
    engineCommit: readEngineCommit(moduleDirOf(import.meta.url)),
    ...(reportClient !== null
      ? { onAppended: (record: UnitRecord) => reportClient.record(record) }
      : {}),
  });

  const drain = installDrainSignal();
  const runner: RunnerSource | null =
    config.container === undefined || runnerAddress === null
      ? null
      : { connect: () => connectToRunner(runnerAddress) };
  try {
    const engine = createEngine({
      config,
      pipeline: pipelineName,
      deployment,
      registry,
      env: process.env,
      drain,
      runner,
      slotClient,
      credentialClient,
      proxyClient,
      reportClient,
      manualRuns,
      spendHold,
      wakes,
      pausedVerbs,
      emitUnitEvent,
      forgetInherited: createForgetInherited(
        snapshotWriter,
        (abandoned) => recordUnit(abandonedRecord(abandoned)),
        { clearErrors: config.clearErrorsOnStart },
      ),
      noteContainer: createNoteContainer(snapshotWriter),
      ...(dryRun ? {} : { recordUnit }),
      run: { runOnce, dryRun, pollIntervalMs, concurrency },
    });
    await engine.runLoop();
  } finally {
    drain.dispose();
    ipc.dispose();
  }
}
