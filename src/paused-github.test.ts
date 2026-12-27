import { describe, expect, test } from "vite-plus/test";
import {
  answerFromReply,
  githubChannelOf,
  parsePausedMarker,
  pausedAnsweredComment,
  pausedCancelledComment,
  pausedMarker,
  pausedQuestionComment,
  scanPauseReplies,
  type PauseThreadComment,
} from "./paused-github.ts";
import type { PausedQuestion } from "./paused-unit.ts";

const QUESTION: PausedQuestion = {
  id: "9f2c4a1b",
  question: "REST or gRPC?\nBoth would work.",
  context: "The client team already speaks REST.",
  choices: ["REST", "gRPC"],
  allowFreeform: true,
};

const ASKED_AT = "2026-08-18T00:00:00.000Z";
const POLICY = { phoebeLogin: "phoebe-bot", extraAuthors: [] as string[] };

function comment(id: number, overrides: Partial<PauseThreadComment> = {}): PauseThreadComment {
  return {
    id,
    body: `reply ${id}`,
    createdAt: `2026-08-18T0${id}:00:00Z`,
    authorLogin: "octo",
    authorAssociation: "MEMBER",
    authorIsBot: false,
    ...overrides,
  };
}

function asked(createdAt = "2026-08-18T00:30:00Z"): PauseThreadComment {
  return comment(100, {
    body: `Phoebe has a question\n\n${pausedMarker(QUESTION.id)}`,
    createdAt,
    authorLogin: "phoebe-bot",
    authorAssociation: "OWNER",
  });
}

function scan(comments: PauseThreadComment[], policy = POLICY) {
  return scanPauseReplies({ comments, questionId: QUESTION.id, postedAt: ASKED_AT, policy });
}

describe("the question comment", () => {
  const body = pausedQuestionComment({
    question: QUESTION,
    questionCount: 1,
    maxQuestions: 3,
    maxPauseAge: "7d",
    expiresAt: "2026-08-25T00:00:00.000Z",
  });

  test("quotes the question, then the context, the numbered choices, how to answer and when it expires", () => {
    expect(body).toBe(
      [
        "**Phoebe has a question** (1 of 3). Its work on this unit is paused until someone answers.",
        "",
        "> REST or gRPC?",
        "> Both would work.",
        "",
        "The client team already speaks REST.",
        "",
        "1. REST",
        "2. gRPC",
        "",
        "Reply with a comment: the number of a choice, or an answer of your own. The first reply " +
          "from a repository owner, member or collaborator resumes the work. If nobody answers " +
          "within 7d (by 2026-08-25T00:00:00.000Z), Phoebe drops the paused work and labels this " +
          "`phoebe:blocked`. Close this or remove `phoebe:paused` to drop it now.",
        "",
        "<!-- phoebe-paused id=9f2c4a1b -->",
      ].join("\n"),
    );
  });

  test("ends on the marker that names the question", () => {
    expect(parsePausedMarker(body)).toBe(QUESTION.id);
    expect(parsePausedMarker("<!-- phoebe-blocked -->")).toBeNull();
  });

  test("asks for a choice number when free answers are not taken, and plain text when there are no choices", () => {
    const strict = pausedQuestionComment({
      question: { ...QUESTION, allowFreeform: false },
      questionCount: 2,
      maxQuestions: 3,
      maxPauseAge: "36h",
      expiresAt: "x",
    });
    expect(strict).toContain("(2 of 3)");
    expect(strict).toContain("Reply with a comment naming the number of one choice.");

    const open = pausedQuestionComment({
      question: { ...QUESTION, context: null, choices: [] },
      questionCount: 1,
      maxQuestions: 1,
      maxPauseAge: "7d",
      expiresAt: "x",
    });
    expect(open).toContain("Reply with a comment to answer.");
    expect(open).not.toContain("1. ");
    expect(open).not.toContain("The client team");
  });
});

describe("the GitHub channel record", () => {
  test("names the question it posted, so a new question on the same unit is posted afresh", () => {
    const channel = { github: { questionId: "q1", postedAt: ASKED_AT }, other: 1 };
    expect(githubChannelOf(channel, "q1")).toEqual({ questionId: "q1", postedAt: ASKED_AT });
    expect(githubChannelOf(channel, "q2")).toBeNull();
    expect(githubChannelOf({}, "q1")).toBeNull();
  });
});

