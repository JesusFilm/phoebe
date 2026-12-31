import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderName } from "./config-schema.ts";
import type { AgentRunUsage } from "./contracts/unit-record.ts";
import type { UnitRef } from "./contracts/status-snapshot.ts";
import type { CheckoutGit } from "./checkout-git.ts";
import type { GitRunner } from "./git-model.ts";
import { AGENT_STOP_MAX_MS, SESSION_USAGE_MAX_MS } from "./providers/agent-process.ts";
import { encodeUnitRef } from "./unit-scope.ts";
import type { WorkUnitGitHubTarget, WorkUnitShape } from "./work-kinds/definition.ts";

/** The version every paused-unit file written today carries. */
export const PAUSED_STATE_VERSION = 1;

/** The most choices one `ask_human` question offers. */
export const ASK_HUMAN_MAX_CHOICES = 5;

/** How long the agent gets to end its turn after `ask_human` before the engine stops it. */
export const ASK_HUMAN_STOP_GRACE_MS = 5_000;

/** How long saving a paused unit's checkpoint may take once its agent has exited. */
export const PAUSE_CHECKPOINT_MS = 30_000;

/**
 * How long a unit whose `ask_human` was accepted may run past its deadline:
 * long enough for the agent to end its turn, be stopped, have its session's
 * usage read and its work checkpointed, so the pause rather than the deadline
 * settles the unit.
 */
export const PAUSE_OVERTIME_MS =
  ASK_HUMAN_STOP_GRACE_MS + AGENT_STOP_MAX_MS + SESSION_USAGE_MAX_MS + PAUSE_CHECKPOINT_MS;

const PAUSED_DIR = "paused";
const SESSIONS_DIR = "sessions";
const CHECKPOINT_REF_ROOT = "refs/phoebe/paused";
const DIFF_SUMMARY_MAX_CHARS = 8_000;
const ANSWER_ERROR_MAX_CHARS = 4_000;

/** The question a unit paused on, asked through `ask_human` or a kind's own tool. */
export type PausedQuestion = {
  /** Random and stable for this question: what an answer channel names it by. */
  id: string;
  question: string;
  context: string | null;
  choices: string[];
  allowFreeform: boolean;
};

/** What a pause asked for by a kind's own tool keeps, beyond what `ask_human` does. */
export type KindPause = {
  /** The unit tool that paused. */
  tool: string;
  /** What the tool kept for the kind's `onAnswer`. */
  data?: unknown;
  /** How many times in a row the kind's `onAnswer` failed on this answer, and the last error. */
  failures?: { count: number; error: string };
};

/** A person's answer to a {@link PausedQuestion}. */
export type PausedAnswer = {
  text: string;
  answeredAt: string;
  /** Who answered, when the channel knows. */
  by: string | null;
};

/**
 * The work a paused unit left behind: a commit on a private ref holding its
 * worktree as it stood. `wip` says the commit is a checkpoint of uncommitted
 * files on top of `head`; without it the ref is `head` itself.
 */
export type PausedCheckpoint = {
  ref: string;
  sha: string;
  head: string;
  wip: boolean;
  /** The branch the worktree had checked out, or `null` when it was detached. */
  branch: string | null;
};

/** One paused unit on disk: `state/<pipeline>/paused/<kind>/<encoded ref>.json`. */
export type PausedUnitState = {
  v: typeof PAUSED_STATE_VERSION;
  pipeline: string;
  unit: UnitRef;
  /** The unit as its kind selected it, handed back to the kind's `run` on resume. */
  payload: WorkUnitShape;
  target: WorkUnitGitHubTarget | null;
  /**
   * The open PRs on the checkpoint's branch when an issue's unit paused. No
   * unit starts on one of them while this unit waits, since the resume puts
   * the branch back where the checkpoint left it.
   */
  linkedTargets?: WorkUnitGitHubTarget[];
  baseBranch: string;
  /** `origin/<baseBranch>` when the unit paused, for the drift note on resume. */
  baseSha: string | null;
  checkpoint: PausedCheckpoint | null;
  question: PausedQuestion;
  /** Set when a kind's own tool asked the question. Without it, `ask_human` did. */
  kindPause?: KindPause;
  askedAt: string;
  /** Questions this unit has asked, this one included. */
  questionCount: number;
  provider: ProviderName;
  model: string;
  /** `null` when the run passed no effort flag. Absent in a file an older engine wrote. */
  effort?: string | null;
  /** The number of the step-up entry the paused run used. Absent on a first run. */
  stepUp?: number;
  sessionId: string | null;
  /**
   * Set when the unit paused in a tenant's own container. Its session is then in
   * the file at {@link pausedSessionPath}, and in the engine's own folder for
   * sessions otherwise. `clone` names the clone its agent worked in, if any.
   */
  container?: { clone: string | null };
  /**
   * The conversation totals the session had reported when it paused. A
   * resumed run reports totals for the whole conversation, so its record
   * subtracts these.
   */
  priorUsageTotals: AgentRunUsage | null;
  /** Free for an answer channel's own bookkeeping. */
  channel: Record<string, unknown>;
  answer: PausedAnswer | null;
  /** When the question lapses under the `maxPauseAge` in force when it was asked. */
  expiresAt?: string;
  /** The `maxQuestionsPerUnit` in force when the question was asked. */
  maxQuestionsPerUnit?: number;
  /** The title of {@link PausedUnitState.target}, as read when the question was posted there. */
  targetTitle?: string;
  /**
   * When a resumed run took the answer. A consumed state is never resumed
   * again; the engine deletes it, and its checkpoint ref, once no run holds it.
   */
  consumedAt?: string;
};

