import type { BranchRef, PrNumber, Sha } from "../branded.ts";
import type { PhoebeConfig, PreReviewOptions, StepUp } from "../config-schema.ts";
import type { AgentRunRecord } from "../contracts/unit-record.ts";
import type { OpenExecution, UnitFiles } from "../execution-backend.ts";
import type { Feature } from "../feature-branch.ts";
import type { CycleGitHubClient, GitHubClient } from "../github-client.ts";
import type { ManualRun } from "../manual-run.ts";
import type { UnitToolOutcome } from "../mcp/shared-tools.ts";
import type { UnitToolDefinition } from "../mcp/unit-tool.ts";
import type { PausedAnswer } from "../paused-unit.ts";
import type { BlockerPrState, Issue } from "../orchestrator.ts";
import type { TitleConvention } from "../pr-title.ts";
import type { CommandEnd } from "../run-to-end.ts";

/**
 * The one structural window the engine has into an otherwise opaque unit: the
 * GitHub object the timeout/quarantine write path escalates on. Optional by
 * design (docs/research/slack-responder-sketch.md): a unit without one still
 * gets in-memory timeout counting, but no GitHub escalation — a defined
 * degraded behavior the engine logs, not a crash. All five built-ins set it.
 */
export type WorkUnitGitHubTarget = { objectType: "issue" | "pr"; id: number };

/**
 * What every work unit must structurally satisfy. The payload beyond these two
 * fields is kind-defined and opaque to the engine.
 *
 * The `ref` contract: a non-empty single-line string, stable across cycles for
 * the same logical unit, unique within its kind. Every engine consumer —
 * quarantine, slot logs, idle reports — keys `(kind, ref)`. Built-ins use
 * `pr:123` / `issue:88` as convention; no grammar is mandated and nothing may
 * parse a ref.
 */
export type WorkUnitShape = {
  ref: string;
  github?: WorkUnitGitHubTarget;
  /**
   * What "the content advanced" means for a unit the engine cannot see (#424) —
   * a Slack thread's newest message `ts`, a row version, any string that
   * changes when the unit does. The engine records it beside the in-memory
   * timeout count and forgets that count when a later pick of the same ref
   * carries a different one, which is how a unit quarantined in memory gets out
   * again. A kind that never sets it keeps its count for the process's life.
   */
  revision?: string;
};

/** One rule that turned units away this cycle, in the kind's own words. */
export type WorkKindSkip = {
  /**
   * A kind-owned free string, rendered verbatim in the idle report as
   * `"<count> <noun> skipped (<reason>)"`.
   */
  reason: string;
  count: number;
};

export type WorkKindSelection<U> = {
  /** The unit this kind would work, or null when none qualify. */
  unit: U | null;
  skipped: WorkKindSkip[];
  /**
   * Units the kind had to choose from. `0` ⇒ the kind reports nothing this
   * cycle; `> 0` with no pick ⇒ the engine synthesizes the one
   * engine-owned skip reason, `none-workable`.
   */
  total: number;
};

/**
 * The engine-owned shared stack facility (#348 Q6): the cycle-scoped
 * issue-body read-through cache and the blocker-state index. Kinds contribute
 * during `fetch` and read during `select`; the cross-kind body-derived blocker
 * merge stays engine-owned and runs after every fetch, so `blockerStates()` is
 * complete by select time whatever the gather order.
 */
export type CycleServices = {
  /**
   * The issue's body via the cycle cache — fetched at most once per cycle, and
   * `null` when it could not be read (the caller must drop that candidate).
   * Reads also feed the engine's body-derived blocker merge.
   */
  issueBody(issueNumber: number): string | null;
  /** Fetch-time contribution: the engine builds blocker states from these. */
  registerIssues(issues: readonly Issue[]): void;
  /** Select-time read of the merged blocker-state index. */
  blockerStates(): ReadonlyMap<number, BlockerPrState>;
  /**
   * The live feature this issue belongs to (#341), or `null` when it belongs to
   * none — no opted-in ancestor, a retired feature, or a failed read, which a
   * caller treats alike: an ordinary ticket bound for the default branch. The
   * parent chain is walked at most once per issue per cycle.
   */
  feature(issueNumber: number): Feature | null;
};

/**
 * The GitHub surface a kind sees: the cycle-scoped caching client
 * (`forCycle()` — memoized `openPrs`/`mergeInfo`, since ctx is per-cycle) plus
 * the one deliberately fresh read, `currentMergeInfo`, for the re-check after
 * an agent has run, where a memo taken before the run answers the wrong
 * question.
 */
