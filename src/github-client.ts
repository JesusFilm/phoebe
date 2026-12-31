import { execFileSync } from "node:child_process";
import { withBackoffSync, type SleepSync } from "./backoff.ts";
import {
  asBranchRef,
  asPrNumber,
  asSha,
  type BranchRef,
  type PrNumber,
  type Sha,
} from "./branded.ts";
import type { GitHubUser } from "./co-author.ts";
import { PR_SCOPED_KINDS, type PhoebeConfig } from "./config-schema.ts";
import {
  featureBranch,
  parseFeatureIssueNumber,
  type IntegrationPr,
  type IssueGraphNode,
} from "./feature-branch.ts";
import type { MergedMemberPr } from "./feature-closes.ts";
import {
  classifyGhError,
  describeGhError,
  GitHubRateLimitError,
  isTransientGhError,
} from "./gh-error.ts";
import { resolvePrScopeForKind, widestPrScope } from "./pr-scope.ts";
import {
  isCompletedBlockerIssue,
  isPrInScope,
  issueBranch,
  type PrScopeConfig,
  type BlockerPrState,
  type Issue,
  type ReviewThread,
  type WorkflowRunItem,
} from "./orchestrator.ts";
import type { PauseThreadComment } from "./paused-github.ts";
import {
  issueContentBaseline,
  parseUnitTimeoutMarker,
  PHOEBE_QUARANTINE_LABEL,
} from "./quarantine.ts";

const CHILD_PROCESS_TIMEOUT_MS = 120_000;
const CHILD_PROCESS_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const MERGEABLE_RETRY_MS = 5_000;
const MERGEABLE_RETRY_COUNT = 3;
const TRANSIENT_RETRY_SCHEDULE_MS = [2_000, 8_000];
const OBSERVED_PRS_PER_QUERY = 10;
const DISCOVERY_PRS_PER_QUERY = 25;
const BRANCH_PRS_PER_QUERY = 50;
const MERGED_TITLE_POOLS = [100, 1000];
const RUNS_PER_SEARCH = 1_000;

function wholeSecond(ms: number): number {
  return Math.floor(ms / 1_000) * 1_000;
}

function searchTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

const GRADE_FIELDS = "number,headRefName,baseRefName,body,labels";

type GhGradeFacts = {
  number: number;
  headRefName: string;
  baseRefName: string;
  body: string | null;
  labels: Array<{ name: string }>;
};

function toGradeFacts(pr: GhGradeFacts): PrGradeFacts {
  return {
    number: asPrNumber(pr.number),
    headRefName: asBranchRef(pr.headRefName),
    baseRefName: asBranchRef(pr.baseRefName),
    body: pr.body ?? "",
    labels: pr.labels.map((label) => label.name),
  };
}

function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size));
  return chunks;
}

/**
 * Which GitHub object a write addresses — `gh issue …` vs `gh pr …`. Deliberately
 * not called a "kind": that word is taken by the work kinds (GLOSSARY.md), and a
 * `conflicts` unit and a `checks` unit are both a `pr` here.
 */
export type UnitTarget = { objectType: "issue" | "pr"; id: number };

/** An issue or PR as a paused unit's answer scan reads it. */
export type PauseThread = {
  state: "open" | "closed";
  labels: string[];
  /** Comments created or edited at or after the `since` the read was given, oldest first. */
  comments: PauseThreadComment[];
};

/**
 * An open PR inside this tenant's configured scope. `authorLogin` is `null` when
 * the PR has no author — a deleted account, which `gh` reports as an empty login.
 */
export type OpenPhoebePr = {
  number: PrNumber;
  headRefName: BranchRef;
  authorLogin: string | null;
};

/**
 * One of Phoebe's own open PRs, whatever `prScope` says: its head is on
 * `branchPrefix`, it is not from a fork, and it lacks `prOptOutLabel`. The
 * title sweep reads these.
 */
export type OwnOpenPr = {
  number: PrNumber;
  title: string;
  headRefName: BranchRef;
  body: string;
};

/**
 * What came of asking GitHub to stack a PR natively. `stacked: false` is an
 * outcome, not an error: the Stacks API is a public preview (2026-07) and a
 * host without it answers 404 — the caller falls back to the banner flow.
 */
export type StackPrOutcome =
  | { stacked: true; stackNumber: number }
  | { stacked: false; reason: string };

/**
 * What came of asking GitHub to remove a PR from its native stack.
 * `unstacked: false` with `reason: "not-in-stack"` is the normal result for a
 * PR that was never stacked or was already removed; other reasons are errors.
 */
export type UnstackPrOutcome =
  | { unstacked: true; stackNumber: number }
  | { unstacked: false; reason: string };

/**
 * An open integration PR sitting on a feature branch, as the `Closes` sweep
 * reads it: the PR to edit, the feature whose members it collects, and the body
 * the sweep maintains one block of.
 */
export type FeatureIntegrationPr = {
  number: PrNumber;
  /** The feature's parent issue number, read back out of the head branch. */
  featureIssueNumber: number;
  body: string;
  /** Label names, read so `prOptOutLabel` here can take the whole feature out of janitor scope. */
  labels: readonly string[];
};

/**
 * An open Phoebe PR whose base targets another Phoebe issue branch — a PR in a
 * native stack. Returned by `listNativelyStackedPrs` for the stale-stack sweep.
 */
export type StackedPhoebePr = {
  number: PrNumber;
  headRefName: BranchRef;
  /** The Phoebe issue branch this PR sits on top of in the stack. */
  baseRefName: BranchRef;
};

export type PrMergeInfo = {
  number: PrNumber;
  headRefName: BranchRef;
  /**
   * The branch this PR merges into. For an ordinary PR and for a feature's
   * integration PR that is the default branch; for a feature member it is the
   * feature branch (#392). Every catch-up merge reads it rather than assuming
   * the default branch.
   */
  baseRefName: BranchRef;
  headRefOid: Sha;
  mergeable: string;
  mergeStateStatus: string;
};

/** What the janitors read about one open PR to decide whether it needs work. */
export type PrDiscoveryFacts = {
  mergeInfo: PrMergeInfo;
  /** Every comment body, oldest first. `null` when the PR has more than the query reads. */
  commentBodies: string[] | null;
  /** Every review thread. `null` when the PR has more than the query reads. */
  reviewThreads: ReviewThread[] | null;
};

/** One PR as risk grading reads it (#1184). */
export type PrGradeFacts = {
  number: PrNumber;
  headRefName: BranchRef;
  baseRefName: BranchRef;
  body: string;
  labels: string[];
};

/**
 * One comment on an issue or PR. `authorLogin` is in {@link restLogin}'s form,
 * so an App's comments read `slug[bot]` and compare equal to Phoebe's own login
 * whichever API they came from. A deleted account has no login, which reads
 * here as `null`: nobody's login, so it can never compare equal to Phoebe's own
 * (which is always a resolved, non-empty string wherever the two meet). The
 * placeholder `""` this used to carry could not make that promise — it read as a
 * login, and an unresolved Phoebe login was the same `""`.
 */
export type GhComment = {
  body: string;
  createdAt: string;
  authorLogin: string | null;
  /** The comment's page on GitHub, when the read carried it. */
  url?: string;
};

/** An issue's state as GitHub reports it: open, or closed with a reason. */
export type IssueStateInfo = {
  state: "open" | "closed";
  stateReason: "completed" | "not_planned" | "reopened" | "duplicate" | null;
  closedAt: string | null;
};

/** One native sub-issue of an issue, as `listSubIssues` returns it. */
export type SubIssue = { number: number; title: string; state: "open" | "closed" };

/** One search hit for `listIssuesMentioning`: the body carries whatever marker the caller reads. */
export type MentioningIssue = IssueStateInfo & {
  number: number;
  title: string;
  body: string;
  /** The label names the issue wears. */
  labels: string[];
};

/** One search hit for `listPrsMentioning`. A closed PR is either merged or abandoned. */
export type MentioningPr = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  /** When it closed or merged; null while open. */
  closedAt: string | null;
};

export type UnitTimeoutInputs = {
  /** Comments (body + createdAt + authorLogin), oldest-first — fed to `decideTimeoutRecord`. */
  comments: GhComment[];
  /** Extra external-activity instant (a PR head push), or null — a further reset signal. */
  extraActivityAt: string | null;
  /** Recorded in the escalation comment for the future auto-un-stick sweep. */
  baseline: string;
};

export type QuarantinedUnit = {
  target: UnitTarget;
  /** The unit's content right now — a PR head SHA, or an issue body fingerprint. */
  currentBaseline: string;
  comments: Array<{ body: string; createdAt: string }>;
};

/** A merged PR as `phoebe bench select` lists them (#939). */
export type MergedPrRef = { number: PrNumber; headRefName: BranchRef; mergedAt: string };

/** One commit on a PR, with the git identity that authored it. */
export type PrCommitAuthor = {
  oid: Sha;
  authorName: string;
  authorEmail: string;
};

/** What `phoebe bench select` reads about one PR to decide whether it is a fixture. */
export type BenchPrFacts = {
  number: PrNumber;
  /** ISO; when the PR opened. */
  createdAt: string;
  merged: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: Sha;
  /** `null` until the PR merged. */
  mergeCommitOid: Sha | null;
  body: string;
  /** The issues the PR closes on merge. */
  closingIssues: number[];
  /** Oldest first. */
  commits: PrCommitAuthor[];
  /** The PR holds more commits than were read. */
  commitsTruncated: boolean;
  /** The PR's conversation comments, as far as one page reads. */
  commentBodies: string[];
  /** Someone (or the engine's unstack) moved the PR's base after it opened. */
  baseRefChanged: boolean;
};

/** What `phoebe bench select` reads about one issue: the snapshot, and its history. */
export type BenchIssueFacts = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  /** Every label the issue was ever given, from its timeline. */
  labelsEverAdded: string[];
  /** Every comment, oldest first. */
  comments: GhComment[];
};

/** An issue as a prompt shows it: comment bodies only, oldest first. */
export type IssueText = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  comments: string[];
};

/** A PR as a prompt shows it. */
export type PrText = {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
};

/**
 * An open PR carrying a label, as the bench kind lists the PRs a person asked it
 * to measure (#989). Any author and any base: the label is the whole filter.
 */
export type LabeledPr = {
  number: PrNumber;
  title: string;
  headRefName: BranchRef;
  headSha: Sha;
  labels: string[];
};

/** A PR a branch has had, as the observer matches a unit record to one (#935). */
export type BranchPr = { number: PrNumber; createdAt: string; closedAt: string | null };

/** One commit on a PR as the observer reads it: who wrote it, and whether it is a merge. */
export type ObservedCommit = PrCommitAuthor & { parents: number };

/** What the observer reads about one PR to flag the units that worked it (#935). */
export type ObservedPr = {
  number: PrNumber;
  state: "open" | "closed" | "merged";
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  headRefName: BranchRef;
  mergeCommitOid: Sha | null;
  body: string;
  labels: string[];
  /** The issues the PR closes on merge. */
  closingIssues: number[];
  /** Reviews whose state is CHANGES_REQUESTED. */
  changesRequested: number;
  reviewThreads: number;
  /** Oldest first, as far as one page reads. */
  commits: ObservedCommit[];
  commitsTruncated: boolean;
};

