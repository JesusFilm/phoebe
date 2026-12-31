import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vite-plus/test";
import { createDeploymentState } from "../../bootstrap/deployment-state.ts";
import type { SupervisedPipeline } from "../../bootstrap/pipelines.ts";
import { buildBenchReport } from "../../src/bench-report.ts";
import type { runBench } from "../../src/bench-run.ts";
import { asBranchRef, asPrNumber, asSha } from "../../src/branded.ts";
import { resolveConfig, type PhoebeUserConfig } from "../../src/config-schema.ts";
import type {
  BenchContender,
  BenchFixture,
  BenchRunConfig,
  BenchSuite,
  BenchTrial,
} from "../../src/contracts/bench.ts";
import type { DeploymentReport } from "../../src/contracts/deployment.ts";
import type { SpendField, SpendHold } from "../../src/contracts/spend.ts";
import type { AgentRunRecord } from "../../src/contracts/unit-record.ts";
import type { DrainSignal } from "../../src/drain.ts";
import type { LabeledPr, UnitTarget } from "../../src/github-client.ts";
import { defaultGit, FETCH_ORIGIN_ARGS } from "../../src/git-model.ts";
import { stubGitHub } from "../../src/github-stub.ts";
import { createEngine } from "../../src/main.ts";
import { selectPipeline } from "../../src/pipeline.ts";
import { createSpendHoldState, SPEND_HOLD, SPEND_RELEASE } from "../../src/spend-hold.ts";
import { readUnitHistory } from "../../src/unit-history.ts";
import { createRecordUnit, unitsPathFor } from "../../src/unit-record.ts";
import type {
  AnyWorkKindDefinition,
  WorkKindCtx,
  WorkKindRunCtx,
} from "../../src/work-kinds/definition.ts";
import { buildRegistry } from "../../src/work-kinds/registry.ts";
import { validateWorkKindDefinition } from "../../src/work-kinds/validate.ts";
import benchKind, {
  BENCH_PROMPT_FILE,
  createBenchKind,
  trialAgentRuns,
  trimSuite,
  type BenchUnit,
} from "./index.ts";
import {
  defaultModelStatePath,
  readDefaultModelState,
  writeDefaultModelState,
} from "./default-model-state.ts";
import { resolveBenchOptions } from "./options.ts";
import { defaultRunSettingsChild, type RunSettingsChild } from "./sides.ts";
import { FREE_TITLES } from "../../src/pr-title.ts";
import { stubExecution } from "../../src/execution-stub.ts";

const saved: Record<string, string | undefined> = {};
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "phoebe-bench-kind-"));
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "[init]\n\tdefaultBranch = main\n");
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: "Phoebe",
    GIT_AUTHOR_EMAIL: "phoebe@example.com",
    GIT_COMMITTER_NAME: "Phoebe",
    GIT_COMMITTER_EMAIL: "phoebe@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
  };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function governingConfig(model: string, extra = ""): string {
  return (
    "export default {\n" +
    '  repoSlug: "acme/widget",\n' +
    '  repoUrl: "https://github.com/acme/widget.git",\n' +
    '  installCommand: "npm ci",\n' +
    '  checkCommand: "npm run check",\n' +
    '  testCommand: "npm test",\n' +
    '  defaultProvider: "claude",\n' +
    `  model: "${model}",\n` +
    extra +
    "};\n"
  );
}

const MAIN_PROMPT = "# Issues\n\nDo the work for #{{ISSUE_NUMBER}}.\n";
const PR_PROMPT = "# Issues\n\nRead AGENTS.md first, then do the work for #{{ISSUE_NUMBER}}.\n";

const ORIGIN_FILES: Record<string, string> = {
  "phoebe.config.ts": governingConfig("claude-sonnet-5-5"),
  "prompts/issues-prompt.md": MAIN_PROMPT,
  "AGENTS.md": "# AGENTS.md\n",
  "src/index.ts": "export {};\n",
};

const BRANCHES: Record<string, Record<string, string>> = {
  "prompt-change": { "prompts/issues-prompt.md": PR_PROMPT, "AGENTS.md": "# AGENTS.md\n\nMore.\n" },
  "model-change": { "phoebe.config.ts": governingConfig("claude-opus-5-5") },
  "code-only": { "src/index.ts": "export const x = 1;\n" },
  "step-ups-only": {
    "phoebe.config.ts": governingConfig(
      "claude-sonnet-5-5",
      '  pipelines: { work: { kinds: { issues: { stepUps: [{ model: "claude-opus-5-6" }] } } } },\n',
    ),
  },
  "pre-review-only": {
    "phoebe.config.ts": governingConfig(
      "claude-sonnet-5-5",
      "  pipelines: { work: { kinds: { issues: { preReview: true } } } },\n",
    ),
  },
  "agents-only": { "AGENTS.md": "# AGENTS.md\n\nRead the tests.\n" },
};

function fixtureOf(issue: number, pr: number): BenchFixture {
  return {
    issue: { number: issue, title: `Issue ${issue}`, body: "Do it.", comments: [] },
    pr: { number: pr, headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
    baseSha: "c".repeat(40),
    baselinePassedAt: "2026-11-24T00:00:00.000Z",
  };
}

const SUITE: BenchSuite = {
  v: 1,
  repo: "acme/widget",
  selectedAt: "2026-11-24T00:00:00.000Z",
  selection: { by: "query", since: null, limit: 20 },
  fixtures: [fixtureOf(1, 10), fixtureOf(3, 30), fixtureOf(2, 20)],
  skipped: [],
};

type Origin = {
  origin: string;
  templateRepo: string;
  heads: Record<string, string>;
  mainSha: string;
  baseSha: string;
};

const origins = new Map<string, Origin>();

function originWith(mainFiles: Record<string, string>): Origin {
  const key = JSON.stringify(mainFiles);
  const built = origins.get(key);
  if (built !== undefined) return built;
  const base = mkdtempSync(join(root, "origin-"));
  const seed = join(base, "seed");
  const origin = join(base, "origin.git");
  const templateRepo = join(base, "template-repo");
  mkdirSync(seed);
  git(seed, ["init", "--quiet", "-b", "main"]);
  write(seed, ORIGIN_FILES);
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "init"]);
  const baseSha = git(seed, ["rev-parse", "HEAD"]).trim();
  const heads: Record<string, string> = {};
  for (const [branch, files] of Object.entries(BRANCHES)) {
    git(seed, ["checkout", "--quiet", "-b", branch, "main"]);
    write(seed, files);
    git(seed, ["commit", "--quiet", "-am", branch]);
    heads[branch] = git(seed, ["rev-parse", "HEAD"]).trim();
  }
  git(seed, ["checkout", "--quiet", "main"]);
  if (Object.keys(mainFiles).length > 0) {
    write(seed, mainFiles);
    git(seed, ["add", "--all"]);
    git(seed, ["commit", "--quiet", "-m", "main moves on"]);
  }
  const mainSha = git(seed, ["rev-parse", "HEAD"]).trim();
  git(base, ["clone", "--quiet", "--bare", seed, origin]);
  git(base, ["clone", "--quiet", origin, templateRepo]);
  const result = { origin, templateRepo, heads, mainSha, baseSha };
  origins.set(key, result);
  return result;
}

