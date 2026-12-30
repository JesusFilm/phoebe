import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import type { AgentRunUsage } from "./contracts/unit-record.ts";
import { parseDurationMs } from "./duration.ts";
import type { GitRunner } from "./git-model.ts";
import {
  baseDriftNote,
  checkpointRefFor,
  checkpointWorktree,
  chosenChoice,
  consumePausedState,
  continuationPrompt,
  deleteCheckpointRef,
  deletePausedState,
  isGitWorktree,
  listPausedStates,
  pausedStatePath,
  pausedAnswerText,
  pauseExpired,
  readPausedState,
  recordPausedAnswer,
  restoreCheckpoint,
  resumePrompt,
  submoduleWork,
  subtractPriorUsage,
  unconsumePausedState,
  worktreeDiffSummary,
  writePausedState,
  type PausedQuestion,
  type PausedUnitState,
} from "./paused-unit.ts";
import { checkoutGit, type CheckoutGit } from "./checkout-git.ts";
import { startLocalProcess } from "./local-backend.ts";

const IDENTITY = [
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.com",
  "-c",
  "commit.gpgsign=false",
];

const git: GitRunner = (args, opts) =>
  execFileSync("git", [...IDENTITY, ...args], {
    encoding: "utf8",
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    stdio: "pipe",
  }) as unknown as string;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-paused-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repoWithWorktree(): { repo: string; worktree: string } {
  const root = tempDir();
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  git(["add", "-A"], { cwd: repo });
  git(["commit", "--quiet", "-m", "base"], { cwd: repo });
  const worktree = join(root, "wt");
  git(["worktree", "add", "--quiet", "-b", "phoebe/issue-7", worktree, "main"], { cwd: repo });
  return { repo, worktree };
}

const checkout = (dir: string): CheckoutGit =>
  checkoutGit({ start: startLocalProcess, dir, env: () => process.env });

function state(overrides: Partial<PausedUnitState> = {}): PausedUnitState {
  return {
    v: 1,
    pipeline: "work",
    unit: { kind: "issues", id: "issue:7" },
    payload: { ref: "issue:7", github: { objectType: "issue", id: 7 } },
    target: { objectType: "issue", id: 7 },
    baseBranch: "main",
    baseSha: "a".repeat(40),
    checkpoint: null,
    question: {
      id: "q1",
      question: "Which API?",
      context: null,
      choices: [],
      allowFreeform: true,
    },
    askedAt: "2026-12-10T00:00:00.000Z",
    questionCount: 1,
    provider: "claude",
    model: "m",
    sessionId: "s-1",
    priorUsageTotals: null,
    channel: {},
    answer: null,
    ...overrides,
  };
}

function usage(overrides: Partial<AgentRunUsage> = {}): AgentRunUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
    turns: null,
    providerDurationMs: null,
    stopReason: null,
    reportedModels: [],
    usageComplete: true,
    toolCalls: {},
    ...overrides,
  };
}