/** A pull request whose title starts "Revert", from one search. */
export type RevertPr = {
  number: PrNumber;
  title: string;
  body: string;
  headRefName: string;
  merged: boolean;
};

/** One GitHub Actions run on a branch, latest attempt only. */
export type BranchWorkflowRun = {
  name: string;
  headSha: Sha;
  /** `null` while the run is still going. */
  conclusion: string | null;
  createdAt: string;
};

/** One GitHub Actions run, as its latest attempt left it. */
export type WorkflowRun = {
  id: number;
  /** The workflow's name. */
  name: string;
  /** `null` when GitHub names none. A merge queue run is on a `gh-readonly-queue/…` branch. */
  headBranch: string | null;
  headSha: Sha;
  /** Whether the head is in another repository. A head whose repository is gone reads as a fork. */
  fromFork: boolean;
  status: string;
  /** `null` while the run is still going. */
  conclusion: string | null;
  /** The number of the latest attempt, from 1. */
  attempt: number;
  /** When the first attempt started, whatever was re-run since. */
  createdAt: string;
};

/** One job of one attempt of a run. */
export type WorkflowJob = {
  id: number;
  name: string;
  attempt: number;
  /** `null` while the job is still going. */
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  url: string;
};

/** An open issue that a text search found. */
export type NamingIssue = {
  number: number;
  title: string;
  body: string;
  /** `slug[bot]` for an App, `null` for a deleted account. */
  authorLogin: string | null;
};

export type GitHubClient = {
  listReadyIssues(): Issue[];
  listResearchIssues(): Issue[];
  /** Open issues carrying `label` — the general listing custom issue-keyed
   *  producers build on; the two methods above are its fixed-label views. */
  listLabeledIssues(label: string): Issue[];
  issueBody(issueNumber: number): string;
  /** What a prompt shows of an issue, in one fresh read. */
  issueText(issueNumber: number): IssueText;
  /** What a prompt shows of a PR, in one fresh read. */
  prText(prNumber: PrNumber): PrText;
  /** Up to `limit` merged PRs on Phoebe's branch prefix, in GitHub's search order. */
  recentPhoebePrs(limit: number): Array<{ number: number; title: string }>;
  blockerPrState(blockerIssueNumber: number): BlockerPrState;
  /**
   * One issue as the feature-membership walk reads it (#341): its labels, body,
   * open/closed state, and its native sub-issue parent. REST rather than
   * `gh issue view` — the parent link is `parent_issue_url` on the REST payload
   * and `--json` exposes no field for it.
   */
  issueGraphNode(issueNumber: number): IssueGraphNode;
  /**
   * Make `childNumber` a native sub-issue of `parentNumber`, both in this
   * repository. A link that is already there is left alone. A child that has
   * another parent is an error.
   */
  addSubIssue(parentNumber: number, childNumber: number): void;
  /** An issue's native sub-issues in this repository, open and closed. */
  listSubIssues(parentNumber: number): SubIssue[];
  /**
   * Record, as a native issue dependency, that `issueNumber` is blocked by
   * `blockerNumber`, both in this repository. An edge that is already there is
   * left alone. Selection does not read these edges: it reads the
   * `Blocked by #N` line in the issue's body.
   */
  addBlockedBy(issueNumber: number, blockerNumber: number): void;
  /**
   * The PR on a feature's integration branch, or `null` when there is none yet.
   * An open one always wins: a feature is live while a PR on its branch is open,
   * whatever closed PRs the branch accumulated before it.
   */
  featureIntegrationPr(featureIssueNumber: number): IntegrationPr | null;
  /**
   * Ensure the feature integration branch exists on origin. When it does not,
   * seed it with one empty commit over `origin/<defaultBranch>`'s tree — GitHub
   * refuses a pull request between two refs at the same commit, and the draft
   * integration PR opens before any member lands. Idempotent: an existing
   * branch is used as-is, and a "Reference already exists" race is swallowed.
   */
  createFeatureBranch(featureIssueNumber: number): void;
  /**
   * Ensure the draft integration PR for a feature exists; create it when it
   * does not. Idempotent: checks for an existing open PR on the branch first.
   * Phoebe never undrafts, merges, or closes this PR — those are human acts.
   */
  ensureDraftIntegrationPr(featureIssueNumber: number, featureIssueTitle: string): void;
  /**
   * Every open PR whose head is a feature integration branch — one entry per
   * live feature, whatever state its members are in. The `Closes` sweep's
   * starting point.
   */
  listFeatureIntegrationPrs(): FeatureIntegrationPr[];
  /**
   * The member PRs that have merged into a feature's branch. Merged only:
   * a member PR closed unmerged put no work on the branch, so it earns no
   * `Closes` line.
   */
  listMergedMemberPrs(featureIssueNumber: number): MergedMemberPr[];

  /**
   * Every open PR the janitors may work: the ones based on `defaultBranch`,
   * plus the members of each live feature branch — one listing per feature, all
   * of them through the same `isPrInScope` filter.
   */
  listOpenPhoebePrs(): OpenPhoebePr[];
  /**
   * Open PRs carrying `label` and none of `without`, oldest first, whatever
   * `prScope` says. The 100-PR limit applies after `without` is filtered out.
   */
  listLabeledPrs(label: string, without?: readonly string[]): LabeledPr[];
  /**
   * A PR's merge state, read fresh every call. The cycle client's `mergeInfo` is
   * the one to use during discovery; this is for the re-check after an agent has
   * run, where a memo taken before the run would answer the wrong question.
   */
  currentMergeInfo(prNumber: PrNumber): PrMergeInfo;
  /**
   * The facts of many PRs at once, one query per 25. A PR GitHub no longer has is
   * left out. CI state is not among them: a fine-grained PAT cannot read it over
   * GraphQL, so it stays with `commitCheckItems`.
   */
  prDiscoveryFacts(prNumbers: readonly PrNumber[]): Map<PrNumber, PrDiscoveryFacts>;
  /** Every comment body on a PR, oldest first — the raw input to every watermark parse. */
  prCommentBodies(prNumber: PrNumber): string[];
  commitCheckItems(headSha: Sha): WorkflowRunItem[];
  /** Every review thread on a PR — paginated internally, so callers see one list. */
  reviewThreads(prNumber: PrNumber): ReviewThread[];
  reviewSummaryComments(prNumber: PrNumber): GhComment[];
  /** The open PR on this issue's Phoebe branch, or null when there is none. */
  findIssuePr(issueNumber: number): PrNumber | null;
  createPr(opts: { head: BranchRef; base: string; title: string; body: string }): void;
  /**
   * `createPr` for a caller that needs the new PR's number, read off the URL
   * `gh pr create` prints. Never retried, like `createIssue`: a create that
   * succeeded and then failed to answer would be retried into a second PR.
   */
  createPullRequest(opts: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft?: boolean;
  }): PrNumber;
  /**
   * Put a PR into its blocker PR's native stack — joining the blocker's
   * existing stack, or founding one (blocker at the bottom) when it has none.
   * Never throws: an unavailable Stacks API is a `stacked: false` outcome.
   */
  stackPrOnto(prNumber: PrNumber, blockerPrNumber: PrNumber): StackPrOutcome;
  /** Rewrite a PR's base branch (`gh pr edit --base`). */
  retargetPr(prNumber: PrNumber, base: string): void;
  /**
   * Open Phoebe PRs whose base is another Phoebe issue branch — the ones that
   * are natively stacked and have not yet been retargeted to the default branch.
   * Used by the stale-stack sweep to find PRs whose blocker completed without
   * merging.
   */
  listNativelyStackedPrs(): StackedPhoebePr[];
  /**
   * Remove a PR from its native stack. Returns the stack number when the PR was
   * in a stack and was removed, or a reason when it was not.
   * Never throws: an unavailable Stacks API is an `unstacked: false` outcome.
   */
  unstackPr(prNumber: PrNumber): UnstackPrOutcome;

  listQuarantinedIssues(): QuarantinedUnit[];
  listQuarantinedPrs(): QuarantinedUnit[];
  /** When `phoebe:quarantined` last went onto the unit, or `null` when no label event says. */
  quarantineLabelledAt(target: UnitTarget): string | null;
  issueTimeoutInputs(issueNumber: number): UnitTimeoutInputs;
  prTimeoutInputs(prNumber: PrNumber): UnitTimeoutInputs;

  /** Replace a PR's body wholesale (`gh pr edit --body-file -`). */
  updatePrBody(prNumber: PrNumber, body: string): void;
  /** A PR's body, read fresh. */
  prBody(prNumber: PrNumber): string;
  /** What a risk grade reads and rewrites on an open PR, in one fresh read. */
  prGradeFacts(prNumber: PrNumber): PrGradeFacts;
  /** {@link prGradeFacts} for every open PR whose head is `branch` in this repository, not a fork's. */
  branchGradeFacts(branch: BranchRef): PrGradeFacts[];
  /** A PR's title, read fresh. */
  prTitle(prNumber: PrNumber): string;
  /** Replace a PR's title (`gh pr edit --title`), leaving everything else alone. */
  retitlePr(prNumber: PrNumber, title: string): void;
  /** Phoebe's own open PRs, drafts included, read from up to 1000 open PRs. */
  listOwnOpenPrs(): OwnOpenPr[];
  /**
   * The titles of the `limit` most recently merged PRs not on Phoebe's branch
   * prefix, newest merge first, picked from the 100 merged PRs updated last,
   * or the last 1000 when Phoebe's own PRs fill too much of the first 100. A
   * merge updates a PR, so a long-lived PR merged today is among them.
   */
  recentMergedPrTitles(limit: number): string[];
  postPrComment(prNumber: PrNumber, body: string): void;
  /**
   * Captured, so a failure carries gh's stderr and `isCommentRefusedError` can
   * tell a refusal from a bad moment. Never retried: a post whose reply was lost
   * may have landed. Returns the comment's page on GitHub, when gh printed it.
   */
  postUnitComment(target: UnitTarget, body: string): string | undefined;
  /**
   * Add `label` to an issue or PR. Captured exec, like `addIssueLabel`, so the
   * caller can tell a missing label apart — the quarantine write goes through
   * `addUnitLabelCreatingIfMissing` (src/labels.ts) on this (#823).
   */
  addUnitLabel(target: UnitTarget, label: string): void;
  removeQuarantineLabel(target: UnitTarget): void;
  /** Remove `label` from an issue or PR. */
  removeUnitLabel(target: UnitTarget, label: string): void;
  /** Current label names on an issue, fetched fresh. Used by `claimIssue` to detect a prior claim. */
  issueLabels(issueNumber: number): string[];
  addIssueLabel(issueNumber: number, label: string): void;
  /** Remove `label` from an issue. */
  removeIssueLabel(issueNumber: number, label: string): void;
  /**
   * Create `label` in the repository, yellow (`FBCA04`) like every marker
   * Phoebe owns, with `description` as the text a human reads beside it.
   * Called only after a `isLabelNotFoundError`, to self-heal a label the repo
   * has never seen before retrying the add — see src/labels.ts.
   */
  createLabel(name: string, description: string): void;
  /**
   * Open a new issue and return its number. Labels are not applied here:
   * a caller that wants them uses `addLabelCreatingIfMissing` (src/labels.ts)
   * so a label the repository has never seen is created rather than refused.
   */
  createIssue(opts: { title: string; body: string }): number;
  /** Replace an issue's body wholesale. */
  updateIssueBody(issueNumber: number, body: string): void;
  /**
   * Close an issue, as completed or as not planned. Only for an issue a
   * dependency detector filed and has since emptied or dismissed (ADR 0005);
   * every other close is a person's.
   */
  closeIssue(issueNumber: number, reason: "completed" | "not planned"): void;
  /** An issue's current state and close reason, fetched fresh. */
  issueState(issueNumber: number): IssueStateInfo;
  /** Every comment body on an issue, oldest first. */
  issueCommentBodies(issueNumber: number): string[];
  /**
   * An issue or PR's state, labels, and the comments touched since `since`,
   * with each author's association to the repository: what a paused unit's
   * GitHub answer scan reads each pass.
   */
  pauseThread(target: UnitTarget, since: string): PauseThread;
  /** An issue or PR's title, read fresh. */
  unitTitle(target: UnitTarget): string;
  /**
   * Every issue (never a PR) of this repository whose body mentions `text`,
   * across all states, newest first — the one read a body-marker watermark
   * needs per cycle. Full-text search, so `text` should be one distinctive
   * token; the caller parses the marker out of each body.
   */
  listIssuesMentioning(text: string): MentioningIssue[];
  /**
   * The issues among the 100 newest issues and PRs, open and closed, with no search behind it: a read
   * that sees an issue the moment it exists, where `listIssuesMentioning` can
   * lag it.
   */
  listNewestIssues(): Array<{ number: number; body: string }>;
  /**
   * Every PR of this repository whose body mentions `text`, across all states,
   * newest first: `listIssuesMentioning`'s twin for a marker a PR body carries.
   */
  listPrsMentioning(text: string): MentioningPr[];

  /**
   * Phoebe's own login. `envLogin` (PHOEBE_GH_LOGIN) wins whenever it is set —
   * `gh api user` 403s under an installation token, so the call is a fallback
   * for the PAT arm, never the primary source.
   */
  resolveLogin(envLogin: string | undefined): string;
  /**
   * The author login on the newest comment that carries a phoebe-unit-timeout
   * marker anywhere in this repo — Phoebe's clearest historical fingerprint.
   * Used at boot to check for login identity drift (#346). Returns `null` when
   * no such comment exists or the comment's author account was deleted.
   */
  newestUnitMarkerAuthor(): string | null;
  issueAuthorLogin(issueNumber: number): string | null;
  lookupUser(login: string): GitHubUser;

  /**
   * Merged PRs, newest merge first, at most `limit` read. `since` (a
   * `YYYY-MM-DD` date) keeps only PRs merged on or after it.
   */
  listMergedPrs(opts: { since: string | null; limit: number }): MergedPrRef[];
  /** Every merged PR whose head was `branch`, newest merge first. */
  mergedPrsForBranch(branch: BranchRef): MergedPrRef[];
  benchPrFacts(prNumber: PrNumber): BenchPrFacts;
  benchIssueFacts(issueNumber: number): BenchIssueFacts;

  /** The PRs each branch has had, newest first. Up to 50 branches per GraphQL query. */
  branchPrs(branches: readonly string[]): Map<string, BranchPr[]>;
  /** What became of each PR, ten per GraphQL query. A number GitHub does not know is left out. */
  observedPrs(numbers: readonly number[]): ObservedPr[];
  /** PRs titled "Revert …" created on or after `since` (`YYYY-MM-DD`), one search. */
  revertPrs(since: string): RevertPr[];
  /** Every Actions run on `branch`, newest first, as far as one page of 100 reads. */
  branchWorkflowRuns(branch: string): BranchWorkflowRun[];
  /**
   * Every Actions run created from `from` to `to`, both included and read to
   * the second. GitHub returns at most 1,000 runs per search, so a period with
   * more is read in several.
   */
  workflowRuns(period: { from: Date; to: Date }): WorkflowRun[];
  /** The jobs of every attempt of a run. */
  workflowJobs(runId: number): WorkflowJob[];
  /** One job's log as plain text. Throws when it has expired. */
  jobLog(jobId: number): string;
  /** Up to 100 open issues whose title or body names `text`, newest first, one search. */
  openIssuesNaming(text: string): NamingIssue[];
  /**
   * Up to 30 open issues that contain every word of `words`, in any order, in
   * the title, body or comments, best match first. Each word is searched for as
   * text, so a qualifier such as `repo:` cannot widen the search.
   */
  openIssuesMatching(words: string): NamingIssue[];

  forCycle(): CycleGitHubClient;
};