/** What `ask_human` reported, before the engine has checkpointed anything. */
export type AskedQuestion = Omit<PausedQuestion, "id">;

/** A fresh question id. */
export function newQuestionId(): string {
  return randomBytes(8).toString("hex");
}

/** Where one pipeline keeps its paused units. */
export function pausedDirFor(stateDir: string, pipeline: string): string {
  return join(stateDir, pipeline, PAUSED_DIR);
}

/** Where one pipeline's provider CLIs keep their sessions, so a paused one survives a restart. */
export function sessionsDirFor(stateDir: string, pipeline: string, provider: ProviderName): string {
  return join(stateDir, pipeline, SESSIONS_DIR, provider);
}

/** The file one paused unit lives in. */
export function pausedStatePath(stateDir: string, pipeline: string, unit: UnitRef): string {
  return join(pausedDirFor(stateDir, pipeline), unit.kind, `${encodeUnitRef(unit.id)}.json`);
}

/** The file that holds the session of a unit that paused in a tenant's own container. */
export function pausedSessionPath(stateDir: string, pipeline: string, unit: UnitRef): string {
  return join(pausedDirFor(stateDir, pipeline), unit.kind, `${encodeUnitRef(unit.id)}.session.tar`);
}

function refSegment(value: string): string {
  return encodeUnitRef(value).replaceAll(".", "%2E");
}

/** The private ref a paused unit's checkpoint commit sits on. */
export function checkpointRefFor(pipeline: string, unit: UnitRef): string {
  return [CHECKPOINT_REF_ROOT, pipeline, refSegment(unit.kind), refSegment(unit.id)].join("/");
}

function writeWhole(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
}

/** Write a paused unit's file, whole or not at all. */
export function writePausedState(stateDir: string, state: PausedUnitState): void {
  const path = pausedStatePath(stateDir, state.pipeline, state.unit);
  writeWhole(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Write a paused unit's session next to its file, whole or not at all. */
export function writePausedSession(
  stateDir: string,
  pipeline: string,
  unit: UnitRef,
  session: Uint8Array,
): void {
  writeWhole(pausedSessionPath(stateDir, pipeline, unit), session);
}

/** Drop a paused unit's file, and its session if one is next to it. A no-op when there is none. */
export function deletePausedState(stateDir: string, pipeline: string, unit: UnitRef): void {
  rmSync(pausedStatePath(stateDir, pipeline, unit), { force: true });
  rmSync(pausedSessionPath(stateDir, pipeline, unit), { force: true });
}

function isAnswerOrNull(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "object" || value === undefined) return false;
  const v = value as Partial<PausedAnswer>;
  return (
    typeof v.text === "string" &&
    typeof v.answeredAt === "string" &&
    !Number.isNaN(Date.parse(v.answeredAt)) &&
    (v.by === null || typeof v.by === "string")
  );
}

function isPausedState(value: unknown): value is PausedUnitState {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<PausedUnitState>;
  return (
    v.v === PAUSED_STATE_VERSION &&
    typeof v.pipeline === "string" &&
    typeof v.unit?.kind === "string" &&
    typeof v.unit.id === "string" &&
    typeof v.payload?.ref === "string" &&
    typeof v.question?.id === "string" &&
    typeof v.question.question === "string" &&
    typeof v.askedAt === "string" &&
    typeof v.questionCount === "number" &&
    isAnswerOrNull(v.answer) &&
    (v.kindPause === undefined || typeof v.kindPause?.tool === "string") &&
    (v.consumedAt === undefined || typeof v.consumedAt === "string")
  );
}

/** Read one paused unit's file, or `null` when there is none. Throws on one it cannot read. */
export function readPausedState(
  stateDir: string,
  pipeline: string,
  unit: UnitRef,
): PausedUnitState | null {
  const path = pausedStatePath(stateDir, pipeline, unit);
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPausedState(parsed)) throw new Error(`${path} is not a paused-unit file.`);
  return parsed;
}