describe("the checkpoint ref", () => {
  test("is namespaced by pipeline and kind, with the ref encoded into one valid segment", () => {
    const ref = checkpointRefFor("work", { kind: "issues", id: "issue:7" });
    expect(ref).toBe("refs/phoebe/paused/work/issues/issue%3A7");
    expect(checkpointRefFor("work", { kind: "k", id: "../x.lock" })).toBe(
      "refs/phoebe/paused/work/k/%2E%2E%2Fx%2Elock",
    );
    expect(() => git(["check-ref-format", ref])).not.toThrow();
  });

  test("holds dirty and untracked files without moving the branch, and restores them as uncommitted", async () => {
    const { repo, worktree } = repoWithWorktree();
    writeFileSync(join(worktree, "a.txt"), "two\n");
    git(["commit", "--quiet", "-am", "agent commit"], { cwd: worktree });
    const head = git(["rev-parse", "HEAD"], { cwd: worktree }).trim();
    writeFileSync(join(worktree, "a.txt"), "three\n");
    writeFileSync(join(worktree, "new.txt"), "untracked\n");
    mkdirSync(join(worktree, "node_modules"));
    writeFileSync(join(worktree, "node_modules", "dep.js"), "ignored\n");
    const ref = checkpointRefFor("work", { kind: "issues", id: "issue:7" });

    const checkpoint = await checkpointWorktree(checkout(worktree), ref);

    expect(checkpoint).toMatchObject({ ref, head, wip: true, branch: "phoebe/issue-7" });
    expect(git(["rev-parse", "HEAD"], { cwd: worktree }).trim()).toBe(head);
    expect(git(["rev-parse", ref], { cwd: repo }).trim()).toBe(checkpoint.sha);
    expect(git(["show", `${ref}:new.txt`], { cwd: repo })).toBe("untracked\n");
    expect(git(["ls-tree", "-r", "--name-only", ref], { cwd: repo })).not.toContain("node_modules");

    git(["worktree", "remove", "--force", worktree], { cwd: repo });
    git(["worktree", "add", "--quiet", "-B", "phoebe/issue-7", worktree, "main"], { cwd: repo });
    await restoreCheckpoint(checkout(worktree), checkpoint);

    expect(git(["rev-parse", "HEAD"], { cwd: worktree }).trim()).toBe(head);
    expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("three\n");
    expect(readFileSync(join(worktree, "new.txt"), "utf8")).toBe("untracked\n");
    expect(git(["status", "--porcelain"], { cwd: worktree })).toBe(" M a.txt\n?? new.txt\n");
  });

  test("a clean tree is checkpointed as its HEAD, with no WIP commit", async () => {
    const { repo, worktree } = repoWithWorktree();
    const head = git(["rev-parse", "HEAD"], { cwd: worktree }).trim();
    const ref = checkpointRefFor("work", { kind: "issues", id: "issue:7" });

    const checkpoint = await checkpointWorktree(checkout(worktree), ref);

    expect(checkpoint).toMatchObject({ sha: head, head, wip: false });
    deleteCheckpointRef(git, repo, ref);
    expect(() => git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo })).toThrow();
    expect(() => deleteCheckpointRef(git, repo, ref)).not.toThrow();
  });

  test("refuses to checkpoint a worktree whose submodule holds work the removed worktree would take with it", async () => {
    const root = tempDir();
    const lib = join(root, "lib-src");
    mkdirSync(lib);
    git(["init", "--quiet", "--initial-branch=main"], { cwd: lib });
    writeFileSync(join(lib, "x.txt"), "x\n");
    git(["add", "-A"], { cwd: lib });
    git(["commit", "--quiet", "-m", "lib"], { cwd: lib });
    const { repo, worktree } = repoWithWorktree();
    const fileProtocol = ["-c", "protocol.file.allow=always"];
    git([...fileProtocol, "submodule", "add", "--quiet", lib, "vendor lib"], { cwd: repo });
    git(["commit", "--quiet", "-m", "add lib"], { cwd: repo });
    git(["merge", "--quiet", "main"], { cwd: worktree });
    git([...fileProtocol, "submodule", "update", "--quiet", "--init"], { cwd: worktree });
    writeFileSync(join(worktree, "a.txt"), "parent\n");
    expect(await submoduleWork(checkout(worktree))).toEqual([]);

    const sub = join(worktree, "vendor lib");
    writeFileSync(join(sub, "x.txt"), "edited\n");
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);
    git(["commit", "--quiet", "-am", "agent commit in the submodule"], { cwd: sub });
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);
    git(["add", "vendor lib"], { cwd: worktree });
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);
    git(["commit", "--quiet", "-m", "point at the agent's submodule commit"], { cwd: worktree });
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);

    git(["checkout", "--quiet", "--detach", "origin/main"], { cwd: sub });
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);
    git(["reset", "--quiet", "--hard", "HEAD~1"], { cwd: worktree });
    expect(await submoduleWork(checkout(worktree))).toEqual([]);

    writeFileSync(join(sub, "y.txt"), "untracked\n");
    expect(await submoduleWork(checkout(worktree))).toEqual(["vendor lib"]);

    const ref = checkpointRefFor("work", { kind: "issues", id: "issue:7" });
    await expect(checkpointWorktree(checkout(worktree), ref)).rejects.toThrow(
      /cannot save work inside submodules \(vendor lib\)/,
    );
    expect(() => git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo })).toThrow();
  });

  test("a continuation run's summary lists the uncommitted files and the recent commits", async () => {
    const { worktree } = repoWithWorktree();
    writeFileSync(join(worktree, "new.txt"), "x\n");

    const summary = await worktreeDiffSummary(checkout(worktree));

    expect(summary).toContain("?? new.txt");
    expect(summary).toContain("base");
    expect(await isGitWorktree(checkout(worktree))).toBe(true);
    expect(await isGitWorktree(checkout(tempDir()))).toBe(false);
  });
});