export type WorkKindGitHub = CycleGitHubClient & Pick<GitHubClient, "currentMergeInfo">;

/**
 * Read-only views of the origin hub (the private clone): freshen it, read a
 * branch head, and ask how far a branch has fallen behind another. What a kind
 * needs for watermark snapshots and main-head comparisons; all mutating git
 * flows stay behind the `agent` helpers.
 */
export type WorkKindOrigin = {
  fetch(): void;
  branchHead(branch: string): Sha;
  /**
   * How many commits `origin/<upstream>` carries that `origin/<branch>` does
   * not — `0` once the branch is current with it. The feature-branch catch-up
   * (#341) asks this: a long-lived branch that has merely fallen behind the
   * default branch conflicts with nothing yet, so no mergeability read would
   * notice it drifting.
   */
  commitsBehind(branch: string, upstream: string): number;
  /**
   * The PR title rule origin's default branch sets (src/pr-title.ts), read
   * again only when that branch moves. A kind that opens a PR renders its
   * title through it, with `prTitle` and `commitSubject`, so the title passes
   * the repository's own check. A failed read is the free convention, which
   * keeps the `Phoebe:` titles.
   */
  titleConvention(): TitleConvention;
};

/** The engine's clock, injected so kind time is testable and fake-able. */
export type WorkKindClock = {
  now(): Date;
  sleep(ms: number): Promise<void>;
};

/**
 * The per-cycle context every kind function receives — the *entire* API a kind
 * author has (#349). One object built fresh per cycle and per kind; `run`
 * receives the same surface widened to {@link WorkKindRunCtx} once a unit is
 * selected and its workspace prepared.
 *
 * `select` must be pure over `gathered` + the cycle services: it *can* reach
 * `ctx.github`, but must not — gather-all-then-select is what keeps a later
 * kind's view consistent with an earlier one's (the #290 hazard class).
 */
export type WorkKindCtx = {
  /** This kind's registered name. */
  kind: string;
  /** The full resolved config, compile-time readonly — trusted as the tenant. */
  config: Readonly<PhoebeConfig>;
  /**
   * Extra fields from this kind's `workKinds.custom.<name>` wrapper entry,
   * passed through unvalidated — the kind validates. `undefined` for built-ins
   * and inline/path-sugar declarations.
   */
  options: unknown;
  /** The engine's environment (read-only by convention). */
  env: Readonly<NodeJS.ProcessEnv>;
  github: WorkKindGitHub;
  origin: WorkKindOrigin;
  cycle: CycleServices;
  clock: WorkKindClock;
  /**
   * This kind's refs that are running right now (#422) — including any the
   * engine admitted earlier in this same pass, because a pipeline whose
   * `concurrency` is above 1 asks `select` again as soon as it has taken a
   * pick. `select` must not offer a ref this set holds.
   *
   * Honouring it is what lets a kind fill several slots at once. A kind that
   * ignores it offers its top candidate again, the engine drops the repeat and
   * stops asking that kind for the rest of the pass — so the cost of ignoring
   * it is one unit at a time, never two agents on one unit.
   */
  inFlight: ReadonlySet<string>;
  /**
   * This kind's refs the engine has quarantined in memory (#424): units with no
   * `github` target whose whole-unit timeouts reached the quarantine threshold,
   * so there was nowhere to write the `phoebe:quarantined` label. `select`
   * should not offer one of them — unless the unit's `revision` has moved on,
   * which is the exit: the engine forgets the count and admits the pick.
   *
   * Empty for every kind whose units carry `github`; those take the label path,
   * which is why no built-in ever appears here. A kind that ignores the set has
   * its pick refused at admission and is not asked again that pass, so the cost
   * of ignoring it is a stalled kind rather than a burnt run budget.
   */
  quarantined: ReadonlySet<string>;
  /**
   * This kind's paused units (#1139): refs waiting on a person's answer to a
   * question their run asked. `select` must not offer one; the engine resumes
   * it itself once answered. A pick of one is dropped like a pick of a ref in
   * {@link inFlight}. The set also holds `issue:<n>` or `pr:<n>` for the
   * GitHub target of every paused unit in the pipeline, whatever its kind,
   * and `pr:<n>` for each open PR from a paused issue's branch. The engine
   * refuses to admit a new unit on any of those targets.
   * Absent outside the engine loop.
   */
  paused?: ReadonlySet<string>;
  /**
   * The manual run waiting for this kind (#937), removed as it is read: an
   * operator's `phoebe observe` or `POST /api/observe`, forwarded by the
   * bootstrapper. Call it from `fetch`, and offer a unit for it whatever the
   * kind's own schedule says. Nothing queues it: an ask taken and not acted on
   * is gone. Absent outside a supervised engine loop; only the observer kind is
   * ever asked.
   */
  takeManualRun?: () => ManualRun | null;
  /** Set under `--dry-run`, where `fetch` and `select` must write nothing anywhere. */
  dryRun?: boolean;
  /** Log with the uniform `[phoebe][<kind> <ref>]` prefix (ref once known). */
  log(message: string): void;
};

