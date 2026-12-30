import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vite-plus/test";
import {
  assertContenderKeys,
  benchRoot,
  BENCH_RUNS_KEPT,
  newRunId,
  parseBenchConfig,
  parseShortstat,
  parseSuite,
  pruneRuns,
  REPORT_FILE,
  RUN_CONFIG_FILE,
  runBench,
  TRIALS_FILE,
  WORK_DIR,
  resolveContenders,
  type BenchGuidance,
} from "./bench-run.ts";
import { isGitHubCredentialKey } from "./agent-env.ts";
import { readBenchReport, renderBenchReport } from "./bench-report.ts";
import { NOTICE_DEFAULTS, resolveConfig, type PhoebeConfig, type StepUp } from "./config-schema.ts";
import type { BenchConfig, BenchRunConfig, BenchSuite, BenchTrial } from "./contracts/bench.ts";
import type { BenchReport } from "./contracts/bench-report.ts";
import type { UnitCommand } from "./execution-backend.ts";
import type { AcpScript } from "./providers/scripted-acp-agent.ts";
import { rewritingBackend, type RewrittenUnit } from "./rewriting-backend.ts";

const IDENTITY = [
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "-c",
  "commit.gpgSign=false",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

const FAKE_AGENT = `
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const [report, mode, issue, futureSha] = process.argv.slice(2);
const sh = (cmd) => { try { return execSync(cmd, { encoding: "utf8", stdio: "pipe" }).trim(); } catch (e) { return { failed: e.status }; } };
const prompt = readFileSync(0, "utf8");
const seen = {
  env: process.env,
  remotes: sh("git remote"),
  credentialHelper: sh("git config --get credential.helper"),
  hasFuture: sh("git cat-file -e " + futureSha + "^{commit}"),
  allCommits: sh("git rev-list --all"),
  issue: JSON.parse(sh("gh issue view " + issue + " --json number,title,body")),
  prCreate: sh("gh pr create --base main --title t --body 'Closes #" + issue + "'"),
  push: sh("git push origin HEAD"),
  prompt,
};
if (mode === "inspect") Object.assign(seen, {
  parents: sh("git log --format='%H %P' HEAD"),
  objects: sh("git cat-file --batch-all-objects --batch-check"),
  onDefault: sh("git rev-parse main"),
  files: Object.fromEntries(sh("git ls-files").split("\\n").map((path) => [path, readFileSync(path, "utf8")])),
  status: sh("git status --porcelain --ignored"),
});
writeFileSync(report, JSON.stringify(seen));
if (mode === "commit") {
  writeFileSync("fixed.txt", "fixed\\n");
  execSync("git add fixed.txt && git commit -q -m 'Phoebe: fix'");
}
if (mode === "guidance") {
  writeFileSync("AGENTS.md", "agent rules\\n");
  execSync("git commit -qam 'Phoebe: rules'");
}
if (mode === "sleep") setTimeout(() => {}, 60_000);
`;

const FAKE_JUDGE = `
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
const [report, mode] = process.argv.slice(2);
writeFileSync(report, JSON.stringify({
  env: process.env,
  files: Object.fromEntries(readdirSync(".").map((name) => [name, readFileSync(name, "utf8")])),
  prompt: readFileSync(0, "utf8"),
}));
if (mode === "crash") process.exit(2);
const verdict = mode === "off-scale" ? "great" : mode;
const result = "Read all three.\\n" + JSON.stringify({ verdict, rationale: "Same fix, same file." });
console.log(JSON.stringify({
  type: "result",
  result,
  total_cost_usd: 0.75,
  modelUsage: { "judge-model": { inputTokens: 4000, outputTokens: 500 } },
}));
`;

type Rewrite = (command: UnitCommand) => UnitCommand;

const agentsOnly =
  (rewrite: Rewrite): Rewrite =>
  (command) =>
    command.file === "/bin/sh" ? command : rewrite(command);

const isRunning = (pidFile: string): boolean => {
  try {
    return process.kill(Number(readFileSync(pidFile, "utf8")), 0);
  } catch {
    return false;
  }
};

const TEST_COMMAND = "grep -q merged fixed.txt || exit 3";

describe("runBench", () => {
  let root: string;
  let runtimeRoot: string;
  let deploymentDir: string;
  let config: PhoebeConfig;
  let baseSha: string;
  let futureSha: string;
  let brokenSha: string;
  let agentScript: string;
  let judgeScript: string;
  let reportsDir: string;

  const PARENT_ENV: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    GH_TOKEN: "not-a-real-token",
    GITHUB_TOKEN: "not-a-real-token",
    GH_APP_ID: "123",
    GH_APP_PRIVATE_KEY: "not-a-real-key",
    ANTHROPIC_API_KEY: "provider-key-for-test",
  };

  function fixture(issue: number): BenchSuite["fixtures"][number] {
    return {
      issue: { number: issue, title: `Issue ${issue}`, body: `Fix ${issue}.`, comments: [] },
      pr: { number: issue * 10, headSha: futureSha, mergeSha: futureSha },
      baseSha,
    };
  }

  function suite(...issues: number[]): BenchSuite {
    return {
      v: 1,
      repo: "acme/widget",
      selectedAt: "2026-11-25T00:00:00.000Z",
      selection: { by: "issues", issues },
      fixtures: issues.map((issue) => fixture(issue)),
      skipped: [],
    };
  }

  function fakeAgent(
    modes: Record<number, string>,
    onSpawn: (issue: number) => void = () => {},
  ): Rewrite {
    return (command) => {
      const issue = Number(/issue-(\d+)-/.exec(command.cwd)?.[1]);
      const trialId = /(issue-[^/]+)[/\\]repo/.exec(command.cwd)?.[1];
      onSpawn(issue);
      return {
        ...command,
        file: process.execPath,
        args: [
          agentScript,
          join(reportsDir, trialId === undefined ? `${issue}.json` : `${trialId}.prompt.json`),
          modes[issue] ?? "none",
          String(issue),
          futureSha,
        ],
      };
    };
  }

  function seen(
    issue: number,
    trialId = `issue-${issue}-tenant-0`,
  ): {
    env: Record<string, string>;
    remotes: string;
    credentialHelper: unknown;
    hasFuture: unknown;
    allCommits: unknown;
    parents: string;
    objects: string;
    onDefault: string;
    files: Record<string, string>;
    status: string;
    issue: { number: number; title: string };
    prCreate: string;
    push: unknown;
    prompt: string;
  } {
    return JSON.parse(readFileSync(join(reportsDir, `${trialId}.prompt.json`), "utf8"));
  }

  function trialsOf(runDir: string): BenchTrial[] {
    const path = join(runDir, TRIALS_FILE);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as BenchTrial);
  }

  let templateRoot: string;
  let templateHub: string;
  let templateBaseSha: string;
  let templateFutureSha: string;
  let templateBrokenSha: string;

  beforeAll(() => {
    templateRoot = mkdtempSync(join(tmpdir(), "phoebe-bench-run-tpl-"));
    templateHub = join(templateRoot, "hub");
    mkdirSync(templateHub, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", templateHub]);
    writeFileSync(join(templateHub, "seed"), "seed\n");
    git(templateHub, "add", ".");
    git(templateHub, "commit", "-q", "-m", "seed");
    templateBaseSha = git(templateHub, "rev-parse", "HEAD");
    writeFileSync(join(templateHub, "fixed.txt"), "the merged answer\n");
    git(templateHub, "add", ".");
    git(templateHub, "commit", "-q", "-m", "Phoebe: the merged fix");
    templateFutureSha = git(templateHub, "rev-parse", "HEAD");
    git(templateHub, "checkout", "-q", "-b", "broken", templateBaseSha);
    writeFileSync(join(templateHub, "fixed.txt"), "rotted\n");
    git(templateHub, "add", ".");
    git(templateHub, "commit", "-q", "-m", "Phoebe: a fix that no longer passes");
    templateBrokenSha = git(templateHub, "rev-parse", "HEAD");
    git(templateHub, "checkout", "-q", "main");
  });

  afterAll(() => {
    rmSync(templateRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-bench-run-"));
    runtimeRoot = join(root, "runtime");
    deploymentDir = join(root, "deployment");
    mkdirSync(join(deploymentDir, "bench"), { recursive: true });
    writeFileSync(
      join(deploymentDir, "bench", "candidate.md"),
      "Candidate prompt for #{{ISSUE_NUMBER}}.\n{{ISSUE_JSON}}\nRecent: [{{RECENT_PHOEBE_PRS}}]\n",
    );
    config = resolveConfig(
      {
        repoSlug: "acme/widget",
        repoUrl: "https://github.com/acme/widget.git",
        installCommand: "true",
        checkCommand: "test -f fixed.txt",
        testCommand: TEST_COMMAND,
      },
      { dataBase: join(root, "data") },
    );
    const hub = config.paths.repoDir;
    mkdirSync(dirname(hub), { recursive: true });
    cpSync(templateHub, hub, { recursive: true });
    baseSha = templateBaseSha;
    futureSha = templateFutureSha;
    brokenSha = templateBrokenSha;

    const promptPath = join(runtimeRoot, config.promptFiles.issue);
    mkdirSync(dirname(promptPath), { recursive: true });
    writeFileSync(
      promptPath,
      "Work issue #{{ISSUE_NUMBER}}.\n!`gh issue view {{ISSUE_NUMBER}} --json title`\n",
    );
    reportsDir = join(root, "reports");
    mkdirSync(reportsDir);
    agentScript = join(root, "fake-agent.mjs");
    writeFileSync(agentScript, FAKE_AGENT);
    judgeScript = join(root, "fake-judge.mjs");
    writeFileSync(judgeScript, FAKE_JUDGE);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function run(
    issues: number[],
    modes: Record<number, string>,
    extra: {
      env?: NodeJS.ProcessEnv;
      fixtures?: Record<number, Partial<BenchSuite["fixtures"][number]>>;
      signal?: AbortSignal;
      onSpawn?: (issue: number) => void;
      benchConfig?: BenchConfig;
      concurrency?: number;
      judgeModes?: Record<number, string>;
      guidance?: BenchGuidance;
      onTrialSpawn?: (contender: string, repo: string) => void;
      onTrial?: (trial: BenchTrial) => void;
      agent?: Rewrite;
      units?: RewrittenUnit[];
    } = {},
  ) {
    const agent = fakeAgent(modes, extra.onSpawn);
    const judgeRuns: number[] = [];
    const agentOrJudge: Rewrite = (command) => {
      const judged = /(issue-(\d+)-[^/\\]+)-judge[/\\]inputs$/.exec(command.cwd);
      const contender = /issue-\d+-([^/\\]+)-\d+[/\\]repo$/.exec(command.cwd)?.[1];
      if (contender !== undefined) extra.onTrialSpawn?.(contender, command.cwd);
      if (judged === null) return agent(command);
      const issue = Number(judged[2]);
      judgeRuns.push(issue);
      return {
        ...command,
        file: process.execPath,
        args: [
          judgeScript,
          join(reportsDir, `${judged[1]}.judge.json`),
          extra.judgeModes?.[issue] ?? "equivalent",
        ],
      };
    };
    const lines: string[] = [];
    const result = await runBench({
      config,
      env: { ...PARENT_ENV, ...extra.env },
      suite: {
        ...suite(...issues),
        fixtures: issues.map((issue) => ({ ...fixture(issue), ...extra.fixtures?.[issue] })),
      },
      suitePath: "bench/suite.json",
      runtimeRoot,
      ...(extra.signal !== undefined ? { signal: extra.signal } : {}),
      ...(extra.benchConfig !== undefined
        ? { benchConfig: extra.benchConfig, benchConfigPath: "bench/bench.json" }
        : {}),
      ...(extra.concurrency !== undefined ? { concurrency: extra.concurrency } : {}),
      ...(extra.guidance !== undefined ? { guidance: extra.guidance } : {}),
      ...(extra.onTrial !== undefined ? { onTrial: extra.onTrial } : {}),
      deploymentDir,
      deps: {
        executionBackend: rewritingBackend(agentsOnly(extra.agent ?? agentOrJudge), extra.units),
        log: (line) => lines.push(line),
        engineCommit: "e".repeat(40),
      },
    });
    return { ...result, lines, judgeRuns };
  }

  test("a trial's agent holds no GitHub credential, its clone has no remote, and gh is the shim", async () => {
    const { trials } = await run([7], { 7: "commit" });
    const inside = seen(7);

    expect(Object.keys(inside.env).filter(isGitHubCredentialKey)).toEqual([]);
    expect(inside.env["ANTHROPIC_API_KEY"]).toBe("provider-key-for-test");
    expect(inside.env["HOME"]).toContain(join(WORK_DIR, "f0-issue-7-tenant-0", "home"));
    expect(inside.env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(inside.remotes).toBe("");
    expect(inside.credentialHelper).toEqual({ failed: 1 });
    expect(inside.push).toMatchObject({ failed: expect.any(Number) });
    expect(inside.hasFuture).toMatchObject({ failed: expect.any(Number) });

    expect(inside.issue).toEqual({ number: 7, title: "Issue 7", body: "Fix 7." });
    expect(inside.prompt).toContain("Work issue #7.");
    expect(inside.prompt).toContain('"title": "Issue 7"');

    expect(inside.prCreate).toBe("https://github.com/acme/widget/pull/70");
    expect(trials[0]!.wouldHave.map((write) => write.command)).toEqual(["pr create"]);
  });

  test("a run under a notice block offers no way to pause, holds no notice variable and sends nothing (#1200)", async () => {
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      return new Response(null, { status: 202 });
    };
    onTestFinished(() => {
      globalThis.fetch = realFetch;
    });
    config = { ...config, notice: NOTICE_DEFAULTS };
    const { lines } = await run(
      [7, 8],
      { 7: "none", 8: "commit" },
      { env: { PHOEBE_NOTICE_URL: "https://hooks.example.test/url-path-token" } },
    );
    expect(Object.keys(seen(7).env).filter((key) => key.includes("NOTICE"))).toEqual([]);
    expect(Object.keys(seen(7).env)).not.toContain("PHOEBE_MCP_TOKEN");
    expect(requests).toEqual([]);
    expect(lines.join("\n")).not.toContain("url-path-token");
  });

  test("a trial spawns its implementer alone, whatever preReview says (#1182)", async () => {
    config = { ...config, workKinds: { issues: { preReview: true } } };
    const spawned: number[] = [];
    const { trials } = await run([7], { 7: "commit" }, { onSpawn: (issue) => spawned.push(issue) });
    expect(spawned).toEqual([7]);
    expect(trials[0]!.agentRuns).toHaveLength(1);
    expect(trials[0]!.agentRuns[0]).not.toHaveProperty("role");
  });

  test("records each trial with bench's own gate results, its diff and its patch", async () => {
    const { runDir, trials, report } = await run([7, 8], { 7: "commit", 8: "none" });

    expect(trialsOf(runDir)).toEqual(trials);
    const [fixed, untouched] = trials;
    expect(fixed).toMatchObject({
      v: 1,
      tenant: "acme/widget",
      pipeline: "bench",
      unit: { kind: "issues", id: "issue:7" },
      outcome: "failed",
      detail: "testCommand exited 3",
      provider: "claude",
      engineCommit: "e".repeat(40),
      branch: "phoebe/issue-7",
      prNumber: null,
      fixture: { issue: 7, pr: 70, baseSha },
      contender: "tenant",
      repeat: 0,
      change: "committed",
      diff: { commits: 1, filesChanged: 1, insertions: 1, deletions: 0 },
      patch: "patches/f0-issue-7-tenant-0.patch",
    });
    expect(fixed!.gates.install).toMatchObject({ command: "true", exitCode: 0 });
    expect(fixed!.gates.check).toMatchObject({ command: "test -f fixed.txt", exitCode: 0 });
    expect(fixed!.gates.test).toMatchObject({ command: TEST_COMMAND, exitCode: 3 });
    for (const gate of [fixed!.gates.install, fixed!.gates.check, fixed!.gates.test]) {
      expect(gate!.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(fixed!.agentRuns).toHaveLength(1);
    expect(fixed!.agentRuns[0]).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(runDir, fixed!.patch!), "utf8")).toContain("+fixed");

    expect(untouched).toMatchObject({
      outcome: "completed",
      change: "none",
      diff: null,
      patch: null,
      gates: { check: null, test: null },
    });
    expect(readdirSync(join(runDir, "patches"))).toEqual(["f0-issue-7-tenant-0.patch"]);

    expect(existsSync(join(runDir, WORK_DIR))).toBe(false);

    const runConfig = JSON.parse(
      readFileSync(join(runDir, RUN_CONFIG_FILE), "utf8"),
    ) as BenchRunConfig;
    expect(runConfig).toMatchObject({
      repo: "acme/widget",
      suite: { path: "bench/suite.json", fixtures: [7, 8] },
      contenders: [{ name: "tenant", provider: "claude", promptFile: config.promptFiles.issue }],
      repeat: 1,
      installCommand: "true",
      checkCommand: "test -f fixed.txt",
      testCommand: TEST_COMMAND,
    });
    expect(report).toMatchObject({
      interrupted: false,
      benchConfig: null,
      repeat: 1,
      concurrency: 1,
      planned: 2,
      recorded: 2,
      outcomes: { completed: 1, failed: 1, timedOut: 0, noChange: 1 },
    });
    expect(report.contenders).toHaveLength(1);
    expect(report.contenders[0]).toMatchObject({
      contender: { name: "tenant" },
      trials: 2,
      noChange: 1,
      check: { passed: 1, of: 2, rate: 0.5 },
      test: { passed: 0, of: 2, rate: 0 },
    });
  });

  test("the baseline runs the merged head in a tree of its own, and none of it reaches a trial", async () => {
    const { report, lines } = await run([7], { 7: "commit" });
    expect(report.baselines["7"]).toMatchObject({
      install: { command: "true", exitCode: 0 },
      check: { command: "test -f fixed.txt", exitCode: 0 },
      test: { command: TEST_COMMAND, exitCode: 0 },
    });
    expect(report.unstable).toEqual([]);
    expect(lines.some((line) => line.includes("[issue:7 baseline] $ true"))).toBe(true);
    const inside = seen(7);
    expect(inside.allCommits).toBe(baseSha);
    expect(inside.hasFuture).toMatchObject({ failed: expect.any(Number) });
  });

  test("a fixture whose baseline fails is unstable: no trial, not planned, in no rate", async () => {
    const spawned: number[] = [];
    const { trials, report, runDir } = await run(
      [7, 8],
      { 7: "commit", 8: "commit" },
      {
        fixtures: {
          8: {
            pr: { number: 80, headSha: brokenSha, mergeSha: brokenSha },
            baselinePassedAt: "2026-11-20T00:00:00.000Z",
          },
        },
        onSpawn: (issue) => spawned.push(issue),
      },
    );
    expect(spawned).toEqual([7]);
    expect(trials.map((trial) => trial.fixture.issue)).toEqual([7]);
    expect(report.baselines["8"]).toMatchObject({
      install: { exitCode: 0 },
      check: { exitCode: 0 },
      test: { exitCode: 3 },
    });
    expect(report.unstable).toEqual([
      { issue: 8, pr: 80, gate: "test", exitCode: 3, baselinePassedAt: "2026-11-20T00:00:00.000Z" },
    ]);
    expect(report).toMatchObject({ planned: 1, recorded: 1 });
    expect(report.contenders[0]).toMatchObject({
      trials: 1,
      check: { passed: 1, of: 1 },
      test: { passed: 0, of: 1 },
    });
    expect(renderBenchReport(report).trimEnd().split("\n").at(-1)).toBe(
      "1 fixture(s) unstable, not scored: #8 (test exited 3)",
    );
    expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), "utf8"))).toEqual(report);
    expect(existsSync(join(runDir, WORK_DIR))).toBe(false);
  });

  test("a merged head that cannot be checked out is unstable at checkout", async () => {
    const { trials, report } = await run(
      [7],
      { 7: "commit" },
      {
        fixtures: { 7: { pr: { number: 70, headSha: "1".repeat(40), mergeSha: futureSha } } },
      },
    );
    expect(trials).toEqual([]);
    expect(report.unstable).toEqual([
      { issue: 7, pr: 70, gate: "checkout", exitCode: null, baselinePassedAt: null },
    ]);
    expect(report.baselines["7"]).toEqual({ install: null, check: null, test: null });
    expect(report.planned).toBe(0);
  });

  test("stops the gates at the first failure", async () => {
    config = { ...config, checkCommand: "grep -q merged fixed.txt || exit 2" };
    const { trials } = await run([7], { 7: "commit" });
    expect(trials[0]!.gates.check).toMatchObject({ exitCode: 2 });
    expect(trials[0]!.gates.test).toBeNull();
    expect(trials[0]!.detail).toBe("checkCommand exited 2");
  });

  test("writes nothing to any pipeline's units.jsonl", async () => {
    await run([7], { 7: "commit" });
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else if (entry.name.startsWith("units")) found.push(join(dir, entry.name));
      }
    };
    walk(join(root, "data"));
    expect(found).toEqual([]);
  });

  test("a timed-out trial is recorded and the run goes on", async () => {
    const { trials } = await run(
      [8, 7],
      { 8: "sleep", 7: "commit" },
      {
        env: { PHOEBE_ISSUES_RUN_TIMEOUT_MS: "1500" },
      },
    );
    expect(trials.map((trial) => [trial.fixture.issue, trial.outcome])).toEqual([
      [8, "timed-out"],
      [7, "failed"],
    ]);
    expect(trials[0]!.runBudgetMs).toBe(1500);
    expect(trials[0]!.gates.check).toBeNull();
  }, 20_000);

  test("a fixture that cannot be set up fails alone", async () => {
    const result = await runBench({
      config,
      env: PARENT_ENV,
      suite: { ...suite(7), fixtures: [{ ...fixture(9), baseSha: "0".repeat(40) }, fixture(7)] },
      suitePath: "bench/suite.json",
      runtimeRoot,
      deps: {
        executionBackend: rewritingBackend(agentsOnly(fakeAgent({ 7: "commit" }))),
        log: () => {},
        engineCommit: null,
      },
    });
    expect(result.trials.map((trial) => [trial.fixture.issue, trial.outcome])).toEqual([
      [9, "failed"],
      [7, "failed"],
    ]);
    expect(result.trials[0]!.detail).toMatch(/could not set up the trial/);
  });

  test("an interrupt drops the trial in flight and leaves a partial report", async () => {
    const controller = new AbortController();
    const handed: BenchTrial[] = [];
    const {
      runDir,
      trials,
      report: returned,
    } = await run(
      [7, 8, 9],
      { 7: "commit", 8: "sleep" },
      {
        signal: controller.signal,
        onSpawn: (issue) => {
          if (issue === 8) setTimeout(() => controller.abort(), 300);
        },
        onTrial: (trial) => handed.push(trial),
      },
    );
    expect(trials.map((trial) => trial.fixture.issue)).toEqual([7]);
    expect(handed).toEqual(trials);
    expect(trialsOf(runDir).map((trial) => trial.fixture.issue)).toEqual([7]);
    const report = JSON.parse(readFileSync(join(runDir, REPORT_FILE), "utf8")) as BenchReport;
    expect(report).toEqual(returned);
    expect(report).toMatchObject({ interrupted: true, planned: 3, recorded: 1 });
    expect(existsSync(join(runDir, WORK_DIR))).toBe(false);
    expect(existsSync(join(reportsDir, "issue-9-tenant-0.prompt.json"))).toBe(false);
  }, 20_000);

  test("an interrupt during a prompt command stops it and leaves a partial report", async () => {
    const started = join(root, "prompt-command-started");
    writeFileSync(
      join(runtimeRoot, config.promptFiles.issue),
      `Work issue #{{ISSUE_NUMBER}}.\n!\`touch ${started}; trap '' TERM; sleep 60\`\n`,
    );
    const controller = new AbortController();
    const watch = setInterval(() => {
      if (existsSync(started)) controller.abort();
    }, 20);
    const begun = Date.now();
    try {
      const { runDir, trials, report } = await run(
        [7, 8],
        { 7: "commit" },
        {
          signal: controller.signal,
        },
      );
      expect(Date.now() - begun).toBeLessThan(15_000);
      expect(trials).toEqual([]);
      expect(trialsOf(runDir)).toEqual([]);
      expect(report).toMatchObject({ interrupted: true, planned: 2, recorded: 0 });
      expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), "utf8"))).toEqual(report);
      expect(existsSync(join(runDir, WORK_DIR))).toBe(false);
      expect(readdirSync(reportsDir)).toEqual([]);
    } finally {
      clearInterval(watch);
    }
  }, 30_000);

  test("runs each baseline, trial and judge in an execution of its own, then closes it (#1306)", async () => {
    const units: RewrittenUnit[] = [];
    await run(
      [7],
      { 7: "commit" },
      {
        units,
        benchConfig: {
          contenders: [{ name: "tenant" }],
          judge: { provider: "claude", model: "judge-model" },
        },
      },
    );
    const unit = { kind: "issues", id: "issue:7" };
    expect(units.map(({ place }) => place)).toEqual([
      { unit, workspace: "worktree" },
      { unit, workspace: "worktree" },
      { unit, workspace: "scratch" },
    ]);
    const started = units.map(({ asked }) =>
      asked.map(({ file, args }) => (file === "/bin/sh" ? args[1] : file)),
    );
    const { installCommand, checkCommand, testCommand } = config;
    expect(started).toEqual([
      [installCommand, checkCommand, testCommand],
      [installCommand, "gh issue view 7 --json title", "claude", checkCommand, testCommand],
      ["claude"],
    ]);
    expect(units.map(({ closed }) => closed)).toEqual([true, true, true]);
  });

  test("ends what a gate left running once its baseline or trial is over (#1306)", async () => {
    const pids = join(root, "pids");
    mkdirSync(pids);
    config = {
      ...config,
      installCommand: `sleep 60 >/dev/null 2>&1 & echo $! > ${pids}/$$`,
    };
    const { trials } = await run([8], { 8: "none" });
    expect(trials[0]!.gates.install).toMatchObject({ exitCode: 0 });
    const left = readdirSync(pids);
    expect(left).toHaveLength(2);
    await vi.waitFor(() => {
      expect(left.filter((name) => isRunning(join(pids, name)))).toEqual([]);
    });
  });

  test("an interrupt during a gate kills all of it and drops the trial (#1306)", async () => {
    const pid = join(root, "gate-pid");
    config = {
      ...config,
      checkCommand: `grep -q merged fixed.txt || { sleep 60 & echo $! > ${pid}; wait; }`,
    };
    const controller = new AbortController();
    const watch = setInterval(() => {
      if (existsSync(pid)) controller.abort();
    }, 20);
    onTestFinished(() => clearInterval(watch));
    const { trials, report } = await run([7], { 7: "commit" }, { signal: controller.signal });
    expect(trials).toEqual([]);
    expect(report).toMatchObject({ interrupted: true, planned: 1, recorded: 0 });
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  }, 20_000);

  test("refuses a tenant with a container of its own, and says why (#1306)", async () => {
    config = { ...config, container: { dockerfile: "Dockerfile" } };
    const units: RewrittenUnit[] = [];
    await expect(run([7], {}, { units })).rejects.toThrow(
      /acme\/widget sets `container`, and the bench runs its trials in the shared container/,
    );
    expect(units).toEqual([]);
    expect(existsSync(benchRoot(config))).toBe(false);
  });

  test("two contenders over one suite give one row each, the tenant filling what each left unset", async () => {
    config = { ...config, model: "tenant-model", effort: "medium" };
    const { runDir, trials, report } = await run(
      [7, 8],
      { 7: "commit", 8: "none" },
      {
        benchConfig: {
          contenders: [
            { name: "current" },
            { name: "candidate", model: "other-model", promptFile: "bench/candidate.md" },
          ],
        },
      },
    );

    expect(trials.map((trial) => [trial.fixture.issue, trial.contender])).toEqual([
      [7, "current"],
      [7, "candidate"],
      [8, "current"],
      [8, "candidate"],
    ]);
    const [current, candidate] = report.contenders;
    expect(current!.contender).toMatchObject({
      name: "current",
      provider: "claude",
      model: "tenant-model",
      effort: "medium",
      promptFile: config.promptFiles.issue,
    });
    expect(candidate!.contender).toMatchObject({
      name: "candidate",
      provider: "claude",
      model: "other-model",
      effort: "medium",
      promptFile: "bench/candidate.md",
    });
    expect(candidate!.contender.promptSha).not.toBe(current!.contender.promptSha);
    expect(trials.find((t) => t.contender === "candidate")!.agentRuns[0]!.promptSha).toBe(
      candidate!.contender.promptSha,
    );
    const candidatePrompt = seen(7, "issue-7-candidate-0").prompt;
    expect(candidatePrompt).toContain("Candidate prompt for #7.");
    expect(candidatePrompt).toContain('{"number":7,"title":"Issue 7",');
    expect(candidatePrompt).toContain("Recent: []");
    expect(seen(7, "issue-7-current-0").prompt).toContain("Work issue #7.");

    for (const row of report.contenders) {
      expect(row).toMatchObject({
        trials: 2,
        noChange: 1,
        check: { passed: 1, of: 2, rate: 0.5 },
        test: { passed: 0, of: 2, rate: 0 },
      });
      expect(row.medianDurationMs).toEqual(expect.any(Number));
      expect(Object.keys(row).sort()).toEqual(
        [
          "apiCostUsd",
          "check",
          "contender",
          "medianDurationMs",
          "medianTokens",
          "noChange",
          "outcomes",
          "subscriptionEstimateUsd",
          "test",
          "trials",
          "verdicts",
        ].sort(),
      );
    }
    expect(report).toMatchObject({ planned: 4, recorded: 4, benchConfig: "bench/bench.json" });
    expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), "utf8"))).toEqual(report);
    const runConfig = JSON.parse(
      readFileSync(join(runDir, RUN_CONFIG_FILE), "utf8"),
    ) as BenchRunConfig;
    expect(runConfig.contenders).toEqual(report.contenders.map((row) => row.contender));
  }, 20_000);

  test("a contender's provider brings that provider's own defaults, not the tenant's model", async () => {
    const { report } = await run(
      [8],
      { 8: "none" },
      {
        env: { OPENAI_KEY: "provider-key-for-test" },
        benchConfig: { contenders: [{ name: "codex", provider: "codex", effort: null }] },
      },
    );
    expect(report.contenders[0]!.contender).toMatchObject({
      provider: "codex",
      model: config.defaultModels.codex,
      effort: null,
    });
  });

  test("repeat replays each pair with distinct repeat indexes, concurrently when asked", async () => {
    const { trials, report } = await run(
      [7],
      { 7: "commit" },
      {
        benchConfig: { contenders: [{ name: "a" }, { name: "b" }], repeat: 3 },
        concurrency: 2,
      },
    );
    const pairs = trials.map((trial) => `${trial.contender}#${trial.repeat}`).sort();
    expect(pairs).toEqual(["a#0", "a#1", "a#2", "b#0", "b#1", "b#2"]);
    expect(new Set(trials.map((trial) => trial.patch)).size).toBe(6);
    expect(report).toMatchObject({ repeat: 3, concurrency: 2, planned: 6, recorded: 6 });
    expect(report.contenders.map((row) => row.trials)).toEqual([3, 3]);
  }, 30_000);

  test("refuses, before any trial, a contender with a missing prompt file or provider key", async () => {
    await expect(
      run(
        [7],
        {},
        { benchConfig: { contenders: [{ name: "x", promptFile: "bench/missing.md" }] } },
      ),
    ).rejects.toThrow(/Contender `x`: Could not find prompt file bench\/missing.md/);
    await expect(
      run([7], {}, { benchConfig: { contenders: [{ name: "x", provider: "cursor" }] } }),
    ).rejects.toThrow(/x: cursor needs CURSOR_API_KEY, which is unset/);
    expect(existsSync(benchRoot(config))).toBe(false);
  });

  test("without a judge, nothing is judged and the report has no verdicts", async () => {
    const { trials, report, judgeRuns } = await run([7], { 7: "commit" });
    expect(judgeRuns).toEqual([]);
    expect(trials[0]!.judgement).toBeNull();
    expect(report.judge).toBeNull();
    expect(report.contenders[0]!.verdicts).toBeNull();
  });

  test("a judge gives each trial with commits one verdict, its cost kept apart", async () => {
    const judge = { provider: "claude", model: "judge-model" };
    const { runDir, trials, report, judgeRuns } = await run(
      [7, 8, 9],
      { 7: "commit", 8: "none", 9: "commit" },
      {
        benchConfig: { contenders: [{ name: "tenant" }], judge },
        judgeModes: { 7: "better", 9: "off-scale" },
      },
    );

    expect(judgeRuns).toEqual([7, 9]);
    const [seven, eight, nine] = trials;
    expect(seven!.judgement).toMatchObject({
      provider: "claude",
      model: "judge-model",
      verdict: "better",
      rationale: "Same fix, same file.",
      error: null,
      run: { exitCode: 0, costUsd: 0.75, costBasis: "api", inputTokens: 4000, outputTokens: 500 },
    });
    expect(eight!.judgement).toBeNull();
    expect(nine!.judgement).toMatchObject({
      verdict: null,
      rationale: null,
      error: "the judge's reply held no verdict on the scale",
    });

    const inside = JSON.parse(
      readFileSync(join(reportsDir, "issue-7-tenant-0.judge.json"), "utf8"),
    ) as { env: Record<string, string>; files: Record<string, string>; prompt: string };
    expect(Object.keys(inside.files).sort()).toEqual(["issue.md", "merged.diff", "trial.patch"]);
    expect(inside.files["issue.md"]).toContain("# #7: Issue 7");
    expect(inside.files["merged.diff"]).toContain("+the merged answer");
    expect(inside.files["trial.patch"]).toBe(readFileSync(join(runDir, seven!.patch!), "utf8"));
    expect(Object.keys(inside.env).filter(isGitHubCredentialKey)).toEqual([]);
    expect(inside.env["HOME"]).toContain(join(WORK_DIR, "f0-issue-7-tenant-0-judge", "home"));
    expect(inside.prompt).toContain("Issue #7 was solved by a pull request");
    expect(inside.prompt).toContain("(PR #70)");

    expect(seven!.agentRuns).toHaveLength(1);
    expect(seven!.agentRuns[0]!.costUsd).toBeNull();
    const [row] = report.contenders;
    expect(row).toMatchObject({
      apiCostUsd: null,
      subscriptionEstimateUsd: null,
      medianTokens: null,
      verdicts: { better: 1, equivalent: 0, worse: 0, wrong: 0, unjudged: 1 },
    });
    expect(report.judge).toEqual({
      ...judge,
      runs: 2,
      tokens: 9000,
      apiCostUsd: 1.5,
      subscriptionEstimateUsd: null,
    });
    const runConfig = JSON.parse(
      readFileSync(join(runDir, RUN_CONFIG_FILE), "utf8"),
    ) as BenchRunConfig;
    expect(runConfig.judge).toEqual(judge);
    expect(existsSync(join(runDir, WORK_DIR))).toBe(false);
  }, 20_000);

  test("an OpenCode trial and its judge report the figures of their session's export (#1270)", async () => {
    const model = "anthropic/claude-sonnet-5-6";
    const acpAgent = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");
    const exported = JSON.stringify({
      info: {
        cost: 0.75,
        tokens: { input: 300, output: 40, reasoning: 5, cache: { read: 60, write: 7 } },
      },
      messages: [{ info: { role: "assistant", modelID: "claude-sonnet-5-6" }, parts: [] }],
    });
    const script: AcpScript = {
      log: join(reportsDir, "acp.jsonl"),
      options: [
        { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
      ],
      updates: [
        { sessionUpdate: "tool_call", toolCallId: "c", title: "bash" },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"verdict":"better","rationale":"Same."}' },
        },
      ],
      prompt: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    };
    const exportHomes: (string | undefined)[] = [];
    const contender = { provider: "opencode", model };
    const { trials } = await run(
      [7],
      {},
      {
        benchConfig: { contenders: [{ name: "oc", ...contender }], judge: contender },
        agent: (command) => {
          const { args, cwd, env } = command;
          const node = (nodeArgs: string[]): UnitCommand => ({
            ...command,
            file: process.execPath,
            args: nodeArgs,
          });
          if (args[0] === "export") {
            exportHomes.push(env["HOME"]);
            return node(["-e", "process.stdout.write(process.argv[1])", exported]);
          }
          if (cwd.endsWith("repo")) {
            writeFileSync(join(cwd, "fixed.txt"), "the trial's answer\n");
            git(cwd, "add", ".");
            git(cwd, "commit", "-q", "-m", "fix");
          }
          return node([acpAgent, JSON.stringify(script)]);
        },
      },
    );

    const figures = { inputTokens: 300, outputTokens: 40, costUsd: 0.75, turns: 1 };
    expect(trials[0]!.agentRuns).toMatchObject([{ ...figures, usageComplete: true }]);
    expect(trials[0]!.judgement).toMatchObject({
      verdict: "better",
      run: { ...figures, usageComplete: true },
    });
    expect(exportHomes).toEqual([
      expect.stringContaining("issue-7-oc-0"),
      expect.stringContaining("issue-7-oc-0-judge"),
    ]);
  }, 20_000);

  test("hands over each trial as it is recorded, its judgement included", async () => {
    const handed: BenchTrial[] = [];
    const { runDir } = await run(
      [7, 8],
      { 7: "commit", 8: "none" },
      {
        benchConfig: {
          contenders: [{ name: "tenant" }],
          judge: { provider: "claude", model: "judge-model" },
        },
        onTrial: (trial) => handed.push(trial),
      },
    );

    expect(handed).toHaveLength(2);
    expect(handed).toEqual(trialsOf(runDir));
    expect(handed[0]!.judgement!.run).toMatchObject({ costUsd: 0.75, costBasis: "api" });
  }, 20_000);

  test("a judge that crashes leaves the trial recorded with no verdict", async () => {
    config = { ...config, testCommand: "true" };
    const { trials } = await run(
      [7],
      { 7: "commit" },
      {
        benchConfig: {
          contenders: [{ name: "tenant" }],
          judge: { provider: "claude", model: "j" },
        },
        judgeModes: { 7: "crash" },
      },
    );
    expect(trials[0]).toMatchObject({
      outcome: "completed",
      judgement: {
        verdict: null,
        error: "the judge exited 2 with no verdict",
        run: { exitCode: 2 },
      },
    });
  });

  test("refuses, before any trial, a judge whose provider key is unset", async () => {
    await expect(
      run(
        [7],
        {},
        {
          benchConfig: {
            contenders: [{ name: "tenant" }],
            judge: { provider: "cursor", model: "j" },
          },
        },
      ),
    ).rejects.toThrow(/judge: cursor needs CURSOR_API_KEY, which is unset/);
    expect(existsSync(benchRoot(config))).toBe(false);
  });

  describe("with guidance carried", () => {
    const CONTENDERS: BenchConfig = { contenders: [{ name: "main" }, { name: "pr" }] };
    let mainSha: string;
    let prSha: string;
    let guidance: BenchGuidance;
    let guidanceTemplateHub: string;
    let guidanceBaseSha: string;
    let guidanceFutureSha: string;
    let guidanceMainSha: string;
    let guidancePrSha: string;

    function commitIn(hub: string, files: Record<string, string | null>, message: string): string {
      for (const [path, content] of Object.entries(files)) {
        if (content === null) rmSync(join(hub, path));
        else {
          mkdirSync(dirname(join(hub, path)), { recursive: true });
          writeFileSync(join(hub, path), content);
        }
      }
      git(hub, "add", "--all");
      git(hub, "commit", "-q", "-m", message);
      return git(hub, "rev-parse", "HEAD");
    }

    function commit(files: Record<string, string | null>, message: string): string {
      return commitIn(config.paths.repoDir, files, message);
    }

    beforeAll(() => {
      guidanceTemplateHub = join(templateRoot, "guidance-hub");
      cpSync(templateHub, guidanceTemplateHub, { recursive: true });
      git(guidanceTemplateHub, "checkout", "-q", "-B", "main", templateBaseSha);
      guidanceBaseSha = commitIn(
        guidanceTemplateHub,
        {
          "AGENTS.md": "old rules\n",
          "CLAUDE.md": "old claude\n",
          ".agents/skills/gone/SKILL.md": "a skill since deleted\n",
          "skills-lock.json": "old lock\n",
        },
        "the base",
      );
      guidanceFutureSha = commitIn(
        guidanceTemplateHub,
        { "fixed.txt": "the merged answer\n" },
        "Phoebe: the merged fix",
      );
      guidanceMainSha = commitIn(
        guidanceTemplateHub,
        {
          "AGENTS.md": "main rules\n",
          "CLAUDE.md": "new claude\n",
          "apps/web/AGENTS.md": "web rules\n",
          ".agents/skills/gone/SKILL.md": null,
          "skills-lock.json": "main lock\n",
          "later.txt": "not guidance\n",
        },
        "main moves on",
      );
      guidancePrSha = commitIn(
        guidanceTemplateHub,
        { "AGENTS.md": "pr rules\n", ".claude/skills/new/SKILL.md": "new\n" },
        "the PR",
      );
    });

    beforeEach(() => {
      const hub = config.paths.repoDir;
      rmSync(hub, { recursive: true, force: true });
      cpSync(guidanceTemplateHub, hub, { recursive: true });
      baseSha = guidanceBaseSha;
      futureSha = guidanceFutureSha;
      mainSha = guidanceMainSha;
      prSha = guidancePrSha;
      guidance = { contenders: { main: mainSha, pr: prSha }, baselines: mainSha };
    });

    test("each side's trials hold that side's guidance, exactly, in one commit on baseSha", async () => {
      const { trials, report, runDir } = await run(
        [7],
        { 7: "inspect" },
        { benchConfig: CONTENDERS, guidance },
      );

      const shared = {
        "CLAUDE.md": "old claude\n",
        "apps/web/AGENTS.md": "web rules\n",
        seed: "seed\n",
        "skills-lock.json": "main lock\n",
      };
      expect(seen(7, "issue-7-main-0").files).toEqual({ ...shared, "AGENTS.md": "main rules\n" });
      expect(seen(7, "issue-7-pr-0").files).toEqual({
        ...shared,
        "AGENTS.md": "pr rules\n",
        ".claude/skills/new/SKILL.md": "new\n",
      });
      for (const name of ["main", "pr"]) {
        const inside = seen(7, `issue-7-${name}-0`);
        const [head, base] = inside.parents.split("\n").map((line) => line.split(" "));
        expect(head![1]).toBe(baseSha);
        expect(base![0]).toBe(baseSha);
        expect(inside.onDefault).toBe(head![0]);
        expect(inside.status).toBe("");
        for (const later of [futureSha, mainSha, prSha])
          expect(inside.objects).not.toContain(later);
      }

      expect(trials.map((trial) => [trial.contender, trial.outcome, trial.change])).toEqual([
        ["main", "completed", "none"],
        ["pr", "completed", "none"],
      ]);
      for (const trial of trials) expect(trial).toMatchObject({ diff: null, patch: null });
      expect(report.contenders.map((row) => row.noChange)).toEqual([1, 1]);

      expect(report.v).toBe(1);
      expect(report.contenders.map((row) => row.contender.guidanceSha)).toEqual([mainSha, prSha]);
      const saved = readBenchReport(benchRoot(config), report.runId);
      expect(saved).toEqual(JSON.parse(readFileSync(join(runDir, REPORT_FILE), "utf8")));
      const printed = renderBenchReport(saved);
      expect(printed).toContain(`guidance ${mainSha.slice(0, 12)}`);
      expect(printed).toContain(`guidance ${prSha.slice(0, 12)}`);
    }, 20_000);

    test("the patch, the diff stats and the judge see only the agent's own changes", async () => {
      const { runDir, trials } = await run(
        [7, 8],
        { 7: "commit", 8: "guidance" },
        {
          benchConfig: { ...CONTENDERS, judge: { provider: "claude", model: "j" } },
          guidance,
        },
      );
      const of = (issue: number): BenchTrial =>
        trials.find((trial) => trial.fixture.issue === issue && trial.contender === "pr")!;
      const patchOf = (issue: number): string =>
        readFileSync(join(runDir, of(issue).patch!), "utf8");

      expect(of(7).diff).toEqual({ commits: 1, filesChanged: 1, insertions: 1, deletions: 0 });
      expect(patchOf(7).match(/^diff --git .*$/gm)).toEqual(["diff --git a/fixed.txt b/fixed.txt"]);
      const judged = JSON.parse(
        readFileSync(join(reportsDir, "issue-7-pr-0.judge.json"), "utf8"),
      ) as { files: Record<string, string> };
      expect(judged.files["trial.patch"]).toBe(patchOf(7));

      expect(of(8)).toMatchObject({
        change: "committed",
        diff: { commits: 1, filesChanged: 1, insertions: 1, deletions: 1 },
        fixture: { baseSha },
      });
      expect(patchOf(8)).toContain("-pr rules\n+agent rules\n");
    }, 20_000);

    test("a baseline that fails only with the default branch's guidance is unstable", async () => {
      config = {
        ...config,
        testCommand: `${TEST_COMMAND}; grep -q old AGENTS.md || exit 4`,
      };
      const spawned: number[] = [];
      const onSpawn = (issue: number): void => void spawned.push(issue);
      const carried = await run(
        [7],
        { 7: "commit" },
        { benchConfig: CONTENDERS, guidance, onSpawn },
      );
      expect(carried.report.unstable).toMatchObject([{ issue: 7, gate: "test", exitCode: 4 }]);
      expect(carried.trials).toEqual([]);
      expect(spawned).toEqual([]);

      const plain = await run([7], { 7: "commit" }, { benchConfig: CONTENDERS });
      expect(plain.report.unstable).toEqual([]);
      expect(plain.trials).toHaveLength(2);
    }, 20_000);

    test("a skills symlink on one side and a directory on the other both arrive as they stand", async () => {
      const hub = config.paths.repoDir;
      rmSync(join(hub, ".claude/skills"), { recursive: true });
      symlinkSync("../.agents/skills", join(hub, ".claude/skills"));
      const linkSha = commit({ ".agents/skills/tdd/SKILL.md": "tdd\n" }, "link the skills");
      const checked: Record<string, string | null> = {};
      baseSha = prSha;
      futureSha = prSha;
      config = { ...config, checkCommand: "", testCommand: "" };
      await run(
        [7],
        { 7: "none" },
        {
          benchConfig: CONTENDERS,
          guidance: { contenders: { main: linkSha, pr: prSha }, baselines: linkSha },
          onTrialSpawn: (name, repo) => {
            const link = lstatSync(join(repo, ".claude/skills"));
            checked[name] = link.isSymbolicLink()
              ? readlinkSync(join(repo, ".claude/skills"))
              : null;
          },
        },
      );
      expect(checked).toEqual({ main: "../.agents/skills", pr: null });
    }, 20_000);

    test("without guidance a trial starts at baseSha and its contender records no commit", async () => {
      const { report } = await run([7], { 7: "inspect" });
      const inside = seen(7);
      expect(inside.files["AGENTS.md"]).toBe("old rules\n");
      expect(inside.parents.split("\n")[0]!.split(" ")[0]).toBe(baseSha);
      expect(report.contenders[0]!.contender).not.toHaveProperty("guidanceSha");
      expect(renderBenchReport(report)).not.toContain("guidance");
    }, 20_000);
  });

  test("only the last 10 run directories remain after a new run starts", async () => {
    const bench = benchRoot(config);
    const old = Array.from({ length: 12 }, (_, i) => newRunId(new Date(Date.UTC(2026, 0, i + 1))));
    for (const id of old) mkdirSync(join(bench, id), { recursive: true });
    const { runId } = await run([8], { 8: "none" });
    const left = readdirSync(bench).sort();
    expect(left).toHaveLength(BENCH_RUNS_KEPT);
    expect(left).toEqual([...old.slice(-(BENCH_RUNS_KEPT - 1)), runId]);
  });
});