function fixture(
  opts: {
    suite?: boolean;
    mainFiles?: Record<string, string>;
    fixtureBranches?: Record<number, string>;
  } = {},
) {
  const { templateRepo, heads, mainSha, baseSha } = originWith(opts.mainFiles ?? {});
  const base = mkdtempSync(join(root, "fx-"));
  const dataBase = join(base, "data");
  const runtimeRoot = join(base, "runtime");
  const repoDir = join(dataBase, "acme/widget/repo");
  mkdirSync(dirname(repoDir), { recursive: true });
  cpSync(templateRepo, repoDir, { recursive: true });
  const suite: BenchSuite = {
    ...SUITE,
    fixtures: SUITE.fixtures.map((entry) => {
      const branch = opts.fixtureBranches?.[entry.pr.number] ?? "code-only";
      return { ...entry, baseSha, pr: { ...entry.pr, headSha: heads[branch]! } };
    }),
  };
  write(runtimeRoot, {
    "phoebe.config.ts": governingConfig("claude-sonnet-5-5"),
    "prompts/issues-prompt.md": MAIN_PROMPT,
    ...(opts.suite === false ? {} : { "bench/suite.json": JSON.stringify(suite) }),
  });
  return { dataBase, runtimeRoot, repoDir, heads, mainSha };
}

const BENCH_BLOCK = { path: "phoebe-agent/kinds/bench", suite: "bench/suite.json" };

function config(
  dataBase: string = join(root, "data"),
  pipelines?: PhoebeUserConfig["pipelines"],
  pipeline = "bench",
) {
  return selectPipeline(
    resolveConfig(
      {
        repoSlug: "acme/widget",
        repoUrl: "https://github.com/acme/widget.git",
        installCommand: "npm ci",
        checkCommand: "npm run check",
        testCommand: "npm test",
        defaultProvider: "claude",
        pipelines: pipelines ?? { bench: { kinds: { bench: BENCH_BLOCK } } },
      },
      { dataBase },
    ),
    pipeline,
  );
}

function agentRun(costUsd: number, tokens: number): AgentRunRecord {
  return {
    startedAt: "2026-11-25T12:00:00.000Z",
    durationMs: 1000,
    exitCode: 0,
    promptSha: "s".repeat(64),
    costBasis: "api",
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd,
    turns: null,
    providerDurationMs: null,
    stopReason: null,
    reportedModels: [],
    usageComplete: true,
    toolCalls: {},
  };
}

const PASS = { command: "x", exitCode: 0, durationMs: 1 };
const FAIL = { command: "x", exitCode: 1, durationMs: 1 };
const RUN_ID = "2026-11-26T12-00-00-000Z";

type BenchOpts = Parameters<typeof runBench>[0];

function fakeBench(opts: { interrupted?: boolean; failAfterTrials?: number } = {}) {
  const calls: BenchOpts[] = [];
  const recorded: BenchTrial[] = [];
  const prompts: Record<string, string> = {};
  const bench: typeof runBench = async (run) => {
    calls.push(run);
    const benchConfig = run.benchConfig!;
    const contenders: BenchContender[] = benchConfig.contenders.map((spec) => {
      const promptFile = spec.promptFile ?? "prompts/issues-prompt.md";
      if (spec.promptFile !== undefined) prompts[spec.name] = readFileSync(promptFile, "utf8");
      return {
        name: spec.name,
        provider: spec.provider ?? "claude",
        model: spec.model ?? "tenant-model",
        effort: spec.effort ?? null,
        promptFile,
        promptSha: "s".repeat(64),
        ...(run.guidance !== undefined ? { guidanceSha: run.guidance.contenders[spec.name]! } : {}),
      };
    });
    const runConfig: BenchRunConfig = {
      v: 1,
      runId: RUN_ID,
      repo: "acme/widget",
      startedAt: "2026-11-26T12:00:00.000Z",
      suite: {
        path: run.suitePath,
        selectedAt: run.suite.selectedAt,
        fixtures: run.suite.fixtures.map((f) => f.issue.number),
      },
      benchConfig: null,
      contenders,
      repeat: benchConfig.repeat ?? 1,
      judge: benchConfig.judge ?? null,
      concurrency: 1,
      runTimeoutMs: 2_700_000,
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      engineCommit: null,
    };
    const trials: BenchTrial[] = contenders.flatMap((contender) =>
      run.suite.fixtures.map((fixture, index): BenchTrial => {
        const passes = contender.name === "pr" || index === 0;
        return {
          v: 1,
          tenant: "acme/widget",
          pipeline: "bench",
          unit: { kind: "issues", id: `issue:${fixture.issue.number}` },
          outcome: "completed",
          quarantined: false,
          detail: null,
          startedAt: "2026-11-26T12:00:00.000Z",
          settledAt: "2026-11-26T12:01:00.000Z",
          durationMs: 60_000,
          runBudgetMs: 2_700_000,
          provider: contender.provider,
          model: contender.model,
          effort: null,
          branch: `phoebe/issue-${fixture.issue.number}`,
          headSha: null,
          prNumber: null,
          engineCommit: null,
          agentRuns: [agentRun(contender.name === "pr" ? 0.4 : 0.5, 1_000_000)],
          runId: RUN_ID,
          fixture: { issue: fixture.issue.number, pr: fixture.pr.number, baseSha: fixture.baseSha },
          contender: contender.name,
          repeat: 0,
          change: "committed",
          gates: { install: PASS, check: PASS, test: passes ? PASS : FAIL },
          diff: null,
          patch: "patches/x.patch",
          wouldHave: [],
          judgement:
            runConfig.judge === null
              ? null
              : {
                  ...runConfig.judge,
                  verdict: passes ? "equivalent" : "worse",
                  rationale: "r",
                  error: null,
                  run: agentRun(0.1, 1000),
                },
        };
      }),
    );
    for (const trial of trials.slice(0, opts.failAfterTrials)) {
      recorded.push(trial);
      run.onTrial?.(trial);
    }
    if (opts.failAfterTrials !== undefined) throw new Error("ENOSPC: no space left on device");
    const report = buildBenchReport({
      runConfig,
      trials,
      baselines: {},
      unstable: [],
      finishedAt: new Date("2026-11-26T13:00:00.000Z"),
      interrupted: opts.interrupted === true,
    });
    return { runId: RUN_ID, runDir: "/nowhere", trials, report };
  };
  return { bench, calls, prompts, recorded };
}

