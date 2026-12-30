import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  benchComposeArgv,
  containerSuitePath,
  benchGitHubToken,
  ensureGhToken,
  parseBenchArgs,
  resolveBenchTenant,
  runBenchCli,
  runBenchReportInContainer,
  runBenchRunInContainer,
  runBenchSelectInContainer,
} from "./bench-command.ts";
import { WORK_DIR } from "./bench-run.ts";
import { GITHUB_EXTRAHEADER_KEY } from "./git-auth.ts";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import type { BenchSuite } from "./contracts/bench.ts";
import type { BenchReport } from "./contracts/bench-report.ts";
import type { CommandRunner } from "./deployment-compose.ts";
import { inShell, type UnitCommand } from "./execution-backend.ts";
import { stubGitHub } from "./github-stub.ts";
import { rewritingBackend } from "./rewriting-backend.ts";

const gateOf = ({ args }: UnitCommand): string | null =>
  args[1]?.startsWith("pnpm ") ? args[1] : null;

function scriptedBench(opts: {
  onGate?: (gate: string, command: UnitCommand) => void;
  exitCodeOf?: (gate: string) => number;
  onAgent?: (command: UnitCommand) => void;
}) {
  return rewritingBackend((command) => {
    const gate = gateOf(command);
    if (gate !== null) {
      opts.onGate?.(gate, command);
      return { ...command, ...inShell(`exit ${opts.exitCodeOf?.(gate) ?? 0}`) };
    }
    if (command.file === "/bin/sh") return command;
    opts.onAgent?.(command);
    return { ...command, ...inShell("cat >/dev/null") };
  });
}

describe("parseBenchArgs", () => {
  test("--issues names the fixtures", () => {
    expect(parseBenchArgs(["select", "--issues", "12,#34, 56"])).toEqual({
      help: false,
      command: "select",
      request: { by: "issues", issues: [12, 34, 56] },
    });
    expect(parseBenchArgs(["select", "--issues=12"]).request).toEqual({
      by: "issues",
      issues: [12],
    });
  });

  test("the query takes --since and --limit, defaulting the limit", () => {
    expect(parseBenchArgs(["select"]).request).toEqual({ by: "query", since: null, limit: 20 });
    expect(
      parseBenchArgs(["select", "--since", "2026-11-01", "--limit=5", "--tenant", "acme/widget"]),
    ).toEqual({
      help: false,
      command: "select",
      tenant: "acme/widget",
      request: { by: "query", since: "2026-11-01", limit: 5 },
    });
  });

  test("refuses what it cannot mean", () => {
    expect(() => parseBenchArgs([])).toThrow(/needs a command: select, run or report/);
    expect(() => parseBenchArgs(["replay"])).toThrow(/Unknown `phoebe bench` command `replay`/);
    expect(() => parseBenchArgs(["select", "--issues", "12", "--limit", "3"])).toThrow(
      /does not combine/,
    );
    expect(() => parseBenchArgs(["select", "--issues", "twelve"])).toThrow(/positive whole/);
    expect(() => parseBenchArgs(["select", "--since", "last week"])).toThrow(/YYYY-MM-DD/);
    expect(() => parseBenchArgs(["select", "--limit", "0"])).toThrow(/positive whole/);
    expect(() => parseBenchArgs(["select", "--tenant"])).toThrow(/needs a value/);
    expect(() => parseBenchArgs(["select", "--json"])).toThrow(/always prints JSON/);
    expect(() => parseBenchArgs(["select", "--bench-config", "b.json"])).toThrow(/are for `run`/);
  });

  test("--no-baseline is for select, and the one-off container gets it", () => {
    const parsed = parseBenchArgs(["select", "--issues", "12", "--no-baseline"]);
    expect(parsed).toMatchObject({ command: "select", baseline: false });
    expect(parseBenchArgs(["select", "--issues", "12"])).not.toHaveProperty("baseline");
    expect(benchComposeArgv(parsed).slice(-3)).toEqual(["--issues", "12", "--no-baseline"]);
    expect(() => parseBenchArgs(["run", "s.json", "--no-baseline"])).toThrow(
      /`--no-baseline` is for `select`/,
    );
  });

  test("run takes one suite file and --tenant", () => {
    expect(parseBenchArgs(["run", "bench/suite.json", "--tenant=acme/widget"])).toEqual({
      help: false,
      command: "run",
      suitePath: "bench/suite.json",
      tenant: "acme/widget",
    });
    expect(() => parseBenchArgs(["run"])).toThrow(/needs a suite file/);
    expect(() => parseBenchArgs(["run", "a.json", "b.json"])).toThrow(
      /Unexpected argument `b.json`/,
    );
    expect(() => parseBenchArgs(["run", "a.json", "--issues", "1"])).toThrow(
      /for `select`, not `run`/,
    );
  });

  test("run takes a bench config, --concurrency and --json", () => {
    expect(
      parseBenchArgs([
        "run",
        "bench/suite.json",
        "--bench-config",
        "bench/bench.json",
        "--concurrency=3",
        "--json",
      ]),
    ).toEqual({
      help: false,
      command: "run",
      suitePath: "bench/suite.json",
      benchConfigPath: "bench/bench.json",
      concurrency: 3,
      json: true,
    });
    expect(() => parseBenchArgs(["run", "s.json", "--concurrency", "0"])).toThrow(/positive whole/);
  });

  test("report takes one run id and --json", () => {
    expect(parseBenchArgs(["report", "2026-11-25T12-00-00-000Z", "--json"])).toEqual({
      help: false,
      command: "report",
      runId: "2026-11-25T12-00-00-000Z",
      json: true,
    });
    expect(() => parseBenchArgs(["report"])).toThrow(/needs a run id/);
    expect(() => parseBenchArgs(["report", "r", "--concurrency", "2"])).toThrow(/are for `run`/);
    expect(() => parseBenchArgs(["report", "r", "--issues", "1"])).toThrow(/not `report`/);
  });

  test("--help needs no command", () => {
    expect(parseBenchArgs(["--help"])).toEqual({ help: true });
  });
});

