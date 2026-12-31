import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import { createCloneLeases } from "./clone-lease.ts";
import type { GitHubStubOverrides } from "./github-stub.ts";
import {
  BRANCH,
  connectRunnerOf,
  git,
  ISSUE,
  PROVIDER_KEY,
  pushedFile,
  pushedLog,
  runnerVolume,
  work,
  world,
  type HarnessBackend,
  type Run,
  type Turn,
  type World,
} from "./issue-run-harness.ts";
import type { UnitCommand } from "./execution-backend.ts";
import { derivePaths } from "./paths.ts";
import {
  checkpointRefFor,
  pausedSessionPath,
  pausedStatePath,
  readPausedState,
  recordPausedAnswer,
  type PausedUnitState,
} from "./paused-unit.ts";
import { unitOwner } from "./unit-scope.ts";
import {
  defineWorkKind,
  type WorkKindRunCtx,
  type WorkspaceMode,
} from "./work-kinds/definition.ts";

const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const noObjections: Turn = async (run) => {
  await run.call("report_objections", { objections: [] });
};

function pushToOrigin(w: World, branch: string, name: string, text: string): void {
  const seed = join(w.root, "seed");
  if (!existsSync(seed)) git(w.root, "clone", "--quiet", w.origin, seed);
  git(seed, "fetch", "--quiet", "origin");
  git(seed, "checkout", "--quiet", "-B", branch, "origin/main");
  writeFileSync(join(seed, name), text);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", branch);
  git(seed, "push", "--quiet", "origin", `HEAD:${branch}`);
}

const pullRequest = (w: World, more: { mergeable?: string; mergeStateStatus?: string } = {}) => {
  const pr = {
    number: asPrNumber(70),
    headRefName: asBranchRef(BRANCH),
    baseRefName: asBranchRef("main"),
    headRefOid: asSha(git(w.origin, "rev-parse", BRANCH)),
    mergeable: "MERGEABLE",
    mergeStateStatus: "UNSTABLE",
    authorLogin: "phoebe-bot",
    ...more,
  };
  return {
    openPrs: () => [pr],
    mergeInfo: () => Promise.resolve(pr),
    currentMergeInfo: () => pr,
    commitCheckItems: () => [{ workflowName: "ci", status: "completed", conclusion: "failure" }],
    prCommentBodies: () => [],
    prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
    listQuarantinedPrs: () => [],
    listOwnOpenPrs: () => [],
    blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    reviewSummaryComments: () => [],
    reviewThreads: () => [
      {
        isResolved: false,
        comments: [{ authorLogin: "octocat", body: "Why?", createdAt: "2026-08-18T00:00:00Z" }],
      },
    ],
  } as unknown as GitHubStubOverrides;
};

const kindRunning = (workspace: WorkspaceMode, run: (ctx: WorkKindRunCtx) => Promise<void>) =>
  defineWorkKind({
    name: "mine",
    oneShotEligible: true,
    promptFile: "issue.md",
    workspace,
    usesExecutionBackend: true,
    report: { noun: "unit(s)", describe: () => "a unit" },
    fetch: () => Promise.resolve({}),
    select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
    run: (_unit, ctx) => run(ctx),
  });

const clonesLeftIn = async (w: World): Promise<string[]> => {
  const connection = await connectRunnerOf(w);
  try {
    return (await connection.listClones()).map(({ id }) => id);
  } finally {
    await connection.close();
  }
};

