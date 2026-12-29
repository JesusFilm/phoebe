import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { buildBenchReport } from "../../src/bench-report.ts";
import { resolveContenders, type runBench } from "../../src/bench-run.ts";
import { asBranchRef, asPrNumber, asSha } from "../../src/branded.ts";
import { resolveConfig, type PhoebeUserConfig } from "../../src/config-schema.ts";
import type { BenchFixture, BenchRunConfig, BenchTrial } from "../../src/contracts/bench.ts";
import type { AgentRunRecord } from "../../src/contracts/unit-record.ts";
import type { MentioningIssue } from "../../src/github-client.ts";
import { stubGitHub } from "../../src/github-stub.ts";
import { selectPipeline } from "../../src/pipeline.ts";
import type { WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { createBenchKind } from "./index.ts";
import { resolveBenchOptions } from "./options.ts";

const A = "claude-sonnet-5-5";
const B = "claude-sonnet-5-6";
const C = "claude-sonnet-6";
const X = "claude-opus-5-5";
const RUN_ID = "2026-11-26T12-00-00-000Z";
const STATE_FILE = "data/acme/widget/state/bench/default-model.json";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "phoebe-default-model-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixtureOf(issue: number, pr: number): BenchFixture {
  return {
    issue: { number: issue, title: `Issue ${issue}`, body: "Do it.", comments: [] },
    pr: { number: pr, headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
    baseSha: "c".repeat(40),
  };
}

const SUITE = JSON.stringify({
  v: 1,
  repo: "acme/widget",
  selectedAt: "2026-11-24T00:00:00.000Z",
  selection: { by: "query", since: null, limit: 20 },
  fixtures: [fixtureOf(1, 10), fixtureOf(3, 30), fixtureOf(2, 20)],
  skipped: [],
});

type BenchOutcome = {
  failing?: string[];
  losing?: string[];
  unstable?: boolean;
  interrupted?: boolean;
};
type BenchCall = Parameters<typeof runBench>[0];
type Contender = { provider: string; model: string; effort: string | null; promptFile: string };

function agentRun(costUsd: number): AgentRunRecord {
  return { costUsd, costBasis: "api", inputTokens: 1000 } as AgentRunRecord;
}

function deployment(opts: { suite?: string | null } = {}) {
  const dir = mkdtempSync(join(root, "d-"));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("prompts/issues-prompt.md", "Work on #{{ISSUE_NUMBER}}.\n");
  if (opts.suite !== null) write("bench/suite.json", opts.suite ?? SUITE);

  const issues: Array<{ title: string; body: string }> = [];
  const calls: BenchCall[] = [];
  const compared: Contender[][] = [];
  const recorded: AgentRunRecord[] = [];
  const logged: string[] = [];
  let outcome: BenchOutcome | Error = {};
  let refuseIssue: "before" | "after" | null = null;

  const bench: typeof runBench = async (run) => {
    calls.push(run);
    if (outcome instanceof Error) throw outcome;
    const { failing = [], losing = [], unstable = false, interrupted = false } = outcome;
    const contenders = resolveContenders({
      config: run.config,
      env: run.env,
      benchConfig: run.benchConfig!,
      runtimeRoot: run.runtimeRoot,
      deploymentDir: run.runtimeRoot,
    }).map((resolved) => resolved.contender);
    compared.push(
      contenders.map(({ provider, model, effort, promptFile }) => ({
        provider,
        model,
        effort,
        promptFile,
      })),
    );
    const runConfig = {
      runId: RUN_ID,
      repo: "acme/widget",
      suite: { path: run.suitePath, fixtures: run.suite.fixtures.map((f) => f.issue.number) },
      contenders,
      repeat: run.benchConfig!.repeat ?? 1,
      judge: run.benchConfig!.judge ?? null,
      checkCommand: "npm run check",
      testCommand: "npm test",
    } as BenchRunConfig;
    const pass = { command: "x", exitCode: 0, durationMs: 1 };
    const trials = contenders.flatMap((contender) =>
      (unstable ? [] : run.suite.fixtures).map((fixture, index) => {
        const failed = failing.includes(contender.model);
        const passes =
          !failed && !losing.includes(contender.model) && (index === 0 || contender.model === B);
        return {
          contender: contender.name,
          outcome: passes ? "completed" : "failed",
          change: failed ? "none" : "committed",
          durationMs: 60_000,
          gates: { install: pass, check: pass, test: passes ? pass : { ...pass, exitCode: 1 } },
          patch: failed ? null : "patches/x.patch",
          agentRuns: [agentRun(contender.model === B ? 0.4 : 0.5)],
          judgement: null,
          fixture: { issue: fixture.issue.number, pr: fixture.pr.number, baseSha: "c" },
        } as unknown as BenchTrial;
      }),
    );
    for (const trial of trials) run.onTrial?.(trial);
    return {
      runId: RUN_ID,
      runDir: "/nowhere",
      trials,
      report: buildBenchReport({
        runConfig,
        trials,
        baselines: {},
        unstable: unstable
          ? run.suite.fixtures.map((f) => ({
              issue: f.issue.number,
              pr: f.pr.number,
              gate: "test" as const,
              exitCode: 1,
              baselinePassedAt: null,
            }))
          : [],
        finishedAt: new Date("2026-11-26T13:00:00.000Z"),
        interrupted,
      }),
    };
  };

  type Process = {
    builtIn: string;
    user?: Partial<PhoebeUserConfig>;
    issues?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
    options?: Record<string, unknown>;
    prs?: number[];
    quarantined?: string[];
    inFlight?: string[];
  };

  let minutes = 0;
  function start(opts: Process) {
    const config = selectPipeline(
      resolveConfig(
        {
          repoSlug: "acme/widget",
          repoUrl: "https://github.com/acme/widget.git",
          installCommand: "npm ci",
          checkCommand: "npm run check",
          testCommand: "npm test",
          defaultModels: { claude: opts.builtIn },
          pipelines: {
            work: { kinds: { issues: opts.issues ?? {} } },
            bench: { kinds: { bench: { path: "phoebe-agent/kinds/bench" } } },
          },
          ...opts.user,
        },
        { dataBase: join(dir, "data") },
      ),
      "bench",
    );
    const kind = createBenchKind(
      config,
      resolveBenchOptions(
        { suite: "bench/suite.json", benchNewDefault: true, ...opts.options },
        "kinds.bench",
        {},
      ),
      {
        runBench: bench,
        runtimeRoot: dir,
        builtInModels: {
          claude: opts.builtIn,
          cursor: "composer",
          codex: opts.builtIn,
          pi: opts.builtIn,
          opencode: "vendor/model",
          antigravity: "gemini",
          grok: "grok",
        },
      },
    );
    const scratch = mkdtempSync(join(root, "scratch-"));
    const ctx = {
      kind: "bench",
      config,
      env: opts.env ?? {},
      github: stubGitHub({
        listLabeledPrs: () =>
          (opts.prs ?? []).map((pr) => ({
            number: asPrNumber(pr),
            title: `PR ${pr}`,
            headRefName: asBranchRef(`feature-${pr}`),
            headSha: asSha("d".repeat(40)),
            labels: ["phoebe:bench"],
          })),
        createIssue: (issue) => {
          if (refuseIssue === "before") throw new Error("HTTP 502");
          issues.push(issue);
          if (refuseIssue === "after") throw new Error("the connection dropped");
          return 100 + issues.length;
        },
        listIssuesMentioning: (text) =>
          issues.flatMap(({ title, body }, index) =>
            body.includes(text) ? [{ number: 101 + index, title, body } as MentioningIssue] : [],
          ),
      }).forCycle(),
      origin: { fetch: () => {} },
      clock: { now: () => new Date(Date.UTC(2026, 10, 26, 12, minutes++)) },
      inFlight: new Set(opts.inFlight ?? []),
      quarantined: new Set(opts.quarantined ?? []),
      log: (line: string) => logged.push(line),
      workspace: { mode: "scratch", dir: scratch, scratch },
      signal: new AbortController().signal,
      agent: { recordRun: (run: AgentRunRecord) => recorded.push(run) },
    } as unknown as WorkKindRunCtx;
    const select = async () => kind.select(await kind.fetch(ctx), ctx);
    return {
      kind,
      ctx,
      select,
      scan: async () => {
        const { unit } = await select();
        if (unit === null) return null;
        return (await kind.run(unit, ctx)) ?? null;
      },
    };
  }

  return {
    dir,
    write,
    issues,
    calls,
    compared,
    recorded,
    logged,
    start,
    scan: (opts: Process) => start(opts).scan(),
    benchEnds: (next: BenchOutcome | Error) => {
      outcome = next;
    },
    refuseIssues: (when: typeof refuseIssue) => {
      refuseIssue = when;
    },
    state: () => JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as unknown,
    models: () => compared.map((contenders) => contenders.map((c) => c.model)),
  };
}

describe("what starts a default-model bench", () => {
  test("with benchNewDefault off, a new built-in default does nothing and writes nothing", async () => {
    const d = deployment();
    const options = { benchNewDefault: false };
    await d.scan({ builtIn: A, options });
    await d.scan({ builtIn: B, options });
    expect(d.calls).toEqual([]);
    expect(d.issues).toEqual([]);
    expect(d.state).toThrow("ENOENT");
  });

  test("the first scan records both models and starts nothing", async () => {
    const d = deployment();
    expect(await d.scan({ builtIn: A, issues: { model: X } })).toBeNull();
    expect(d.state()).toMatchObject({
      seen: { provider: "claude", issuesModel: X, builtInModel: A },
      pending: null,
    });
    expect(d.calls).toEqual([]);
  });

  test("a tenant on the defaults gets the old default against the new one, once", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.scan({ builtIn: B });
    await d.scan({ builtIn: B });
    expect(d.models()).toEqual([[A, B]]);
    expect(d.issues).toHaveLength(1);
  });

  test("a tenant that names a model gets that model against the new default", async () => {
    for (const named of [
      { issues: { model: X } },
      { user: { model: X } },
      { user: { defaultModels: { claude: X } } },
      { env: { PHOEBE_ISSUES_MODEL: X } },
    ]) {
      const d = deployment();
      await d.scan({ builtIn: A, ...named });
      await d.scan({ builtIn: B, ...named });
      expect(d.models()).toEqual([[X, B]]);
    }
  });

  test("a tenant that already names the new default gets no bench and no issue", async () => {
    const d = deployment();
    await d.scan({ builtIn: A, issues: { model: B } });
    await d.scan({ builtIn: B, issues: { model: B } });
    expect(d.calls).toEqual([]);
    expect(d.issues).toEqual([]);
    expect(d.state()).toMatchObject({ seen: { builtInModel: B }, pending: null });
  });

  test("a tenant changing its own model starts nothing, and the next change benches that model", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.scan({ builtIn: A, issues: { model: X } });
    expect(d.calls).toEqual([]);
    await d.scan({ builtIn: B, issues: { model: X } });
    expect(d.models()).toEqual([[X, B]]);
  });

  test("a change of the issues provider records the new values and drops what was pending", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.start({ builtIn: B }).select();
    await d.scan({ builtIn: B, issues: { provider: "codex", model: "gpt-5.5" } });
    expect(d.calls).toEqual([]);
    expect(d.state()).toMatchObject({
      seen: { provider: "codex", issuesModel: "gpt-5.5", builtInModel: B },
      pending: null,
    });
  });

  test("a pair already compared is not benched again in the other order", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.scan({ builtIn: B });
    await d.scan({ builtIn: A });
    await d.scan({ builtIn: A });
    expect(d.models()).toEqual([[A, B]]);
    expect(d.issues).toHaveLength(1);
  });

  test("of two pending changes only the newest runs", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.start({ builtIn: B }).select();
    await d.scan({ builtIn: C });
    await d.scan({ builtIn: C });
    expect(d.models()).toEqual([[B, C]]);
  });

  test("a state file that does not read is left alone, and labelled PRs are still benched", async () => {
    const d = deployment();
    d.write(STATE_FILE, "{ half");
    const { unit } = await d.start({ builtIn: B, prs: [7] }).select();
    expect(unit?.ref).toBe("pr:7");
    expect(d.logged.join("\n")).toContain("default-model.json");
    expect(readFileSync(join(d.dir, STATE_FILE), "utf8")).toBe("{ half");
  });
});