/**
 * The workspace `run` receives, keyed by the definition's declared `workspace`
 * field. The engine prepares and removes it; kinds never create workspaces
 * themselves. Every member carries a `dir` because an agent needs a cwd
 * whatever the mode, and a `scratch` because somewhere to write is not the same
 * question as which git shape the kind asked for (#423) — what differs is what
 * is in `dir`:
 *
 * - `worktree` — a git worktree of the default branch, off the tenant's
 *   private clone, on the engine-named `<branchPrefix>workspace` branch. Repo
 *   context and a branch to commit on.
 * - `scratch` — one empty directory, no clone and no git state (#358). What a
 *   kind that only needs somewhere to write files wants: drafts, a generated
 *   report, a fetch-and-transform pass. Nothing stops such a kind from reaching
 *   git through `ctx.agent`'s workflow helpers, which build their own
 *   branch-specific worktrees; the mode governs the workspace the *engine*
 *   prepares, not what the kind may do.
 * - `readonly` — the same worktree, *detached* at the default branch (#397).
 *   Repo context and no branch: nothing is created or moved in the clone, and
 *   a bare `git push` fails for want of a refspec. The don't-push contract is
 *   a shape rather than a promise or a guard — enforcement against a kind that
 *   means it was never on the table (a kind is trusted as the tenant and gets
 *   `ctx.env`, token included), so what is left to handle is accident. The
 *   engine's one check is at the unit boundary: a readonly tree left dirty or
 *   carrying commits is warned about as it is discarded, so work thrown away
 *   is thrown away loudly. A kind that means to publish should build its own
 *   worktree through `ctx.agent`.
 *
 * `scratch` is a per-unit directory the kind may write anything into, on every
 * handle. It is what makes `readonly` usable rather than merely safe: a kind
 * that reads the repo and produces something — a report, a draft, a fetched
 * payload — needs both a reading room and a desk, and before this it got one or
 * the other. It leaves `workspace: "scratch"` reading a little oddly, as "no git
 * shape, plus the scratch every kind now has", with `dir` and `scratch` the same
 * directory. The mode is not renamed here; the reading is the price of not
 * breaking every kind that declares it.
 *
 * Both are materialized the first time they are read, and independently, so a
 * kind that builds its own worktrees (as all five built-ins do) pays nothing for
 * a workspace it never uses, and only what was materialized is removed
 * afterwards. Both are per-unit, so two units of one kind in flight together
 * never share a directory.
 *
 * A discriminated union so a later mode can carry fields these do not without
 * retyping the kinds already written.
 */
export type WorkspaceHandle =
  | { mode: "worktree"; dir: string; scratch: string }
  | { mode: "scratch"; dir: string; scratch: string }
  | { mode: "readonly"; dir: string; scratch: string };

/** The declarable workspace modes — {@link WorkspaceHandle}'s discriminant. */
export type WorkspaceMode = WorkspaceHandle["mode"];

/**
 * What a kind's units are on the tracker (#753), which decides the sweeps a
 * pipeline scheduling the kind runs (src/sweep-scope.ts):
 *
 * - `issue` — queue-labelled issues, claimed with the processing label. The
 *   stranded-unit sweep re-arms them, the issue half of the quarantine sweep
 *   clears them, and the stale-stack and feature-close sweeps maintain the PRs
 *   their runs open. `issues` and `research` declare it. A kind declaring it
 *   must also declare `unitLabel`, the queue label its tickets wear, because
 *   every issue kind claims with the same processing label and that queue
 *   label is the only thing that tells their claimed tickets apart.
 * - `pr` — Phoebe's own open PRs: the PR half of the quarantine sweep. The
 *   three janitors declare it.
 * - `none` — nothing a sweep repairs, and the default for a kind that omits it.
 */
export type WorkUnitKey = "issue" | "pr" | "none";