function labeled(number: number, headSha: string, labels: string[] = ["phoebe:bench"]): LabeledPr {
  return {
    number: asPrNumber(number),
    title: `PR ${number}`,
    headRefName: asBranchRef(`feature-${number}`),
    headSha: asSha(headSha),
    labels,
  };
}

const NO_AGENT = {
  run: async () => {
    throw new Error("the bench kind never starts an agent of its own");
  },
  prWorkflow: async () => {
    throw new Error("unused");
  },
  issueWorkflow: async () => {
    throw new Error("unused");
  },
  cleanMerge: () => Promise.resolve("failed" as const),
  withCheckout: () => Promise.reject(new Error("unused")),
  regradePr: () => {},
};

const fastSettingsChild: RunSettingsChild = (child) => {
  const source = readFileSync(child.configPath, "utf8");
  const model = /model:\s*"([^"]+)"/.exec(source)?.[1] ?? "claude-sonnet-5-5";
  return {
    status: 0,
    stdout: JSON.stringify({
      provider: "claude",
      model,
      effort: null,
      promptFile: join(child.cwd, "prompts/issues-prompt.md"),
    }),
    stderr: "",
  };
};

function harness(opts: {
  branch: keyof typeof BRANCHES;
  suite?: boolean;
  mainFiles?: Record<string, string>;
  fixtureBranches?: Record<number, keyof typeof BRANCHES>;
  options?: Record<string, unknown>;
  interrupted?: boolean;
  failAfterTrials?: number;
  env?: NodeJS.ProcessEnv;
  realSettingsChild?: boolean;
}) {
  const fx = fixture(opts);
  const scratch = mkdtempSync(join(root, "scratch-"));
  const cfg = config(fx.dataBase);
  const logged: string[] = [];
  const comments: Array<{ target: UnitTarget; body: string }> = [];
  const removed: Array<{ target: UnitTarget; label: string }> = [];
  const childEnvs: Array<Record<string, string>> = [];
  const recordedRuns: AgentRunRecord[] = [];
  const prNumber = 42;
  const headSha = fx.heads[opts.branch]!;
  const github = stubGitHub({
    listLabeledPrs: (label) => (label === "phoebe:bench" ? [labeled(prNumber, headSha)] : []),
    postUnitComment: (target, body) => {
      comments.push({ target, body });
    },
    removeUnitLabel: (target, label) => {
      removed.push({ target, label });
    },
  }).forCycle() as unknown as WorkKindRunCtx["github"];
  const ctx: WorkKindRunCtx = {
    kind: "bench",
    config: cfg,
    options: undefined,
    env: opts.env ?? {},
    github,
    origin: {
      fetch: () => {
        git(fx.repoDir, [...FETCH_ORIGIN_ARGS]);
      },
      branchHead: (branch) => asSha(git(fx.repoDir, ["rev-parse", `origin/${branch}`]).trim()),
      commitsBehind: () => 0,
      titleConvention: () => FREE_TITLES,
    },
    cycle: {
      issueBody: () => null,
      registerIssues: () => {},
      blockerStates: () => new Map(),
      feature: () => null,
    },
    clock: { now: () => new Date("2026-11-26T12:00:00.000Z"), sleep: async () => {} },
    inFlight: new Set(),
    quarantined: new Set(),
    log: (line) => logged.push(line),
    execution: stubExecution(),
    workspace: { mode: "scratch", dir: scratch, scratch },
    signal: new AbortController().signal,
    agent: { ...NO_AGENT, recordRun: (run) => recordedRuns.push(run) },
  };
  const fake = fakeBench({
    interrupted: opts.interrupted,
    failAfterTrials: opts.failAfterTrials,
  });
  const runSettingsChild: RunSettingsChild = (child) => {
    childEnvs.push(child.env);
    return opts.realSettingsChild ? defaultRunSettingsChild(child) : fastSettingsChild(child);
  };
  const kind = createBenchKind(
    cfg,
    resolveBenchOptions({ ...BENCH_BLOCK_OPTIONS, ...opts.options }, "kinds.bench", {}),
    { runBench: fake.bench, runtimeRoot: fx.runtimeRoot, runSettingsChild },
  );
  const unit: BenchUnit = {
    ref: `pr:${prNumber}`,
    github: { objectType: "pr", id: prNumber },
    revision: headSha,
    pr: { number: prNumber, title: "PR", headSha, headRefName: opts.branch, labels: [] },
  };
  return {
    kind,
    ctx,
    run: () => kind.run(unit, ctx),
    fx,
    headSha,
    logged,
    comments,
    removed,
    childEnvs,
    recordedRuns,
    bench: fake,
  };
}