describe("the paused-unit file", () => {
  test("round-trips, lists oldest question first, and is gone once deleted", () => {
    const stateDir = tempDir();
    const older = state();
    const newer = state({
      unit: { kind: "reviews", id: "pr:9" },
      askedAt: "2026-12-11T00:00:00.000Z",
    });
    writePausedState(stateDir, newer);
    writePausedState(stateDir, older);

    expect(pausedStatePath(stateDir, "work", older.unit)).toBe(
      join(stateDir, "work", "paused", "issues", "issue%3A7.json"),
    );
    expect(readPausedState(stateDir, "work", older.unit)).toEqual(older);
    expect(listPausedStates(stateDir, "work").map((s) => s.unit.id)).toEqual(["issue:7", "pr:9"]);

    deletePausedState(stateDir, "work", older.unit);
    expect(readPausedState(stateDir, "work", older.unit)).toBeNull();
  });

  test("an unreadable file is reported and skipped", () => {
    const stateDir = tempDir();
    writePausedState(stateDir, state());
    const bad = join(stateDir, "work", "paused", "issues", "junk.json");
    writeFileSync(bad, "{");
    const unreadable: string[] = [];

    const listed = listPausedStates(stateDir, "work", (path) => unreadable.push(path));

    expect(listed).toHaveLength(1);
    expect(unreadable).toEqual([bad]);
  });

  test("a file whose answer lacks its timestamp is reported, not scheduled", () => {
    const stateDir = tempDir();
    writePausedState(stateDir, { ...state(), answer: { text: "REST" } as never });
    const unreadable: string[] = [];

    const listed = listPausedStates(stateDir, "work", (path) => unreadable.push(path));

    expect(listed).toEqual([]);
    expect(unreadable).toHaveLength(1);
  });

  test("the first answer wins", () => {
    const stateDir = tempDir();
    writePausedState(stateDir, state());
    const unit = state().unit;
    const answer = { text: "REST", answeredAt: "2026-12-12T00:00:00.000Z", by: "octo" };

    expect(recordPausedAnswer(stateDir, "work", unit, answer)).toBe(true);
    expect(recordPausedAnswer(stateDir, "work", unit, { ...answer, text: "gRPC" })).toBe(false);
    expect(readPausedState(stateDir, "work", unit)?.answer).toEqual(answer);
    expect(recordPausedAnswer(stateDir, "work", { kind: "x", id: "y" }, answer)).toBe(false);
    expect(existsSync(join(stateDir, "work", "paused", "x"))).toBe(false);
  });

  test("a consumed state is marked on disk, and handing it back clears the mark", () => {
    const stateDir = tempDir();
    const answered = state({
      answer: { text: "REST", answeredAt: "2026-12-12T00:00:00.000Z", by: "octo" },
    });
    writePausedState(stateDir, answered);

    const consumed = consumePausedState(stateDir, answered, new Date("2026-12-13T00:00:00Z"));
    expect(consumed.consumedAt).toBe("2026-12-13T00:00:00.000Z");
    expect(readPausedState(stateDir, "work", answered.unit)).toEqual(consumed);

    unconsumePausedState(stateDir, consumed);
    expect(readPausedState(stateDir, "work", answered.unit)).toEqual(answered);
  });
});

describe("pause expiry", () => {
  const sevenDays = parseDurationMs("7d")!;

  test("an unanswered question expires past maxPauseAge; an answered one never does", () => {
    const asked = state({ askedAt: "2026-12-01T00:00:00.000Z" });
    expect(pauseExpired(asked, new Date("2026-12-07T23:59:59.000Z"), sevenDays)).toBe(false);
    expect(pauseExpired(asked, new Date("2026-12-08T00:00:01.000Z"), sevenDays)).toBe(true);
    const answered = { ...asked, answer: { text: "a", answeredAt: asked.askedAt, by: null } };
    expect(pauseExpired(answered, new Date("2027-01-01T00:00:00.000Z"), sevenDays)).toBe(false);
  });

  test("durations read days, hours, minutes and seconds", () => {
    expect(parseDurationMs("7d")).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseDurationMs("36h")).toBe(36 * 60 * 60 * 1000);
    expect(parseDurationMs("90m")).toBe(90 * 60 * 1000);
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("0d")).toBeNull();
    expect(parseDurationMs("a week")).toBeNull();
  });
});

