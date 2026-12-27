import type { PhoebeLabel } from "./labels.ts";
import { pausedAnswerText, type PausedAnswer, type PausedQuestion } from "./paused-unit.ts";

/** The label an issue or PR wears while a unit on it waits for an answer. */
export const PHOEBE_PAUSED_LABEL = "phoebe:paused";

/** The label as {@link addUnitLabelCreatingIfMissing} creates it in a repo that lacks it. */
export const PHOEBE_PAUSED: PhoebeLabel = {
  name: PHOEBE_PAUSED_LABEL,
  description: "Phoebe asked a question here — reply with a comment to let it carry on",
};

/** The `author_association` values whose replies answer a paused unit. */
export const PAUSE_ANSWER_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

const PHOEBE_MARKER_RE = /<!--\s*phoebe-/i;

/** The hidden line a question comment carries, naming the question it asks. */
export function pausedMarker(questionId: string): string {
  return `<!-- phoebe-paused id=${questionId} -->`;
}

/** The question id a comment's paused marker names, or `null` when it has none. */
export function parsePausedMarker(body: string): string | null {
  return /<!--\s*phoebe-paused\s+id=([^\s>]+)\s*-->/i.exec(body)?.[1] ?? null;
}

/**
 * What a paused unit's GitHub channel keeps in {@link PausedUnitState.channel}:
 * the question it announced, so a pass that failed half-way posts it again,
 * and a resumed unit that asks a new question is announced afresh.
 */
export type PausedGitHubChannel = {
  questionId: string;
  postedAt: string;
};

/** The GitHub channel's record on a paused unit's `channel`, or `null` before its question is posted. */
export function githubChannelOf(
  channel: Record<string, unknown>,
  questionId: string,
): PausedGitHubChannel | null {
  const github = channel["github"];
  if (typeof github !== "object" || github === null) return null;
  const record = github as Partial<PausedGitHubChannel>;
  if (record.questionId !== questionId || typeof record.postedAt !== "string") return null;
  return { questionId: record.questionId, postedAt: record.postedAt };
}

/** The comment that puts a paused unit's question to the people on its issue or PR. */
export function pausedQuestionComment(opts: {
  question: PausedQuestion;
  questionCount: number;
  maxQuestions: number;
  maxPauseAge: string;
  expiresAt: string;
}): string {
  const { question } = opts;
  const hasChoices = question.choices.length > 0;
  const howToAnswer = !hasChoices
    ? "Reply with a comment to answer."
    : question.allowFreeform
      ? "Reply with a comment: the number of a choice, or an answer of your own."
      : "Reply with a comment naming the number of one choice.";
  return [
    `**Phoebe has a question** (${opts.questionCount} of ${opts.maxQuestions}). ` +
      `Its work on this unit is paused until someone answers.`,
    "",
    `> ${question.question.replace(/\n/g, "\n> ")}`,
    ...(question.context !== null ? ["", question.context] : []),
    ...(hasChoices ? ["", ...question.choices.map((choice, i) => `${i + 1}. ${choice}`)] : []),
    "",
    `${howToAnswer} The first reply from a repository owner, member or collaborator ` +
      `resumes the work. If nobody answers within ${opts.maxPauseAge} (by ${opts.expiresAt}), ` +
      `Phoebe drops the paused work and labels this \`phoebe:blocked\`. Close this or remove ` +
      `\`${PHOEBE_PAUSED_LABEL}\` to drop it now.`,
    "",
    pausedMarker(question.id),
  ].join("\n");
}

/** One comment on a paused unit's issue or PR, as the answer scan reads it. */
export type PauseThreadComment = {
  id: number;
  /** The comment's page on GitHub, when the read carried it. */
  url?: string;
  body: string;
  createdAt: string;
  authorLogin: string | null;
  authorAssociation: string;
  authorIsBot: boolean;
};

/** Who may answer a paused unit besides the repository's owners, members and collaborators. */
export type PauseAnswerPolicy = {
  phoebeLogin: string;
  extraAuthors: readonly string[];
};

/** Why a reply did not answer the question. */
export type RefusedReply = {
  comment: PauseThreadComment;
  reason: string;
};

/** What the scan found: the answering reply, if any, and the replies it passed over. */
export type PauseReplyScan = {
  answer: PauseThreadComment | null;
  refused: RefusedReply[];
};