const BENCH_BLOCK_OPTIONS = { suite: "bench/suite.json" };

describe("registration", () => {
  test("registers as a scratch kind with its own placeholder prompt", () => {
    const definition = validateWorkKindDefinition(
      benchKind(config(), { suite: "bench/suite.json" }),
      "kinds.bench",
    );
    expect(definition.name).toBe("bench");
    expect(definition.workspace).toBe("scratch");
    expect(definition.promptFile).toBe(BENCH_PROMPT_FILE);
    expect(readFileSync(BENCH_PROMPT_FILE, "utf8")).toContain("never starts an agent");
  });

  test("a pipeline that runs anything else, or more than one slot, is refused", () => {
    const shared = config(undefined, { work: { kinds: { bench: BENCH_BLOCK } } }, "work");
    expect(() => benchKind(shared, { suite: "s.json" })).toThrow(
      "kinds.bench: bench needs a pipeline of its own, and `pipelines.work` also runs",
    );
    const wide = config(undefined, { bench: { concurrency: 2, kinds: { bench: BENCH_BLOCK } } });
    expect(() => benchKind(wide, { suite: "s.json" })).toThrow(
      "`pipelines.bench.concurrency` is 2",
    );
  });

  test("the suite is required, and an unknown option fails", () => {
    expect(() => benchKind(config(), {})).toThrow("kinds.bench: `suite` is required");
    expect(() => benchKind(config(), { suite: "s.json", maxFixture: 3 })).toThrow(
      "unknown option `maxFixture`",
    );
  });
});

describe("fetch and select", () => {
  test("one unit per labelled PR, and a PR already in flight is skipped", async () => {
    const kind = createBenchKind(config(), resolveBenchOptions(BENCH_BLOCK_OPTIONS, "k", {}), {
      runBench: fakeBench().bench,
    });
    const asked: string[] = [];
    const ctx = {
      github: stubGitHub({
        listLabeledPrs: (label, without) => {
          asked.push([label, ...(without ?? [])].join(" without "));
          return [labeled(7, "1".repeat(40)), labeled(9, "2".repeat(40))];
        },
      }).forCycle(),
      inFlight: new Set(["pr:7"]),
      quarantined: new Set<string>(),
    } as unknown as WorkKindCtx;
    const gathered = await kind.fetch(ctx);
    expect(asked).toEqual(["phoebe:bench without phoebe:quarantined"]);
    expect(gathered.units.map((unit) => [unit.ref, unit.revision])).toEqual([
      ["pr:7", "1".repeat(40)],
      ["pr:9", "2".repeat(40)],
    ]);
    expect(gathered.units[0]!.github).toEqual({ objectType: "pr", id: 7 });

    const selection = kind.select(gathered, ctx);
    expect(selection.unit?.ref).toBe("pr:9");
    expect(selection.total).toBe(2);

    const busy = kind.select(gathered, {
      ...ctx,
      inFlight: new Set(["pr:7", "pr:9"]),
    } as WorkKindCtx);
    expect(busy).toEqual({ unit: null, skipped: [{ reason: "in flight", count: 2 }], total: 2 });
  });

  test("a PR labelled phoebe:quarantined is passed over", async () => {
    const kind = createBenchKind(config(), resolveBenchOptions(BENCH_BLOCK_OPTIONS, "k", {}), {
      runBench: fakeBench().bench,
    });
    const ctx = {
      github: stubGitHub({
        listLabeledPrs: () => [
          labeled(7, "1".repeat(40), ["phoebe:bench", "phoebe:quarantined"]),
          labeled(9, "2".repeat(40)),
        ],
      }).forCycle(),
      inFlight: new Set<string>(),
      quarantined: new Set<string>(),
    } as unknown as WorkKindCtx;
    const gathered = await kind.fetch(ctx);

    expect(kind.select(gathered, ctx).unit?.ref).toBe("pr:9");
    expect(kind.select({ ...gathered, units: gathered.units.slice(0, 1) }, ctx)).toEqual({
      unit: null,
      skipped: [{ reason: "phoebe:quarantined", count: 1 }],
      total: 1,
    });
  });
});