/**
 * What one agent-over-a-PR-branch pass produced, handed to
 * {@link AgentHelpers.prWorkflow}'s `onResult`. `push()` is the one write the
 * workflow shape owns.
 */
export type AgentWorkflowOutcome = {
  worktreeDir: string;
  branch: BranchRef;
  originShaBefore: Sha;
  originShaAfter: Sha;
  localCommitCount: number;
  /**
   * Have the engine push the commits to the PR branch. Await it: in a tenant's
   * own container the commits are fetched from there first, and a push that
   * fails rejects.
   */
  push: () => Promise<void>;
  /**
   * What the unit's tools reported so far, `finish_review` among them. A
   * typed field here wins over the legacy marker or heading it replaces.
   */
  unitTools: Readonly<UnitToolOutcome>;
};

/** A checkout that {@link AgentHelpers.withCheckout} made. */
export type KindCheckout = {
  /** Its folder, which `ctx.execution` and the `worktreeDir` of `ctx.agent.run` take. */
  dir: string;
  /**
   * Have the engine bring the newest commits of `branches` from GitHub into the
   * checkout, each as `origin/<branch>`. A branch GitHub does not have has no
   * such ref afterwards. The checked-out files stay as they are.
   */
  fetch: (branches: readonly string[]) => Promise<void>;
  /**
   * Have the engine push the commit the checkout is at to `branch` on GitHub,
   * replacing what the branch holds. Rejects when someone pushes to the branch
   * at the same moment. With `fastForward`, it replaces nothing: it rejects when
   * the branch holds a commit the checkout does not. Opens no pull request and
   * grades none.
   */
  push: (branch: string, opts?: { fastForward?: boolean }) => Promise<void>;
};

/**
 * The sanctioned agent-spawning machinery (#349 Q2): `run` is the contract —
 * provider ladder, prompt render, env allowlist, and the run deadline are
 * engine-fixed — and the two skeletons the built-ins share cross the boundary
 * as conveniences in the same namespace, so a prompt-only producer is a kind
 * whose `run` is one `issueWorkflow` call.
 *
 * The deadline covers the whole `run` (#359): each helper passes the outer
 * `ctx.signal` to the agent subprocess, so the process is killed when the
 * budget expires wherever in the `run` the call sits.
 */