describe("the pending change", () => {
  test("a labelled PR is benched first, and the change waits", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    const both = await d.start({ builtIn: B, prs: [7] }).select();
    expect(both.unit?.ref).toBe("pr:7");
    expect(both.total).toBe(2);

    const alone = await d.start({ builtIn: B }).select();
    expect(alone.unit?.ref).toBe(`default-model:${A}:${B}`);
    expect(alone.unit).not.toHaveProperty("github");
  });

  test("it is not offered while in flight or quarantined in memory", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    const ref = `default-model:${A}:${B}`;
    expect(await d.start({ builtIn: B, inFlight: [ref] }).select()).toEqual({
      unit: null,
      skipped: [{ reason: "in flight", count: 1 }],
      total: 1,
    });
    expect(await d.start({ builtIn: B, quarantined: [ref] }).select()).toEqual({
      unit: null,
      skipped: [{ reason: "quarantined in memory", count: 1 }],
      total: 1,
    });
  });

  test("a failed or interrupted bench leaves it pending for the next process", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.benchEnds(new Error("ENOSPC"));
    await expect(d.scan({ builtIn: B })).rejects.toThrow("ENOSPC");
    d.benchEnds({ interrupted: true });
    await expect(d.scan({ builtIn: B })).rejects.toThrow("interrupted");
    expect(d.issues).toEqual([]);

    d.benchEnds({});
    await d.scan({ builtIn: B });
    await d.scan({ builtIn: B });
    expect(d.issues).toHaveLength(1);
    expect(d.models().at(-1)).toEqual([A, B]);
  });

  test("an issue GitHub refused is filed later without a second bench", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.refuseIssues("before");
    await expect(d.scan({ builtIn: B })).rejects.toThrow("HTTP 502");
    d.refuseIssues(null);
    await d.scan({ builtIn: B });
    await d.scan({ builtIn: B });
    expect(d.calls).toHaveLength(1);
    expect(d.issues).toHaveLength(1);
  });

  test("an issue GitHub took without answering is not filed twice", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.refuseIssues("after");
    await expect(d.scan({ builtIn: B })).rejects.toThrow("the connection dropped");
    d.refuseIssues(null);
    const result = await d.scan({ builtIn: B });
    expect(result?.summary).toContain("#101");
    expect(d.issues).toHaveLength(1);
  });
});