describe("finding the answer among the replies", () => {
  test("the first reply after the question comment from an owner, member or collaborator answers", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      const result = scan([
        asked(),
        comment(1, { authorAssociation: association, authorLogin: "Ada" }),
        comment(2),
      ]);
      expect(result.answer?.id).toBe(1);
    }
  });

  test("a comment created before the question comment never answers, even when edited after it", () => {
    const result = scan([comment(0, { createdAt: "2026-08-18T00:10:00Z" }), asked()]);
    expect(result).toEqual({ answer: null, refused: [] });
  });

  test("without the question comment in the thread, the time it was posted stands in", () => {
    expect(scan([comment(1)]).answer?.id).toBe(1);
    expect(scan([comment(1, { createdAt: "2026-08-17T23:00:00Z" })])).toEqual({
      answer: null,
      refused: [],
    });
  });

  test("a stranger's reply is passed over without consuming the question, and the next authorized one answers", () => {
    const result = scan([
      asked(),
      comment(1, { authorLogin: "drive-by", authorAssociation: "NONE" }),
      comment(2, { authorLogin: "contrib", authorAssociation: "CONTRIBUTOR" }),
      comment(3),
    ]);
    expect(result.answer?.id).toBe(3);
    expect(result.refused.map((refusal) => [refusal.comment.id, refusal.reason])).toEqual([
      [1, "drive-by is none, not an owner, member, collaborator or pauseAnswerAuthors entry"],
      [2, "contrib is contributor, not an owner, member, collaborator or pauseAnswerAuthors entry"],
    ]);
  });

  test("a handle in pauseAnswerAuthors answers whatever its association, with or without an @", () => {
    const stranger = comment(1, { authorLogin: "Outside-Reviewer", authorAssociation: "NONE" });
    expect(scan([asked(), stranger]).answer).toBeNull();
    expect(
      scan([asked(), stranger], { ...POLICY, extraAuthors: ["@outside-reviewer"] }).answer?.id,
    ).toBe(1);
  });

  test("Phoebe's own comments, bots and authorless comments never answer, even as members or listed authors", () => {
    const result = scan(
      [
        asked(),
        comment(1, { authorLogin: "PHOEBE-BOT", authorAssociation: "OWNER" }),
        comment(2, { authorLogin: "phoebe-app[bot]", authorAssociation: "NONE" }),
        comment(3, { authorLogin: "renovate", authorIsBot: true }),
        comment(4, { authorLogin: null }),
        comment(5, { body: "Copied <!-- phoebe-paused id=9f2c4a1b -->" }),
      ],
      { ...POLICY, extraAuthors: ["phoebe-app[bot]", "renovate"] },
    );
    expect(result.answer).toBeNull();
    expect(result.refused.map((refusal) => refusal.reason)).toEqual([
      "it is Phoebe's own",
      "its author is a bot",
      "its author is a bot",
      "it has no author",
      "it carries a Phoebe marker",
    ]);
  });

  test("replies are taken in the order they were posted, not the order they were listed", () => {
    const result = scan([asked(), comment(3), comment(2)]);
    expect(result.answer?.id).toBe(2);
  });
});

describe("the answer a reply records", () => {
  test("carries the reply's full text, author and time", () => {
    expect(answerFromReply(QUESTION, comment(1, { body: "  Neither — use GraphQL.  " }))).toEqual({
      text: "Neither — use GraphQL.",
      answeredAt: "2026-08-18T01:00:00Z",
      by: "octo",
    });
  });

  test("spells out the choice a reply names by number", () => {
    expect(answerFromReply(QUESTION, comment(1, { body: "2. Streaming matters." })).text).toBe(
      "Choice 2: gRPC\n\n2. Streaming matters.",
    );
    expect(answerFromReply(QUESTION, comment(1, { body: "1" })).text).toBe("Choice 1: REST\n\n1");
    expect(answerFromReply(QUESTION, comment(1, { body: "3" })).text).toBe("3");
    expect(answerFromReply(QUESTION, comment(1, { body: "10 more minutes" })).text).toBe(
      "10 more minutes",
    );
  });
});

describe("the comments an answer or cancel outside GitHub leaves (#1142)", () => {
  const answer = { text: "Choice 1: REST\n\n1", answeredAt: ASKED_AT, by: "device:laptop" };

  test("the audit comment quotes the question and the answer and carries its own marker", () => {
    expect(pausedAnsweredComment({ question: QUESTION, answer })).toBe(
      [
        "**Answered** by device:laptop outside GitHub. Phoebe is resuming the paused work with " +
          "this answer; later replies here are not read.",
        "",
        "> REST or gRPC?\n> Both would work.",
        "",
        "> Choice 1: REST\n> \n> 1",
        "",
        "<!-- phoebe-paused-answered id=9f2c4a1b -->",
      ].join("\n"),
    );
    expect(pausedCancelledComment({ question: QUESTION, by: null })).toMatch(
      /^\*\*Cancelled\*\* by an operator outside GitHub\.[\s\S]*<!-- phoebe-paused-cancelled id=9f2c4a1b -->$/,
    );
  });

  test("both name the agent session they came through (#1199)", () => {
    const through = 'by device:laptop outside GitHub, through the agent session "laptop". Phoebe ';
    const agentSession = "laptop";
    expect(pausedAnsweredComment({ question: QUESTION, answer, agentSession })).toContain(
      `**Answered** ${through}`,
    );
    expect(
      pausedCancelledComment({ question: QUESTION, by: "device:laptop", agentSession }),
    ).toContain(`**Cancelled** ${through}`);
  });

  test("neither is ever read as the question, or as an answer to it", () => {
    const audit = pausedAnsweredComment({ question: QUESTION, answer });
    expect(parsePausedMarker(audit)).toBeNull();
    const found = scan([
      asked(),
      comment(1, { body: audit, authorLogin: "octo", authorAssociation: "OWNER" }),
    ]);
    expect(found.answer).toBeNull();
    expect(found.refused.map((refused) => refused.reason)).toEqual(["it carries a Phoebe marker"]);
  });
});