/**
 * Every paused unit of one pipeline, oldest question first. A file that will
 * not parse is reported through `onUnreadable` and left where it is.
 */
export function listPausedStates(
  stateDir: string,
  pipeline: string,
  onUnreadable: (path: string, error: unknown) => void = () => {},
): PausedUnitState[] {
  const root = pausedDirFor(stateDir, pipeline);
  if (!existsSync(root)) return [];
  const states: PausedUnitState[] = [];
  for (const kind of readdirSync(root, { withFileTypes: true })) {
    if (!kind.isDirectory()) continue;
    for (const file of readdirSync(join(root, kind.name))) {
      if (!file.endsWith(".json")) continue;
      const path = join(root, kind.name, file);
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!isPausedState(parsed)) throw new Error("not a paused-unit file");
        states.push(parsed);
      } catch (error) {
        onUnreadable(path, error);
      }
    }
  }
  return states.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

/** The paused unit of one pipeline waiting on question `questionId`, or `null`. */
export function findPausedByQuestion(
  stateDir: string,
  pipeline: string,
  questionId: string,
): PausedUnitState | null {
  return (
    listPausedStates(stateDir, pipeline).find((state) => state.question.id === questionId) ?? null
  );
}

/**
 * The text an answer records. One that opens with the number of one of the
 * question's choices has that choice spelled out ahead of its full text.
 */
export function pausedAnswerText(question: PausedQuestion, reply: string): string {
  const text = reply.trim();
  const number = /^#?(\d+)(?=$|[\s.):,])/.exec(text)?.[1];
  const choice = number !== undefined ? question.choices[Number(number) - 1] : undefined;
  return choice !== undefined ? `Choice ${number}: ${choice}\n\n${text}` : text;
}

/**
 * The choice a recorded answer picked, or `null` when it is an answer of its
 * own. A pick is a choice's number or its text and nothing else: a reply that
 * goes on ("1, but rename it") may not mean the choice as it was offered.
 */
export function chosenChoice(question: PausedQuestion, answer: PausedAnswer): string | null {
  const reply = replyAsWritten(question, answer.text.trim());
  const number = /^#?(\d+)[.):,]?$/.exec(reply)?.[1];
  if (number !== undefined) return question.choices[Number(number) - 1] ?? null;
  const lower = reply.toLowerCase();
  return question.choices.find((choice) => choice.toLowerCase() === lower) ?? null;
}

function replyAsWritten(question: PausedQuestion, text: string): string {
  const number = /^Choice (\d+): /.exec(text)?.[1];
  const choice = number !== undefined ? question.choices[Number(number) - 1] : undefined;
  if (choice === undefined) return text;
  const spelledOut = `Choice ${number}: ${choice}\n\n`;
  return text.startsWith(spelledOut) ? text.slice(spelledOut.length) : text;
}

/**
 * Record a person's answer on a paused unit, which makes it eligible to
 * resume on the pipeline's next pass. Returns `false` when the unit is not
 * paused, or already answered: the first answer wins.
 */
export function recordPausedAnswer(
  stateDir: string,
  pipeline: string,
  unit: UnitRef,
  answer: PausedAnswer,
): boolean {
  const state = readPausedState(stateDir, pipeline, unit);
  if (state === null || state.answer !== null) return false;
  writePausedState(stateDir, { ...state, answer });
  return true;
}

/**
 * Mark an answered state as taken by the run about to resume it, so that no
 * later pass resumes it again whatever becomes of its file. Throws when the
 * mark cannot be written; the unit must not resume without it.
 */
export function consumePausedState(
  stateDir: string,
  state: PausedUnitState,
  at: Date,
): PausedUnitState {
  const consumed: PausedUnitState = { ...state, consumedAt: at.toISOString() };
  writePausedState(stateDir, consumed);
  return consumed;
}