/**
 * The client scoped to one poll. Adds the memo that used to be a hand-threaded
 * `CycleCache`: its lifetime is this object's lifetime, so there is no
 * `beginCycle()` to forget and no way to read one cycle's answers in the next.
 */
export type CycleGitHubClient = Omit<
  GitHubClient,
  "listOpenPhoebePrs" | "currentMergeInfo" | "forCycle"
> & {
  /** `listOpenPhoebePrs`, listed once per cycle. */
  openPrs(): OpenPhoebePr[];
  /** Merge state, memoized for this cycle and retried while GitHub says UNKNOWN. */
  mergeInfo(prNumber: PrNumber): Promise<PrMergeInfo>;
};

type GhAuthor = { login: string; __typename?: string; is_bot?: boolean };

/**
 * An author's login in the form REST gives it, which is the form Phoebe's own
 * login takes. GitHub names one App account three ways: `slug[bot]` over REST,
 * a bare `slug` over GraphQL, and `app/slug` from `gh … --json author`. Only an
 * author GitHub itself marks as a bot is rewritten, so a person whose username
 * equals an App's slug keeps their own login and never reads as that App.
 */
export function restLogin(author: GhAuthor | null | undefined): string | null {
  if (!author?.login) return null;
  const isBot = author.__typename === "Bot" || author.is_bot === true;
  if (!isBot) return author.login;
  return `${author.login.replace(/^app\//, "").replace(/\[bot\]$/, "")}[bot]`;
}

type RawMergeInfo = {
  number: number;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  mergeable: string;
  mergeStateStatus: string;
};

function toMergeInfo(raw: RawMergeInfo): PrMergeInfo {
  return {
    number: asPrNumber(raw.number),
    headRefName: asBranchRef(raw.headRefName),
    baseRefName: asBranchRef(raw.baseRefName),
    headRefOid: asSha(raw.headRefOid),
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
  };
}

const REVIEW_THREAD_FIELDS =
  "isResolved isOutdated comments(first:30) { nodes { createdAt author { __typename login } } }";

type RawReviewThread = {
  isResolved: boolean;
  isOutdated: boolean;
  comments: { nodes: Array<{ createdAt: string; author: GhAuthor | null }> };
};

function toReviewThread(raw: RawReviewThread): ReviewThread {
  return {
    isResolved: raw.isResolved,
    isOutdated: raw.isOutdated,
    comments: raw.comments.nodes.map((comment) => ({
      createdAt: comment.createdAt,
      authorLogin: restLogin(comment.author),
    })),
  };
}

const LABELLED_EVENTS_QUERY = `query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    issueOrPullRequest(number:$number) {
      ... on Issue { timelineItems(last:100, itemTypes:[LABELED_EVENT]) { nodes { ...labelled } } }
      ... on PullRequest { timelineItems(last:100, itemTypes:[LABELED_EVENT]) { nodes { ...labelled } } }
    }
  }
}
fragment labelled on LabeledEvent { createdAt label { name } }`;