describe("the host arm", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-bench-host-"));
    mkdirSync(join(root, "container"));
    writeFileSync(join(root, "container", "compose.yml"), "services: {}\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("starts a one-off container from the deployment's image with the same request", async () => {
    const calls: Array<Parameters<CommandRunner>[0]> = [];
    const runner: CommandRunner = (spec) => {
      calls.push(spec);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };

    await runBenchCli(["select", "--issues", "12,34", "--tenant", "acme/widget"], {
      cwd: root,
      inContainer: false,
      dockerAvailable: true,
      hasDeploymentBlock: false,
      runner,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.inheritStdio).toBe(true);
    expect(calls[0]!.args).toEqual([
      "compose",
      "-f",
      join(root, "container", "compose.yml"),
      "run",
      "--rm",
      "-T",
      "--no-deps",
      "--entrypoint",
      "phoebe",
      "phoebe",
      "bench",
      "select",
      "--issues",
      "12,34",
      "--tenant",
      "acme/widget",
    ]);
  });

  test("forwards the query's defaults explicitly", () => {
    expect(benchComposeArgv(parseBenchArgs(["select", "--since", "2026-11-01"])).slice(-6)).toEqual(
      ["bench", "select", "--since", "2026-11-01", "--limit", "20"],
    );
  });

  test("run hands the container the suite's path inside the deployment directory", async () => {
    const calls: Array<Parameters<CommandRunner>[0]> = [];
    const runner: CommandRunner = (spec) => {
      calls.push(spec);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    await runBenchCli(["run", join(root, "bench", "suite.json")], {
      cwd: root,
      inContainer: false,
      dockerAvailable: true,
      hasDeploymentBlock: false,
      runner,
    });
    expect(calls[0]!.args.slice(-3)).toEqual(["bench", "run", "bench/suite.json"]);
  });

  test("run hands the container the bench config's path, --concurrency and --json", async () => {
    const calls: Array<Parameters<CommandRunner>[0]> = [];
    const runner: CommandRunner = (spec) => {
      calls.push(spec);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    const deps = {
      cwd: root,
      inContainer: false,
      dockerAvailable: true,
      hasDeploymentBlock: false,
      runner,
    };
    await runBenchCli(
      [
        "run",
        "bench/suite.json",
        "--bench-config",
        join(root, "bench", "bench.json"),
        "--concurrency",
        "2",
        "--json",
      ],
      deps,
    );
    expect(calls[0]!.args.slice(-8)).toEqual([
      "bench",
      "run",
      "bench/suite.json",
      "--bench-config",
      "bench/bench.json",
      "--concurrency",
      "2",
      "--json",
    ]);
    await expect(
      runBenchCli(["run", "bench/suite.json", "--bench-config", "/tmp/bench.json"], deps),
    ).rejects.toThrow(/The bench config \/tmp\/bench.json is outside the deployment directory/);
    await runBenchCli(["report", "2026-11-25T12-00-00-000Z", "--tenant", "acme/widget"], deps);
    expect(calls[1]!.args.slice(-5)).toEqual([
      "bench",
      "report",
      "2026-11-25T12-00-00-000Z",
      "--tenant",
      "acme/widget",
    ]);
  });

  test("run refuses a suite the container cannot see", async () => {
    expect(containerSuitePath("/srv/deploy", "/srv/deploy", "bench/s.json")).toBe("bench/s.json");
    expect(containerSuitePath("/srv/deploy", "/srv/deploy", "..s.json")).toBe("..s.json");
    expect(containerSuitePath("/srv/deploy", "/srv/deploy", "./-s.json")).toBe("./-s.json");
    expect(() => containerSuitePath("/srv/deploy", "/srv/deploy", "../s.json")).toThrow(
      /outside the deployment directory/,
    );
    expect(() => containerSuitePath("/srv/deploy", "/srv/deploy", "/tmp/s.json")).toThrow(
      /outside the deployment directory/,
    );
  });

  test("a deployment block has no Compose file to run through", async () => {
    await expect(
      runBenchCli(["select"], { cwd: root, inContainer: false, hasDeploymentBlock: true }),
    ).rejects.toThrow(/deployment` block/);
  });
});

const TENANT_CONFIG = `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "pnpm install",
  checkCommand: "pnpm check",
  testCommand: "pnpm test",
};
`;

describe("the container arm", () => {
  let root: string;
  let dataBase: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-bench-container-"));
    dataBase = join(root, "data");
    writeFileSync(join(root, "phoebe.config.ts"), TENANT_CONFIG);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const selectGitHub = () =>
    stubGitHub({
      mergedPrsForBranch: (branch) =>
        branch === "phoebe/issue-12"
          ? [
              {
                number: asPrNumber(20),
                headRefName: asBranchRef("phoebe/issue-12"),
                mergedAt: "2026-11-04T00:00:00Z",
              },
            ]
          : [],
      benchPrFacts: (pr) => ({
        number: pr,
        createdAt: "2026-11-02T00:00:00Z",
        merged: true,
        baseRefName: "main",
        headRefName: "phoebe/issue-12",
        headRefOid: asSha("a".repeat(40)),
        mergeCommitOid: asSha("b".repeat(40)),
        body: "Closes #12",
        closingIssues: [12],
        commits: [{ oid: asSha("a".repeat(40)), authorName: "Phoebe", authorEmail: "p@x" }],
        commitsTruncated: false,
        commentBodies: [],
        baseRefChanged: false,
      }),
      benchIssueFacts: (issue) => ({
        number: issue,
        title: "Fix it",
        body: "It is broken.",
        labels: [],
        labelsEverAdded: [],
        comments: [],
      }),
    });

  const hubGit =
    (calls: Array<{ args: string[]; cwd: string | undefined }>) =>
    (args: string[], opts?: { cwd?: string }): string => {
      calls.push({ args, cwd: opts?.cwd });
      if (args[0] === "rev-parse") return `${"e".repeat(40)}\n`;
      if (args[0] === "merge-base") return `${"c".repeat(40)}\n`;
      return "";
    };

  test("prints the suite as JSON on stdout, lists skips on stderr, and only reads GitHub", async () => {
    const github = selectGitHub();
    const gates: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const prepared: string[] = [];
    const gitCalls: Array<{ args: string[]; cwd: string | undefined }> = [];

    const suite = await runBenchSelectInContainer(
      parseBenchArgs(["select", "--issues", "12,13", "--no-baseline"]),
      {
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase },
        io: { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line) },
        github: (tenant) => {
          expect(tenant.config.repoSlug).toBe("acme/widget");
          return github;
        },
        prepareClone: (config) => prepared.push(config.paths.repoDir),
        git: hubGit(gitCalls),
        run: {
          executionBackend: scriptedBench({ onGate: (gate) => gates.push(gate) }),
        },
        now: () => new Date("2026-11-25T00:00:00Z"),
      },
    );

    expect(prepared).toEqual([join(dataBase, "acme", "widget", "repo")]);
    const printed = JSON.parse(stdout.join("")) as BenchSuite;
    expect(printed).toEqual(suite);
    expect(printed.repo).toBe("acme/widget");
    expect(printed.fixtures).toEqual([
      {
        issue: { number: 12, title: "Fix it", body: "It is broken.", comments: [] },
        pr: { number: 20, headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
        baseSha: "c".repeat(40),
      },
    ]);
    expect(printed.skipped).toEqual([
      { issue: 13, pr: null, reason: "no merged PR came from phoebe/issue-13" },
    ]);
    expect(gitCalls.map((call) => call.args)).toEqual([
      ["cat-file", "-e", `${"a".repeat(40)}^{commit}`],
      ["cat-file", "-e", `${"b".repeat(40)}^{commit}`],
      ["rev-parse", "--verify", `${"b".repeat(40)}^1`],
      ["merge-base", "a".repeat(40), "e".repeat(40)],
    ]);
    expect(new Set(gitCalls.map((call) => call.cwd))).toEqual(new Set([prepared[0]]));
    expect(stderr).toEqual([
      "[phoebe] bench: skipped #13: no merged PR came from phoebe/issue-13",
      "[phoebe] bench: 1 fixture(s) for acme/widget, 1 skipped.",
    ]);
    expect(gates).toEqual([]);
  });

  test("fetches a missing PR commit into the hub with the tenant's token", async () => {
    const fetches: Array<Readonly<Record<string, string>> | undefined> = [];
    const git = (args: string[], opts?: { env?: Readonly<Record<string, string>> }): string => {
      if (args[0] === "cat-file") throw new Error("missing");
      if (args[0] === "fetch") fetches.push(opts?.env);
      if (args[0] === "rev-parse") return `${"e".repeat(40)}\n`;
      if (args[0] === "merge-base") return `${"c".repeat(40)}\n`;
      return "";
    };

    await runBenchSelectInContainer(parseBenchArgs(["select", "--issues", "12", "--no-baseline"]), {
      cwd: root,
      env: { PHOEBE_DATA_DIR: dataBase, GH_TOKEN: "not-a-real-token" },
      io: { stdout: () => {}, stderr: () => {} },
      github: () => selectGitHub(),
      prepareClone: () => {},
      git,
      now: () => new Date("2026-11-25T00:00:00Z"),
    });

    expect(fetches).toHaveLength(1);
    expect(Object.values(fetches[0] ?? {})).toContain(GITHUB_EXTRAHEADER_KEY);
  });

  test("runs each fixture's baseline before pinning it, and skips one that fails", async () => {
    const stderr: string[] = [];
    const gates: Array<{ command: string; cwd: string }> = [];
    const hubGitMakingTrees = (args: string[], opts?: { cwd?: string }): string => {
      if (args[0] === "init") mkdirSync(args.at(-1)!, { recursive: true });
      return hubGit([])(args, opts);
    };
    const select = async (failTest: boolean): Promise<BenchSuite> =>
      runBenchSelectInContainer(parseBenchArgs(["select", "--issues", "12"]), {
        cwd: root,
        env: {
          PHOEBE_DATA_DIR: dataBase,
          PATH: process.env["PATH"],
          GH_TOKEN: "not-a-real-token",
        },
        io: { stdout: () => {}, stderr: (line) => stderr.push(line) },
        github: () => selectGitHub(),
        prepareClone: () => {},
        git: hubGitMakingTrees,
        run: {
          executionBackend: scriptedBench({
            onGate: (command, { cwd, env }) => {
              gates.push({ command, cwd });
              expect(env["GH_TOKEN"]).toBeUndefined();
            },
            exitCodeOf: (gate) => (failTest && gate === "pnpm test" ? 1 : 0),
          }),
        },
        now: () => new Date("2026-11-25T00:00:00Z"),
      });

    const passed = await select(false);
    expect(gates.map((gate) => gate.command)).toEqual(["pnpm install", "pnpm check", "pnpm test"]);
    const bench = join(dataBase, "acme", "widget", "bench");
    expect(gates[0]!.cwd.startsWith(bench)).toBe(true);
    expect(passed.fixtures).toMatchObject([
      { issue: { number: 12 }, baselinePassedAt: "2026-11-25T00:00:00.000Z" },
    ]);
    expect(readdirSync(bench)).toEqual([]);

    const failed = await select(true);
    expect(failed.fixtures).toEqual([]);
    expect(failed.skipped).toEqual([
      { issue: 12, pr: 20, reason: "its merged PR no longer passes: test exited 1" },
    ]);
    expect(stderr).toContain(
      "[phoebe] bench: skipped #12 (PR #20): its merged PR no longer passes: test exited 1",
    );
  });
});

describe("the container arm of run", () => {
  let root: string;
  let dataBase: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-bench-run-container-"));
    dataBase = join(root, "data");
    writeFileSync(join(root, "phoebe.config.ts"), TENANT_CONFIG);
    mkdirSync(join(root, "prompts"));
    writeFileSync(join(root, "prompts", "issues-prompt.md"), "Work #{{ISSUE_NUMBER}}.\n");
    mkdirSync(join(root, "bench"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function hubWithOneCommit(repoDir: string): string {
    const git = (...args: string[]): string =>
      execFileSync(
        "git",
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        { cwd: repoDir, encoding: "utf8", stdio: "pipe" },
      ).trim();
    mkdirSync(repoDir, { recursive: true });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "seed");
    return git("rev-parse", "HEAD");
  }

  function writeSuite(repo: string, baseSha: string): void {
    const suite: BenchSuite = {
      v: 1,
      repo,
      selectedAt: "2026-11-25T00:00:00.000Z",
      selection: { by: "issues", issues: [12] },
      fixtures: [
        {
          issue: { number: 12, title: "Fix it", body: "It is broken.", comments: [] },
          pr: { number: 20, headSha: baseSha, mergeSha: baseSha },
          baseSha,
        },
      ],
      skipped: [],
    };
    writeFileSync(join(root, "bench", "suite.json"), JSON.stringify(suite));
  }

  test("runs the suite against the tenant's hub, under the tenant's bench directory", async () => {
    const hubDir = join(dataBase, "acme", "widget", "repo");
    const baseSha = hubWithOneCommit(hubDir);
    writeSuite("acme/widget", baseSha);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const prepared: string[] = [];
    const gates: string[] = [];

    const result = await runBenchRunInContainer(parseBenchArgs(["run", "bench/suite.json"]), {
      cwd: root,
      env: { PHOEBE_DATA_DIR: dataBase, PATH: process.env["PATH"], ANTHROPIC_API_KEY: "k" },
      io: { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line) },
      prepareClone: (config) => prepared.push(config.paths.repoDir),
      signal: new AbortController().signal,
      run: {
        executionBackend: scriptedBench({ onGate: (gate) => gates.push(gate) }),
        engineCommit: null,
      },
    });

    expect(prepared).toEqual([hubDir]);
    expect(result.runDir.startsWith(join(dataBase, "acme", "widget", "bench"))).toBe(true);
    expect(result.trials).toHaveLength(1);
    expect(result.trials[0]).toMatchObject({ outcome: "completed", change: "none" });
    expect(gates).toEqual(["pnpm install", "pnpm check", "pnpm test", "pnpm install"]);
    expect(result.report.baselines["12"]).toMatchObject({ test: { exitCode: 0 } });
    expect(result.report.unstable).toEqual([]);
    expect(result.report.interrupted).toBe(false);
    const table = stdout.join("");
    expect(table).toMatch(/^contender\s+trials\s+no change\s+check\s+test/m);
    expect(table).toMatch(/^tenant\s+1\s+1\s+0%\s+0%/m);

    const again: string[] = [];
    const reprinted = await runBenchReportInContainer(
      parseBenchArgs(["report", result.runId, "--json"]),
      {
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase },
        io: { stdout: (text) => again.push(text), stderr: () => {} },
      },
    );
    expect(reprinted).toEqual(result.report);
    expect(JSON.parse(again.join("")) as BenchReport).toEqual(result.report);
    await expect(
      runBenchReportInContainer(parseBenchArgs(["report", "nope"]), {
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase },
        io: { stdout: () => {}, stderr: () => {} },
      }),
    ).rejects.toThrow(
      new RegExp(`No bench report for run \`nope\`. Saved runs, newest last: ${result.runId}`),
    );
  });

  test("exits 1 when every fixture is unstable, with the table still printed", async () => {
    const hubDir = join(dataBase, "acme", "widget", "repo");
    writeSuite("acme/widget", hubWithOneCommit(hubDir));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const spawned: string[] = [];
    const before = process.exitCode;
    try {
      await runBenchCli(["run", "bench/suite.json"], {
        inContainer: true,
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase, PATH: process.env["PATH"], ANTHROPIC_API_KEY: "k" },
        io: { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line) },
        prepareClone: () => {},
        signal: new AbortController().signal,
        run: {
          executionBackend: scriptedBench({
            onAgent: ({ cwd }) => spawned.push(cwd),
            exitCodeOf: (gate) => (gate === "pnpm test" ? 1 : 0),
          }),
          engineCommit: null,
        },
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
    expect(spawned).toEqual([]);
    expect(stdout.join("")).toContain("1 fixture(s) unstable, not scored: #12 (test exited 1)");
    expect(stderr.at(-1)).toBe("[phoebe] bench: no stable fixture: nothing to compare");
  });

  test("exits 130 when interrupted while a prompt command runs, its trial tree removed", async () => {
    const hubDir = join(dataBase, "acme", "widget", "repo");
    writeSuite("acme/widget", hubWithOneCommit(hubDir));
    const started = join(root, "prompt-command-started");
    writeFileSync(
      join(root, "prompts", "issues-prompt.md"),
      `Work #{{ISSUE_NUMBER}}.\n!\`touch ${started}; trap '' TERM; sleep 60\`\n`,
    );
    const stdout: string[] = [];
    const spawned: string[] = [];
    const controller = new AbortController();
    const watch = setInterval(() => {
      if (existsSync(started)) controller.abort();
    }, 20);
    const before = process.exitCode;
    try {
      await runBenchCli(["run", "bench/suite.json", "--json"], {
        inContainer: true,
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase, PATH: process.env["PATH"], ANTHROPIC_API_KEY: "k" },
        io: { stdout: (text) => stdout.push(text), stderr: () => {} },
        prepareClone: () => {},
        signal: controller.signal,
        run: {
          executionBackend: scriptedBench({ onAgent: ({ cwd }) => spawned.push(cwd) }),
          engineCommit: null,
        },
      });
      expect(process.exitCode).toBe(130);
    } finally {
      process.exitCode = before;
      clearInterval(watch);
    }
    expect(spawned).toEqual([]);
    const report = JSON.parse(stdout.join("")) as BenchReport;
    expect(report).toMatchObject({ interrupted: true, planned: 1, recorded: 0 });
    const benchDir = join(dataBase, "acme", "widget", "bench");
    const runs = readdirSync(benchDir);
    expect(runs).toHaveLength(1);
    expect(readdirSync(join(benchDir, runs[0]!))).not.toContain(WORK_DIR);
  }, 30_000);

  test("refuses a bench config it cannot read, and a contender with no provider key", async () => {
    const hubDir = join(dataBase, "acme", "widget", "repo");
    writeSuite("acme/widget", hubWithOneCommit(hubDir));
    const deps = {
      cwd: root,
      env: { PHOEBE_DATA_DIR: dataBase, PATH: process.env["PATH"], ANTHROPIC_API_KEY: "k" },
      io: { stdout: () => {}, stderr: () => {} },
      prepareClone: () => {},
      signal: new AbortController().signal,
      run: { engineCommit: null },
    };
    writeFileSync(
      join(root, "bench", "bench.json"),
      JSON.stringify({ contenders: [{ name: "a", modle: "x" }] }),
    );
    await expect(
      runBenchRunInContainer(
        parseBenchArgs(["run", "bench/suite.json", "--bench-config", "bench/bench.json"]),
        deps,
      ),
    ).rejects.toThrow(/contenders\[0\] has unknown field `modle`/);

    writeFileSync(
      join(root, "bench", "bench.json"),
      JSON.stringify({ contenders: [{ name: "a" }, { name: "b", provider: "codex" }] }),
    );
    await expect(
      runBenchRunInContainer(
        parseBenchArgs(["run", "bench/suite.json", "--bench-config", "bench/bench.json"]),
        deps,
      ),
    ).rejects.toThrow(/b: codex needs CODEX_API_KEY, which is unset/);
    expect(existsSync(join(dataBase, "acme", "widget", "bench"))).toBe(false);
  });

  test("refuses a suite for another repo before touching the hub", async () => {
    writeSuite("acme/gadget", "c".repeat(40));
    const prepared: string[] = [];
    await expect(
      runBenchRunInContainer(parseBenchArgs(["run", "bench/suite.json"]), {
        cwd: root,
        env: { PHOEBE_DATA_DIR: dataBase },
        io: { stdout: () => {}, stderr: () => {} },
        prepareClone: (config) => prepared.push(config.paths.repoDir),
      }),
    ).rejects.toThrow(/for acme\/gadget, not acme\/widget/);
    expect(prepared).toEqual([]);
  });
});

