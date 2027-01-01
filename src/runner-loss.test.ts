import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import type { ContainerOutage } from "./contracts/container-outage.ts";
import type { GitHubStubOverrides } from "./github-stub.ts";
import {
  BRANCH,
  git,
  ISSUE,
  pushedLog,
  runnerVolume,
  startRunnerOf,
  work,
  world,
  type StartedRunner,
  type Turn,
  type World,
} from "./issue-run-harness.ts";
import { derivePaths } from "./paths.ts";
import { readPausedState, recordPausedAnswer } from "./paused-unit.ts";
import { PHOEBE_QUARANTINE_LABEL } from "./quarantine.ts";
import type { RunnerConnection } from "./runner/connect.ts";
import type { UnitRecordInput } from "./unit-record.ts";
import { defineWorkKind } from "./work-kinds/definition.ts";

const UNIT = { kind: "issues", id: `issue:${ISSUE}` } as const;
const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const settled = (count: number) => (records: readonly UnitRecordInput[]) => records.length >= count;
const outcomes = (records: readonly UnitRecordInput[]) => records.map(({ outcome }) => outcome);
const stateOf = (w: World): string => derivePaths("acme/widget", w.root).stateDir;
const clonesOf = (w: World): string[] => readdirSync(join(runnerVolume(w), "clones"));

function containerOf(w: World, refusals = 0) {
  let runner: StartedRunner | null = null;
  let left = refusals;
  let tries = 0;
  const goDown = async (): Promise<void> => {
    const gone = runner;
    runner = null;
    left = refusals;
    await gone?.stop();
  };
  return {
    tries: () => tries,
    goDown,
    connect: async (): Promise<RunnerConnection> => {
      tries += 1;
      if (left > 0) {
        left -= 1;
        throw new Error("The runner did not answer.");
      }
      runner ??= await startRunnerOf(w);
      return await runner.connect();
    },
  };
}

const takingItDown =
  (container: { goDown(): Promise<void> }): Turn =>
  async (run) => {
    run.commit({ "lost.ts": "export {};\n" }, "lost");
    writeFileSync(join(run.cwd, "half.ts"), "export const half =");
    await container.goDown();
    await new Promise(() => {});
  };