describe.skipIf(process.platform !== "linux")("whole units (#1312)", () => {
  describe.each<HarnessBackend>(["local", "runner"])("on the %s backend", (backend) => {
    test("an issue goes from selection to a pull request, its pre-review included", async () => {
      const w = world();
      writeFileSync(join(w.root, "issue.md"), "IMPLEMENT !`git log -1 --format=%s origin/main`");
      const { runs, record, units } = await work(w, [commit, noObjections], {
        backend,
        config: { installCommand: "echo installed > ignored.txt; rm ignored.txt" },
        kind: { preReview: true },
      });
      expect(record).toMatchObject({ outcome: "completed", branch: BRANCH });
      expect(runs[0]!.prompt).toBe("IMPLEMENT base");
      expect(pushedFile(w, "b.ts")).toBe("export const b = 1;");
      expect(w.pr.body).toContain("#7");
      expect(units.every(({ closed }) => closed)).toBe(true);
    });

    test("a later issue run goes on from the pull request's head", async () => {
      const w = world();
      await work(w, [commit], { backend });
      const more: Turn = (run) => {
        expect(readFileSync(join(run.cwd, "b.ts"), "utf8")).toContain("b = 1");
        run.commit({ "c.ts": "export const c = 1;\n" }, "more");
      };
      expect((await work(w, [more], { backend })).record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["more", "work"]);
    });

    test("failing checks are fixed and pushed", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "b.ts", "export const b = ;\n");
      const { record } = await work(w, [commit], {
        backend,
        builtIn: "checks",
        github: pullRequest(w),
      });
      expect(record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["work", BRANCH]);
    });

    test("review feedback is handled and pushed", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "b.ts", "export const b = 2;\n");
      const { record } = await work(w, [commit], {
        backend,
        builtIn: "reviews",
        github: pullRequest(w),
      });
      expect(record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["work", BRANCH]);
    });

    test("a run its deadline stops still has its commits pushed", async () => {
      const w = world();
      const timers: (() => void)[] = [];
      const { record } = await work(
        w,
        [
          async (run) => {
            await commit(run);
            timers[0]!();
            await run.killed;
            return 143;
          },
        ],
        { backend, onTimer: (fire) => void timers.push(fire) },
      );
      expect(record).toMatchObject({ outcome: "timed-out" });
      await expect.poll(() => w.pr.body).not.toBeNull();
      expect(pushedLog(w)).toEqual(["work"]);
    });

    test("what a reviewer changed is put back", async () => {
      const w = world();
      const meddle: Turn = async (run) => {
        writeFileSync(join(run.cwd, "loose.ts"), "export {};\n");
        run.commit({ "sneak.ts": "export {};\n" }, "sneak");
        await noObjections(run);
      };
      const { log } = await work(w, [commit, meddle], { backend, kind: { preReview: true } });
      expect(log).toContain("changed the worktree or its branch; put both back");
      expect(pushedLog(w)).toEqual(["work"]);
    });

    test("a merged blocker is merged ahead of the base", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "b.ts", "export const b = 2;\n");
      pushToOrigin(w, "phoebe/blocker", "blocker.ts", "export {};\n");
      git(w.origin, "update-ref", "refs/pull/9/head", "phoebe/blocker");
      git(w.origin, "update-ref", "-d", "refs/heads/phoebe/blocker");
      const outcomes: string[] = [];
      const custom = kindRunning("scratch", async (ctx) => {
        ctx.origin.fetch();
        outcomes.push(await ctx.agent.cleanMerge(asBranchRef(BRANCH), [asPrNumber(9)]));
      });
      const { log } = await work(w, [], { backend, custom });
      expect(outcomes).toEqual(["pushed"]);
      expect(pushedFile(w, "blocker.ts")).toBe("export {};");
      expect(log).not.toContain("Kept unit clone");
    });

    test("a push that a kind does not await is still made", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "b.ts", "export const b = 2;\n");
      const custom = kindRunning("scratch", (ctx) =>
        ctx.agent.prWorkflow({
          pr: { prNumber: asPrNumber(70), headRefName: asBranchRef(BRANCH) },
          promptArgs: { ISSUE_NUMBER: "7" },
          onResult: ({ push }) => void push(),
        }),
      );
      const { record } = await work(w, [commit], { backend, custom });
      expect(record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["work", BRANCH]);
    });

    const conflicting = (w: World) =>
      pullRequest(w, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });

    test("a conflict only the agent can resolve is resolved and pushed", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "app.ts", "export const a = 2;\n");
      pushToOrigin(w, "main", "app.ts", "export const a = 3;\n");
      const resolveIt: Turn = (run) => {
        expect(git(run.cwd, "status", "--porcelain")).toContain("UU app.ts");
        run.commit({ "app.ts": "export const a = 5;\n" }, "resolve");
      };
      const { record } = await work(w, [resolveIt], {
        backend,
        builtIn: "conflicts",
        github: conflicting(w),
      });
      expect(record.outcome).toBe("completed");
      expect(pushedFile(w, "app.ts")).toBe("export const a = 5;");
      expect(git(w.origin, "merge-base", "main", BRANCH)).toBe(git(w.origin, "rev-parse", "main"));
    });

    test("a merge with no conflicts is pushed without an agent", async () => {
      const w = world();
      pushToOrigin(w, BRANCH, "b.ts", "export const b = 2;\n");
      pushToOrigin(w, "main", "app.ts", "export const a = 3;\n");
      const { record, runs } = await work(w, [], {
        backend,
        builtIn: "conflicts",
        github: conflicting(w),
      });
      expect(record.outcome).toBe("completed");
      expect(runs).toEqual([]);
      expect(pushedFile(w, "app.ts")).toBe("export const a = 3;");
    });
  });

  test("the record and the spend of a unit are the same on both", async () => {
    const recordOn = async (backend: HarnessBackend) => {
      const { record } = await work(world(), [commit, noObjections], {
        backend,
        kind: { preReview: true },
        env: { ANTHROPIC_API_KEY: PROVIDER_KEY },
      });
      return { ...record, headSha: record.headSha === null ? null : "a commit" };
    };
    const local = await recordOn("local");
    expect(local.agentRuns).toHaveLength(2);
    expect(local.agentRuns[0]).toMatchObject({ costBasis: "api" });
    expect(await recordOn("runner")).toEqual(local);
  });

  test("nothing that starts in the container holds a GitHub token or the engine's own place", async () => {
    const w = world();
    writeFileSync(join(w.root, "issue.md"), "IMPLEMENT !`echo from $HOME`");
    const { units, runs } = await work(w, [commit, noObjections], {
      backend: "runner",
      kind: { preReview: true },
      env: {
        GH_TOKEN: "the-engines-token",
        GITHUB_TOKEN: "another-token",
        PATH: `${process.env["PATH"]}:/only/in/the/engine`,
        HOME: "/home/of-the-engine",
        TMPDIR: "/tmp-of-the-engine",
      },
    });
    const commands = units.flatMap((unit) => unit.commands);
    expect(commands.length).toBeGreaterThan(10);
    const said = JSON.stringify(commands.map(({ args, env }) => [args, env]));
    for (const secret of ["the-engines-token", "another-token", "of-the-engine", PROVIDER_KEY]) {
      expect(said).not.toContain(secret);
    }
    expect(said).not.toContain("/only/in/the/engine");
    expect(runs[0]!.prompt).toBe(`IMPLEMENT from ${process.env["HOME"]}`);
    expect(runs[0]!.env).toMatchObject({
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      ANTHROPIC_API_KEY: "run-token",
    });
  });

  test("Cursor gets the unit's home in its own, and not the engine's", async () => {
    const { record, runs, units } = await work(world(), [commit], {
      backend: "runner",
      kind: { provider: "cursor" },
      env: { CURSOR_API_KEY: "a-key", HOME: "/home/of-the-engine" },
    });
    expect(record.outcome).toBe("completed");
    const args = units.flatMap(({ commands }) => commands.flatMap((command) => command.args));
    expect(args).toContain(process.env["HOME"]);
    expect(args).not.toContain("/home/of-the-engine");
    expect(runs[0]!.env["HOME"]).not.toBe(process.env["HOME"]);
    expect(existsSync(runs[0]!.env["HOME"]!)).toBe(false);
  });

  test("the MCP config is the unit's alone to read, and gone once the agent has exited", async () => {
    const seen: { path: string; mode: number }[] = [];
    const look: Turn = (run: Run) => {
      const path = run.args[run.args.indexOf("--mcp-config") + 1]!;
      seen.push({ path, mode: statSync(path).mode & 0o777 });
      return commit(run);
    };
    await work(world(), [look], { backend: "runner" });
    expect(seen).toEqual([{ path: expect.any(String), mode: 0o600 }]);
    expect(existsSync(seen[0]!.path)).toBe(false);
  });

  test.each(["gh issue view 7", "gh issue view 7 | cat", "echo $(gh issue view 7 || true)"])(
    "a shell block with `%s` fails with the variable to use",
    async (block) => {
      const w = world();
      writeFileSync(join(w.root, "issue.md"), `IMPLEMENT !\`${block}\``);
      const { record, runs } = await work(w, [], { backend: "runner" });
      expect(record).toMatchObject({
        outcome: "failed",
        detail: expect.stringContaining("{{ISSUE_JSON}}"),
      });
      expect(runs).toEqual([]);
    },
  );

  test("no clone is left of a unit whose work is on GitHub", async () => {
    const w = world();
    await work(w, [commit], { backend: "runner" });
    expect(await clonesLeftIn(w)).toEqual([]);
  });

  describe("a unit that pauses on a question (#1313)", () => {
    const UNIT = { kind: "issues", id: `issue:${ISSUE}` } as const;
    const QUESTION = "Which export should stay?";
    const stateOf = (w: World): string => derivePaths("acme/widget", w.root).stateDir;
    const pausedIn = (w: World): PausedUnitState | null =>
      readPausedState(stateOf(w), "work", UNIT);
    const sessionOf = (w: World): string => pausedSessionPath(stateOf(w), "work", UNIT);
    const refsIn = (w: World): string =>
      git(derivePaths("acme/widget", w.root).repoDir, "for-each-ref", "refs/phoebe");

    const transcriptOf = ({ env }: Run): string =>
      join(
        env["CLAUDE_CONFIG_DIR"] ?? join(env["HOME"]!, ".claude"),
        "projects",
        env["CLAUDE_CODE_PROJECT_DIR_NAME"]!,
        "sess-1.jsonl",
      );

    const ask: Turn = async (run) => {
      await commit(run);
      writeFileSync(join(run.cwd, "notes.txt"), "half done");
      mkdirSync(dirname(transcriptOf(run)), { recursive: true });
      writeFileSync(transcriptOf(run), "what was said");
      const reply = await run.call("ask_human", { question: QUESTION });
      expect(reply.isError).not.toBe(true);
    };
    const finish: Turn = (run) => {
      expect(readFileSync(join(run.cwd, "notes.txt"), "utf8")).toBe("half done");
      expect(git(run.cwd, "status", "--porcelain")).toBe("?? notes.txt");
      run.commit({ "c.ts": "export const c = 1;\n" }, "finish");
    };

    const answerIt = (w: World): void => {
      const answer = { text: "Keep b.", answeredAt: "2026-08-19T00:00:00.000Z", by: "octocat" };
      expect(recordPausedAnswer(stateOf(w), "work", UNIT, answer)).toBe(true);
    };

    const expectFreshRunWithTheWork = (w: World, runs: readonly Run[]): void => {
      expect(runs).toHaveLength(1);
      expect(runs[0]!.args).not.toContain("--resume");
      const { prompt } = runs[0]!;
      expect(prompt).toContain(`IMPLEMENT #${ISSUE}`);
      expect(prompt).toContain(`You asked: ${QUESTION}`);
      expect(prompt).toContain("Keep b.");
      expect(prompt).toContain("?? notes.txt");
      expect(pushedLog(w)).toEqual(["finish", "work"]);
      expect(pausedIn(w)).toBeNull();
      expect(existsSync(sessionOf(w))).toBe(false);
      expect(refsIn(w)).toBe("");
    };

    test("it resumes its session at the same path after its clone and the runner's volume are gone", async () => {
      const w = world();
      const asked = await work(w, [ask], { backend: "runner" });
      expect(asked.record.outcome).toBe("paused");
      expect(asked.log).not.toContain("Kept unit clone");
      expect(await clonesLeftIn(w)).toEqual([]);
      expect(pausedIn(w)).toMatchObject({
        sessionId: "sess-1",
        checkpoint: { branch: BRANCH, wip: true },
        container: { clone: expect.stringMatching(/^clone-/) },
      });
      expect(statSync(sessionOf(w)).mode & 0o777).toBe(0o600);

      rmSync(runnerVolume(w), { recursive: true });
      rmSync(join(w.root, "home"), { recursive: true });
      answerIt(w);
      const goOn: Turn = (run) => {
        expect(readFileSync(transcriptOf(run), "utf8")).toBe("what was said");
        return finish(run);
      };
      const { record, runs } = await work(w, [goOn], { backend: "runner" });
      expect(record.outcome).toBe("completed");
      expect(runs[0]!.args.join(" ")).toContain("--resume sess-1");
      expect(runs[0]!.prompt).toContain("Keep b.");
      expect(runs[0]!.cwd).toBe(asked.runs[0]!.cwd);
      expect(pushedLog(w)).toEqual(["finish", "work"]);
      expect(pausedIn(w)).toBeNull();
      expect(existsSync(sessionOf(w))).toBe(false);
      expect(refsIn(w)).toBe("");
      expect(await clonesLeftIn(w)).toEqual([]);
    });

    test("it can ask again after it resumed", async () => {
      const w = world();
      await work(w, [ask], { backend: "runner" });
      answerIt(w);
      const askAgain: Turn = async (run) => {
        writeFileSync(transcriptOf(run), "what was said, and more");
        await run.call("ask_human", { question: "And c?" });
      };
      expect((await work(w, [askAgain], { backend: "runner" })).record.outcome).toBe("paused");
      expect(pausedIn(w)).toMatchObject({ questionCount: 2, answer: null });
      answerIt(w);
      const goOn: Turn = (run) => {
        expect(readFileSync(transcriptOf(run), "utf8")).toBe("what was said, and more");
        return finish(run);
      };
      expect((await work(w, [goOn], { backend: "runner" })).record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["finish", "work"]);
    });

    const packs = ({ file, args }: UnitCommand): boolean => file === "tar" && args[0] === "-cf";
    const makesAClone = ({ file, args }: UnitCommand): boolean =>
      file === "git" && args[0] === "init";
    const unpacks = ({ file, args }: UnitCommand): boolean => file === "tar" && args[0] !== "-cf";

    test("a session that cannot be copied out leaves the work to a fresh run", async () => {
      const w = world();
      const asked = await work(w, [ask], { backend: "runner", isBroken: packs });
      expect(asked.record.outcome).toBe("paused");
      expect(asked.log).toContain("Could not copy the session of issues issue:7 out");
      expect(pausedIn(w)).toMatchObject({ sessionId: null });
      answerIt(w);
      const { record, runs } = await work(w, [finish], { backend: "runner" });
      expect(record.outcome).toBe("completed");
      expectFreshRunWithTheWork(w, runs);
    });

    test.each<[string, (w: World) => void, ((command: UnitCommand) => boolean)?]>([
      ["cannot be unpacked", () => {}, unpacks],
      ["is damaged", (w) => writeFileSync(sessionOf(w), "x".repeat(2_000))],
      ["is gone", (w) => rmSync(sessionOf(w))],
    ])("a saved session that %s leaves the work to a fresh run", async (_what, spoil, isBroken) => {
      const w = world();
      await work(w, [ask], { backend: "runner" });
      answerIt(w);
      spoil(w);
      const { record, runs, log } = await work(w, [finish], {
        backend: "runner",
        ...(isBroken !== undefined ? { isBroken } : {}),
      });
      expect(record.outcome).toBe("completed");
      expect(log).toContain("Could not copy the paused session into the container");
      expectFreshRunWithTheWork(w, runs);
    });

    test("a session whose clone name is still taken leaves the work to a fresh run", async () => {
      const w = world();
      await work(w, [ask], { backend: "runner" });
      const connection = await connectRunnerOf(w);
      const place = { unit: UNIT, workspace: "worktree" } as const;
      const { execution } = await connection.openNewClone(place, pausedIn(w)!.container!.clone!);
      await execution.close();
      await connection.close();
      answerIt(w);
      const { record, runs, log } = await work(w, [finish], { backend: "runner" });
      expect(record.outcome).toBe("completed");
      expect(log).toContain("could not be made again under its name");
      expectFreshRunWithTheWork(w, runs);
    });

    test("work stays on its ref when a second pause cannot be saved", async () => {
      const w = world();
      await work(w, [ask], { backend: "runner" });
      answerIt(w);
      const askAgain: Turn = async (run) => {
        writeFileSync(join(run.cwd, "more.txt"), "further");
        mkdirSync(`${pausedStatePath(stateOf(w), "work", UNIT)}.${process.pid}.tmp`);
        await run.call("ask_human", { question: "And c?" });
      };
      const { record, log } = await work(w, [askAgain], { backend: "runner" });
      expect(record.outcome).not.toBe("paused");
      expect(log).toContain("its work stays on refs/phoebe/paused/");
      const repo = derivePaths("acme/widget", w.root).repoDir;
      const ref = checkpointRefFor("work", UNIT);
      expect(git(repo, "show", `${ref}:more.txt`)).toBe("further");
    });

    test("a clone that cannot be made leaves the answered unit for a later pass", async () => {
      const w = world();
      await work(w, [ask], { backend: "runner" });
      answerIt(w);
      const { record, runs } = await work(w, [], { backend: "runner", isBroken: makesAClone });
      expect(record.outcome).toBe("failed");
      expect(runs).toEqual([]);
      expect(pausedIn(w)).toMatchObject({ sessionId: "sess-1", answer: { text: "Keep b." } });
      const later = await work(w, [finish], { backend: "runner" });
      expect(later.record.outcome).toBe("completed");
      expect(later.runs[0]!.args).toContain("--resume");
      expect(pushedLog(w)).toEqual(["finish", "work"]);
    });

    test("a checkpoint that cannot be fetched fails the unit and keeps its clone", async () => {
      const w = world();
      const hide: Turn = async (run) => {
        git(run.cwd, "config", "uploadpack.hideRefs", "refs/phoebe");
        await ask(run);
      };
      const { record, log } = await work(w, [hide], { backend: "runner" });
      expect(record.outcome).not.toBe("paused");
      expect(log).toContain("the checkpoint of its work did not reach the hub");
      expect(pausedIn(w)).toBeNull();
      const [kept, ...others] = await clonesLeftIn(w);
      expect(others).toEqual([]);
      const files = join(runnerVolume(w), "clones", kept!);
      expect(readFileSync(join(files, "notes.txt"), "utf8")).toBe("half done");
    });

    test.each<[string, HarnessBackend, HarnessBackend]>([
      ["in", "local", "runner"],
      ["out", "runner", "local"],
    ])(
      "one that paused before its tenant opted %s goes on as a fresh run with its code",
      async (_way, before, after) => {
        const w = world();
        await work(w, [ask], { backend: before });
        expect(pausedIn(w)).toMatchObject({ sessionId: "sess-1" });
        answerIt(w);
        const { record, runs } = await work(w, [finish], { backend: after });
        expect(record.outcome).toBe("completed");
        expectFreshRunWithTheWork(w, runs);
      },
    );

    test("a kind with a readonly workspace gets its session back too", async () => {
      const w = world();
      const custom = {
        ...kindRunning("readonly", (ctx) => ctx.agent.run({ promptArgs: { ISSUE_NUMBER: "7" } })),
        pausable: true,
      };
      const unit = { kind: "mine", id: "u" };
      const say: Turn = async (run) => {
        mkdirSync(dirname(transcriptOf(run)), { recursive: true });
        writeFileSync(transcriptOf(run), "what was said");
        await run.call("ask_human", { question: QUESTION });
      };
      const asked = await work(w, [say], { backend: "runner", custom });
      expect(asked.record.outcome).toBe("paused");
      expect(await clonesLeftIn(w)).toEqual([]);
      const answer = { text: "Yes.", answeredAt: "2026-08-19T00:00:00.000Z", by: null };
      recordPausedAnswer(stateOf(w), "work", unit, answer);
      const listen: Turn = (run) => {
        expect(readFileSync(transcriptOf(run), "utf8")).toBe("what was said");
      };
      const failed = await work(w, [], { backend: "runner", custom, isBroken: makesAClone });
      expect(failed.record.outcome).toBe("failed");
      const { record, runs } = await work(w, [listen], { backend: "runner", custom });
      expect(record.outcome).toBe("completed");
      expect(runs[0]!.args).toContain("--resume");
      expect(runs[0]!.cwd).toBe(asked.runs[0]!.cwd);
    });

    test("a readonly workspace comes back as it was, though the default branch moved", async () => {
      const w = world();
      const custom = {
        ...kindRunning("readonly", (ctx) => ctx.agent.run({ promptArgs: { ISSUE_NUMBER: "7" } })),
        pausable: true,
      };
      const note: Turn = async (run) => {
        writeFileSync(join(run.cwd, "notes.txt"), "half done");
        await run.call("ask_human", { question: QUESTION });
      };
      expect((await work(w, [note], { backend: "runner", custom })).record.outcome).toBe("paused");
      pushToOrigin(w, "main", "newer.ts", "export {};\n");
      const answer = { text: "Yes.", answeredAt: "2026-08-19T00:00:00.000Z", by: null };
      recordPausedAnswer(stateOf(w), "work", { kind: "mine", id: "u" }, answer);
      const look: Turn = (run) => {
        expect(readFileSync(join(run.cwd, "notes.txt"), "utf8")).toBe("half done");
        expect(existsSync(join(run.cwd, "newer.ts"))).toBe(false);
      };
      const { record, runs } = await work(w, [look], { backend: "runner", custom });
      expect(record.outcome).toBe("completed");
      expect(runs).toHaveLength(1);
      expect(await clonesLeftIn(w)).toEqual([]);
    });
  });

  test("a clone whose work is not on GitHub is reported and kept", async () => {
    const w = world();
    const leave: Turn = async (run) => {
      await commit(run);
      writeFileSync(join(run.cwd, "unsaved.ts"), "export {};\n");
    };
    const { log } = await work(w, [leave], { backend: "runner" });
    expect(log).toContain("1 uncommitted file(s)");
    expect(await clonesLeftIn(w)).toHaveLength(1);
  });

  test("clones an earlier run left are dealt with when the pipeline starts", async () => {
    const w = world();
    const connection = await connectRunnerOf(w);
    const place = { unit: { kind: "issues", id: "issue:9" }, workspace: "worktree" } as const;
    for (const id of ["clone-mine", "clone-orphan", "clone-sibling"]) {
      const { execution, dir } = await connection.openNewClone(place, id);
      git(dir, "init", "--quiet");
      git(dir, "fetch", "--quiet", w.origin, "main:refs/remotes/origin/main");
      git(dir, "checkout", "--quiet", "--detach", "origin/main");
      await execution.close();
    }
    await connection.close();
    const { stateDir } = derivePaths("acme/widget", w.root);
    const leases = createCloneLeases(stateDir);
    const branch = asBranchRef(BRANCH);
    leases.take({ id: "clone-mine", branch, owner: unitOwner("work", place.unit) });
    const siblings = unitOwner("nightly", place.unit);
    leases.take({ id: "clone-sibling", branch: asBranchRef("phoebe/other"), owner: siblings });
    const { record, log } = await work(w, [commit], {
      backend: "runner",
      config: { pipelines: { nightly: { order: ["checks"] } } },
    });
    expect(record.outcome).toBe("completed");
    expect(log).toContain("Broke a stale lease on unit clone clone-mine");
    expect(await clonesLeftIn(w)).toEqual(["clone-sibling"]);
  });

  test("a readonly kind reads, runs its agent and writes in a clone and a scratch of its own", async () => {
    const w = world();
    const places: string[] = [];
    const custom = kindRunning("readonly", async (ctx) => {
      const { dir, scratch } = ctx.workspace;
      places.push(dir, scratch);
      const app = await ctx.execution.files.read(join(dir, "app.ts"));
      expect(app?.toString()).toContain("a = 1");
      await ctx.execution.files.write(join(scratch, "note.md"), "noted");
      const { stdout } = await ctx.execution.run({ file: "cat", args: [join(scratch, "note.md")] });
      expect(stdout).toBe("noted");
      await ctx.agent.run({ promptArgs: { ISSUE_NUMBER: "7" } });
    });
    const { record, runs } = await work(w, [() => 0], { backend: "runner", custom });
    expect(record).toMatchObject({ outcome: "completed" });
    expect(runs[0]!.cwd).toBe(places[0]);
    expect(places.filter((path) => existsSync(path))).toEqual([]);
    expect(await clonesLeftIn(w)).toEqual([]);
  });

  test("a kind can prepare the clone a helper made before its agent starts", async () => {
    const w = world();
    pushToOrigin(w, BRANCH, "b.ts", "export const b = 2;\n");
    const custom = kindRunning("scratch", (ctx) =>
      ctx.agent.prWorkflow({
        pr: { prNumber: asPrNumber(70), headRefName: asBranchRef(BRANCH) },
        promptArgs: { ISSUE_NUMBER: "7" },
        beforeAgent: (dir) => ctx.execution.files.write(join(dir, "plan.md"), "the plan"),
        onResult: ({ push }) => push(),
      }),
    );
    const { record } = await work(
      w,
      [
        (run) => {
          expect(readFileSync(join(run.cwd, "plan.md"), "utf8")).toBe("the plan");
          return commit(run);
        },
      ],
      { backend: "runner", custom },
    );
    expect(record.outcome).toBe("completed");
    expect(pushedFile(w, "plan.md")).toBe("the plan");
  });

  test.each<[string, WorkspaceMode, (ctx: WorkKindRunCtx) => Promise<unknown>]>([
    ["withCheckout", "readonly", (ctx) => ctx.agent.withCheckout(() => Promise.resolve())],
    ["openCheckout", "scratch", (ctx) => ctx.execution.openCheckout()],
    ["ctx.workspace", "worktree", (ctx) => Promise.resolve().then(() => ctx.workspace.dir)],
  ])("%s says that it does not work there yet", async (what, workspace, use) => {
    const custom = kindRunning(workspace, async (ctx) => void (await use(ctx)));
    const { record } = await work(world(), [], { backend: "runner", custom });
    expect(record).toMatchObject({
      outcome: "failed",
      detail: expect.stringMatching(
        new RegExp(`${what}.*not available in a tenant's own container`),
      ),
    });
  });
});