describe("resolveBenchTenant", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-bench-tenant-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function workspace(): void {
    writeFileSync(join(root, "phoebe.config.ts"), `export default { workspace: { depth: 1 } };\n`);
    for (const name of ["widget", "gadget"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "phoebe.config.ts"), TENANT_CONFIG.replaceAll("widget", name));
    }
    writeFileSync(join(root, "widget", ".env"), "GH_TOKEN=from-widget-env\n");
  }

  test("a workspace root takes --tenant, and the tenant's .env joins the env", async () => {
    workspace();
    const tenant = await resolveBenchTenant({
      configPath: join(root, "phoebe.config.ts"),
      dataBase: join(root, "data"),
      processEnv: { GH_TOKEN: "deployment" },
      tenant: "acme/widget",
    });
    expect(tenant.config.repoSlug).toBe("acme/widget");
    expect(tenant.env["GH_TOKEN"]).toBe("from-widget-env");
  });

  test("a workspace root with several tenants refuses to guess", async () => {
    workspace();
    await expect(
      resolveBenchTenant({
        configPath: join(root, "phoebe.config.ts"),
        dataBase: join(root, "data"),
        processEnv: {},
      }),
    ).rejects.toThrow(/Name the tenant/);
  });

  test("a solo config is the tenant, and --tenant may only agree with it", async () => {
    writeFileSync(join(root, "phoebe.config.ts"), TENANT_CONFIG);
    await expect(
      resolveBenchTenant({
        configPath: join(root, "phoebe.config.ts"),
        dataBase: join(root, "data"),
        processEnv: {},
        tenant: "acme/other",
      }),
    ).rejects.toThrow(/does not match this deployment's acme\/widget/);
  });
});