export type AgentHelpers = {
  /**
   * Spawn one agent child: select the provider for this kind, render the
   * prompt (`promptFile` defaults to the definition's), build the allowlisted
   * env, and run inside `worktreeDir` (defaults to the prepared workspace).
   * `promptArgs` merge over the standard config-derived set. `signal` kills
   * the child early as well as at the run deadline, for a kind that bounds one
   * agent call inside its `run` more tightly than the whole unit.
   * `mcpTools` adds unit tools for this one call, beside the shared ones and
   * the definition's own `mcpTools`.
   */
  run(opts?: {
    worktreeDir?: string;
    promptFile?: string;
    promptArgs?: Record<string, string>;
    signal?: AbortSignal;
    mcpTools?: readonly UnitToolDefinition[];
  }): Promise<void>;
  /**
   * Add an agent run this kind started itself to the unit's record, so unit
   * history and spend limits count it. The helpers here add their own runs;
   * never pass one of those. Call it as each run ends rather than when `run`
   * returns: a unit that throws or runs out of budget is recorded with the runs
   * added by then, and a failure with at least one counts toward quarantine.
   */
  recordRun(run: AgentRunRecord): void;
  /**
   * The PR-fix skeleton (the three janitors' shared shape): snapshot origin,
   * prepare a worktree on the PR branch, install, optionally prime the tree,
   * run the agent, re-snapshot, then hand `onResult` the outcome. The worktree
   * is always removed. `primeBlockerMerges` merges the given blocker PRs and
   * then `baseBranch` into the tree before the agent, tolerating conflicts
   * (they are what the agent is there for). `baseBranch` defaults to the
   * default branch and should be the PR's own base — for a feature member
   * that is the feature branch, and merging the default branch there would
   * resolve a conflict GitHub never reported (#392).
   */
  prWorkflow(opts: {
    pr: { prNumber: PrNumber; headRefName: BranchRef };
    promptFile?: string;
    promptArgs: Record<string, string>;
    primeBlockerMerges?: readonly PrNumber[];
    baseBranch?: string;
    beforeAgent?: (worktreeDir: string) => void | Promise<void>;
    onResult: (outcome: AgentWorkflowOutcome) => void | Promise<void>;
  }): Promise<void>;
  /**
   * The issue-producer skeleton: branch off the resolved base, run the prompt,
   * and — only when the agent left commits — credit the issue author, push,
   * and open (or follow up on) a PR, stacking it natively when blocked. When
   * the agent called `set_pr_description`, the PR takes its title and body,
   * with its review tour linked at the pushed commit, an already open PR is
   * rewritten to them, and a PR the engine opens is linked from the issue.
   * When `featureIssueNumber` is set the PR targets the feature branch instead
   * of the default branch. `prBodyTrailer` ends the body of a PR the engine
   * opens, after everything else it writes. A kind with `preReview` set has the
   * new commits read, and the objections answered, before the push. `issueBody`
   * is the issue's body as the kind picked it: the risk grade of a dependency
   * pull request reads its moves there rather than from an issue the agent has
   * since had the chance to change.
   */
  issueWorkflow(opts: {
    issueNumber: number;
    issueTitle: string;
    worktreeBase: string;
    stacked: boolean;
    promptFile?: string;
    prBodyTrailer?: string;
    issueBody?: string;
    blockerIssueNumber?: number;
    blockerPrNumber?: PrNumber;
    featureIssueNumber?: number;
  }): Promise<void>;
  /**
   * The no-agent merge attempt: merge the given blocker PRs and then
   * `baseBranch` into `branch`, pushing on success. `"conflicted"` means
   * real conflicts remain in the tree (bring in an agent); `"failed"` means
   * the merge could not even start or finish.
   *
   * `baseBranch` defaults to the default branch, which is the base of every
   * PR the janitors saw before the feature arm (#341). A feature member is
   * based on the feature branch, and catching it up with the default branch
   * instead pushes commits its reviewer never asked for while leaving the
   * conflict GitHub reported in place (#392) — so pass the PR's own base.
   */
  cleanMerge(
    branch: BranchRef,
    blockerPrNumbers?: readonly PrNumber[],
    baseBranch?: string,
  ): Promise<"pushed" | "conflicted" | "failed">;
  /**
   * Hand `work` a fresh checkout of the default branch, or of `branch`, on no
   * branch, for a change the kind commits itself. The engine makes the checkout,
   * does its fetches and pushes and removes it once `work` settles. Everything
   * else in it, git included, goes through `ctx.execution`, which holds no
   * GitHub token. Besides the default branch and `branch`, it may lack any
   * branch that {@link KindCheckout.fetch} was not asked for.
   */
  withCheckout<T>(
    work: (checkout: KindCheckout) => Promise<T>,
    opts?: { branch?: string },
  ): Promise<T>;
  /**
   * Put a pull request's risk grade to its new diff, for a kind that pushed to
   * it without one of the helpers here (#1184). The helpers do this
   * themselves, and `ctx.github` grades every pull request it opens. Does
   * nothing when the tenant has no `risk` block.
   */
  regradePr(prNumber: PrNumber): void;
};

/** One command for {@link WorkKindExecution.run}. It gets no shell of its own. */
export type WorkKindCommand = {
  file: string;
  args?: readonly string[];
  /** Defaults to the prepared workspace, which this creates when nothing has read it yet. */
  cwd?: string;
  /**
   * Set over the environment the install command gets, which holds no GitHub
   * credential, no provider key and no key a kind declared. Name a key here to
   * hand it to this command.
   */
  env?: Readonly<Record<string, string>>;
  /** All of the command's input. Omitted ⇒ empty. */
  input?: string;
  /** Kill the command, and everything it started, after this long. */
  timeoutMs?: number;
  /** Kill it when this fires. The unit's own budget kills it either way. */
  signal?: AbortSignal;
};

/** A checkout that a kind opened for itself with {@link WorkKindExecution.openCheckout}. */
export type WorkKindCheckout = {
  /** Detached at the default branch. It is the unit's, so `run` and `files` work in it. */
  dir: string;
  /**
   * Have the engine push the commit the checkout is on to `branch` on origin,
   * with the engine's own GitHub token. `expected` is the commit origin's
   * branch has to be at, as `ctx.origin` last fetched it, or null when origin
   * must not have the branch. Rejects, and pushes nothing, when origin says
   * otherwise.
   */
  push(opts: { branch: BranchRef; expected: Sha | null }): Promise<void>;
};

/**
 * Where the unit's work runs: the engine's own container, or the tenant's when
 * its config has a `container` block. A command or a file that a kind reaches
 * with `node:child_process` or `node:fs` is always in the engine's container.
 */