/** Hand a consumed state back to admission, for a resumed run that never got going. */
export function unconsumePausedState(stateDir: string, state: PausedUnitState): void {
  const { consumedAt, ...waiting } = state;
  if (consumedAt !== undefined) writePausedState(stateDir, waiting);
}

/** A kind's paused state with one more failure of its `onAnswer` counted. */
export function withAnswerFailure(state: PausedUnitState, error: string): PausedUnitState {
  if (state.kindPause === undefined) return state;
  const failures = { count: (state.kindPause.failures?.count ?? 0) + 1, error };
  return { ...state, kindPause: { ...state.kindPause, failures } };
}

/** A kind's paused state as it was before its `onAnswer` failed. */
export function withoutAnswerFailures(state: PausedUnitState): PausedUnitState {
  if (state.kindPause === undefined) return state;
  const { failures: _failures, ...kindPause } = state.kindPause;
  return { ...state, kindPause };
}

/** Whether an unanswered question has waited longer than `maxAgeMs`. */
export function pauseExpired(state: PausedUnitState, now: Date, maxAgeMs: number): boolean {
  if (state.answer !== null) return false;
  return now.getTime() - Date.parse(state.askedAt) > maxAgeMs;
}

function minus(total: number | null, prior: number | null): number | null {
  if (total === null) return null;
  if (prior === null) return total;
  return Math.max(0, total - prior);
}

/**
 * The usage of one resumed run alone. The CLI reports totals for the whole
 * conversation, so the totals it had reached when the unit paused come off. When
 * those were a lower bound, so was what came off, and the result is incomplete.
 */
export function subtractPriorUsage(total: AgentRunUsage, prior: AgentRunUsage): AgentRunUsage {
  return {
    ...total,
    inputTokens: minus(total.inputTokens, prior.inputTokens),
    outputTokens: minus(total.outputTokens, prior.outputTokens),
    cacheReadTokens: minus(total.cacheReadTokens, prior.cacheReadTokens),
    cacheWriteTokens: minus(total.cacheWriteTokens, prior.cacheWriteTokens),
    reasoningTokens: minus(total.reasoningTokens, prior.reasoningTokens),
    costUsd: minus(total.costUsd, prior.costUsd),
    turns: minus(total.turns, prior.turns),
    usageComplete: total.usageComplete && prior.usageComplete,
  };
}

function plus(own: number | null, prior: number | null): number | null {
  return own === null ? prior : own + (prior ?? 0);
}

/** The totals of a conversation once a resumed run has added its own usage to it. */
export function addPriorUsage(own: AgentRunUsage, prior: AgentRunUsage): AgentRunUsage {
  return {
    ...own,
    inputTokens: plus(own.inputTokens, prior.inputTokens),
    outputTokens: plus(own.outputTokens, prior.outputTokens),
    cacheReadTokens: plus(own.cacheReadTokens, prior.cacheReadTokens),
    cacheWriteTokens: plus(own.cacheWriteTokens, prior.cacheWriteTokens),
    reasoningTokens: plus(own.reasoningTokens, prior.reasoningTokens),
    costUsd: plus(own.costUsd, prior.costUsd),
    turns: plus(own.turns, prior.turns),
    usageComplete: own.usageComplete && prior.usageComplete,
  };
}