describe("run", () => {
  test("a prompt change gets one comment with both contenders' figures, and loses its label", async () => {
    const h = harness({ branch: "prompt-change" });
    const result = await h.run();

    expect(h.bench.calls).toHaveLength(1);
    const call = h.bench.calls[0]!;
    expect(call.benchConfig!.contenders.map((spec) => spec.name)).toEqual(["main", "pr"]);
    expect(h.bench.prompts).toEqual({ main: MAIN_PROMPT, pr: PR_PROMPT });
    for (const spec of call.benchConfig!.contenders) {
      expect([spec.provider, spec.model]).toEqual(["claude", "claude-sonnet-5-5"]);
    }
    expect(call.signal).toBe(h.ctx.signal);

    expect(h.comments).toHaveLength(1);
    const { target, body } = h.comments[0]!;
    expect(target).toEqual({ objectType: "pr", id: 42 });
    expect(body).toContain(`<!-- phoebe-bench run=${RUN_ID} head=${h.headSha} -->`);
    expect(body).toContain(`Head \`${h.headSha.slice(0, 12)}\`, run \`${RUN_ID}\``);
    expect(body).toContain("| | `main` | `pr` |");
    expect(body).toContain("| Test pass rate | 33% (1/3) | 100% (3/3) |");
    expect(body).toContain("| No change | 0 | 0 |");
    expect(body).toContain("| Median tokens | 1.00M | 1.00M |");
    expect(body).toContain("| Median cost | $0.50 | $0.40 |");
    expect(body).toContain(
      "| Prompt | `prompts/issues-prompt.md` | `prompts/issues-prompt.md`, changed |",
    );
    expect(body).toContain("Total cost: $2.70.");
    expect(body).not.toContain("Judge verdicts");
    expect(body).toContain("that differs between the two sides: `AGENTS.md`.");
    expect(body).not.toMatch(/not measure|behind the default branch|not replayed/);
    expect(call.guidance).toEqual({
      contenders: { main: h.fx.mainSha, pr: h.headSha },
      baselines: h.fx.mainSha,
    });

    expect(h.removed).toEqual([{ target: { objectType: "pr", id: 42 }, label: "phoebe:bench" }]);
    expect(result).toEqual({
      summary: `PR #42: run ${RUN_ID}, test pass main 33%, pr 100%, over 3 fixture(s)`,
    });
  });

  test("maxFixtures trims to the newest fixtures; repeat and judge pass through", async () => {
    const judge = { provider: "claude", model: "claude-opus-5-5" };
    const h = harness({
      branch: "prompt-change",
      options: { maxFixtures: 2, repeat: 3, judge },
    });
    await h.run();

    const call = h.bench.calls[0]!;
    expect(call.suite.fixtures.map((f) => f.pr.number)).toEqual([30, 20]);
    expect(call.suitePath).toBe("bench/suite.json");
    expect(call.benchConfig!.repeat).toBe(3);
    expect(call.benchConfig!.judge).toEqual(judge);
    const body = h.comments[0]!.body;
    expect(body).toContain("2 fixture(s) (the newest 2 of 3), 3 repeat(s) each.");
    expect(body).toContain(
      "| Judge verdicts | 0 better, 1 equivalent, 1 worse, 0 wrong | " +
        "0 better, 2 equivalent, 0 worse, 0 wrong |",
    );
    expect(body).toContain("the judge's 4 run(s) included");
    expect(h.recordedRuns.map((run) => run.costUsd)).toEqual([
      0.5, 0.1, 0.5, 0.1, 0.4, 0.1, 0.4, 0.1,
    ]);
  });

  test("a deployment with no suite comments the select command and runs nothing", async () => {
    const h = harness({ branch: "prompt-change", suite: false });
    const result = await h.run();

    expect(h.bench.calls).toEqual([]);
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]!.body).toContain("phoebe bench select > bench/suite.json");
    expect(h.comments[0]!.body).toContain("no suite at `bench/suite.json`");
    expect(h.removed).toEqual([{ target: { objectType: "pr", id: 42 }, label: "phoebe:bench" }]);
    expect(h.childEnvs).toEqual([]);
    expect(result).toEqual({ summary: "PR #42: no suite at bench/suite.json, nothing ran" });
  });

  test("a PR with nothing measurable comments that and runs nothing", async () => {
    const h = harness({ branch: "code-only" });
    const result = await h.run();

    expect(h.bench.calls).toEqual([]);
    expect(h.comments).toHaveLength(1);
    const body = h.comments[0]!.body;
    expect(body).toContain("there is nothing to measure");
    expect(body).toContain("no `AGENTS.md` files, skills or `skills-lock.json` differ");
    expect(body).not.toContain("not measure");
    expect(h.recordedRuns).toEqual([]);
    expect(h.removed).toHaveLength(1);
    expect(result).toEqual({ summary: "PR #42: nothing to measure, nothing ran" });
  });

  test("a PR that changes only AGENTS.md is benched, and the comment names the path", async () => {
    const h = harness({ branch: "agents-only" });
    await h.run();

    expect(h.bench.calls).toHaveLength(1);
    expect(h.bench.prompts).toEqual({ main: MAIN_PROMPT, pr: MAIN_PROMPT });
    const body = h.comments[0]!.body;
    expect(body).toContain(
      `| Guidance | at \`${h.fx.mainSha.slice(0, 12)}\` | ` +
        `at \`${h.headSha.slice(0, 12)}\`, 1 path(s) differ |`,
    );
    expect(body).toContain("that differs between the two sides: `AGENTS.md`.");
    expect(body).not.toContain("behind the default branch");
  });

  test("a PR whose head lacks a guidance change on the default branch is told it is behind", async () => {
    const h = harness({
      branch: "agents-only",
      mainFiles: { "skills-lock.json": "{}\n", "src/index.ts": "export const y = 2;\n" },
    });
    await h.run();

    const body = h.comments[0]!.body;
    expect(body).toContain("two sides: `AGENTS.md`, `skills-lock.json`.");
    expect(body).toContain(
      "This PR is behind the default branch, which changed `skills-lock.json` after the PR branched.",
    );
  });

  test("a PR that already has the default branch's guidance change is not behind", async () => {
    const h = harness({ branch: "agents-only", mainFiles: BRANCHES["agents-only"]! });
    await h.run();
    expect(h.bench.calls).toEqual([]);
    expect(h.comments[0]!.body).toContain("there is nothing to measure");
  });

  test("a fixture whose merged PR changed guidance is left out before maxFixtures applies", async () => {
    const h = harness({
      branch: "agents-only",
      options: { maxFixtures: 2 },
      fixtureBranches: { 30: "agents-only" },
    });
    await h.run();

    expect(h.bench.calls[0]!.suite.fixtures.map((f) => f.pr.number)).toEqual([20, 10]);
    const body = h.comments[0]!.body;
    expect(body).toContain("2 fixture(s), 1 repeat(s) each.");
    expect(body).toContain(
      "1 fixture(s) in the suite not replayed, because their merged PRs changed `AGENTS.md` files, skills or",
    );
    expect(body).toContain("#3 (PR #30).");
  });

  test("a suite where every merged PR changed guidance runs nothing and says so", async () => {
    const h = harness({
      branch: "agents-only",
      fixtureBranches: { 10: "agents-only", 20: "agents-only", 30: "agents-only" },
    });
    const result = await h.run();
    expect(h.bench.calls).toEqual([]);
    expect(h.comments[0]!.body).toContain("has no fixture to replay");
    expect(h.removed).toHaveLength(1);
    expect(result).toEqual({ summary: "PR #42: every fixture's PR changed guidance, nothing ran" });
  });

  test.each([
    ["step-ups", "step-ups-only"],
    ["pre-review", "pre-review-only"],
  ])("a PR that changes only a kind's %s has nothing to measure", async (_name, branch) => {
    const h = harness({ branch });
    const result = await h.run();

    expect(h.bench.calls).toEqual([]);
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]!.body).toContain("there is nothing to measure");
    expect(result).toEqual({ summary: "PR #42: nothing to measure, nothing ran" });
  });

  test("the pr contender's settings come from a child whose env holds no GitHub token", async () => {
    const h = harness({
      branch: "model-change",
      realSettingsChild: true,
      env: {
        PATH: process.env["PATH"],
        HOME: "/home/phoebe",
        GH_TOKEN: "ghs_not-a-real-token", // gitleaks:allow
        GITHUB_TOKEN: "ghs_not-a-real-token-either", // gitleaks:allow
        GH_APP_ID: "12345",
        GH_APP_PRIVATE_KEY: "not-a-key",
        ANTHROPIC_API_KEY: "sk-not-a-key",
        OPENAI_API_KEY: "sk-not-a-key-either",
        PHOEBE_GH_LOGIN: "phoebe-bot",
      },
    });
    await h.run();

    const [main, pr] = h.bench.calls[0]!.benchConfig!.contenders;
    expect(main).toMatchObject({ name: "main", provider: "claude", model: "claude-sonnet-5-5" });
    expect(pr).toMatchObject({ name: "pr", provider: "claude", model: "claude-opus-5-5" });
    expect(h.bench.prompts["pr"]).toBe(MAIN_PROMPT);

    expect(h.childEnvs).toHaveLength(2);
    for (const env of h.childEnvs) {
      for (const key of Object.keys(env)) {
        expect(key, key).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN|GH_APP_.*)$/);
      }
      expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
      expect(env["OPENAI_API_KEY"]).toBeUndefined();
      expect(env["HOME"]).not.toBe("/home/phoebe");
      expect(env["PATH"]).toBe(process.env["PATH"]);
    }
    expect(h.comments[0]!.body).toContain(
      "| Settings | claude `claude-sonnet-5-5` | claude `claude-opus-5-5` |",
    );
    expect(h.comments[0]!.body).toContain("| Prompt | `prompts/issues-prompt.md` | same as main |");
  });

  test("an interrupted bench posts nothing and keeps its label, so it runs again", async () => {
    const h = harness({ branch: "prompt-change", interrupted: true });
    await expect(h.run()).rejects.toThrow("was interrupted after");
    expect(h.comments).toEqual([]);
    expect(h.removed).toEqual([]);
  });

  test("a bench that fails partway has already recorded its finished trials' runs", async () => {
    const h = harness({ branch: "prompt-change", failAfterTrials: 2 });
    await expect(h.run()).rejects.toThrow("ENOSPC");
    expect(h.recordedRuns.map((run) => run.costUsd)).toEqual([0.5, 0.5]);
    expect(h.removed).toEqual([]);
  });
});