describe.skipIf(process.platform !== "linux")("a tenant whose runner goes away (#1317)", () => {
  test("a lost unit is requeued right away, and starts from scratch once the runner is back", async () => {
    const w = world();
    const container = containerOf(w, 3);
    const triesWhenRequeued: number[] = [];
    const again: Turn = (run) => {
      expect(git(run.cwd, "log", "--format=%s")).toBe("base");
      expect(clonesOf(w)).toHaveLength(1);
      return commit(run);
    };
    const { records, writes, log } = await work(w, [takingItDown(container), again], {
      backend: "runner",
      connect: container.connect,
      until: (all) => {
        if (all.length === 1) triesWhenRequeued.push(container.tries());
        return all.length >= 2;
      },
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(records[0]).toMatchObject({ quarantined: false });
    expect(writes[0]).toBe("unlabel processing");
    expect(writes.filter((write) => write.startsWith("comment"))).toEqual([]);
    expect(triesWhenRequeued[0]).toBeLessThan(container.tries());
    expect(log).toContain("1 of 3 in a row before quarantine");
    expect(pushedLog(w)).toEqual(["work"]);
    expect(clonesOf(w)).toEqual([]);
  });

  test("a lost unit's clone goes too when only the connection was cut", async () => {
    const w = world();
    const runner = await startRunnerOf(w);
    let connection: RunnerConnection | null = null;
    const cut: Turn = async (run) => {
      await commit(run);
      await connection!.close();
      await new Promise(() => {});
    };
    const { records } = await work(w, [cut, commit], {
      backend: "runner",
      connect: async () => (connection = await runner.connect()),
      until: (all) => all.length >= 2 && clonesOf(w).length === 0,
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(clonesOf(w)).toEqual([]);
    await runner.stop();
  });

  test("while it is down the tenant takes no slot, and its other jobs go on", async () => {
    const w = world();
    const container = containerOf(w, 20);
    const whenDown = { sweeps: 0 };
    const slots: number[] = [];
    const { record, log } = await work(w, [commit], {
      backend: "runner",
      connect: container.connect,
      github: {
        listNativelyStackedPrs: () => {
          if (container.tries() <= 20) whenDown.sweeps += 1;
          return [];
        },
      },
      slotClient: {
        acquire: () => {
          slots.push(container.tries());
          return Promise.resolve();
        },
        release: () => {},
      } as never,
    });
    expect(record.outcome).toBe("completed");
    expect(whenDown.sweeps).toBeGreaterThan(1);
    expect(slots).toEqual([21]);
    expect(log.match(/trying again until the container can be used/g)).toHaveLength(1);
  });

  test("the bootstrapper hears why the container cannot be used, and that it is back (#1318)", async () => {
    const w = world();
    const container = containerOf(w, 3);
    const told: (ContainerOutage | null)[] = [];
    const { records } = await work(w, [takingItDown(container), commit], {
      backend: "runner",
      connect: container.connect,
      until: settled(2),
      reportClient: {
        pass: () => {},
        snapshot: () => {},
        record: () => {},
        container: (outage) => told.push(outage),
      },
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    const down = expect.objectContaining({ reason: "not-answering" });
    expect(told).toEqual([down, null, down, null]);
  });

  test("a slot that is granted once the runner has gone is given back", async () => {
    const w = world();
    const container = containerOf(w, 2);
    const slots: string[] = [];
    const { records } = await work(w, [commit], {
      backend: "runner",
      connect: container.connect,
      slotClient: {
        acquire: async () => {
          slots.push("acquire");
          if (slots.length > 1) return;
          await container.goDown();
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
        release: () => void slots.push("release"),
      } as never,
    });
    expect(outcomes(records)).toEqual(["completed"]);
    expect(slots).toEqual(["acquire", "release", "acquire", "release"]);
  });

  const loseOnce = async (w: World, github: GitHubStubOverrides = {}) => {
    const container = containerOf(w);
    return await work(w, [takingItDown(container)], {
      backend: "runner",
      connect: container.connect,
      until: settled(1),
      github,
    });
  };

  test("the third loss in a row quarantines it, and restarts of the engine do not reset the count", async () => {
    const w = world();
    for (const _loss of [1, 2]) {
      const { record, writes } = await loseOnce(w);
      expect(record).toMatchObject({ outcome: "lost", quarantined: false });
      expect(writes).toEqual(["unlabel processing"]);
    }
    const { record, writes } = await loseOnce(w);
    expect(record).toMatchObject({ outcome: "lost", quarantined: true });
    expect(writes.slice(0, 2)).toEqual(["unlabel processing", `label ${PHOEBE_QUARANTINE_LABEL}`]);
    expect(writes[2]).toContain("the tenant's container went down each of the last 3 times");
    expect(writes).toHaveLength(3);
    expect((await loseOnce(w)).record.quarantined).toBe(false);
  });

  test("a run that ends any other way starts the count over", async () => {
    const w = world();
    await loseOnce(w);
    await loseOnce(w);
    expect(
      (await work(w, [() => 0], { backend: "runner", until: settled(1) })).record.outcome,
    ).toBe("unproductive");
    expect((await loseOnce(w)).record).toMatchObject({ outcome: "lost", quarantined: false });
  });

  test("a claim that GitHub would not release is released later, and is no unproductive run", async () => {
    const w = world();
    const container = containerOf(w);
    let labelled = false;
    let refusals = 2;
    const { records, writes } = await work(w, [takingItDown(container), commit], {
      backend: "runner",
      connect: container.connect,
      until: settled(2),
      github: {
        listReadyIssues: () =>
          labelled
            ? []
            : [
                {
                  number: ISSUE,
                  title: "Export b",
                  body: "",
                  labels: [],
                  createdAt: "2026-01-01T00:00:00Z",
                },
              ],
        listLabeledIssues: () =>
          labelled
            ? [
                {
                  number: ISSUE,
                  title: "Export b",
                  body: "",
                  labels: ["ready-for-agent", "processing"],
                  createdAt: "2026-01-01T00:00:00Z",
                },
              ]
            : [],
        issueLabels: () => (labelled ? ["ready-for-agent", "processing"] : ["ready-for-agent"]),
        addIssueLabel: () => {
          labelled = true;
        },
        removeIssueLabel: () => {
          if (refusals-- > 0) throw new Error("GitHub is down");
          labelled = false;
        },
      },
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(writes.filter((write) => write.includes("without a PR"))).toEqual([]);
  });

  test("a merge that was cut off leaves no failure comment on the pull request", async () => {
    const w = world();
    const seed = join(w.root, "seed");
    git(w.root, "clone", "--quiet", w.origin, seed);
    for (const [branch, file] of [
      [BRANCH, "b.ts"],
      ["main", "c.ts"],
    ] as const) {
      git(seed, "checkout", "--quiet", "-B", branch, "origin/main");
      writeFileSync(join(seed, file), "export {};\n");
      git(seed, "add", "-A");
      git(seed, "commit", "--quiet", "-m", file);
      git(seed, "push", "--quiet", "origin", `HEAD:${branch}`);
    }
    const pr = {
      number: asPrNumber(70),
      headRefName: asBranchRef(BRANCH),
      baseRefName: asBranchRef("main"),
      headRefOid: asSha(git(w.origin, "rev-parse", BRANCH)),
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      authorLogin: "phoebe-bot",
    };
    const comments: string[] = [];
    const container = containerOf(w);
    let wentDown = false;
    const { records } = await work(w, [], {
      backend: "runner",
      builtIn: "conflicts",
      connect: container.connect,
      until: settled(2),
      isBroken: ({ file, args }) => {
        if (wentDown || file !== "git" || args[0] !== "merge") return false;
        wentDown = true;
        void container.goDown();
        return true;
      },
      github: {
        openPrs: () => [pr],
        mergeInfo: () => Promise.resolve(pr),
        currentMergeInfo: () => pr,
        prCommentBodies: () => [],
        prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
        listQuarantinedPrs: () => [],
        listOwnOpenPrs: () => [],
        blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
        postPrComment: (_pr: unknown, body: string) => void comments.push(body),
      } as unknown as GitHubStubOverrides,
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(comments).toEqual([]);
  });

  test("a checkout that a kind asked for goes too, and the unit runs again", async () => {
    const w = world();
    const container = containerOf(w);
    const left: number[] = [];
    const custom = defineWorkKind({
      name: "mine",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "readonly",
      usesExecutionBackend: true,
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
      run: (_unit, ctx) =>
        ctx.agent.withCheckout(async ({ dir }) => {
          left.push(clonesOf(w).length);
          await ctx.execution.files.write(join(dir, "half.ts"), "export const half =");
          if (left.length > 1) return;
          await container.goDown();
          await ctx.execution.run({ file: "true", args: [], cwd: dir });
        }),
    });
    const { records } = await work(w, [], {
      backend: "runner",
      custom,
      connect: container.connect,
      until: settled(2),
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(left).toEqual([2, 2]);
    expect(clonesOf(w)).toEqual([]);
  });

  test("a unit with no GitHub target is quarantined in memory", async () => {
    const w = world();
    const container = containerOf(w);
    let runs = 0;
    const custom = defineWorkKind({
      name: "mine",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "scratch",
      usesExecutionBackend: true,
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: (_gathered, ctx) => ({
        unit: ctx.quarantined.has("u") ? null : { ref: "u" },
        skipped: [],
        total: 1,
      }),
      run: async (_unit, ctx) => {
        runs += 1;
        await container.goDown();
        await ctx.execution.run({ file: "true", args: [] });
      },
    });
    const { records, log } = await work(w, [], {
      backend: "runner",
      custom,
      connect: container.connect,
      until: settled(3),
    });
    expect(records.map(({ quarantined }) => quarantined)).toEqual([false, false, true]);
    expect(runs).toBe(3);
    expect(log).toContain("container went down each of the last 3 times");
  });

  describe("and a unit that waits for an answer", () => {
    const pausedIn = (w: World) => readPausedState(stateOf(w), "work", UNIT);
    const transcriptOf = (env: Record<string, string>): string =>
      join(
        env["CLAUDE_CONFIG_DIR"] ?? join(env["HOME"]!, ".claude"),
        "projects",
        env["CLAUDE_CODE_PROJECT_DIR_NAME"]!,
        "sess-1.jsonl",
      );
    const ask: Turn = async (run) => {
      await commit(run);
      mkdirSync(dirname(transcriptOf(run.env)), { recursive: true });
      writeFileSync(transcriptOf(run.env), "what was said");
      await run.call("ask_human", { question: "Which export should stay?" });
    };
    const pauseAndAnswer = async (w: World): Promise<void> => {
      expect((await work(w, [ask], { backend: "runner" })).record.outcome).toBe("paused");
      const answer = { text: "Keep b.", answeredAt: "2026-08-19T00:00:00.000Z", by: "octocat" };
      expect(recordPausedAnswer(stateOf(w), "work", UNIT, answer)).toBe(true);
    };
    const finish: Turn = (run) => {
      expect(run.args.join(" ")).toContain("--resume sess-1");
      expect(readFileSync(transcriptOf(run.env), "utf8")).toBe("what was said");
      run.commit({ "c.ts": "export const c = 1;\n" }, "finish");
    };

    test("the answer waits for the runner", async () => {
      const w = world();
      await pauseAndAnswer(w);
      const container = containerOf(w, 20);
      const { record } = await work(w, [finish], { backend: "runner", connect: container.connect });
      expect(record.outcome).toBe("completed");
      expect(container.tries()).toBe(21);
      expect(pushedLog(w)).toEqual(["finish", "work"]);
      expect(pausedIn(w)).toBeNull();
    });

    test("a loss after it resumed keeps the answer", async () => {
      const w = world();
      await pauseAndAnswer(w);
      const once = containerOf(w);
      const { records } = await work(w, [takingItDown(once), finish], {
        backend: "runner",
        connect: once.connect,
        until: settled(2),
      });
      expect(outcomes(records)).toEqual(["lost", "completed"]);
      expect(pushedLog(w)).toEqual(["finish", "work"]);
    });

    test("the third loss after it resumed drops the answer", async () => {
      const w = world();
      await pauseAndAnswer(w);
      for (const _loss of [1, 2]) {
        await loseOnce(w);
        expect(pausedIn(w)).toMatchObject({ answer: { text: "Keep b." } });
      }
      expect((await loseOnce(w)).record.quarantined).toBe(true);
      expect(pausedIn(w)).toBeNull();
    });
  });
});