/** Whether the directory `git` runs in is inside a git work tree. */
export async function isGitWorktree(git: CheckoutGit): Promise<boolean> {
  try {
    return (await git(["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    return false;
  }
}

async function onARemote(git: CheckoutGit, submodule: string, sha: string): Promise<boolean> {
  try {
    const refs = ["for-each-ref", "--count=1", "--contains", sha, "refs/remotes"];
    return (await git(["-C", submodule, ...refs])).trim() !== "";
  } catch {
    return false;
  }
}

/**
 * The submodules in the worktree that hold work a checkpoint cannot save: a
 * changed or untracked file, or a commit, checked out or recorded in the
 * parent's index, that no remote-tracking ref of the submodule contains. That
 * work lives only in the worktree, which a pause removes.
 */
export async function submoduleWork(git: CheckoutGit): Promise<string[]> {
  const unsaved = new Set<string>();
  const records = (await git(["status", "--porcelain=v2", "--ignore-submodules=none", "-z"])).split(
    "\0",
  );
  for (let i = 0; i < records.length; i++) {
    const fields = records[i]!.split(" ");
    const kind = fields[0];
    if (kind !== "1" && kind !== "2") continue;
    const sub = fields[2] ?? "";
    const path = fields.slice(kind === "1" ? 8 : 9).join(" ");
    if (kind === "2") i++;
    if (sub.startsWith("S") && (sub[2] === "M" || sub[3] === "U")) unsaved.add(path);
  }
  const initialized = new Set<string>();
  const checkedOut = await git(["submodule", "status", "--recursive"]);
  for (const line of checkedOut.split("\n")) {
    const match = /^[ +U]([0-9a-f]+) (.*?)(?: \(.*\))?$/.exec(line);
    if (match === null) continue;
    const [, sha, path] = match;
    initialized.add(path!);
    if (!(await onARemote(git, path!, sha!))) unsaved.add(path!);
  }
  const staged = (await git(["ls-files", "--stage", "-z"])).split("\0");
  for (const entry of staged) {
    const match = /^160000 ([0-9a-f]+) \d\t(.*)$/s.exec(entry);
    if (match === null) continue;
    const [, sha, path] = match;
    if (initialized.has(path!) && !(await onARemote(git, path!, sha!))) {
      unsaved.add(path!);
    }
  }
  return [...unsaved];
}

/** Why a pause would lose the submodule work at `paths`. */
export function submoduleWorkMessage(paths: readonly string[]): string {
  return (
    `a pause cannot save work inside submodules (${paths.join(", ")}), and the worktree is ` +
    `removed while the unit waits`
  );
}

/**
 * Commit everything in the worktree, untracked files included, onto `ref`
 * without moving its branch. A clean tree puts `ref` on `HEAD` and records no
 * WIP commit. Ignored files stay out, as they would from any commit. Throws
 * rather than checkpoint a worktree whose submodules hold work.
 */
export async function checkpointWorktree(git: CheckoutGit, ref: string): Promise<PausedCheckpoint> {
  const unsaved = await submoduleWork(git);
  if (unsaved.length > 0) {
    throw new Error(`Cannot pause: ${submoduleWorkMessage(unsaved)}.`);
  }
  const head = (await git(["rev-parse", "HEAD"])).trim();
  const branchName = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  await git(["add", "-A"]);
  const wip = (await git(["status", "--porcelain"])).trim() !== "";
  let sha = head;
  if (wip) {
    await git([
      "-c",
      "user.name=Phoebe",
      "-c",
      "user.email=phoebe@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "--quiet",
      "-m",
      "Phoebe paused-unit checkpoint",
    ]);
    sha = (await git(["rev-parse", "HEAD"])).trim();
    await git(["reset", "--soft", head]);
  }
  await git(["update-ref", ref, sha]);
  return { ref, sha, head, wip, branch: branchName === "HEAD" ? null : branchName };
}

/**
 * Put a fresh worktree back where a checkpoint left it: the branch on the
 * commit it was on, and the uncommitted files back as uncommitted changes.
 */
export async function restoreCheckpoint(
  git: CheckoutGit,
  checkpoint: PausedCheckpoint,
): Promise<void> {
  await git(["reset", "--hard", "--quiet", checkpoint.sha]);
  if (checkpoint.wip) {
    await git(["reset", "--mixed", "--quiet", checkpoint.head]);
  }
}

/** Delete a checkpoint ref; a no-op when it is already gone. */
export function deleteCheckpointRef(git: GitRunner, repoDir: string, ref: string): void {
  try {
    git(["update-ref", "-d", ref], { cwd: repoDir, stdio: "pipe" });
  } catch {}
}

/**
 * What a continuation run is told about the work already in its worktree:
 * the uncommitted files and the size of the change, cut to fit a prompt.
 */
export async function worktreeDiffSummary(git: CheckoutGit): Promise<string> {
  try {
    const status = (await git(["status", "--short"])).trim();
    const stat = (await git(["diff", "HEAD", "--stat"])).trim();
    const log = (await git(["log", "--oneline", "-10"])).trim();
    const summary = [
      "Uncommitted files (`git status --short`):",
      status || "(none)",
      "",
      "Uncommitted change size (`git diff HEAD --stat`):",
      stat || "(none)",
      "",
      "Latest commits on the branch:",
      log || "(none)",
    ].join("\n");
    return summary.length > DIFF_SUMMARY_MAX_CHARS
      ? `${summary.slice(0, DIFF_SUMMARY_MAX_CHARS)}\n[cut]`
      : summary;
  } catch {
    return "(the worktree could not be read)";
  }
}

/** The note a resumed run gets when its base branch moved while it waited. */
export function baseDriftNote(baseBranch: string, from: string | null, to: string | null): string {
  if (from === null || to === null || from === to) return "";
  return (
    `Note: \`origin/${baseBranch}\` moved from ${from.slice(0, 12)} to ${to.slice(0, 12)} ` +
    `while this unit waited. Your branch was not rebased or merged; carry on from where you were.`
  );
}

function answerLines(question: PausedQuestion, answer: PausedAnswer): string[] {
  return [
    `You asked: ${question.question}`,
    "",
    `The answer${answer.by !== null ? ` from ${answer.by}` : ""}:`,
    "",
    answer.text,
  ];
}

/**
 * What a resumed session is sent: the answer, and the drift note when there is
 * one. `tool` is the tool the question was asked with.
 */
export function resumePrompt(opts: {
  tool: string;
  question: PausedQuestion;
  answer: PausedAnswer;
  driftNote: string;
}): string {
  return [
    `A person has answered the question you asked with ${opts.tool}.`,
    "",
    ...answerLines(opts.question, opts.answer),
    "",
    "Your worktree is as you left it. Carry on with the task.",
    ...(opts.driftNote ? ["", opts.driftNote] : []),
  ].join("\n");
}

/**
 * What a fresh run is sent when the paused session could not be resumed: the
 * original prompt, the question and its answer, and what the worktree holds.
 */
export function continuationPrompt(opts: {
  prompt: string;
  question: PausedQuestion;
  answer: PausedAnswer;
  diffSummary: string;
  driftNote: string;
}): string {
  return [
    opts.prompt,
    "",
    "## Continuing paused work",
    "",
    "An earlier run on this task stopped to ask a person a question. Its session could not " +
      "be resumed, so you are picking the work up where it stopped. The worktree holds what " +
      "it had done.",
    "",
    ...answerLines(opts.question, opts.answer),
    "",
    opts.diffSummary,
    ...(opts.driftNote ? ["", opts.driftNote] : []),
  ].join("\n");
}

/** The comment a unit gets when its question waited past `maxPauseAge`. */
export function pauseExpiredComment(opts: {
  question: PausedQuestion;
  maxPauseAge: string;
  marker: string;
}): string {
  return [
    `Phoebe asked a question on this unit and nobody answered within ${opts.maxPauseAge}, so ` +
      `it dropped the paused work and parked the unit.`,
    "",
    `> ${opts.question.question.replace(/\n/g, "\n> ")}`,
    "",
    opts.marker,
  ].join("\n");
}

/** The comment a unit gets when its kind kept failing to act on the answer. */
export function answerFailedComment(opts: {
  question: PausedQuestion;
  answer: PausedAnswer;
  failures: number;
  error: string;
  marker: string;
}): string {
  return [
    `Phoebe could not act on the answer to its question: it failed ${opts.failures} ` +
      `time${opts.failures === 1 ? "" : "s"} in a row, so it dropped the paused work and ` +
      `parked the unit.`,
    "",
    `> ${opts.question.question.replace(/\n/g, "\n> ")}`,
    "",
    `The answer${opts.answer.by !== null ? ` from ${opts.answer.by}` : ""}:`,
    "",
    `> ${opts.answer.text.replace(/\n/g, "\n> ")}`,
    "",
    "The last error:",
    "",
    ...opts.error
      .slice(0, ANSWER_ERROR_MAX_CHARS)
      .split("\n")
      .map((line) => `    ${line}`),
    "",
    opts.marker,
  ].join("\n");
}

/** The comment `ask_human` posts when the unit has used up its questions. */
export function questionLimitComment(opts: {
  question: AskedQuestion;
  maxQuestions: number;
  marker: string;
}): string {
  return [
    `Phoebe needs an answer to go on, but this unit has already asked ${opts.maxQuestions} ` +
      `question${opts.maxQuestions === 1 ? "" : "s"}, the most one unit may ask. ` +
      `It stopped and parked the unit instead.`,
    "",
    `> ${opts.question.question.replace(/\n/g, "\n> ")}`,
    ...(opts.question.context !== null ? ["", opts.question.context] : []),
    ...(opts.question.choices.length > 0
      ? ["", ...opts.question.choices.map((choice, i) => `${i + 1}. ${choice}`)]
      : []),
    "",
    opts.marker,
  ].join("\n");
}