test("a finished bench counts as compared even when a newer change drops its unfiled issue", async () => {
  const d = deployment();
  await d.scan({ builtIn: A });
  d.refuseIssues("before");
  await expect(d.scan({ builtIn: B })).rejects.toThrow("HTTP 502");
  d.refuseIssues(null);
  await d.scan({ builtIn: C, issues: { model: C } });
  await d.scan({ builtIn: C, issues: { model: A } });
  await d.scan({ builtIn: B, issues: { model: A } });
  expect(d.models()).toEqual([
    [A, B],
    [B, C],
  ]);
});

describe("the run", () => {
  test("both contenders share the issues provider, effort and prompt, and differ in model", async () => {
    const d = deployment();
    const issues = { effort: "high" };
    const judge = { provider: "claude", model: X };
    await d.scan({ builtIn: A, issues });
    await d.scan({ builtIn: B, issues, options: { maxFixtures: 2, repeat: 3, judge } });

    const shared = { provider: "claude", effort: "high", promptFile: "prompts/issues-prompt.md" };
    expect(d.compared).toEqual([
      [
        { ...shared, model: A },
        { ...shared, model: B },
      ],
    ]);
    const [call] = d.calls;
    expect(call!.suite.fixtures.map((f) => f.pr.number)).toEqual([30, 20]);
    expect(call!.benchConfig).toMatchObject({ repeat: 3, judge });
    expect(call!.concurrency).toBe(1);
  });

  test("every trial's agent runs go on the unit's record", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    const result = await d.scan({ builtIn: B });
    expect(d.recorded.map((run) => run.costUsd)).toEqual([0.5, 0.5, 0.5, 0.4, 0.4, 0.4]);
    expect(result?.summary).toBe(
      `default model ${A} to ${B}: run ${RUN_ID}, test pass before 33%, new-default 100%, ` +
        "over 3 fixture(s), filed #101",
    );
  });
});