describe("pieces", () => {
  test("pruneRuns keeps the newest, leaving room for one more", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-bench-prune-"));
    try {
      const ids = [
        "2026-01-01T00-00-00-000Z",
        "2026-01-02T00-00-00-000Z",
        "2026-01-03T00-00-00-000Z",
        "2026-01-04T00-00-00-000Z",
      ];
      for (const name of [...ids, ".cache", "2025-fixtures"]) mkdirSync(join(dir, name));
      expect(pruneRuns(dir, 3)).toEqual(ids.slice(0, 2));
      expect(readdirSync(dir).sort()).toEqual([".cache", "2025-fixtures", ...ids.slice(2)]);
      expect(pruneRuns(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("run ids sort by start time", () => {
    expect(newRunId(new Date("2026-11-25T12:34:56.789Z"))).toBe("2026-11-25T12-34-56-789Z");
  });

  test("parseShortstat reads git's summary", () => {
    expect(parseShortstat(" 3 files changed, 10 insertions(+), 1 deletion(-)\n", 2)).toEqual({
      commits: 2,
      filesChanged: 3,
      insertions: 10,
      deletions: 1,
    });
    expect(parseShortstat(" 1 file changed, 1 insertion(+)\n", 1)).toMatchObject({ deletions: 0 });
  });

  test("parseBenchConfig reads contenders and repeat, and refuses what it would guess at", () => {
    expect(
      parseBenchConfig(
        JSON.stringify({
          contenders: [
            { name: "a" },
            { name: "b.2", provider: "codex", model: "m", effort: null, promptFile: "p.md" },
          ],
          repeat: 2,
        }),
        "bench.json",
      ),
    ).toEqual({
      contenders: [
        { name: "a" },
        { name: "b.2", provider: "codex", model: "m", effort: null, promptFile: "p.md" },
      ],
      repeat: 2,
    });
    const refuse =
      (value: unknown): (() => BenchConfig) =>
      () =>
        parseBenchConfig(JSON.stringify(value), "bench.json");
    expect(() => parseBenchConfig("{", "bench.json")).toThrow(/bench.json is not JSON/);
    expect(refuse({ contenders: [] })).toThrow(/at least one/);
    expect(refuse({ contenders: [{ name: "a" }], repeat: 0 })).toThrow(/`repeat` must be/);
    expect(refuse({ contenders: [{ name: "a" }], judges: {} })).toThrow(/unknown field `judges`/);
    expect(refuse({ contenders: [{ name: "a" }], judge: {} })).toThrow(/judge.provider must be/);
    expect(refuse({ contenders: [{ name: "a" }], judge: { provider: "claude" } })).toThrow(
      /judge.model must be/,
    );
    expect(refuse({ contenders: [{ name: "a" }], judge: { provider: "gpt", model: "m" } })).toThrow(
      /judge.provider `gpt` is not one of/,
    );
    expect(
      refuse({
        contenders: [{ name: "a" }],
        judge: { provider: "claude", model: "m", effort: "x" },
      }),
    ).toThrow(/judge has unknown field `effort`/);
    expect(
      parseBenchConfig(
        JSON.stringify({ contenders: [{ name: "a" }], judge: { provider: "codex", model: " m " } }),
        "bench.json",
      ),
    ).toEqual({ contenders: [{ name: "a" }], judge: { provider: "codex", model: "m" } });
    for (const field of ["guidance", "guidanceSha"]) {
      expect(refuse({ contenders: [{ name: "a", [field]: "HEAD" }] })).toThrow(
        `contenders[0] has unknown field \`${field}\``,
      );
      expect(refuse({ contenders: [{ name: "a" }], [field]: "HEAD" })).toThrow(
        `unknown field \`${field}\``,
      );
    }
    expect(refuse({ contenders: [{ name: "a/b" }] })).toThrow(/name must be/);
    expect(refuse({ contenders: [{ name: "a" }, { name: "a" }] })).toThrow(/two contenders/);
    expect(refuse({ contenders: [{ name: "a", provider: "gpt" }] })).toThrow(/not one of/);
    expect(refuse({ contenders: [{ name: "a", model: "" }] })).toThrow(/non-empty string/);
  });

  test("assertContenderKeys names every contender whose key is unset", () => {
    const contender = (name: string, provider: string) => ({
      name,
      provider,
      model: "m",
      effort: null,
      promptFile: "p",
      promptSha: "s",
    });
    const config = {
      repoSlug: "acme/widget",
      providerEnv: {
        claude: "ANTHROPIC_API_KEY",
        codex: "OPENAI_KEY",
        cursor: "CURSOR_API_KEY",
        pi: "PI_KEY",
        opencode: "ANTHROPIC_API_KEY",
        antigravity: "GEMINI_API_KEY",
        grok: "XAI_API_KEY",
      },
    };
    expect(() =>
      assertContenderKeys({
        contenders: [contender("a", "claude"), contender("b", "codex")],
        config,
        env: { ANTHROPIC_API_KEY: "k", OPENAI_KEY: " " },
      }),
    ).toThrow(/a contender on acme\/widget:\n {2}b: codex needs OPENAI_KEY/);
    expect(() =>
      assertContenderKeys({
        contenders: [contender("a", "claude")],
        config,
        env: { ANTHROPIC_API_KEY: "k" },
      }),
    ).not.toThrow();
  });

  test("assertContenderKeys takes a codex key set only as OPENAI_KEY (#1130)", () => {
    const config = {
      repoSlug: "acme/widget",
      providerEnv: {
        claude: "ANTHROPIC_API_KEY",
        codex: "CODEX_API_KEY",
        cursor: "CURSOR_API_KEY",
        pi: "PI_KEY",
        opencode: "ANTHROPIC_API_KEY",
        antigravity: "GEMINI_API_KEY",
        grok: "XAI_API_KEY",
      },
    };
    const codex = {
      name: "b",
      provider: "codex",
      model: "m",
      effort: null,
      promptFile: "p",
      promptSha: "s",
    };
    expect(() =>
      assertContenderKeys({ contenders: [codex], config, env: { OPENAI_KEY: "k" } }),
    ).not.toThrow();
    expect(() => assertContenderKeys({ contenders: [codex], config, env: {} })).toThrow(
      /b: codex needs CODEX_API_KEY/,
    );
  });

  test("parseSuite refuses a suite for another repo, or none at all", () => {
    const fixture = {
      issue: { number: 7, title: "t", body: "b", comments: [] },
      pr: { number: 8, headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
      baseSha: "c".repeat(40),
    };
    const selectedAt = "2026-11-25T00:00:00.000Z";
    const suite = JSON.stringify({
      v: 1,
      repo: "acme/widget",
      selectedAt,
      fixtures: [fixture],
      skipped: [],
    });
    expect(() =>
      parseSuite(
        JSON.stringify({ v: 1, repo: "acme/widget", selectedAt, fixtures: [{}] }),
        "acme/widget",
      ),
    ).toThrow(/Fixture 0 .* no issue/);
    expect(parseSuite(suite, "acme/widget").repo).toBe("acme/widget");
    expect(() => parseSuite(suite, "acme/gadget")).toThrow(/for acme\/widget, not acme\/gadget/);
    expect(() => parseSuite("{", "acme/widget")).toThrow(/not JSON/);
    expect(() => parseSuite('{"v":2}', "acme/widget")).toThrow(/expected `v: 1`/);
    expect(() =>
      parseSuite(
        JSON.stringify({ v: 1, repo: "acme/widget", selectedAt, fixtures: [] }),
        "acme/widget",
      ),
    ).toThrow(/no fixtures/);
    expect(() =>
      parseSuite(JSON.stringify({ v: 1, repo: "acme/widget", fixtures: [fixture] }), "acme/widget"),
    ).toThrow(/selectedAt/);
    expect(() =>
      parseSuite(
        JSON.stringify({ v: 1, repo: "acme/widget", selectedAt, fixtures: [fixture, fixture] }),
        "acme/widget",
      ),
    ).toThrow(/Fixture 1 repeats issue #7/);
  });
});

test("a contender runs on the issues kind's first-run settings, whatever its step-ups (#1170)", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-bench-step-ups-"));
  writeFileSync(join(dir, "issues.md"), "Work the ticket.");
  const contenders = (stepUps: readonly StepUp[] | undefined) =>
    resolveContenders({
      config: resolveConfig({
        repoSlug: "acme/widget",
        repoUrl: "https://github.com/acme/widget.git",
        installCommand: "true",
        checkCommand: "true",
        testCommand: "true",
        promptFiles: { issue: "issues.md" },
        workKinds: { issues: { model: "first", ...(stepUps !== undefined ? { stepUps } : {}) } },
      }),
      env: {},
      benchConfig: null,
      runtimeRoot: dir,
      deploymentDir: dir,
    });
  try {
    expect(contenders([{ model: "stronger", effort: "high" }])).toEqual(contenders(undefined));
    expect(contenders([{ model: "stronger" }])[0]!.contender.model).toBe("first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
