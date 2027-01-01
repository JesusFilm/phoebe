import type { UnitRef } from "./status-snapshot.ts";

/** The record version every line written today carries. */
export const UNIT_RECORD_VERSION = 1;

/** The most characters `detail` holds. */
export const UNIT_RECORD_DETAIL_MAX = 500;

/** The most tool names one agent run's `toolCalls` keeps before folding into `other`. */
export const TOOL_CALL_NAMES_MAX = 32;

/** Where the tool calls past {@link TOOL_CALL_NAMES_MAX} are counted. */
export const OTHER_TOOL_CALLS = "other";

/**
 * How a unit ended, as history sees it. `skipped` and `waiting-for-slot` never
 * write a record, since no work happened; a quarantine is a flag on the record
 * of the run that earned it, not an outcome of its own.
 *
 * `unproductive` is a run that returned without throwing but left its issue
 * claimed with no PR: the run the stranded-unit sweep counts toward quarantine
 * (#985). It is not a success, and no count of completed units includes it.
 *
 * `paused` is a segment that stopped to ask a person a question (#1139). The
 * unit waits with its slot released and resumes once answered, so the same
 * unit writes another record later. It is neither a success nor a failure:
 * quarantine, failure holds and the observer pass over it.
 *
 * `lost` is a run that was cut off because the connection to its tenant's own
 * container was lost (#1317), or because its agent was killed there when memory
 * ran out (#1321). The unit starts again from scratch. Failure holds pass over it, and only the third in a row quarantines the unit.
 */
export type UnitRecordOutcome =
  | "completed"
  | "unproductive"
  | "failed"
  | "timed-out"
  | "abandoned"
  | "paused"
  | "lost";

/**
 * What a cost figure is. `api` is money a key was billed; `subscription-estimate`
 * is the list-price figure Claude reports under a subscription, which nobody
 * paid. Read from the credential Phoebe put in the agent's environment, never
 * from a price table. `null` when there is no cost figure to describe.
 */
export type CostBasis = "api" | "subscription-estimate";

/**
 * The usage one agent run reported. Every number is what the provider CLI said,
 * or `null` when it said nothing — never a zero standing in for "unknown".
 */
export type AgentRunUsage = {
  /** Uncached input tokens. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** Reasoning or thinking tokens, where the provider reports them. */
  reasoningTokens: number | null;
  costUsd: number | null;
  turns: number | null;
  /** How long the provider says the run took, which is not the engine's clock. */
  providerDurationMs: number | null;
  stopReason: string | null;
  /** Every model the provider says it used, subagents included. */
  reportedModels: string[];
  /**
   * False when the numbers are a lower bound: the run ended without its terminal
   * usage line, because the run budget killed it or it crashed, or the provider's
   * figures are known not to cover the whole run.
   */
  usageComplete: boolean;
  /** Every tool the agent called, by name: at most 32 names, the rest under `other`. */
  toolCalls: Record<string, number>;
};

/**
 * What an agent run was for, when it was not the unit's own work: `pre-review`
 * read the unit's commits, and `fix` had the implementer answer what it objected to.
 */
export type AgentRunRole = "pre-review" | "fix";

/**
 * How a unit's pre-review ended (#1182). `clean` raised nothing, `objected` raised
 * at least one objection, and `unfinished` ended without a report. The counts say
 * what became of the objections, and are all zero for the other two.
 */
export type PreReviewResult = {
  state: "clean" | "objected" | "unfinished";
  fixed: number;
  fixedAnotherWay: number;
  rejected: number;
  unanswered: number;
};

/** How much review attention a tenant's `risk` rules say a pull request needs (#1184). */
export type RiskGrade = "low" | "medium" | "high";

/** A risk grade and the rule that decided it, as the pull request body words it. */
export type RiskGradeResult = { grade: RiskGrade; rule: string };

/** One spawn of a provider CLI inside a unit. */
export type AgentRunRecord = AgentRunUsage & {
  /** Absent on an implementer's run. */
  role?: AgentRunRole;
  startedAt: string;
  /** Engine wall clock from spawn to exit, or to the record when it never exited. */
  durationMs: number;
  /** `null` when the record was written before the child exited. */
  exitCode: number | null;
  /** SHA-256 of the prompt template before rendering; a tenant override hashes apart. */
  promptSha: string;
  costBasis: CostBasis | null;
};

/** One line of `state/<pipeline>/units.jsonl`. */
export type UnitRecord = {
  v: typeof UNIT_RECORD_VERSION;
  tenant: string;
  pipeline: string;
  unit: UnitRef;
  outcome: UnitRecordOutcome;
  /** This run, whatever its outcome, was the one that quarantined the unit. */
  quarantined: boolean;
  /** Failure or timeout text, or a completed unit's summary; at most 500 characters. */
  detail: string | null;
  /** When the slot was granted — the `started` event. */
  startedAt: string;
  /** `null` when abandoned. */
  settledAt: string | null;
  /** Engine wall clock, `null` when abandoned. */
  durationMs: number | null;
  runBudgetMs: number | null;
  /** The provider, model and effort the unit was configured to run on. */
  provider: string | null;
  model: string | null;
  effort: string | null;
  /**
   * The number of the step-up entry the run used, 1 for the kind's first. Absent
   * on a run on the kind's first-run settings.
   */
  stepUp?: number;
  branch: string | null;
  headSha: string | null;
  prNumber: number | null;
  /** The engine commit that ran the unit, `null` when it is not a git checkout. */
  engineCommit: string | null;
  agentRuns: AgentRunRecord[];
  /**
   * How many processes were killed in the tenant's own container because memory
   * ran out while the unit was running. The container's units share its memory, so
   * they can be another unit's. Absent when there were none, or nobody can tell.
   */
  memoryKills?: number;
  /** Absent when the unit had no pre-review. */
  preReview?: PreReviewResult;
  /**
   * The grade of the pull request the unit opened or pushed to, the highest one
   * when it graded several. Absent when it graded none.
   */
  risk?: RiskGradeResult;
};

/** Token sums over a window. A `null` the provider left is counted as nothing. */
export type HistoryTokens = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/**
 * Cost over a window, by {@link CostBasis}. The two are never added together:
 * one is money a key was billed, the other a list price nobody paid.
 */
export type HistoryCost = {
  api: number;
  subscriptionEstimate: number;
};

/**
 * The units one window holds, counted and summed — never averaged. A ratio a
 * renderer shows is two of these counts divided, which is formatting.
 */
export type HistoryWindow = {
  units: number;
  outcomes: Record<UnitRecordOutcome, number>;
  /** Units whose run quarantined them. */
  quarantined: number;
  costUsd: HistoryCost;
  /** Units none of whose agent runs reported a cost. */
  unitsWithoutCost: number;
  /** Units with at least one agent run whose usage is a lower bound. */
  unitsWithPartialUsage: number;
  tokens: HistoryTokens;
};

/**
 * A unit history summed over the last 24 hours and the last 7 days, by when
 * each unit started (#929, decisions in #918). The bootstrapper computes it
 * for each cell of the deployment report and for the fleet as a whole; a
 * reader renders it and never recomputes it.
 */
export type HistorySummary = {
  /** The moment both windows end at. */
  asOf: string;
  last24h: HistoryWindow;
  last7d: HistoryWindow;
};