export type WorkKindExecution = {
  /**
   * Run a command until it has ended. Resolves with its exit code and output
   * whatever the code is, so check `code`: it is `null` when a signal ended the
   * command. Rejects when the command cannot be started, times out or is killed
   * by `signal` or the unit's budget.
   */
  run(command: WorkKindCommand): Promise<CommandEnd>;
  /**
   * The unit's files, by absolute path, inside `ctx.workspace.dir`,
   * `ctx.workspace.scratch` or a worktree a `ctx.agent` helper hands over. Any
   * other path is refused, and so is a link that leads out of those folders.
   * `openFolder` adds a folder to them. Once the unit's budget expires, only
   * `remove` still works.
   */
  files: UnitFiles;
  /**
   * Start a process and get it while it runs, to stream its output or to stop
   * it with a signal of your choice. Unlike `run`, it gets exactly the `cwd`
   * and `env` it is given, and the unit's budget does not stop it at once: what
   * is still running is ended with the unit.
   */
  start: OpenExecution["start"];
  /**
   * Make one more folder the unit's own, by its path or as a new temporary one,
   * and answer with its path. Remove a temporary folder when done with it.
   */
  openFolder: OpenExecution["openFolder"];
  /**
   * A checkout for a kind that commits and opens its pull request itself,
   * rather than through `ctx.agent`. Every call answers with the same one. The
   * engine removes it with the unit, whatever it holds.
   */
  openCheckout(): Promise<WorkKindCheckout>;
};

/** {@link WorkKindCtx} widened for `run`, once the workspace exists. */
export type WorkKindRunCtx = WorkKindCtx & {
  workspace: WorkspaceHandle;
  /** Commands and files where the unit's work runs. See {@link WorkKindDefinition.usesExecutionBackend}. */
  execution: WorkKindExecution;
  /**
   * A checkout of the default branch and an empty directory that belong to the
   * engine, for a tool that runs beside the engine's secrets. No unit process
   * is started in them or told where they are. Each is made the first time it
   * is read and removed with the unit. `dir` needs the clone, which a pipeline
   * whose kinds all declare `scratch` does not have. Absent outside the engine
   * loop.
   */
  engineWorkspace?: Extract<WorkspaceHandle, { mode: "readonly" }>;
  agent: AgentHelpers;
  /**
   * Fires when the unit's wall-clock budget expires (#359). Cooperative kinds
   * poll `signal.aborted` or pass it to async operations to stop early; the
   * engine races the budget against `run` regardless, so the slot is released
   * and quarantine accounting runs even when a kind does not honour the signal.
   */
  signal: AbortSignal;
};

export type WorkKindReport<G, U> = {
  /** The idle-report noun for this tenant's units, e.g. `"failing-CI PR(s)"`. */
  noun: string;
  /** One line naming a unit, e.g. `"checks fix for PR #7 (<branch>)"`. */
  describe(unit: U): string;
  /**
   * The idle line for the engine-synthesized `none-workable` case — the kind
   * had units and selected none. Omitted ⇒
   * `"<total> <noun> but none workable this cycle."`.
   */
  idle?(gathered: G, total: number, ctx: WorkKindCtx): string;
};

/**
 * One work kind, whole. The generic parameters are the kind's private
 * vocabulary — `G` is whatever `fetch` gathers, `U` its unit payload — and the
 * registry stores definitions type-erased: the engine never knows `G`/`U`.
 *
 * The failure contract (adopted from docs/research/cycle-record-seam.md):
 * per-unit errors are absorbed inside the kind's `fetch` (warn, drop); a
 * thrown `fetch` propagates, kills the cycle, and the bootstrapper's restart
 * loop is the recovery — identically for custom kinds. `run` resolves on
 * success, optionally with a {@link WorkKindRunResult}; throw = failure. All kind-specific consequences (push, failure comment,
 * watermark) stay inside the kind; the engine's interest is limited to unit
 * events, quarantine, and duration.
 */