const THREAD_COMMENTS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String) {
  repository(owner:$owner,name:$repo) {
    issueOrPullRequest(number:$number) {
      ... on Issue { comments(first:100, after:$endCursor) { ...page } }
      ... on PullRequest { comments(first:100, after:$endCursor) { ...page } }
    }
  }
}
fragment page on IssueCommentConnection {
  pageInfo { hasNextPage endCursor }
  nodes { body createdAt url author { __typename login } }
}`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The issue number in a REST `parent_issue_url`, or `null` when there is no
 * parent. A parent in another repository also reads as `null`: Phoebe works one
 * repo, so it could neither branch from nor open a PR against the other one,
 * and treating that link as membership would route work onto a branch that does
 * not exist here.
 */
export function parseParentIssueUrl(
  url: string | null | undefined,
  repoSlug: string,
): number | null {
  if (!url) {
    return null;
  }
  const match = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url);
  if (!match || match[1]!.toLowerCase() !== repoSlug.toLowerCase()) {
    return null;
  }
  return Number(match[2]);
}

/**
 * The integration PR among the PRs a feature branch has carried: the open one
 * if there is one, else the newest. `gh` reports states as OPEN/CLOSED/MERGED.
 */
export function pickIntegrationPr(
  rows: ReadonlyArray<{ number: number; state: string }>,
): IntegrationPr | null {
  const byNewest = [...rows].sort((a, b) => b.number - a.number);
  const chosen = byNewest.find((row) => row.state.toUpperCase() === "OPEN") ?? byNewest[0];
  if (!chosen) {
    return null;
  }
  const state = chosen.state.toUpperCase();
  return {
    number: asPrNumber(chosen.number),
    state: state === "OPEN" || state === "MERGED" ? state : "CLOSED",
  };
}

/**
 * How the client spawns `gh`. Internal: it is not reachable through
 * `GitHubClient`, and only src/github-client.test.ts substitutes it — the loop's
 * tests double the interface above, where no argv exists to get wrong.
 *
 * `inherit` streams the child's output to the engine's own stdio and yields no
 * captured stdout; without it the call is captured and its stderr is available
 * on the thrown error for classification.
 */
export type GhExecutor = (
  args: readonly string[],
  opts?: { input?: string; inherit?: boolean },
) => string;

/**
 * The real executor: `gh` as a child process with `env`. Captured by default;
 * `inherit` streams output through. `input` is forwarded on both paths.
 */
export function createGhExecutor(env: NodeJS.ProcessEnv): GhExecutor {
  return (args, opts) => {
    if (opts?.inherit) {
      execFileSync("gh", [...args], {
        env,
        stdio: opts.input !== undefined ? ["pipe", "inherit", "inherit"] : "inherit",
        timeout: CHILD_PROCESS_TIMEOUT_MS,
        ...(opts.input !== undefined ? { input: opts.input } : {}),
      });
      return "";
    }
    return execFileSync("gh", [...args], {
      env,
      encoding: "utf8",
      timeout: CHILD_PROCESS_TIMEOUT_MS,
      maxBuffer: CHILD_PROCESS_MAX_BUFFER_BYTES,
      stdio: ["pipe", "pipe", "pipe"],
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
    }) as unknown as string;
  };
}

function tryFetchRateLimitReset(resource: "graphql" | "core", exec: GhExecutor): Date | null {
  try {
    type RateLimitResponse = {
      resources: { core: { reset: number }; graphql: { reset: number } };
    };
    const data = JSON.parse(exec(["api", "rate_limit"])) as RateLimitResponse;
    const epoch = data.resources[resource].reset;
    const d = new Date(epoch * 1000);
    return isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

function rethrowAsGhError(error: unknown, ghArgs: readonly string[], exec: GhExecutor): never {
  const c = classifyGhError(error, ghArgs);
  if (c !== null) {
    if (c.kind === "rate-limit") {
      const resetAt = c.resource ? tryFetchRateLimitReset(c.resource, exec) : null;
      throw new GitHubRateLimitError({ ...c, resetAt });
    }
    throw new Error(describeGhError(c));
  }
  throw error instanceof Error ? error : new Error(String(error));
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type CreateGitHubClientOptions = {
  /**
   * This tenant's resolved config — the source of `repoSlug`, the work labels,
   * the PR base and the scope the shared PR listing filters on. Note that one
   * pure helper the client calls (`issueBranch`) still reads the
   * `resolved-config.ts` Proxy for `branchPrefix` rather than this value; in
   * production they are the same object. `main.ts` no longer reads the Proxy
   * (#280); orchestrator.ts is what keeps it alive.
   */
  config: PhoebeConfig;
  /**
   * Environment handed to every `gh` child. Pass the live `process.env` (or a
   * superset of it): the loop rewrites `GH_TOKEN` in place on each credential
   * lease, and `gh` needs the ambient `PATH`/`HOME` to run and find its config.
   */
  env: NodeJS.ProcessEnv;
  /**
   * The engine's stdout tag (#418), so this client's own warnings are as
   * attributable as the loop's. Passed in because the tag names the process —
   * tenant *and* pipeline — and this module only knows the tenant. Defaults to
   * the bare tag for the non-engine callers (`phoebe doctor`, tests).
   */
  tag?: string;
  /**
   * Internal seam for src/github-client.test.ts. Not part of `GitHubClient` and
   * not for production callers: the whole point of the interface above is that
   * a caller never has to know a subprocess is involved.
   */
  internal?: { exec?: GhExecutor; sleep?: (ms: number) => Promise<void>; sleepSync?: SleepSync };
};

export function createGitHubClient({
  config,
  env,
  tag,
  internal,
}: CreateGitHubClientOptions): GitHubClient {
  const tagged = tag ?? "[phoebe]";
  const rawExec = internal?.exec ?? createGhExecutor(env);
  const sleep = internal?.sleep ?? defaultSleep;

  const exec: GhExecutor = (args, opts) => {
    if (opts?.inherit) {
      return rawExec(args, opts);
    }
    return withBackoffSync(() => rawExec(args, opts), {
      scheduleMs: TRANSIENT_RETRY_SCHEDULE_MS,
      isRetryable: isTransientGhError,
      onRetry: (error, delayMs, retry) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `${tagged} Transient GitHub failure on \`gh ${args[0] ?? ""}\` — retrying in ${delayMs / 1000}s ` +
            `(retry ${retry}/${TRANSIENT_RETRY_SCHEDULE_MS.length}): ${message}`,
        );
      },
      ...(internal?.sleepSync ? { sleepSync: internal.sleepSync } : {}),
    });
  };

  function ghJson<T>(args: readonly string[]): T {
    try {
      return JSON.parse(exec([...args, "-R", config.repoSlug])) as T;
    } catch (error) {
      rethrowAsGhError(error, args, exec);
    }
  }

  type SearchHit = {
    number: number;
    title?: string;
    body: string | null;
    state: "open" | "closed";
    state_reason?: IssueStateInfo["stateReason"];
    closed_at?: string | null;
    labels?: Array<{ name: string }>;
    pull_request?: { merged_at?: string | null };
  };

  function searchMentioning(text: string, type: "issue" | "pr"): SearchHit[] {
    const query = encodeURIComponent(`repo:${config.repoSlug} "${text}" in:body is:${type}`);
    const hits: SearchHit[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const result = ghApiJson<{ items: SearchHit[] }>(
        `search/issues?q=${query}&per_page=100&page=${page}&sort=created&order=desc`,
      );
      hits.push(
        ...result.items.filter((hit) => (hit.pull_request !== undefined) === (type === "pr")),
      );
      if (result.items.length < 100) break;
    }
    return hits;
  }

  function searchOpenIssues(terms: string, paging: string): NamingIssue[] {
    type Raw = {
      number: number;
      title: string;
      body: string | null;
      user: { login: string } | null;
    };
    const query = encodeURIComponent(`repo:${config.repoSlug} ${terms} is:issue is:open`);
    return ghApiJson<{ items: Raw[] }>(`search/issues?q=${query}&${paging}`).items.map((hit) => ({
      number: hit.number,
      title: hit.title,
      body: hit.body ?? "",
      authorLogin: hit.user?.login ?? null,
    }));
  }

  function ghApiJson<T>(endpoint: string, jq?: string): T {
    const args = ["api", endpoint, ...(jq !== undefined ? ["--jq", jq] : [])];
    try {
      return JSON.parse(exec(args)) as T;
    } catch (error) {
      rethrowAsGhError(error, args, exec);
    }
  }

  function ghGraphql<T>(query: string, vars: Record<string, string | number | null> = {}): T {
    const [owner, repo] = config.repoSlug.split("/");
    return ghGraphqlQuery<T>(query, { owner: owner ?? "", repo: repo ?? "", ...vars });
  }

  function ghGraphqlQuery<T>(query: string, vars: Record<string, string | number | null>): T {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [name, value] of Object.entries(vars)) {
      if (value === null) continue;
      args.push(typeof value === "number" ? "-F" : "-f", `${name}=${value}`);
    }
    try {
      return JSON.parse(exec(args)) as T;
    } catch (error) {
      rethrowAsGhError(error, ["api", "graphql"], exec);
    }
  }

  function searchWorkflowRuns(start: number, end: number): WorkflowRun[] {
    type Raw = {
      id: number;
      name: string | null;
      head_branch: string | null;
      head_sha: string;
      head: string | null;
      base: string;
      status: string;
      conclusion: string | null;
      run_attempt: number | null;
      created_at: string;
    };
    const period = encodeURIComponent(`${searchTime(start)}..${searchTime(end)}`);
    const runs: WorkflowRun[] = [];
    for (let page = 1; page <= RUNS_PER_SEARCH / 100; page += 1) {
      const rows = ghApiJson<Raw[]>(
        `repos/${config.repoSlug}/actions/runs?created=${period}&per_page=100&page=${page}`,
        "[.workflow_runs[] | {id, name, head_branch, head_sha, head: .head_repository.full_name, " +
          "base: .repository.full_name, status, conclusion, run_attempt, created_at}]",
      );
      runs.push(
        ...rows.map((row) => ({
          id: row.id,
          name: row.name ?? "",
          headBranch: row.head_branch,
          headSha: asSha(row.head_sha),
          fromFork: row.head !== row.base,
          status: row.status,
          conclusion: row.conclusion,
          attempt: row.run_attempt ?? 1,
          createdAt: row.created_at,
        })),
      );
      if (rows.length < 100) break;
    }
    return runs;
  }

  type GhMergedPr = { number: number; headRefName: string; mergedAt: string | null };

  function toMergedPrRefs(rows: readonly GhMergedPr[]): MergedPrRef[] {
    return rows
      .filter((row): row is GhMergedPr & { mergedAt: string } => typeof row.mergedAt === "string")
      .map((row) => ({
        number: asPrNumber(row.number),
        headRefName: asBranchRef(row.headRefName),
        mergedAt: row.mergedAt,
      }))
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
  }

  function ghWrite(args: readonly string[], opts?: { input?: string }): void {
    exec([...args, "-R", config.repoSlug], {
      inherit: true,
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
    });
  }

  type RestLinkedIssue = {
    id: number;
    number: number;
    title: string;
    state: "open" | "closed";
    repository_url: string;
  };

  function restIssue(issueNumber: number): RestLinkedIssue {
    return ghApiJson(`repos/${config.repoSlug}/issues/${issueNumber}`);
  }

  function linkedIssues(endpoint: string): RestLinkedIssue[] {
    const linked: RestLinkedIssue[] = [];
    for (let page = 1; ; page += 1) {
      const rows = ghApiJson<RestLinkedIssue[]>(
        `repos/${config.repoSlug}/issues/${endpoint}?per_page=100&page=${page}`,
      );
      linked.push(...rows);
      if (rows.length < 100) return linked;
    }
  }

  function ensureLink(opts: {
    exists: () => boolean;
    endpoint: string;
    payload: Record<string, number>;
  }): void {
    if (opts.exists()) return;
    const args = [
      "api",
      "--method",
      "POST",
      `repos/${config.repoSlug}/issues/${opts.endpoint}`,
      "--input",
      "-",
    ];
    try {
      exec(args, { input: JSON.stringify(opts.payload) });
    } catch (error) {
      if (!opts.exists()) rethrowAsGhError(error, args, exec);
    }
  }

  function listIssuesWithLabel(label: string): Issue[] {
    type GhIssue = Omit<Issue, "labels"> & { labels: Array<{ name: string }> };
    return ghJson<GhIssue[]>([
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      label,
      "--limit",
      "100",
      "--search",
      "sort:created-asc",
      "--json",
      "number,title,body,labels,createdAt",
    ]).map((row) => ({
      number: row.number,
      title: row.title,
      body: row.body,
      createdAt: row.createdAt,
      labels: row.labels.map((l) => l.name),
    }));
  }

  type RawComment = { body: string; createdAt: string; url?: string; author: GhAuthor | null };

  function toGhComments(comments: readonly RawComment[]): GhComment[] {
    return comments.map((c) => ({
      body: c.body,
      createdAt: c.createdAt,
      authorLogin: restLogin(c.author),
      ...(c.url !== undefined ? { url: c.url } : {}),
    }));
  }

  function threadComments(number: number): GhComment[] {
    const [owner, repo] = config.repoSlug.split("/");
    let lines: string;
    try {
      lines = exec([
        "api",
        "graphql",
        "--paginate",
        "-f",
        `query=${THREAD_COMMENTS_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `repo=${repo}`,
        "-F",
        `number=${number}`,
        "--jq",
        ".data.repository.issueOrPullRequest.comments.nodes[]",
      ]);
    } catch (error) {
      rethrowAsGhError(error, ["api", "graphql"], exec);
    }
    return toGhComments(
      lines
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as RawComment),
    );
  }

  function currentMergeInfo(prNumber: PrNumber): PrMergeInfo {
    return toMergeInfo(
      ghJson<RawMergeInfo>([
        "pr",
        "view",
        String(prNumber),
        "--json",
        "number,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus",
      ]),
    );
  }

  function pullRequestsByNumber<T>(
    numbers: readonly number[],
    perQuery: number,
    fields: string,
  ): T[] {
    type Raw = { data: { repository: Record<string, T | null> } };
    return chunksOf([...new Set(numbers)], perQuery).flatMap((chunk) => {
      const vars: Record<string, number> = {};
      const decls: string[] = ["$owner:String!", "$repo:String!"];
      const aliases = chunk.map((number, index) => {
        vars[`n${index}`] = number;
        decls.push(`$n${index}:Int!`);
        return `p${index}: pullRequest(number:$n${index}) { ...O }`;
      });
      const query =
        `query(${decls.join(",")}) {\n  repository(owner:$owner,name:$repo) {\n    ` +
        `${aliases.join("\n    ")}\n  }\n}\nfragment O on PullRequest {\n  ${fields}\n}`;
      const { repository } = ghGraphql<Raw>(query, vars).data;
      return chunk.flatMap((_number, index) => repository[`p${index}`] ?? []);
    });
  }

  type GraphQLReviewThreadsPage = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: RawReviewThread[];
          };
        };
      };
    };
  };

  function reviewThreads(prNumber: PrNumber): ReviewThread[] {
    const [owner, repo] = config.repoSlug.split("/");
    const threads: ReviewThread[] = [];
    let cursor: string | null = null;
    let hasNextPage = true;

    while (hasNextPage) {
      const afterArg = cursor ? `, after:"${cursor}"` : "";
      const query = `query($owner:String!,$repo:String!,$pr:Int!) {
  repository(owner:$owner,name:$repo) {
    pullRequest(number:$pr) {
      reviewThreads(first:100${afterArg}) {
        pageInfo { hasNextPage endCursor }
        nodes { ${REVIEW_THREAD_FIELDS} }
      }
    }
  }
}`;
      const graphqlArgs = [
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `repo=${repo}`,
        "-F",
        `pr=${prNumber}`,
      ];
      let rawPage: string;
      try {
        rawPage = exec(graphqlArgs);
      } catch (error) {
        rethrowAsGhError(error, ["api", "graphql"], exec);
      }
      const page = JSON.parse(rawPage) as GraphQLReviewThreadsPage;

      const pageThreads = page.data.repository.pullRequest.reviewThreads;
      threads.push(...pageThreads.nodes.map(toReviewThread));
      hasNextPage = pageThreads.pageInfo.hasNextPage;
      cursor = pageThreads.pageInfo.endCursor;
      if (!hasNextPage) {
        break;
      }
    }

    return threads;
  }

  const listingScope = scanScope();

  function scanScope(): PrScopeConfig {
    return {
      branchPrefix: config.branchPrefix,
      prScope: widestPrScope(
        [
          config.prScope,
          ...PR_SCOPED_KINDS.map((kind) =>
            resolvePrScopeForKind({
              kind,
              env,
              workKinds: config.workKinds,
              configValue: config.prScope,
            }),
          ),
        ],
        config.branchPrefix,
      ),
      draftPrs: config.draftPrs,
      prOptOutLabel: config.prOptOutLabel,
    };
  }

  function openPrsBasedOn(base: string): OpenPhoebePr[] {
    const scope = listingScope;
    type GhOpenPr = {
      number: number;
      headRefName: string;
      isDraft: boolean;
      isCrossRepository: boolean;
      labels: Array<{ name: string }>;
      author: GhAuthor | null;
    };
    return ghJson<GhOpenPr[]>([
      "pr",
      "list",
      "--base",
      base,
      "--state",
      "open",
      "--json",
      "number,headRefName,isDraft,isCrossRepository,labels,author",
      "--limit",
      "100",
    ])
      .filter((pr) =>
        isPrInScope(
          {
            headRefName: asBranchRef(pr.headRefName),
            isDraft: pr.isDraft,
            isCrossRepository: pr.isCrossRepository,
            labels: pr.labels.map((label) => label.name),
          },
          scope,
        ),
      )
      .map((pr) => ({
        number: asPrNumber(pr.number),
        headRefName: asBranchRef(pr.headRefName),
        authorLogin: restLogin(pr.author),
      }));
  }

  function liveFeatureBranches(): BranchRef[] {
    try {
      return client
        .listFeatureIntegrationPrs()
        .filter((pr) => !pr.labels.includes(config.prOptOutLabel))
        .map((pr) => featureBranch(pr.featureIssueNumber));
    } catch (error) {
      console.warn(
        `${tagged} Skipping feature-branch PRs this cycle — the integration PRs ` +
          `could not be listed: ${errorText(error)}`,
      );
      return [];
    }
  }

  const client: GitHubClient = {
    listReadyIssues: () => listIssuesWithLabel(config.readyLabel),

    listResearchIssues: () => listIssuesWithLabel(config.researchLabel),

    listLabeledIssues: listIssuesWithLabel,

    issueBody: (issueNumber) =>
      ghJson<{ body: string }>(["issue", "view", String(issueNumber), "--json", "body"]).body,

    issueText: (issueNumber) => {
      type Raw = {
        number: number;
        title: string;
        body: string | null;
        labels: Array<{ name: string }>;
        comments: Array<{ body: string }>;
      };
      const issue = ghJson<Raw>([
        "issue",
        "view",
        String(issueNumber),
        "--json",
        "number,title,body,labels,comments",
      ]);
      return {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        labels: issue.labels.map((label) => label.name),
        comments: issue.comments.map((comment) => comment.body),
      };
    },

    prText: (prNumber) => {
      const pr = ghJson<Omit<PrText, "body"> & { body: string | null }>([
        "pr",
        "view",
        String(prNumber),
        "--json",
        "number,title,body,headRefName,baseRefName,mergeable,mergeStateStatus",
      ]);
      return { ...pr, body: pr.body ?? "" };
    },

    recentPhoebePrs: (limit) =>
      ghJson<Array<{ number: number; title: string }>>([
        "pr",
        "list",
        "--state",
        "merged",
        "--search",
        `head:${config.branchPrefix}`,
        "--limit",
        String(limit),
        "--json",
        "number,title",
      ]),

    issueGraphNode: (issueNumber) => {
      type RestIssue = {
        number: number;
        title: string;
        state: string;
        body: string | null;
        labels: Array<{ name: string }>;
        parent_issue_url?: string | null;
        pull_request?: unknown;
      };
      const raw = ghApiJson<RestIssue>(`repos/${config.repoSlug}/issues/${issueNumber}`);
      return {
        number: raw.number,
        title: raw.title,
        labels: raw.labels.map((label) => label.name),
        body: raw.body ?? "",
        closed: raw.state.toLowerCase() === "closed",
        parentNumber: parseParentIssueUrl(raw.parent_issue_url, config.repoSlug),
        ...(raw.pull_request !== undefined ? { isPullRequest: true } : {}),
      };
    },

    addSubIssue: (parentNumber, childNumber) => {
      ensureLink({
        exists: () => client.issueGraphNode(childNumber).parentNumber === parentNumber,
        endpoint: `${parentNumber}/sub_issues`,
        payload: { sub_issue_id: restIssue(childNumber).id },
      });
    },

    listSubIssues: (parentNumber) =>
      linkedIssues(`${parentNumber}/sub_issues`)
        .filter((issue) =>
          issue.repository_url.toLowerCase().endsWith(`/repos/${config.repoSlug.toLowerCase()}`),
        )
        .map(({ number, title, state }) => ({ number, title, state })),

    addBlockedBy: (issueNumber, blockerNumber) => {
      const blocker = restIssue(blockerNumber);
      const endpoint = `${issueNumber}/dependencies/blocked_by`;
      ensureLink({
        exists: () => linkedIssues(endpoint).some((issue) => issue.id === blocker.id),
        endpoint,
        payload: { issue_id: blocker.id },
      });
    },

    featureIntegrationPr: (featureIssueNumber) =>
      pickIntegrationPr(
        ghJson<Array<{ number: number; state: string }>>([
          "pr",
          "list",
          "--head",
          featureBranch(featureIssueNumber),
          "--state",
          "all",
          "--json",
          "number,state",
          "--limit",
          "10",
        ]),
      ),

    createFeatureBranch: (featureIssueNumber) => {
      const branch = featureBranch(featureIssueNumber);
      const slug = config.repoSlug;
      type GitRef = { object: { sha: string } };
      type GitCommit = { tree: { sha: string } };
      type NewCommit = { sha: string };
      const ghErrorText = (error: unknown): string =>
        `${(error as { stderr?: string }).stderr ?? ""}\n${errorText(error)}`;

      const head = ghApiJson<GitRef>(`repos/${slug}/git/ref/heads/${config.defaultBranch}`);
      try {
        exec(["api", `repos/${slug}/git/ref/heads/${branch}`]);
        return;
      } catch (error) {
        if (!/\b404\b|Not Found/i.test(ghErrorText(error))) {
          throw error;
        }
      }

      const headCommit = ghApiJson<GitCommit>(`repos/${slug}/git/commits/${head.object.sha}`);
      const seed = JSON.parse(
        exec(["api", "--method", "POST", `repos/${slug}/git/commits`, "--input", "-"], {
          input: JSON.stringify({
            message:
              `Start the integration branch for feature #${featureIssueNumber}\n\n` +
              "An empty commit so the draft integration PR can open before any member lands.",
            tree: headCommit.tree.sha,
            parents: [head.object.sha],
          }),
        }),
      ) as NewCommit;
      try {
        exec(["api", "--method", "POST", `repos/${slug}/git/refs`, "--input", "-"], {
          input: JSON.stringify({ ref: `refs/heads/${branch}`, sha: seed.sha }),
        });
      } catch (error) {
        if (!/Reference already exists/i.test(ghErrorText(error))) {
          throw error;
        }
      }
    },

    ensureDraftIntegrationPr: (featureIssueNumber, featureIssueTitle) => {
      const existing = client.featureIntegrationPr(featureIssueNumber);
      if (existing && existing.state === "OPEN") {
        return;
      }
      ghWrite(
        [
          "pr",
          "create",
          "--head",
          featureBranch(featureIssueNumber),
          "--base",
          config.defaultBranch,
          "--title",
          featureIssueTitle,
          "--body-file",
          "-",
          "--draft",
        ],
        { input: `Part of #${featureIssueNumber}.` },
      );
    },

    listFeatureIntegrationPrs: () => {
      type GhPr = {
        number: number;
        headRefName: string;
        body: string | null;
        isCrossRepository: boolean;
        labels: Array<{ name: string }>;
      };
      return ghJson<GhPr[]>([
        "pr",
        "list",
        "--state",
        "open",
        "--base",
        config.defaultBranch,
        "--json",
        "number,headRefName,body,isCrossRepository,labels",
        "--limit",
        "1000",
      ]).flatMap((pr) => {
        const featureIssueNumber = parseFeatureIssueNumber(asBranchRef(pr.headRefName));
        if (featureIssueNumber === null || pr.isCrossRepository) {
          return [];
        }
        return [
          {
            number: asPrNumber(pr.number),
            featureIssueNumber,
            body: pr.body ?? "",
            labels: pr.labels.map((label) => label.name),
          },
        ];
      });
    },

    listMergedMemberPrs: (featureIssueNumber) => {
      type GhPr = { number: number; headRefName: string };
      return ghJson<GhPr[]>([
        "pr",
        "list",
        "--base",
        featureBranch(featureIssueNumber),
        "--state",
        "merged",
        "--json",
        "number,headRefName",
        "--limit",
        "100",
      ]).map((pr) => ({
        number: asPrNumber(pr.number),
        headRefName: asBranchRef(pr.headRefName),
      }));
    },

    blockerPrState: (blockerIssueNumber) => {
      const branch: BranchRef = issueBranch(blockerIssueNumber);
      const open = ghJson<Array<{ number: number }>>([
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--json",
        "number",
        "--limit",
        "1",
      ]);
      const merged = ghJson<Array<{ number: number }>>([
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "merged",
        "--json",
        "number",
        "--limit",
        "1",
      ]);
      if (open.length > 0 || merged.length > 0) {
        return {
          hasOpenPr: open.length > 0,
          openPrNumber: open[0] ? asPrNumber(open[0].number) : undefined,
          hasMergedPr: merged.length > 0,
          mergedPrNumber: merged[0] ? asPrNumber(merged[0].number) : undefined,
        };
      }

      const view = ghJson<{ state: string; stateReason?: string | null }>([
        "issue",
        "view",
        String(blockerIssueNumber),
        "--json",
        "state,stateReason",
      ]);
      return {
        hasOpenPr: false,
        hasMergedPr: false,
        blockerCompleted: isCompletedBlockerIssue(view),
      };
    },

    listOpenPhoebePrs: () => {
      const prs = openPrsBasedOn(config.defaultBranch);
      for (const branch of liveFeatureBranches()) {
        try {
          prs.push(...openPrsBasedOn(branch));
        } catch (error) {
          console.warn(
            `${tagged} Skipping PRs based on ${branch} this cycle — ${errorText(error)}`,
          );
        }
      }
      return prs;
    },

    listLabeledPrs: (label, without = []) => {
      type GhLabeledPr = {
        number: number;
        title: string;
        headRefName: string;
        headRefOid: string;
        labels: { name: string }[];
      };
      return ghJson<GhLabeledPr[]>([
        "pr",
        "list",
        "--state",
        "open",
        "--label",
        label,
        "--limit",
        "100",
        "--search",
        ["sort:created-asc", ...without.map((name) => `-label:"${name}"`)].join(" "),
        "--json",
        "number,title,headRefName,headRefOid,labels",
      ]).map((pr) => ({
        number: asPrNumber(pr.number),
        title: pr.title,
        headRefName: asBranchRef(pr.headRefName),
        headSha: asSha(pr.headRefOid),
        labels: pr.labels.map((label) => label.name),
      }));
    },

    currentMergeInfo,

    prDiscoveryFacts: (prNumbers) => {
      type RawPr = RawMergeInfo & {
        comments: { pageInfo: { hasNextPage: boolean }; nodes: Array<{ body: string }> };
        reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: RawReviewThread[] };
      };
      const fields = `number headRefName baseRefName headRefOid mergeable mergeStateStatus
  comments(first:100) { pageInfo { hasNextPage } nodes { body } }
  reviewThreads(first:100) { pageInfo { hasNextPage } nodes { ${REVIEW_THREAD_FIELDS} } }`;
      return new Map(
        pullRequestsByNumber<RawPr>(prNumbers, DISCOVERY_PRS_PER_QUERY, fields).map((pr) => [
          asPrNumber(pr.number),
          {
            mergeInfo: toMergeInfo(pr),
            commentBodies: pr.comments.pageInfo.hasNextPage
              ? null
              : pr.comments.nodes.map((comment) => comment.body),
            reviewThreads: pr.reviewThreads.pageInfo.hasNextPage
              ? null
              : pr.reviewThreads.nodes.map(toReviewThread),
          },
        ]),
      );
    },

    prCommentBodies: (prNumber) => {
      const { comments } = ghJson<{ comments: Array<{ body: string }> }>([
        "pr",
        "view",
        String(prNumber),
        "--json",
        "comments",
      ]);
      return comments.map((comment) => comment.body);
    },

    commitCheckItems: (headSha) =>
      ghJson<WorkflowRunItem[]>([
        "run",
        "list",
        "--commit",
        headSha,
        "--json",
        "workflowName,status,conclusion",
        "--limit",
        "50",
      ]),

    reviewThreads,

    reviewSummaryComments: threadComments,

    findIssuePr: (issueNumber) => {
      const row = ghJson<Array<{ number: number }>>([
        "pr",
        "list",
        "--head",
        issueBranch(issueNumber),
        "--state",
        "open",
        "--json",
        "number",
      ])[0];
      return row ? asPrNumber(row.number) : null;
    },

    createPr: (opts) => {
      ghWrite(
        [
          "pr",
          "create",
          "--head",
          opts.head,
          "--base",
          opts.base,
          "--title",
          opts.title,
          "--body-file",
          "-",
        ],
        { input: opts.body },
      );
    },

    createPullRequest: (opts) => {
      const out = rawExec(
        [
          "pr",
          "create",
          "--head",
          opts.head,
          "--base",
          opts.base,
          "--title",
          opts.title,
          "--body-file",
          "-",
          ...(opts.draft === true ? ["--draft"] : []),
          "-R",
          config.repoSlug,
        ],
        { input: opts.body },
      );
      const match = /\/pull\/(\d+)\s*$/.exec(out.trim());
      if (match === null) {
        throw new Error(`gh pr create did not print a PR URL (got ${JSON.stringify(out.trim())}).`);
      }
      return asPrNumber(Number(match[1]));
    },

    stackPrOnto: (prNumber, blockerPrNumber) => {
      type StackResource = {
        number: number;
        pull_requests?: Array<{ number: number; state: string }>;
      };
      const slug = config.repoSlug;
      try {
        const stacks = JSON.parse(
          exec(["api", `repos/${slug}/stacks?pull_request=${blockerPrNumber}`]),
        ) as StackResource[];
        const stack = stacks[0];
        if (stack) {
          if (stack.pull_requests?.some((pr) => pr.number === prNumber)) {
            return { stacked: true, stackNumber: stack.number };
          }
          const topOpen = stack.pull_requests?.filter((pr) => pr.state === "open").at(-1);
          if (topOpen?.number !== blockerPrNumber) {
            return {
              stacked: false,
              reason: `blocker PR #${blockerPrNumber} is not the top of stack #${stack.number}`,
            };
          }
          exec(
            ["api", "--method", "POST", `repos/${slug}/stacks/${stack.number}/add`, "--input", "-"],
            { input: JSON.stringify({ pull_requests: [prNumber] }) },
          );
          return { stacked: true, stackNumber: stack.number };
        }
        const created = JSON.parse(
          exec(["api", "--method", "POST", `repos/${slug}/stacks`, "--input", "-"], {
            input: JSON.stringify({ pull_requests: [blockerPrNumber, prNumber] }),
          }),
        ) as { number: number };
        return { stacked: true, stackNumber: created.number };
      } catch (error) {
        return { stacked: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },

    retargetPr: (prNumber, base) => {
      ghWrite(["pr", "edit", String(prNumber), "--base", base]);
    },

    listNativelyStackedPrs: () => {
      type GhPr = {
        number: number;
        headRefName: string;
        baseRefName: string;
        isCrossRepository: boolean;
      };
      const prefix = config.branchPrefix;
      return ghJson<GhPr[]>([
        "pr",
        "list",
        "--state",
        "open",
        "--json",
        "number,headRefName,baseRefName,isCrossRepository",
        "--limit",
        "100",
      ])
        .filter(
          (pr) =>
            !pr.isCrossRepository &&
            pr.headRefName.startsWith(prefix) &&
            pr.baseRefName.startsWith(prefix),
        )
        .map((pr) => ({
          number: asPrNumber(pr.number),
          headRefName: asBranchRef(pr.headRefName),
          baseRefName: asBranchRef(pr.baseRefName),
        }));
    },

    unstackPr: (prNumber) => {
      type StackResource = {
        number: number;
        pull_requests?: Array<{ number: number; state: string }>;
      };
      const slug = config.repoSlug;
      try {
        const stacks = JSON.parse(
          exec(["api", `repos/${slug}/stacks?pull_request=${prNumber}`]),
        ) as StackResource[];
        const stack = stacks[0];
        if (!stack) {
          return { unstacked: false, reason: "not-in-stack" };
        }
        exec(["api", "--method", "POST", `repos/${slug}/stacks/${stack.number}/unstack`]);
        return { unstacked: true, stackNumber: stack.number };
      } catch (error) {
        return {
          unstacked: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },

    listQuarantinedIssues: () => {
      type Row = { number: number; body: string; comments: QuarantinedUnit["comments"] };
      return ghJson<Row[]>([
        "issue",
        "list",
        "--state",
        "open",
        "--label",
        PHOEBE_QUARANTINE_LABEL,
        "--limit",
        "100",
        "--json",
        "number,body,comments",
      ]).map((row) => ({
        target: { objectType: "issue", id: row.number },
        currentBaseline: issueContentBaseline(row.body),
        comments: row.comments,
      }));
    },

    listQuarantinedPrs: () => {
      type Row = { number: number; headRefOid: string; comments: QuarantinedUnit["comments"] };
      return ghJson<Row[]>([
        "pr",
        "list",
        "--state",
        "open",
        "--label",
        PHOEBE_QUARANTINE_LABEL,
        "--limit",
        "100",
        "--json",
        "number,headRefOid,comments",
      ]).map((row) => ({
        target: { objectType: "pr", id: row.number },
        currentBaseline: row.headRefOid,
        comments: row.comments,
      }));
    },

    quarantineLabelledAt: (target) => {
      type LabelledEvent = { createdAt: string; label: { name: string } | null };
      type Raw = {
        data: {
          repository: { issueOrPullRequest: { timelineItems: { nodes: LabelledEvent[] } } };
        };
      };
      const { nodes } = ghGraphql<Raw>(LABELLED_EVENTS_QUERY, { number: target.id }).data.repository
        .issueOrPullRequest.timelineItems;
      return (
        nodes.findLast((event) => event.label?.name === PHOEBE_QUARANTINE_LABEL)?.createdAt ?? null
      );
    },

    issueTimeoutInputs: (issueNumber) => {
      const raw = ghJson<{ body: string }>([
        "issue",
        "view",
        String(issueNumber),
        "--json",
        "body",
      ]);
      return {
        comments: threadComments(issueNumber),
        extraActivityAt: null,
        baseline: issueContentBaseline(raw.body),
      };
    },

    prTimeoutInputs: (prNumber) => {
      const raw = ghJson<{
        headRefOid: string;
        commits: Array<{ committedDate: string }>;
      }>(["pr", "view", String(prNumber), "--json", "commits,headRefOid"]);
      const headCommitAt =
        raw.commits.length > 0 ? raw.commits[raw.commits.length - 1]!.committedDate : null;
      return {
        comments: threadComments(prNumber),
        extraActivityAt: headCommitAt,
        baseline: raw.headRefOid,
      };
    },

    updatePrBody: (prNumber, body) => {
      ghWrite(["pr", "edit", String(prNumber), "--body-file", "-"], { input: body });
    },

    prBody: (prNumber) =>
      ghJson<{ body: string | null }>(["pr", "view", String(prNumber), "--json", "body"]).body ??
      "",

    prGradeFacts: (prNumber) =>
      toGradeFacts(ghJson<GhGradeFacts>(["pr", "view", String(prNumber), "--json", GRADE_FIELDS])),

    branchGradeFacts: (branch) =>
      ghJson<Array<GhGradeFacts & { isCrossRepository: boolean }>>([
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--json",
        `${GRADE_FIELDS},isCrossRepository`,
      ])
        .filter((pr) => !pr.isCrossRepository)
        .map(toGradeFacts),

    prTitle: (prNumber) =>
      ghJson<{ title: string }>(["pr", "view", String(prNumber), "--json", "title"]).title,

    retitlePr: (prNumber, title) => {
      ghWrite(["pr", "edit", String(prNumber), "--title", title]);
    },

    listOwnOpenPrs: () => {
      type GhOwnPr = {
        number: number;
        title: string;
        headRefName: string;
        body: string | null;
        isCrossRepository: boolean;
        labels: Array<{ name: string }>;
      };
      return ghJson<GhOwnPr[]>([
        "pr",
        "list",
        "--state",
        "open",
        "--json",
        "number,title,headRefName,body,isCrossRepository,labels",
        "--limit",
        "1000",
      ])
        .filter(
          (pr) =>
            !pr.isCrossRepository &&
            pr.headRefName.startsWith(config.branchPrefix) &&
            !pr.labels.some((label) => label.name === config.prOptOutLabel),
        )
        .map((pr) => ({
          number: asPrNumber(pr.number),
          title: pr.title,
          headRefName: asBranchRef(pr.headRefName),
          body: pr.body ?? "",
        }));
    },

    recentMergedPrTitles: (limit) => {
      type GhMergedPr = { title: string; headRefName: string; mergedAt: string | null };
      let eligible: GhMergedPr[] = [];
      for (const pool of MERGED_TITLE_POOLS) {
        const rows = ghJson<GhMergedPr[]>([
          "pr",
          "list",
          "--state",
          "merged",
          "--search",
          "sort:updated-desc",
          "--limit",
          String(pool),
          "--json",
          "title,headRefName,mergedAt",
        ]);
        eligible = rows.filter((pr) => !pr.headRefName.startsWith(config.branchPrefix));
        if (eligible.length >= limit || rows.length < pool) break;
      }
      return eligible
        .sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""))
        .slice(0, limit)
        .map((pr) => pr.title);
    },

    postPrComment: (prNumber, body) => {
      ghWrite(["pr", "comment", String(prNumber), "--body", body]);
    },

    postUnitComment: (target, body) => {
      const out = rawExec(
        [
          target.objectType,
          "comment",
          String(target.id),
          "--body-file",
          "-",
          "-R",
          config.repoSlug,
        ],
        { input: body },
      );
      return /https:\/\/\S+/.exec(out ?? "")?.[0];
    },

    addUnitLabel: (target, label) => {
      exec([
        target.objectType,
        "edit",
        String(target.id),
        "--add-label",
        label,
        "-R",
        config.repoSlug,
      ]);
    },

    removeQuarantineLabel: (target) => {
      ghWrite([
        target.objectType,
        "edit",
        String(target.id),
        "--remove-label",
        PHOEBE_QUARANTINE_LABEL,
      ]);
    },

    removeUnitLabel: (target, label) => {
      ghWrite([target.objectType, "edit", String(target.id), "--remove-label", label]);
    },

    issueLabels: (issueNumber) =>
      ghJson<{ labels: Array<{ name: string }> }>([
        "issue",
        "view",
        String(issueNumber),
        "--json",
        "labels",
      ]).labels.map((l) => l.name),

    addIssueLabel: (issueNumber, label) => {
      exec(["issue", "edit", String(issueNumber), "--add-label", label, "-R", config.repoSlug]);
    },

    removeIssueLabel: (issueNumber, label) => {
      ghWrite(["issue", "edit", String(issueNumber), "--remove-label", label]);
    },

    createLabel: (name, description) => {
      exec([
        "label",
        "create",
        name,
        "--description",
        description,
        "--color",
        "FBCA04",
        "-R",
        config.repoSlug,
      ]);
    },

    createIssue: (opts) => {
      const out = rawExec(
        ["issue", "create", "--title", opts.title, "--body-file", "-", "-R", config.repoSlug],
        { input: opts.body },
      );
      const match = /\/issues\/(\d+)\s*$/.exec(out.trim());
      if (match === null) {
        throw new Error(
          `gh issue create did not print an issue URL (got ${JSON.stringify(out.trim())}).`,
        );
      }
      return Number(match[1]);
    },

    updateIssueBody: (issueNumber, body) => {
      ghWrite(["issue", "edit", String(issueNumber), "--body-file", "-"], { input: body });
    },

    closeIssue: (issueNumber, reason) => {
      ghWrite(["issue", "close", String(issueNumber), "--reason", reason]);
    },

    issueState: (issueNumber) => {
      type RestIssueState = {
        state: "open" | "closed";
        state_reason?: IssueStateInfo["stateReason"];
        closed_at?: string | null;
      };
      const raw = ghApiJson<RestIssueState>(`repos/${config.repoSlug}/issues/${issueNumber}`);
      return {
        state: raw.state,
        stateReason: raw.state_reason ?? null,
        closedAt: raw.closed_at ?? null,
      };
    },

    issueCommentBodies: (issueNumber) => {
      const { comments } = ghJson<{ comments: Array<{ body: string }> }>([
        "issue",
        "view",
        String(issueNumber),
        "--json",
        "comments",
      ]);
      return comments.map((comment) => comment.body);
    },

    pauseThread: (target, since) => {
      type RestThread = { state: "open" | "closed"; labels: Array<{ name: string } | string> };
      type RestComment = {
        id: number;
        html_url?: string;
        body: string | null;
        created_at: string;
        author_association: string;
        user: { login: string; type: string } | null;
      };
      const base = `repos/${config.repoSlug}/issues/${target.id}`;
      const thread = ghApiJson<RestThread>(base);
      const comments: PauseThreadComment[] = [];
      for (let page = 1; page <= 10; page += 1) {
        const rows = ghApiJson<RestComment[]>(
          `${base}/comments?since=${encodeURIComponent(since)}&per_page=100&page=${page}`,
        );
        comments.push(
          ...rows.map((row) => ({
            id: row.id,
            ...(row.html_url !== undefined ? { url: row.html_url } : {}),
            body: row.body ?? "",
            createdAt: row.created_at,
            authorLogin: row.user?.login ?? null,
            authorAssociation: row.author_association,
            authorIsBot: row.user?.type === "Bot",
          })),
        );
        if (rows.length < 100) break;
      }
      return {
        state: thread.state,
        labels: thread.labels.map((label) => (typeof label === "string" ? label : label.name)),
        comments,
      };
    },

    unitTitle: (target) =>
      ghApiJson<{ title: string }>(`repos/${config.repoSlug}/issues/${target.id}`).title,

    listIssuesMentioning: (text) =>
      searchMentioning(text, "issue").map((hit) => ({
        number: hit.number,
        title: hit.title ?? "",
        body: hit.body ?? "",
        state: hit.state,
        stateReason: hit.state_reason ?? null,
        closedAt: hit.closed_at ?? null,
        labels: (hit.labels ?? []).map((label) => label.name),
      })),

    listNewestIssues: () =>
      ghApiJson<Array<{ number: number; body: string | null; pull_request?: unknown }>>(
        `repos/${config.repoSlug}/issues?state=all&sort=created&direction=desc&per_page=100`,
      )
        .filter((row) => row.pull_request === undefined)
        .map((row) => ({ number: row.number, body: row.body ?? "" })),

    listPrsMentioning: (text) =>
      searchMentioning(text, "pr").map((hit) => ({
        number: hit.number,
        title: hit.title ?? "",
        body: hit.body ?? "",
        state: hit.state,
        merged: typeof hit.pull_request?.merged_at === "string",
        closedAt: hit.closed_at ?? null,
      })),

    resolveLogin: (envLogin) => {
      if (envLogin) return envLogin;
      return ghApiJson<{ login: string }>("user").login;
    },

    newestUnitMarkerAuthor: () => {
      type RepoComment = { body: string; created_at: string; user: { login: string } | null };
      const comments = ghApiJson<RepoComment[]>(
        `repos/${config.repoSlug}/issues/comments?per_page=100&sort=created&direction=desc`,
      );
      const hit = comments.find((c) => parseUnitTimeoutMarker(c.body) !== null);
      return hit?.user?.login ?? null;
    },

    issueAuthorLogin: (issueNumber) =>
      restLogin(
        ghJson<{ author: GhAuthor | null }>([
          "issue",
          "view",
          String(issueNumber),
          "--json",
          "author",
        ]).author,
      ),

    lookupUser: (login) => ghApiJson<GitHubUser>(`users/${encodeURIComponent(login)}`),

    listMergedPrs: ({ since, limit }) => {
      const args = ["pr", "list", "--state", "merged", "--limit", String(limit)];
      if (since !== null) args.push("--search", `merged:>=${since}`);
      args.push("--json", "number,headRefName,mergedAt");
      return toMergedPrRefs(ghJson<GhMergedPr[]>(args));
    },

    mergedPrsForBranch: (branch) =>
      toMergedPrRefs(
        ghJson<GhMergedPr[]>([
          "pr",
          "list",
          "--state",
          "merged",
          "--head",
          branch,
          "--limit",
          "20",
          "--json",
          "number,headRefName,mergedAt",
        ]),
      ),

    benchPrFacts: (prNumber) => {
      type Actor = { name: string | null; email: string | null } | null;
      type Raw = {
        data: {
          repository: {
            pullRequest: {
              number: number;
              createdAt: string;
              merged: boolean;
              baseRefName: string;
              headRefName: string;
              headRefOid: string;
              body: string | null;
              mergeCommit: { oid: string } | null;
              closingIssuesReferences: { nodes: Array<{ number: number }> };
              commits: {
                totalCount: number;
                nodes: Array<{ commit: { oid: string; author: Actor } }>;
              };
              comments: { nodes: Array<{ body: string }> };
              timelineItems: { nodes: Array<{ previousRefName?: string }> };
            };
          };
        };
      };
      const query = `query($owner:String!,$repo:String!,$pr:Int!) {
  repository(owner:$owner,name:$repo) {
    pullRequest(number:$pr) {
      number createdAt merged baseRefName headRefName headRefOid body
      mergeCommit { oid }
      closingIssuesReferences(first:20) { nodes { number } }
      commits(first:100) { totalCount nodes { commit { oid author { name email } } } }
      comments(first:100) { nodes { body } }
      timelineItems(first:10, itemTypes:[BASE_REF_CHANGED_EVENT]) {
        nodes { ... on BaseRefChangedEvent { previousRefName } }
      }
    }
  }
}`;
      const pr = ghGraphql<Raw>(query, { pr: prNumber }).data.repository.pullRequest;
      return {
        number: asPrNumber(pr.number),
        createdAt: pr.createdAt,
        merged: pr.merged,
        baseRefName: pr.baseRefName,
        headRefName: pr.headRefName,
        headRefOid: asSha(pr.headRefOid),
        mergeCommitOid: pr.mergeCommit === null ? null : asSha(pr.mergeCommit.oid),
        body: pr.body ?? "",
        closingIssues: pr.closingIssuesReferences.nodes.map((node) => node.number),
        commits: pr.commits.nodes.map(({ commit }) => ({
          oid: asSha(commit.oid),
          authorName: commit.author?.name ?? "",
          authorEmail: commit.author?.email ?? "",
        })),
        commitsTruncated: pr.commits.totalCount > pr.commits.nodes.length,
        commentBodies: pr.comments.nodes.map((node) => node.body),
        baseRefChanged: pr.timelineItems.nodes.some(
          (node) => typeof node.previousRefName === "string",
        ),
      };
    },

    benchIssueFacts: (issueNumber) => {
      type Raw = {
        data: {
          repository: {
            issue: {
              number: number;
              title: string;
              body: string | null;
              labels: { nodes: Array<{ name: string }> };
              timelineItems: { nodes: Array<{ label?: { name: string } | null }> };
              comments: {
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                nodes: RawComment[];
              };
            };
          };
        };
      };
      const query = `query($owner:String!,$repo:String!,$issue:Int!,$cursor:String) {
  repository(owner:$owner,name:$repo) {
    issue(number:$issue) {
      number title body
      labels(first:100) { nodes { name } }
      timelineItems(first:100, itemTypes:[LABELED_EVENT]) { nodes { ... on LabeledEvent { label { name } } } }
      comments(first:100, after:$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { body createdAt author { __typename login } }
      }
    }
  }
}`;
      const comments: GhComment[] = [];
      let cursor: string | null = null;
      for (;;) {
        const issue: Raw["data"]["repository"]["issue"] = ghGraphql<Raw>(query, {
          issue: issueNumber,
          cursor,
        }).data.repository.issue;
        comments.push(...toGhComments(issue.comments.nodes));
        if (issue.comments.pageInfo.hasNextPage && issue.comments.pageInfo.endCursor !== null) {
          cursor = issue.comments.pageInfo.endCursor;
          continue;
        }
        return {
          number: issue.number,
          title: issue.title,
          body: issue.body ?? "",
          labels: issue.labels.nodes.map((label) => label.name),
          labelsEverAdded: [
            ...new Set(
              issue.timelineItems.nodes.flatMap((item) =>
                item.label?.name !== undefined ? [item.label.name] : [],
              ),
            ),
          ],
          comments,
        };
      }
    },

    branchPrs: (branches) => {
      type Raw = {
        data: Record<
          string,
          {
            pullRequests: {
              nodes: Array<{ number: number; createdAt: string; closedAt: string | null }>;
            };
          }
        >;
      };
      const found = new Map<string, BranchPr[]>();
      for (const chunk of chunksOf(branches, BRANCH_PRS_PER_QUERY)) {
        const vars: Record<string, string> = {};
        const decls: string[] = ["$owner:String!", "$repo:String!"];
        const fields = chunk.map((branch, index) => {
          vars[`b${index}`] = branch;
          decls.push(`$b${index}:String!`);
          return (
            `r${index}: repository(owner:$owner,name:$repo) { pullRequests(headRefName:$b${index}, ` +
            `first:10, orderBy:{field:CREATED_AT,direction:DESC}) { nodes { number createdAt closedAt } } }`
          );
        });
        const query = `query(${decls.join(",")}) {\n${fields.join("\n")}\n}`;
        const { data } = ghGraphql<Raw>(query, vars);
        chunk.forEach((branch, index) => {
          const nodes = data[`r${index}`]?.pullRequests.nodes ?? [];
          found.set(
            branch,
            nodes.map((node) => ({
              number: asPrNumber(node.number),
              createdAt: node.createdAt,
              closedAt: node.closedAt,
            })),
          );
        });
      }
      return found;
    },

    observedPrs: (numbers) => {
      type RawPr = {
        number: number;
        state: "OPEN" | "CLOSED" | "MERGED";
        createdAt: string;
        mergedAt: string | null;
        closedAt: string | null;
        headRefName: string;
        body: string | null;
        mergeCommit: { oid: string } | null;
        labels: { nodes: Array<{ name: string }> };
        closingIssuesReferences: { nodes: Array<{ number: number }> };
        reviews: { totalCount: number };
        reviewThreads: { totalCount: number };
        commits: {
          totalCount: number;
          nodes: Array<{
            commit: {
              oid: string;
              author: { name: string | null; email: string | null } | null;
              parents: { totalCount: number };
            };
          }>;
        };
      };
      const fields = `number state createdAt mergedAt closedAt headRefName body
  mergeCommit { oid }
  labels(first:50) { nodes { name } }
  closingIssuesReferences(first:20) { nodes { number } }
  reviews(first:1, states:[CHANGES_REQUESTED]) { totalCount }
  reviewThreads(first:1) { totalCount }
  commits(first:100) { totalCount nodes { commit { oid author { name email } parents(first:2) { totalCount } } } }`;
      return pullRequestsByNumber<RawPr>(numbers, OBSERVED_PRS_PER_QUERY, fields).map((pr) => ({
        number: asPrNumber(pr.number),
        state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open",
        createdAt: pr.createdAt,
        mergedAt: pr.mergedAt,
        closedAt: pr.closedAt,
        headRefName: asBranchRef(pr.headRefName),
        mergeCommitOid: pr.mergeCommit === null ? null : asSha(pr.mergeCommit.oid),
        body: pr.body ?? "",
        labels: pr.labels.nodes.map((label) => label.name),
        closingIssues: pr.closingIssuesReferences.nodes.map((node) => node.number),
        changesRequested: pr.reviews.totalCount,
        reviewThreads: pr.reviewThreads.totalCount,
        commits: pr.commits.nodes.map(({ commit }) => ({
          oid: asSha(commit.oid),
          authorName: commit.author?.name ?? "",
          authorEmail: commit.author?.email ?? "",
          parents: commit.parents.totalCount,
        })),
        commitsTruncated: pr.commits.totalCount > pr.commits.nodes.length,
      }));
    },

    revertPrs: (since) => {
      type Raw = {
        data: {
          search: {
            nodes: Array<{
              number?: number;
              title?: string;
              body?: string | null;
              headRefName?: string;
              merged?: boolean;
            }>;
          };
        };
      };
      const query = `query($q:String!) {
  search(query:$q, type:ISSUE, first:100) {
    nodes { ... on PullRequest { number title body headRefName merged } }
  }
}`;
      const q = `repo:${config.repoSlug} is:pr Revert in:title created:>=${since}`;
      const { nodes } = ghGraphqlQuery<Raw>(query, { q }).data.search;
      return nodes.flatMap((node) =>
        typeof node.number === "number"
          ? [
              {
                number: asPrNumber(node.number),
                title: node.title ?? "",
                body: node.body ?? "",
                headRefName: node.headRefName ?? "",
                merged: node.merged === true,
              },
            ]
          : [],
      );
    },

    branchWorkflowRuns: (branch) => {
      type Raw = Array<{
        name: string | null;
        head_sha: string;
        conclusion: string | null;
        created_at: string;
      }>;
      const runs = ghApiJson<Raw>(
        `repos/${config.repoSlug}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
        "[.workflow_runs[] | {name, head_sha, conclusion, created_at}]",
      );
      return runs.map((run) => ({
        name: run.name ?? "",
        headSha: asSha(run.head_sha),
        conclusion: run.conclusion,
        createdAt: run.created_at,
      }));
    },

    workflowRuns: ({ from, to }) => {
      const runs = new Map<number, WorkflowRun>();
      const start = wholeSecond(from.getTime());
      let end = wholeSecond(to.getTime());
      while (end >= start) {
        const found = searchWorkflowRuns(start, end);
        for (const run of found) runs.set(run.id, run);
        if (found.length < RUNS_PER_SEARCH) break;
        const oldest = Math.min(...found.map((run) => Date.parse(run.createdAt)));
        end = oldest < end ? oldest : end - 1_000;
      }
      return [...runs.values()];
    },

    workflowJobs: (runId) => {
      type Raw = {
        id: number;
        name: string;
        run_attempt: number | null;
        conclusion: string | null;
        started_at: string | null;
        completed_at: string | null;
        html_url: string | null;
      };
      const jobs: WorkflowJob[] = [];
      for (let page = 1; ; page += 1) {
        const rows = ghApiJson<Raw[]>(
          `repos/${config.repoSlug}/actions/runs/${runId}/jobs?filter=all&per_page=100&page=${page}`,
          "[.jobs[] | {id, name, run_attempt, conclusion, started_at, completed_at, html_url}]",
        );
        jobs.push(
          ...rows.map((row) => ({
            id: row.id,
            name: row.name,
            attempt: row.run_attempt ?? 1,
            conclusion: row.conclusion,
            startedAt: row.started_at,
            completedAt: row.completed_at,
            url:
              row.html_url ??
              `https://github.com/${config.repoSlug}/actions/runs/${runId}/job/${row.id}`,
          })),
        );
        if (rows.length < 100) return jobs;
      }
    },

    jobLog: (jobId) => {
      const args = ["api", `repos/${config.repoSlug}/actions/jobs/${jobId}/logs`];
      try {
        return exec(args);
      } catch (error) {
        rethrowAsGhError(error, args, exec);
      }
    },

    openIssuesNaming: (text) =>
      searchOpenIssues(
        `"${text.replaceAll('"', " ")}" in:title,body`,
        "per_page=100&sort=created&order=desc",
      ),

    openIssuesMatching: (words) => {
      const quoted = words
        .split(/[\s"]+/)
        .filter((word) => /[\p{L}\p{N}]/u.test(word))
        .map((word) => `"${word}"`);
      if (quoted.length === 0) throw new Error("the search needs at least one word");
      return searchOpenIssues(quoted.join(" "), "per_page=30");
    },

    forCycle: () => {
      let openPrs: OpenPhoebePr[] | null = null;
      const merges = new Map<PrNumber, PrMergeInfo>();
      return {
        ...client,
        openPrs: () => {
          if (openPrs === null) {
            openPrs = client.listOpenPhoebePrs();
          }
          return openPrs;
        },
        mergeInfo: async (prNumber) => {
          const hit = merges.get(prNumber);
          if (hit !== undefined) return hit;
          let info = currentMergeInfo(prNumber);
          for (let attempt = 1; attempt < MERGEABLE_RETRY_COUNT; attempt++) {
            if (info.mergeable !== "UNKNOWN") break;
            await sleep(MERGEABLE_RETRY_MS);
            info = currentMergeInfo(prNumber);
          }
          merges.set(prNumber, info);
          return info;
        },
      };
    },
  };

  return client;
}