function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function refusalOf(comment: PauseThreadComment, policy: PauseAnswerPolicy): string | null {
  const login = comment.authorLogin;
  if (login === null) return "it has no author";
  if (sameLogin(login, policy.phoebeLogin)) return "it is Phoebe's own";
  if (comment.authorIsBot || login.toLowerCase().endsWith("[bot]")) return "its author is a bot";
  if (PHOEBE_MARKER_RE.test(comment.body)) return "it carries a Phoebe marker";
  if (PAUSE_ANSWER_ASSOCIATIONS.includes(comment.authorAssociation)) return null;
  if (policy.extraAuthors.some((handle) => sameLogin(handle.replace(/^@/, ""), login))) {
    return null;
  }
  return `${login} is ${comment.authorAssociation.toLowerCase()}, not an owner, member, collaborator or pauseAnswerAuthors entry`;
}

/**
 * Find the reply that answers question `questionId`: the oldest comment posted
 * after the question comment by an authorized author. A comment is placed by
 * when it was created, so an older comment edited later never answers, and an
 * edit to the issue or PR body is not a comment at all. Without the question
 * comment in `comments`, `postedAt` stands in for its time.
 */
export function scanPauseReplies(opts: {
  comments: readonly PauseThreadComment[];
  questionId: string;
  postedAt: string;
  policy: PauseAnswerPolicy;
}): PauseReplyScan {
  const asked = opts.comments.find(
    (comment) => parsePausedMarker(comment.body) === opts.questionId,
  );
  const since = Date.parse(asked?.createdAt ?? opts.postedAt);
  const refused: RefusedReply[] = [];
  const replies = opts.comments
    .filter((comment) => comment !== asked && Date.parse(comment.createdAt) > since)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const comment of replies) {
    const reason = refusalOf(comment, opts.policy);
    if (reason === null) return { answer: comment, refused };
    refused.push({ comment, reason });
  }
  return { answer: null, refused };
}

/**
 * The answer a reply records. A reply that opens with the number of one of
 * the question's choices has that choice spelled out ahead of its full text.
 */
export function answerFromReply(question: PausedQuestion, reply: PauseThreadComment): PausedAnswer {
  return {
    text: pausedAnswerText(question, reply.body),
    answeredAt: reply.createdAt,
    by: reply.authorLogin,
  };
}

/** The hidden line on the comment that mirrors an answer given outside GitHub. */
export function pausedAnsweredMarker(questionId: string): string {
  return `<!-- phoebe-paused-answered id=${questionId} -->`;
}

/** The hidden line on the comment that says a paused unit was cancelled outside GitHub. */
export function pausedCancelledMarker(questionId: string): string {
  return `<!-- phoebe-paused-cancelled id=${questionId} -->`;
}

function quoted(text: string): string {
  return `> ${text.replace(/\n/g, "\n> ")}`;
}

function outsideGitHub(agentSession: string | undefined): string {
  return agentSession === undefined
    ? "outside GitHub"
    : `outside GitHub, through the agent session "${agentSession}"`;
}

/**
 * The comment that puts an answer given through the deployment API or
 * `phoebe answer` on the record of the issue or PR, so the thread shows who
 * answered and that later replies no longer count. `agentSession` is the label
 * of the agent session the answer came through, when it came through one.
 */
export function pausedAnsweredComment(opts: {
  question: PausedQuestion;
  answer: PausedAnswer;
  agentSession?: string;
}): string {
  return [
    `**Answered** by ${opts.answer.by ?? "an operator"} ${outsideGitHub(opts.agentSession)}. ` +
      `Phoebe is resuming the paused work with this answer; later replies here are not read.`,
    "",
    quoted(opts.question.question),
    "",
    quoted(opts.answer.text),
    "",
    pausedAnsweredMarker(opts.question.id),
  ].join("\n");
}

/** The comment that says a paused unit's question was withdrawn outside GitHub. */
export function pausedCancelledComment(opts: {
  question: PausedQuestion;
  by: string | null;
  agentSession?: string;
}): string {
  return [
    `**Cancelled** by ${opts.by ?? "an operator"} ${outsideGitHub(opts.agentSession)}. ` +
      `Phoebe dropped the paused work without resuming it, so a reply to this question is no longer read.`,
    "",
    quoted(opts.question.question),
    "",
    pausedCancelledMarker(opts.question.id),
  ].join("\n");
}