describe("a tenant with a container of its own (#1307)", () => {
  test("select and run refuse it before touching the clone", async () => {
    const root = mkdtempSync(join(tmpdir(), "phoebe-bench-own-container-"));
    writeFileSync(
      join(root, "phoebe.config.ts"),
      TENANT_CONFIG.replace("};", `  container: { dockerfile: "Dockerfile" },\n};`),
    );
    const prepared: string[] = [];
    const deps = {
      cwd: root,
      env: { GH_TOKEN: "t", PHOEBE_DATA_DIR: join(root, "data") },
      prepareClone: () => prepared.push("clone"),
    };
    await expect(runBenchSelectInContainer(parseBenchArgs(["select"]), deps)).rejects.toThrow(
      /sets `container`.*Remove `container`/,
    );
    await expect(runBenchRunInContainer(parseBenchArgs(["run", "s.json"]), deps)).rejects.toThrow(
      /sets `container`/,
    );
    expect(prepared).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("ensureGhToken", () => {
  test("keeps a token already set", async () => {
    const env: NodeJS.ProcessEnv = { GH_TOKEN: "set" };
    await ensureGhToken(env, "acme/widget", () => {
      throw new Error("must not mint");
    });
    expect(env["GH_TOKEN"]).toBe("set");
  });

  test("mints an App token when there is none", async () => {
    const env: NodeJS.ProcessEnv = { GH_APP_ID: "1", GH_APP_PRIVATE_KEY: "key" };
    await ensureGhToken(env, "acme/widget", (slug) => {
      expect(slug).toBe("acme/widget");
      return Promise.resolve({
        ok: true,
        token: "minted",
        botLogin: "app[bot]",
        botName: "app[bot]",
        botEmail: "1+app[bot]@users.noreply.github.com",
      });
    });
    expect(env["GH_TOKEN"]).toBe("minted");
  });

  test("names the missing credential", async () => {
    await expect(ensureGhToken({}, "acme/widget")).rejects.toThrow(/No GitHub credential/);
  });
});

describe("benchGitHubToken", () => {
  const mustNotMint = (): never => {
    throw new Error("must not mint");
  };

  test("hands the hub clone a token already set", async () => {
    const token = await benchGitHubToken({ GH_TOKEN: "set" }, "acme/widget", mustNotMint);
    expect(token()).toBe("set");
  });

  test("mints an App token for an App deployment", async () => {
    const env: NodeJS.ProcessEnv = { GH_APP_ID: "1", GH_APP_PRIVATE_KEY: "key" };
    const token = await benchGitHubToken(env, "acme/widget", () =>
      Promise.resolve({
        ok: true,
        token: "minted",
        botLogin: "app[bot]",
        botName: "app[bot]",
        botEmail: "1+app[bot]@users.noreply.github.com",
      }),
    );
    expect(token()).toBe("minted");
  });

  test("reads a public repo anonymously when the tenant has no credential", async () => {
    const token = await benchGitHubToken({ GH_TOKEN: "" }, "acme/widget", mustNotMint);
    expect(token()).toBeUndefined();
  });
});