describe("the issue", () => {
  test("names both models and both defaults, and shows both contenders' figures", async () => {
    const d = deployment();
    await d.scan({ builtIn: A, issues: { model: X } });
    await d.scan({ builtIn: B, issues: { model: X } });
    const { title, body } = d.issues[0]!;
    expect(title).toBe(`Bench: ${X} against ${B}, the engine's new default claude model`);
    expect(body).toMatch(/^The engine's default model for `claude` changed/);
    expect(body).toContain(`from \`${A}\` to \`${B}\``);
    expect(body).toContain(`run \`${RUN_ID}\``);
    expect(body).toContain("| | `before` | `new-default` |");
    expect(body).toContain(`| Settings | claude \`${X}\` | claude \`${B}\` |`);
    expect(body).toContain("| Test pass rate | 33% (1/3) | 100% (3/3) |");
    expect(body).toContain("| Median cost | $0.50 | $0.40 |");
    expect(body).toContain("Total cost: $2.70.");
    expect(body).toContain("PHOEBE_ISSUES_MODEL");
    expect(body).toContain(`issues: { provider: "claude", model: "${B}" }`);
    expect(body).not.toContain("WARNING");
  });

  test("tells a tenant the default moved how to go back", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    await d.scan({ builtIn: B });
    expect(d.issues[0]!.body).toContain(`now runs \`issues\` here on \`${B}\``);
    expect(d.issues[0]!.body).toContain(`issues: { provider: "claude", model: "${A}" }`);
  });

  test("leads with a warning when every trial of one contender failed, table included", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.benchEnds({ failing: [B] });
    await d.scan({ builtIn: B });
    const { body } = d.issues[0]!;
    expect(body).toMatch(/^> \[!WARNING\]\n> Every trial of `new-default` \(claude `/);
    expect(body).toContain("failed or timed out, and 0 of 3 left commits.");
    expect(body).not.toContain("did reach the model");
    expect(body).toContain("may be too old");
    expect(body).toContain("may no longer be offered");
    expect(body).toContain("| Test pass rate | 33% (1/3) | 0% (0/3) |");
  });

  test("a contender that lost every fixture on the tests is told apart from one that never ran", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.benchEnds({ losing: [A] });
    await d.scan({ builtIn: B });
    const { body } = d.issues[0]!;
    expect(body).toMatch(/^> \[!WARNING\]\n> Every trial of `before` \(claude `/);
    expect(body).toContain("failed or timed out, and 3 of 3 left commits.");
    expect(body).toContain("A trial that left commits did reach the model");
  });

  test("a bench whose fixtures were all unstable says so and blames no contender", async () => {
    const d = deployment();
    await d.scan({ builtIn: A });
    d.benchEnds({ unstable: true });
    await d.scan({ builtIn: B });
    const { body } = d.issues[0]!;
    expect(body).toContain("3 fixture(s) unstable, not scored: #3 (test exited 1)");
    expect(body).not.toContain("WARNING");
  });

  test("without a readable suite, one issue says nothing ran and how to make one", async () => {
    for (const [suite, why] of [
      [null, "no suite at `bench/suite.json`"],
      ["{ half", "The suite is not JSON"],
    ] as const) {
      const d = deployment({ suite });
      await d.scan({ builtIn: A });
      await d.scan({ builtIn: B });
      await d.scan({ builtIn: B });
      expect(d.calls).toEqual([]);
      expect(d.issues).toHaveLength(1);
      const { title, body } = d.issues[0]!;
      expect(title).toContain(A);
      expect(title).toContain(B);
      expect(body).toContain("Bench did not run");
      expect(body).toContain(why);
      expect(body).toContain("phoebe bench select > bench/suite.json");
      expect(body.includes("Fix the file, or pin a new suite")).toBe(suite !== null);
      expect(body).not.toContain("phoebe:bench` label");
    }
  });
});