describe("trimSuite", () => {
  test("keeps the newest fixtures by PR number, newest first", () => {
    expect(trimSuite(SUITE, 1).fixtures.map((f) => f.pr.number)).toEqual([30]);
    expect(trimSuite(SUITE, 10).fixtures.map((f) => f.pr.number)).toEqual([30, 20, 10]);
  });
});

describe("a bench's spend, through the engine and the supervisor", () => {
  const HOUR = 60 * 60 * 1000;
  const JUDGE = { provider: "claude", model: "claude-opus-5-5" };

  async function waitUntil(check: () => boolean, what: string): Promise<void> {
    for (let attempt = 0; attempt < 2000; attempt++) {
      if (check()) return;
      await new Promise((done) => setTimeout(done, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  function manualDrain(): DrainSignal & { request(): void; tick(): void } {
    let requested = false;
    let wakers: (() => void)[] = [];
    const tick = (): void => {
      const waiting = wakers;
      wakers = [];
      for (const wake of waiting) wake();
    };
    return {
      get requested() {
        return requested;
      },
      wait: () => (requested ? Promise.resolve() : new Promise((done) => wakers.push(done))),
      dispose: () => {},
      request: () => {
        requested = true;
        tick();
      },
      tick,
    };
  }

  function supervised(
    name: string,
    spend: { spend?: SpendField; tenantSpend?: SpendField },
  ): SupervisedPipeline {
    return {
      id: `/t#${name}`,
      tenant: {
        id: "/t",
        slug: "acme/widget",
        dir: "/t",
        configPath: "/t/phoebe.config.ts",
        envPath: "/t/.env",
        gitIdentity: null,
      },
      pipeline: {
        name,
        disabled: false,
        priority: 0,
        concurrency: 1,
        needsClone: true,
        env: [],
        kinds: [],
        fingerprint: "fp",
        ...spend,
      },
      enumerated: true,
      siblingEnv: [],
    };
  }

  const sameSettingsBothSides: RunSettingsChild = (child) => ({
    status: 0,
    stdout: JSON.stringify({
      provider: "claude",
      model: "claude-sonnet-5-5",
      effort: null,
      promptFile: join(child.cwd, "prompts/issues-prompt.md"),
    }),
    stderr: "",
  });

  function world(opts: {
    prs: number[];
    branch?: keyof typeof BRANCHES;
    bench: typeof runBench;
    pipelines?: SupervisedPipeline[];
    env?: NodeJS.ProcessEnv;
    lastBuiltInModel?: string;
  }) {
    const fx = fixture();
    const cfg = config(fx.dataBase);
    const statePath = defaultModelStatePath(cfg.paths.stateDir, "bench");
    if (opts.lastBuiltInModel !== undefined) {
      writeDefaultModelState(statePath, {
        v: 1,
        seen: {
          provider: "claude",
          issuesModel: opts.lastBuiltInModel,
          builtInModel: opts.lastBuiltInModel,
        },
        pending: null,
        compared: [],
      });
    }
    const filed: string[] = [];
    let now = Date.parse("2026-11-26T12:00:00.000Z");
    const labels = new Map(opts.prs.map((pr) => [pr, ["phoebe:bench"]]));
    const comments: { number: number; body: string; createdAt: string; authorLogin: string }[] = [];
    const channel = new EventEmitter();
    const reports: DeploymentReport[] = [];
    let holds: ReadonlyMap<string, SpendHold> = new Map();
    const state = createDeploymentState({
      identity: () => ({ name: "acme/widget", arm: "solo" }),
      dataBase: fx.dataBase,
      crashLoop: () => ({ lastGoodSha: null, failingSha: null, failureCount: 0 }),
      slots: () => ({ capacity: 1, inUse: 0, waiting: 0, overGranted: 0, floorBudget: 1 }),
      rootConfig: () => ({ path: "/t/phoebe.config.ts", fingerprint: "fp" }),
      armOf: () => "pat",
      now: () => now,
      write: (report) => reports.push(report),
      readSnapshot: () => null,
      onSpendHolds: (next) => {
        holds = next;
        const hold = next.get("/t#bench");
        channel.emit("message", hold ? { type: SPEND_HOLD, hold } : { type: SPEND_RELEASE });
      },
    });
    const pipelines = opts.pipelines ?? [supervised("bench", {})];
    const historyOf = (pipeline: string) =>
      createRecordUnit({
        deployment: "test",
        tenant: "acme/widget",
        pipeline,
        unitsPath: unitsPathFor(cfg.paths.stateDir, pipeline),
        engineCommit: null,
        onAppended: () => state.noteEngineReport(`/t#${pipeline}`, { kind: "record" }),
      });
    const drain = manualDrain();
    const engine = createEngine({
      config: cfg,
      pipeline: "bench",
      registry: buildRegistry(cfg, [
        {
          name: "bench",
          options: undefined,
          definition: createBenchKind(
            cfg,
            resolveBenchOptions(
              {
                ...BENCH_BLOCK_OPTIONS,
                judge: JUDGE,
                benchNewDefault: opts.lastBuiltInModel !== undefined,
              },
              "kinds.bench",
              {},
            ),
            {
              runBench: opts.bench,
              runtimeRoot: fx.runtimeRoot,
              runSettingsChild: sameSettingsBothSides,
            },
          ) as unknown as AnyWorkKindDefinition,
        },
      ]),
      env: { GH_TOKEN: "t", ...opts.env },
      inContainer: true,
      git: (args, gitOpts) => (args.includes("clone") ? "" : defaultGit(args, gitOpts)),
      github: stubGitHub({
        resolveLogin: () => "phoebe-bot",
        createIssue: ({ title }) => filed.push(title),
        listLabeledPrs: () =>
          [...labels]
            .filter(([, worn]) => worn.includes("phoebe:bench"))
            .map(([pr, worn]) => labeled(pr, fx.heads[opts.branch ?? "prompt-change"]!, worn)),
        postUnitComment: (target, body) => {
          comments.push({
            number: target.id,
            body,
            createdAt: new Date(now + comments.length).toISOString(),
            authorLogin: "phoebe-bot",
          });
        },
        removeUnitLabel: (target, label) => {
          labels.set(
            target.id,
            labels.get(target.id)!.filter((worn) => worn !== label),
          );
        },
        addUnitLabel: (target, label) => {
          labels.get(target.id)!.push(label);
        },
        prTimeoutInputs: (pr) => ({
          comments: comments.filter((comment) => comment.number === Number(pr)),
          extraActivityAt: null,
          baseline: "head",
        }),
      }),
      clock: { now: () => new Date(now), sleep: async () => {} },
      drain,
      slotClient: null,
      credentialClient: null,
      emitUnitEvent: () => {},
      recordUnit: historyOf("bench"),
      spendHold: createSpendHoldState(
        { on: (event, listener) => channel.on(event, listener) },
        { log: () => {} },
      ),
      run: { runOnce: false, dryRun: false, pollIntervalMs: 1_000, concurrency: 1 },
    });
    const said: string[] = [];
    for (const method of ["log", "warn", "error"] as const) {
      const original = console[method];
      console[method] = (...args: unknown[]) => void said.push(args.map(String).join(" "));
      onTestFinished(() => {
        console[method] = original;
      });
    }
    state.notePipelines(pipelines);
    const cell = (pipeline: string) =>
      reports.at(-1)!.fleet.cells.find((entry) => entry.pipeline === pipeline)!;
    return {
      loop: engine.runLoop(),
      drain,
      said,
      labels,
      filed,
      pendingChange: () => readDefaultModelState(statePath)!.pending,
      historyOf,
      records: () => readUnitHistory(cfg.paths.stateDir, "bench"),
      cell,
      holds: () => [...holds.keys()].sort(),
      advance: (ms: number) => {
        now += ms;
        state.refreshHistory();
      },
    };
  }

  test("the record's cost reaches the 24h summary and holds the pipeline until it ages out", async () => {
    const fake = fakeBench();
    const w = world({
      prs: [42, 43],
      bench: fake.bench,
      pipelines: [supervised("bench", { spend: { ceiling: { usd24h: 1 } } })],
    });
    await waitUntil(() => w.records().length === 1, "the first bench's record");
    for (let pass = 0; pass < 3; pass++) {
      w.drain.tick();
      await new Promise((done) => setTimeout(done, 20));
    }

    const [record] = w.records();
    expect(record).toMatchObject({ unit: { kind: "bench", id: "pr:42" }, outcome: "completed" });
    expect(record!.agentRuns).toHaveLength(12);
    expect(record!.agentRuns).toEqual(
      fake.recorded.slice(0, 6).flatMap((trial) => [trial.agentRuns[0], trial.judgement!.run]),
    );
    expect(w.cell("bench").history!.last24h).toMatchObject({
      units: 1,
      costUsd: { api: 3.3, subscriptionEstimate: 0 },
      tokens: { input: 6_006_000 },
    });
    expect(w.holds()).toEqual(["/t#bench"]);
    expect(fake.calls).toHaveLength(1);
    expect(w.labels.get(43)).toEqual(["phoebe:bench"]);

    w.advance(25 * HOUR);
    await waitUntil(() => w.records().length === 2, "the second bench, once the hold lifts");
    expect(w.records()[1]!.unit.id).toBe("pr:43");
    w.drain.request();
    await w.loop;
  }, 30_000);

  test("a tenant ceiling adds a bench to the other pipelines' spend and holds them all", async () => {
    const tenantSpend: SpendField = { ceiling: { usd24h: 5 } };
    let openGate: () => void = () => {};
    const gate = new Promise<void>((open) => {
      openGate = open;
    });
    const w = world({
      prs: [42],
      bench: async (run) => {
        await gate;
        return fakeBench().bench(run);
      },
      pipelines: [supervised("bench", { tenantSpend }), supervised("work", { tenantSpend })],
    });
    w.historyOf("work")({
      unit: { kind: "issues", id: "issue:1" },
      outcome: "completed",
      quarantined: false,
      detail: null,
      startedAt: "2026-11-26T11:30:00.000Z",
      settledAt: "2026-11-26T11:40:00.000Z",
      durationMs: 600_000,
      runBudgetMs: null,
      provider: "claude",
      model: null,
      effort: null,
      branch: null,
      headSha: null,
      prNumber: null,
      agentRuns: [agentRun(3, 0)],
    });
    expect(w.holds()).toEqual([]);

    openGate();
    await waitUntil(() => w.records().length === 1, "the bench's record");
    expect(w.holds()).toEqual(["/t#bench", "/t#work"]);
    expect(w.cell("work").spend?.hold).toMatchObject({ scope: "tenant", spent: 6.3 });
    w.drain.request();
    await w.loop;
  }, 30_000);

  test("a bench its budget cuts off is recorded with the runs its trials had finished", async () => {
    const fake = fakeBench({ failAfterTrials: 2 });
    const w = world({
      prs: [42],
      env: { PHOEBE_BENCH_RUN_TIMEOUT_MS: "300" },
      bench: async (run) => {
        await fake.bench(run).catch(() => {});
        return new Promise(() => {});
      },
    });
    await waitUntil(() => w.records().length === 1, "the cut-off bench's record");
    w.drain.request();
    await w.loop;

    const [record] = w.records();
    expect(record!.outcome).toBe("timed-out");
    expect(record!.agentRuns).toEqual(fake.recorded.slice(0, 2).flatMap(trialAgentRuns));
    expect(record!.agentRuns).toHaveLength(4);
  }, 30_000);

  function failingAfter(trials: number): typeof runBench {
    const { bench } = fakeBench({ failAfterTrials: trials });
    return async (run) => {
      await new Promise((done) => setTimeout(done, 1));
      return bench(run);
    };
  }

  test("failures after a trial's agent ran quarantine the PR, and it is not benched again", async () => {
    const w = world({
      prs: [42],
      bench: failingAfter(1),
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" },
    });
    await waitUntil(() => w.records().length === 2, "two failed benches");
    for (let pass = 0; pass < 3; pass++) {
      w.drain.tick();
      await new Promise((done) => setTimeout(done, 20));
    }
    w.drain.request();
    await w.loop;

    expect(w.records().map((r) => [r.outcome, r.quarantined, r.agentRuns.length])).toEqual([
      ["failed", false, 2],
      ["failed", true, 2],
    ]);
    expect(w.labels.get(42)).toEqual(["phoebe:bench", "phoebe:quarantined"]);
  }, 30_000);

  test("failures before any trial ran do not count toward quarantine", async () => {
    const w = world({
      prs: [42],
      bench: failingAfter(0),
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" },
    });
    await waitUntil(() => w.records().length >= 3, "three failed benches");
    w.drain.request();
    await w.loop;

    expect(w.records().every((r) => !r.quarantined && r.agentRuns.length === 0)).toBe(true);
    expect(w.labels.get(42)).toEqual(["phoebe:bench"]);
  }, 30_000);

  test("a bench with nothing to measure leaves a record with no agent runs", async () => {
    const w = world({ prs: [42], branch: "code-only", bench: fakeBench().bench });
    await waitUntil(() => w.records().length === 1, "the record");
    w.drain.request();
    await w.loop;
    expect(w.records()[0]).toMatchObject({ outcome: "completed", agentRuns: [] });
  }, 30_000);

  test("a spend hold keeps a default-model bench waiting, and it runs once the hold lifts", async () => {
    const w = world({
      prs: [42],
      bench: fakeBench().bench,
      pipelines: [supervised("bench", { spend: { ceiling: { usd24h: 1 } } })],
      lastBuiltInModel: "claude-sonnet-5-5",
    });
    await waitUntil(() => w.records().length === 1, "the labelled PR's bench");
    for (let pass = 0; pass < 3; pass++) {
      w.drain.tick();
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(w.holds()).toEqual(["/t#bench"]);
    expect(w.records().map((record) => record.unit.id)).toEqual(["pr:42"]);
    expect(w.filed).toEqual([]);

    w.advance(25 * HOUR);
    await waitUntil(() => w.records().length === 2, "the default-model bench");
    w.drain.request();
    await w.loop;
    const record = w.records()[1]!;
    expect(record).toMatchObject({ outcome: "completed", prNumber: null });
    expect(record.unit.id).toMatch(/^default-model:claude-sonnet-5-5:/);
    expect(record.agentRuns).toHaveLength(12);
    expect(w.filed).toHaveLength(1);
    expect(w.pendingChange()).toBeNull();
  }, 30_000);

  test("a default-model bench that keeps failing is quarantined in memory and stays pending", async () => {
    const w = world({
      prs: [],
      bench: failingAfter(1),
      env: { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" },
      lastBuiltInModel: "claude-sonnet-5-5",
    });
    await waitUntil(() => w.records().length === 2, "two failed benches");
    for (let pass = 0; pass < 3; pass++) {
      w.drain.tick();
      await new Promise((done) => setTimeout(done, 20));
    }
    w.drain.request();
    await w.loop;

    expect(w.records().map((r) => [r.outcome, r.quarantined, r.agentRuns.length])).toEqual([
      ["failed", false, 2],
      ["failed", true, 2],
    ]);
    expect(w.filed).toEqual([]);
    expect(w.pendingChange()).toMatchObject({ before: "claude-sonnet-5-5" });
  }, 30_000);
});