describe("metering a resumed run", () => {
  test("the conversation totals reached before the pause come off, and unknowns stay unknown", () => {
    const total = usage({
      inputTokens: 1_500,
      outputTokens: 400,
      cacheReadTokens: 900,
      costUsd: 0.75,
      turns: 9,
      reasoningTokens: null,
    });
    const prior = usage({
      inputTokens: 1_000,
      outputTokens: 300,
      cacheReadTokens: null,
      costUsd: 0.5,
      turns: 6,
    });

    expect(subtractPriorUsage(total, prior)).toMatchObject({
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 900,
      costUsd: 0.25,
      turns: 3,
      reasoningTokens: null,
    });
    expect(subtractPriorUsage(usage({ costUsd: 0.1 }), prior).costUsd).toBe(0);
  });

  test("what is left after a lower bound comes off is incomplete", () => {
    const total = usage({ usageComplete: true });
    expect(subtractPriorUsage(total, usage({ usageComplete: true })).usageComplete).toBe(true);
    expect(subtractPriorUsage(total, usage({ usageComplete: false })).usageComplete).toBe(false);
  });
});

describe("the prompts a resumed unit gets", () => {
  const question = state().question;
  const answer = { text: "Use REST.", answeredAt: "2026-12-12T00:00:00.000Z", by: "octo" };

  test("a base that moved earns a one-line note; one that did not earns none", () => {
    expect(baseDriftNote("main", "a".repeat(40), "a".repeat(40))).toBe("");
    expect(baseDriftNote("main", null, "b".repeat(40))).toBe("");
    expect(baseDriftNote("main", "a".repeat(40), "b".repeat(40))).toBe(
      "Note: `origin/main` moved from aaaaaaaaaaaa to bbbbbbbbbbbb while this unit waited. " +
        "Your branch was not rebased or merged; carry on from where you were.",
    );
  });

  test("the resume prompt carries the answer and the drift note", () => {
    const prompt = resumePrompt({
      tool: "ask_human",
      question,
      answer,
      driftNote: "Note: drift.",
    });
    expect(prompt).toContain("You asked: Which API?");
    expect(prompt).toContain("The answer from octo:\n\nUse REST.");
    expect(prompt.endsWith("Note: drift.")).toBe(true);
  });

  test("a choice is picked by its number or its text alone, not by a reply that goes on", () => {
    const offered: PausedQuestion = { ...question, choices: ["File them", "Change the plan"] };
    const chosen = (reply: string) =>
      chosenChoice(offered, { ...answer, text: pausedAnswerText(offered, reply) });
    expect(["1", " #2 ", "1.", "change the plan"].map(chosen)).toEqual([
      "File them",
      "Change the plan",
      "File them",
      "Change the plan",
    ]);
    expect(
      ["1 ticket is wrong, don't file yet", "2, but rename it", "3", "Neither."].map(chosen),
    ).toEqual([null, null, null, null]);
  });

  test("a choice whose text opens with another choice's number is picked by its text", () => {
    const offered: PausedQuestion = { ...question, choices: ["24 hours", "1 week"] };
    const chosen = (reply: string) =>
      chosenChoice(offered, { ...answer, text: pausedAnswerText(offered, reply) });
    expect(["1 week", "1 WEEK", "01", "#02)", "1 week, maybe"].map(chosen)).toEqual([
      "1 week",
      "1 week",
      "24 hours",
      "1 week",
      null,
    ]);
  });

  test("the continuation prompt starts from the original and adds the answer and the worktree", () => {
    const prompt = continuationPrompt({
      prompt: "Work issue #7.",
      question,
      answer,
      diffSummary: "?? new.txt",
      driftNote: "",
    });
    expect(prompt.startsWith("Work issue #7.\n\n## Continuing paused work")).toBe(true);
    expect(prompt).toContain("Use REST.");
    expect(prompt).toContain("?? new.txt");
  });
});