export type WorkKindDefinition<G = unknown, U extends WorkUnitShape = WorkUnitShape> = {
  name: string;
  /** May a unit of this kind run under `--run-once`? */
  oneShotEligible: boolean;
  /**
   * The kind's prompt template path, resolved against the runtime root like
   * every prompt (absolute paths as-is). Built-ins default this from the
   * tenant's `promptFiles` keys — which are thereby *overrides* — and a custom
   * kind's value is the only source. Every scheduled kind's prompt is
   * boot-checked for existence.
   */
  promptFile: string;
  /** Which workspace the engine prepares for `run` (see {@link WorkspaceHandle}). */
  workspace: WorkspaceMode;
  /** What this kind's units are on the tracker (see {@link WorkUnitKey}). Omitted ⇒ `"none"`. */
  unitKey?: WorkUnitKey;
  /**
   * The queue label this kind's tickets wear, required with `unitKey: "issue"`
   * and refused without it. The stranded-unit sweep reads it twice: to decide
   * which kind owns a claimed ticket, and as the label a re-armed ticket gets
   * back. `issues` declares the tenant's `readyLabel`, `research` its
   * `researchLabel`.
   */
  unitLabel?: string;
  /**
   * The env keys this kind's own code reads out of `ctx.env` (#410). Declaring
   * them is what earns them: the supervisor takes every key a *sibling* pipeline
   * declared and this one did not out of this pipeline's child env, so an intake
   * kind's Slack token never reaches the work pipeline. Undeclared keys are
   * untouched and flow as they always have.
   *
   * Boot-checked for presence and non-blankness across the kinds the pipeline
   * schedules, and stripped from the install-command and prompt-shell envs
   * unconditionally — a toolchain command the consumer owns has no business
   * with a credential a kind declared for itself.
   *
   * Reserved keys cannot be declared: `GH_TOKEN`, `PHOEBE_GH_LOGIN`, the git
   * identity variables, anything `PHOEBE_*` or `GH_APP_*`, and any `providerEnv`
   * value (see work-kinds/declared-env.ts).
   */
  requiredEnv?: readonly string[];
  /**
   * The subset of `requiredEnv` this kind's *agent children* may also see — the
   * one kind-scoped hole in the otherwise fixed agent allowlist
   * (src/agent-env.ts). Empty by default, because a prompt-injected agent that
   * can read a token can exfiltrate it: a kind opts in per key, and only for
   * keys it already reads.
   */
  agentEnv?: readonly string[];
  /**
   * Hand this kind's agent children `GH_TOKEN` (#1140). Agents get no GitHub
   * credential by default: they reach GitHub through the engine's unit tools,
   * and the engine fetches and pushes for them. A kind whose prompt still
   * shells out to `gh` sets this until the prompt moves to unit tools. The
   * tenant-wide `legacyAgentGitHubToken` config field does the same for every
   * kind.
   */
  legacyAgentGitHubToken?: boolean;
  /**
   * Says that everything this kind's `run` does with a command, a checkout or a
   * unit's files goes through `ctx.execution` and `ctx.agent`. Phoebe refuses a
   * kind without it for a tenant with a `container` block, whose units have
   * their files in another container. Any other tenant runs the kind either
   * way. It does not isolate the kind: its own code stays in the engine's
   * process, beside the engine's secrets.
   */
  usesExecutionBackend?: boolean;
  /**
   * Definition-level agent defaults, sitting at the repo-defaults rung of the
   * resolution ladder: per-kind env → `workKinds` block → global env → these →
   * repo defaults.
   */
  model?: string;
  effort?: string;
  /**
   * The settings for the runs that follow a bad run of the same unit, for a
   * kind declared inline, which has no config block to hold them. A `stepUps`
   * in the kind's config block replaces this list. An entry outranks the
   * global env and the repo defaults, as a config block does.
   */
  stepUps?: readonly StepUp[];
  /**
   * Have a second agent run read the unit's commits before `issueWorkflow` opens
   * its pull request, for a kind declared inline, which has no config block to
   * hold it. Needs `unitKey: "issue"`. A `preReview` in the kind's config block
   * replaces this one.
   */
  preReview?: boolean | PreReviewOptions;
  /**
   * Unit tools every agent run of this kind gets, served by the engine's MCP
   * server beside the shared ones (`get_unit`, `get_thread`, `list_checks`,
   * `get_check_log`, `mark_blocked`) and, under a built-in kind's name, that
   * kind's write tools, all bound to the running unit. Plain
   * JSON Schema in, text out: a handler runs in the engine, so it can use a
   * `requiredEnv` token the agent never sees. A provider whose
   * `mcpInjection` is `none` runs without them.
   */
  mcpTools?: readonly UnitToolDefinition[];
  /**
   * The GitHub webhook events that should wake this kind's pipeline early, as
   * `X-GitHub-Event` spells them (`issues`, `pull_request`). `[]` leaves it to
   * the poll interval, which suits a kind that runs on its own schedule or
   * reads something other than GitHub. A pipeline wakes on an event any of its
   * kinds names. Omitted ⇒ every event, or a built-in's own events for a kind
   * registered under a built-in name.
   */
  wakeEvents?: readonly string[];
  /**
   * Whether this kind's agent runs may pause on a question for a person
   * (`ask_human`), checkpoint their work, give up their slot and resume once
   * answered. Only on providers that can resume a session, and never under
   * `--run-once`. `pausable` in the kind's config block overrides it. Omitted
   * ⇒ off. A pausable kind's unit is handed back to `run` when it resumes, so
   * its payload must survive a JSON round trip, and its first agent run is
   * the one that resumes.
   */
  pausable?: boolean;
  /**
   * Called with the answer to a question one of this kind's own tools paused
   * on, in the engine and before any agent resumes. An answer to `ask_human`
   * never comes here. Omitted ⇒ every answer goes to the agent.
   *
   * A throw records the unit as failed and keeps the answer, and the next pass
   * calls again. After `maxUnproductiveRuns` throws in a row the issue or PR
   * is parked as `phoebe:blocked`. So a handler may see one answer more than
   * once, and must be safe to run again over its own half-done work.
   */
  onAnswer?(
    unit: U,
    answered: WorkKindAnswer,
    ctx: WorkKindAnswerCtx,
  ): Promise<WorkKindAnswerResult> | WorkKindAnswerResult;
  report: WorkKindReport<G, U>;
  fetch(ctx: WorkKindCtx): Promise<G>;
  select(gathered: G, ctx: WorkKindCtx): WorkKindSelection<U>;
  run(unit: U, ctx: WorkKindRunCtx): Promise<void | WorkKindRunResult>;
};

/** An answer to a question one of a kind's own tools paused on. */
export type WorkKindAnswer = {
  /** The tool that paused. */
  tool: string;
  /** What the tool kept with the pause, unchanged. */
  data: unknown;
  /**
   * The person's answer. An answer that opened with a choice's number has
   * `Choice <n>: <choice>` and a blank line ahead of the reply's own text.
   */
  answer: PausedAnswer;
  /**
   * The choice the person picked, when the reply was its number or its text
   * and nothing else. `null` for any other reply, which `answer` has in full.
   */
  choice: string | null;
};

/** {@link WorkKindCtx} for `onAnswer`. `signal` fires when the unit's wall-clock budget expires. */
export type WorkKindAnswerCtx = WorkKindCtx & { signal: AbortSignal };

/**
 * What `onAnswer` decided. `settled` ends the unit as completed without an
 * agent run, with `summary` as its record's detail. `resume` hands the answer
 * to the saved session, as an `ask_human` answer is.
 */
export type WorkKindAnswerResult = { outcome: "settled"; summary?: string } | { outcome: "resume" };

/**
 * What a `run` that completed may hand back (#934). Resolving with nothing is
 * the same as resolving with `{}`.
 *
 * `summary` is one line saying what the unit did ("2 proposals filed (#41,
 * #42)") and becomes the `detail` of the unit's record in its pipeline's
 * history, the field a failed unit's error text goes in. Line breaks fold to
 * spaces and the record cuts it to 500 characters. A `run` that throws has no
 * summary: its record carries the error.
 */
export type WorkKindRunResult = { summary?: string };

/**
 * A definition with `G` and `U` erased, the shape the registry stores. Its
 * functions are methods taking `unknown`, and method parameters are bivariant,
 * so any `WorkKindDefinition<G, U>` assigns to it and the registry can still
 * hand back the values it holds as `unknown`.
 */
export interface AnyWorkKindDefinition extends Omit<
  WorkKindDefinition,
  "report" | "fetch" | "select" | "run" | "onAnswer"
> {
  report: WorkKindReport<unknown, unknown>;
  fetch(ctx: WorkKindCtx): Promise<unknown>;
  select(gathered: unknown, ctx: WorkKindCtx): WorkKindSelection<WorkUnitShape>;
  run(unit: unknown, ctx: WorkKindRunCtx): Promise<void | WorkKindRunResult>;
  onAnswer?(
    unit: unknown,
    answered: WorkKindAnswer,
    ctx: WorkKindAnswerCtx,
  ): Promise<WorkKindAnswerResult> | WorkKindAnswerResult;
}

/**
 * Identity typing helper for authoring definitions with inference — in-engine
 * only (it is a value; tenant modules use `satisfies WorkKindDefinition`).
 */
export function defineWorkKind<G, U extends WorkUnitShape>(
  definition: WorkKindDefinition<G, U>,
): WorkKindDefinition<G, U> {
  return definition;
}
