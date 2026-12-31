import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { buildAgentEnv } from "../../src/agent-env.ts";
import { asBranchRef, asPrNumber, asSha } from "../../src/branded.ts";
import { resolveConfig } from "../../src/config-schema.ts";
import type {
  MentioningIssue,
  NamingIssue,
  ObservedPr,
  WorkflowJob,
  WorkflowRun,
} from "../../src/github-client.ts";
import { localExecution } from "../../src/local-backend.ts";
import { stubKindGitHub, type GitHubStubOverrides } from "../../src/github-stub.ts";
import { selectPipeline } from "../../src/pipeline.ts";
import { FREE_TITLES } from "../../src/pr-title.ts";
import { buildDefaultPromptArgs, renderPrompt } from "../../src/prompt.ts";
import type { WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { kindExecution } from "../../src/work-kinds/kind-execution.ts";
import { createWorkKindRegistry } from "../../src/work-kinds/load-custom.ts";
import { validateWorkKindDefinition } from "../../src/work-kinds/validate.ts";
import { FIX_RULE } from "./body.ts";
import flakyTestsKind, {
  FLAKY_TESTS_LOGS_PROMPT_FILE,
  FLAKY_TESTS_PROMPT_FILE,
  type FlakyTestsUnit,
} from "./index.ts";
import { renderMarker } from "./suspects.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-20T12:00:00Z");
const FILES = Array.from({ length: 10 }, (_, i) => `src/t${i}.test.ts`);
const A = FILES[0]!;

const UNIT_CLONE = "/only-in-the-tenant-container/clone";
const UNIT_SCRATCH = "/only-in-the-tenant-container/scratch";

let checkout: string;

beforeAll(() => {
  checkout = mkdtempSync(join(tmpdir(), "flaky-checkout-"));
  for (const file of [...FILES, "x/dup.test.ts", "y/dup.test.ts"]) {
    mkdirSync(join(checkout, dirname(file)), { recursive: true });
    writeFileSync(join(checkout, file), "");
  }
  execFileSync("git", ["init", "--quiet"], { cwd: checkout });
  execFileSync("git", ["add", "."], { cwd: checkout });
});

type FakeJob = Partial<WorkflowJob> & { log?: string | Error };
type Issue = MentioningIssue & { author: string | null; searchable: boolean };
type Result = Record<string, unknown> | null;

const CAUSE = {
  verdict: "cause-found",
  cause: "THE CAUSE",
  change: "THE CHANGE",
  check: "THE CHECK",
};
const NOT_FOUND = { verdict: "cause-not-found", learned: "LEARNED", open: "STILL OPEN" };
const failing = (...tests: string[]) => tests.map((test) => `FAIL ${test}`).join("\n");

function world(options: Record<string, unknown> = {}) {
  const config = selectPipeline(
    resolveConfig({
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      defaultProvider: "claude",
      pipelines: { ci: { kinds: { "flaky-tests": { path: "phoebe-agent/kinds/flaky-tests" } } } },
    }),
    "ci",
  );
  const root = mkdtempSync(join(tmpdir(), "flaky-world-"));
  const configured = { ...config, paths: { ...config.paths, stateDir: join(root, "state") } };

  let now = START;
  let nextId = 1;
  const runs: WorkflowRun[] = [];
  const jobs = new Map<number, WorkflowJob[]>();
  const logs = new Map<number, string | Error>();
  const issues: Issue[] = [];
  const prHeads = new Map<number, string>();
  const calls = {
    logs: [] as number[],
    jobs: [] as number[],
    logRuns: 0,
    investigated: [] as string[],
    commands: [] as string[],
  };
  const logged: string[] = [];
  const state = {
    result: (_file: string): Result => CAUSE,
    silent: false,
    names: null as null | ((log: string) => Array<{ test: string; file: string }>),
    prompts: [] as Record<string, string>[],
  };

  const addRun = (over: Partial<WorkflowRun>, runJobs: FakeJob[]): WorkflowRun => {
    const id = nextId++;
    const run: WorkflowRun = {
      id,
      name: "CI",
      headBranch: `branch-${id}`,
      headSha: asSha(String(id).padStart(40, "0")),
      fromFork: false,
      status: "completed",
      conclusion: "failure",
      attempt: Math.max(1, ...runJobs.map((job) => job.attempt ?? 1)),
      createdAt: new Date(now - HOUR).toISOString(),
      ...over,
    };
    runs.push(run);
    jobs.set(id, []);
    for (const job of runJobs) addJob(run, job);
    return run;
  };
  const addJob = (run: WorkflowRun, { log, ...over }: FakeJob): void => {
    const id = nextId++;
    jobs.get(run.id)!.push({
      id,
      name: "test",
      attempt: 1,
      conclusion: "failure",
      startedAt: new Date(Date.parse(run.createdAt) + id).toISOString(),
      completedAt: new Date(Date.parse(run.createdAt) + 60_000 + id).toISOString(),
      url: `https://github.com/acme/widget/actions/runs/${run.id}/job/${id}`,
      ...over,
    });
    if (log !== undefined) logs.set(id, log);
  };
  const failOn = (branches: string[], file: string, name = "works"): void => {
    for (const headBranch of branches) {
      addRun({ headBranch }, [{ log: failing(`${file} > ${name}`) }]);
    }
  };
  const flake = (file: string, name = "works"): WorkflowRun =>
    addRun({ conclusion: "success" }, [
      { log: failing(`${file} > ${name}`) },
      { attempt: 2, conclusion: "success" },
    ]);
  const addIssue = (over: Partial<Issue>): Issue => {
    const issue: Issue = {
      number: 100 + issues.length,
      title: "",
      body: "",
      state: "open",
      stateReason: null,
      closedAt: null,
      labels: [],
      author: "phoebe[bot]",
      searchable: true,
      ...over,
    };
    issues.push(issue);
    return issue;
  };
  const byNumber = (number: number) => issues.find((issue) => issue.number === number)!;

  const github: GitHubStubOverrides = {
    workflowRuns: ({ from, to }) =>
      runs.filter(({ createdAt }) => {
        const at = Date.parse(createdAt);
        return at >= from.getTime() && at <= to.getTime();
      }),
    workflowJobs: (runId) => {
      calls.jobs.push(runId);
      return jobs.get(runId)!;
    },
    jobLog: (jobId) => {
      calls.logs.push(jobId);
      const log = logs.get(jobId);
      if (log === undefined) throw new Error(`no log for job ${jobId}`);
      if (log instanceof Error) throw log;
      return log;
    },
    observedPrs: (numbers) =>
      numbers.flatMap((number) => {
        const head = prHeads.get(number);
        if (head === undefined) return [];
        return [{ number: asPrNumber(number), headRefName: asBranchRef(head) } as ObservedPr];
      }),
    listIssuesMentioning: (text) =>
      issues.filter((issue) => issue.searchable && issue.body.includes(text)),
    listNewestIssues: () => issues.map(({ number, body }) => ({ number, body })),
    issueState: (number) => {
      const { state: open, stateReason, closedAt } = byNumber(number);
      return { state: open, stateReason, closedAt };
    },
    openIssuesNaming: (text): NamingIssue[] =>
      issues
        .filter((issue) => issue.state === "open" && `${issue.title}${issue.body}`.includes(text))
        .map(({ number, title, body, author }) => ({ number, title, body, authorLogin: author })),
    createIssue: ({ title, body }) => addIssue({ title, body, searchable: false }).number,
    addIssueLabel: (number, label) => {
      byNumber(number).labels.push(label);
    },
  };

  const scratch = join(root, "scratch");
  const onDisk = (path: string): string =>
    path.replace(UNIT_CLONE, checkout).replace(UNIT_SCRATCH, scratch);
  const readUnitFile = (path: string): string => readFileSync(onDisk(path), "utf8");
  const unitExecution = (signal: AbortSignal) => {
    const { start, openFolder, files } = localExecution();
    return kindExecution({
      execution: {
        start: (command) => {
          calls.commands.push([command.file, ...command.args].join(" "));
          return start({ ...command, cwd: onDisk(command.cwd) });
        },
        openFolder: (folder) => openFolder("dir" in folder ? { dir: onDisk(folder.dir) } : folder),
        files: {
          read: (path) => files.read(onDisk(path)),
          write: (path, data) => files.write(onDisk(path), data),
          list: (path) => files.list(onDisk(path)),
          remove: (path) => files.remove(onDisk(path)),
        },
      },
      folders: () => [UNIT_CLONE, UNIT_SCRATCH],
      checkout: () => {
        throw new Error("unused");
      },
      workspaceDir: () => UNIT_CLONE,
      env: () => process.env,
      signal,
    });
  };
  const { signal } = new AbortController();
  const ctx = (): WorkKindRunCtx => ({
    kind: "flaky-tests",
    config: configured,
    options: undefined,
    env: {},
    github: stubKindGitHub(github),
    origin: {
      fetch: () => {},
      branchHead: () => asSha("0".repeat(40)),
      commitsBehind: () => 0,
      titleConvention: () => FREE_TITLES,
    },
    cycle: {
      issueBody: () => null,
      registerIssues: () => {},
      blockerStates: () => new Map(),
      feature: () => null,
    },
    clock: { now: () => new Date(now), sleep: async () => {} },
    inFlight: new Set(),
    quarantined: new Set(),
    log: (line) => logged.push(line),
    signal,
    execution: unitExecution(signal),
    workspace: { mode: "readonly", dir: UNIT_CLONE, scratch: UNIT_SCRATCH },
    agent: {
      run: async ({ promptFile, promptArgs = {} } = {}) => {
        const template = readFileSync(promptFile ?? FLAKY_TESTS_PROMPT_FILE, "utf8");
        const noShell = (): string => {
          throw new Error("the prompt runs no shell command");
        };
        await renderPrompt(
          template,
          { ...buildDefaultPromptArgs(configured), ...promptArgs },
          noShell,
        );
        state.prompts.push(promptArgs);
        if (promptArgs["JOBS_JSON"] !== undefined) {
          calls.logRuns += 1;
          if (state.silent) return;
          const listed = JSON.parse(readUnitFile(promptArgs["JOBS_JSON"])) as Array<{
            id: number;
            log: string;
          }>;
          const names = (log: string) =>
            state.names?.(log) ??
            [...log.matchAll(/^FAIL (\S+) > (.+)$/gm)].map((match) => ({
              file: match[1]!,
              test: match[2]!,
            }));
          const answer = listed.map(({ id, log }) => ({
            id,
            tests: names(readUnitFile(log)),
          }));
          writeFileSync(onDisk(promptArgs["NAMES_JSON"]!), JSON.stringify({ jobs: answer }));
          return;
        }
        const file = promptArgs["TEST_FILE"]!;
        calls.investigated.push(file);
        const result = state.result(file);
        if (result !== null) {
          writeFileSync(onDisk(promptArgs["RESULT_JSON"]!), JSON.stringify(result));
        }
      },
      recordRun: () => {},
      prWorkflow: async () => {},
      issueWorkflow: async () => {},
      cleanMerge: () => Promise.resolve("failed"),
      withCheckout: () => Promise.reject(new Error("unused")),
      regradePr: () => {},
    },
  });

  let kind = flakyTestsKind(configured, options);
  const next = async (over: Partial<WorkKindRunCtx> = {}): Promise<FlakyTestsUnit | null> => {
    const passCtx = { ...ctx(), ...over };
    return kind.select(await kind.fetch(passCtx), passCtx).unit;
  };
  const step = async (): Promise<string | null> => {
    const unit = await next();
    if (unit === null) return null;
    mkdirSync(scratch, { recursive: true });
    try {
      await kind.run(unit, ctx());
    } catch (error) {
      logged.push(`failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    rmSync(scratch, { recursive: true, force: true });
    return unit.ref;
  };
  const drain = async (): Promise<string[]> => {
    const refs: string[] = [];
    for (let ref = await step(); ref !== null; ref = await step()) refs.push(ref);
    return refs;
  };

  return {
    config: configured,
    runs,
    issues,
    prHeads,
    calls,
    logged,
    state,
    github,
    readUnitFile,
    addRun,
    addJob,
    failOn,
    flake,
    addIssue,
    next,
    step,
    drain,
    pass: (ms: number) => {
      now += ms;
    },
    restart: () => {
      kind = flakyTestsKind(configured, options);
    },
    tickets: () => issues.filter((issue) => issue.title.startsWith("Flaky test: ")),
  };
}

describe("registration", () => {
  const { config } = world();

  test("registers as a readonly kind that asks for no key and hands its agents none", () => {
    const definition = validateWorkKindDefinition(
      flakyTestsKind(config, undefined),
      "kinds.flaky-tests",
    );
    expect(definition.workspace).toBe("readonly");
    expect(definition.requiredEnv).toBeUndefined();
    expect(definition.agentEnv).toBeUndefined();
    expect(definition.promptFile).toBe(FLAKY_TESTS_PROMPT_FILE);
    expect(existsSync(FLAKY_TESTS_LOGS_PROMPT_FILE)).toBe(true);

    const env = buildAgentEnv({
      parentEnv: { PATH: "/bin", GH_TOKEN: "held by the engine" },
      provider: "claude",
      providerEnv: config.providerEnv,
      agentEnv: definition.agentEnv,
      gitHubToken: definition.legacyAgentGitHubToken,
    });
    expect(env).not.toHaveProperty("GH_TOKEN");
  });

  test("only a tenant that declares it has it", async () => {
    expect((await createWorkKindRegistry(config, checkout)).has("flaky-tests")).toBe(true);
    const without = { ...config, workKinds: {} };
    expect((await createWorkKindRegistry(without, checkout)).has("flaky-tests")).toBe(false);
  });

  test("an unknown option and a label equal to the ready label fail it", () => {
    expect(() => flakyTestsKind(config, { lookbak: "7d" })).toThrow("unknown option `lookbak`");
    expect(() => flakyTestsKind(config, { label: config.readyLabel })).toThrow("`label` may not");
    expect(() => flakyTestsKind(config, { triagedLabel: config.readyLabel })).toThrow(
      "`triagedLabel` may not",
    );
  });
});

describe("the schedule", () => {
  test("scans once a day by default, across a restart", async () => {
    const w = world();
    expect(await w.drain()).toEqual(["flaky-tests:scan"]);
    w.pass(DAY - 1);
    w.restart();
    expect(await w.drain()).toEqual([]);
    w.pass(1);
    expect(await w.drain()).toEqual(["flaky-tests:scan"]);
  });

  test("a scan that fails is tried again after an hour, and keeps the logs it read", async () => {
    const w = world();
    w.flake(A);
    const mentioning = w.github.listIssuesMentioning!;
    w.github.listIssuesMentioning = () => {
      throw new Error("GitHub is down");
    };
    expect(await w.drain()).toEqual(["flaky-tests:scan"]);
    w.github.listIssuesMentioning = mentioning;
    w.pass(HOUR - 1);
    expect(await w.drain()).toEqual([]);
    w.pass(1);
    expect(await w.drain()).toEqual(["flaky-tests:scan", `flaky-tests:${A}`]);
    expect(w.calls.logRuns).toBe(1);
  });

  test("offers no unit in flight, and a quarantined one only when nothing else is left", async () => {
    const w = world();
    w.flake(FILES[0]!);
    w.flake(FILES[1]!);
    const first = `flaky-tests:${FILES[1]}`;
    const second = `flaky-tests:${FILES[0]}`;
    expect(await w.next({ inFlight: new Set(["flaky-tests:scan"]) })).toBeNull();
    await w.step();
    expect((await w.next())!.ref).toBe(first);
    expect((await w.next({ inFlight: new Set([first]) }))!.ref).toBe(second);
    expect((await w.next({ quarantined: new Set([first]) }))!.ref).toBe(second);
    expect((await w.next({ quarantined: new Set([first, second]) }))!.ref).toBe(first);
    expect(await w.next({ inFlight: new Set([first, second]) })).toBeNull();
  });
});

describe("what makes a suspect", () => {
  test("a job that failed and then passed on a re-run of the same run, once", async () => {
    const w = world();
    w.flake(A);
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
  });

  test("three branches with no re-run, but not two, and three runs of one branch are one", async () => {
    const three = world();
    three.failOn(["one", "two", "three"], A);
    three.failOn(["one", "two"], FILES[1]!);
    three.failOn(["one", "one", "one"], FILES[2]!);
    await three.drain();
    expect(three.calls.investigated).toEqual([A]);
  });

  test("a pull request and its merge queue run are one branch", async () => {
    const w = world();
    w.prHeads.set(41, "one");
    w.failOn(["one", "two", `gh-readonly-queue/main/pr-41-${"a".repeat(40)}`], A);
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
  });

  test("a fork's run contributes nothing and its log is never fetched", async () => {
    const w = world();
    w.addRun({ fromFork: true, conclusion: "success" }, [
      { log: failing(`${A} > works`) },
      { attempt: 2, conclusion: "success" },
    ]);
    await w.drain();
    expect(w.calls).toMatchObject({ jobs: [], logs: [], investigated: [] });
  });

  test("a name must be in the log, and its file must be one file of the checkout", async () => {
    const w = world();
    const lines = failing(`${A} > real`, "src/gone.test.ts > gone", "dup.test.ts > twice");
    w.addRun({}, [{ log: lines }, { attempt: 2, conclusion: "success" }]);
    w.state.names = () => [
      { test: "invented", file: A },
      { test: "gone", file: "src/gone.test.ts" },
      { test: "twice", file: "dup.test.ts" },
    ];
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
    expect(w.logged.join("\n")).toContain("dropped 1 name(s)");
  });

  test("a job that failed in checkout makes none", async () => {
    const w = world();
    w.addRun({}, [
      { log: "fatal: unable to access the repository" },
      { attempt: 2, conclusion: "success" },
    ]);
    await w.drain();
    expect(w.calls.logs).toHaveLength(1);
    expect(w.calls.investigated).toEqual([]);
  });

  test("a log that cannot be read costs a line, and an expired one is not asked for again", async () => {
    const w = world();
    const twoDaysAgo = new Date(START - 2 * DAY).toISOString();
    w.addRun({ createdAt: twoDaysAgo }, [{ log: new Error("gh: Gone (HTTP 410)") }]);
    w.addRun({}, [{ log: new Error("gh: Not Found (HTTP 404)") }]);
    w.addRun({}, [{ log: new Error("socket hang up") }]);
    w.flake(A);
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
    expect(w.logged.filter((line) => line.startsWith("could not read the log"))).toHaveLength(3);
    w.pass(DAY);
    w.calls.logs.length = 0;
    await w.drain();
    expect(w.calls.logs).toHaveLength(2);
  });

  test("a scan whose agent answers for no log is tried again in an hour, not a day", async () => {
    const w = world();
    w.flake(A);
    w.state.silent = true;
    expect(await w.drain()).toEqual(["flaky-tests:scan"]);
    expect(w.logged.join("\n")).toContain("failed: no agent run named the tests");
    w.state.silent = false;
    w.pass(HOUR);
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
  });

  test("a used-up rate limit stops the scan rather than reading as no failures", async () => {
    const w = world();
    w.addRun({}, [{ log: new Error("GitHub rate limit exhausted (core)") }]);
    await w.drain();
    expect(w.logged.join("\n")).toContain("failed: GitHub rate limit exhausted");
    w.pass(HOUR);
    expect(await w.next()).not.toBeNull();
  });
});

describe("a second scan", () => {
  test("neither fetches nor reads a log the first one read, across a restart", async () => {
    const w = world();
    w.failOn(["one", "two"], A);
    await w.drain();
    expect(w.calls.logs).toHaveLength(2);
    w.pass(DAY);
    w.restart();
    w.failOn(["three"], A);
    await w.drain();
    expect(w.calls.logs).toHaveLength(3);
    expect(w.calls.logRuns).toBe(2);
    expect(w.calls.jobs).toHaveLength(3);
    expect(w.calls.investigated).toEqual([A]);
  });

  test("sees a run that has been re-run since", async () => {
    const w = world();
    const run = w.addRun({}, [{ log: failing(`${A} > works`) }]);
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
    w.pass(DAY);
    w.addJob(run, { attempt: 2, conclusion: "success" });
    run.attempt = 2;
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
    expect(w.calls.logs).toHaveLength(1);
  });

  test("keeps a run's failures and logs when its new attempt cannot be read", async () => {
    const w = world();
    const run = w.addRun({ headBranch: "one" }, [{ log: failing(`${A} > works`) }]);
    w.failOn(["two"], A);
    await w.drain();
    w.pass(DAY);
    w.failOn(["three"], A);
    run.attempt = 2;
    const read = w.github.workflowJobs!;
    w.github.workflowJobs = (runId) => {
      if (runId === run.id) throw new Error("gh: Bad Gateway (HTTP 502)");
      return read(runId);
    };
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
    w.github.workflowJobs = read;
    w.pass(DAY);
    await w.drain();
    expect(w.calls.logs).toHaveLength(3);
  });

  test("suspects whose investigation keeps failing do not hold up the rest", async () => {
    const w = world({ maxTickets: 1 });
    w.flake(FILES[0]!);
    w.flake(FILES[0]!);
    w.flake(FILES[1]!);
    w.state.result = (file) => (file === FILES[0] ? null : CAUSE);
    await w.drain();
    w.pass(DAY);
    await w.drain();
    w.pass(DAY);
    await w.drain();
    expect(w.calls.investigated).toEqual([FILES[0], FILES[1], FILES[0]]);
  });

  test("ten suspects are investigated three a day, most failures first", async () => {
    const w = world();
    FILES.forEach((file, i) => {
      for (let n = 0; n <= i; n += 1) w.flake(file);
    });
    const mostFirst = [...FILES].reverse();
    await w.drain();
    expect(w.calls.investigated).toEqual(mostFirst.slice(0, 3));
    w.pass(DAY);
    await w.drain();
    expect(w.calls.investigated).toEqual(mostFirst.slice(0, 6));
  });
});

describe("the ticket", () => {
  test("one per file, with every failing test, the counts, the links and the fix rule", async () => {
    const w = world();
    const run = w.addRun({ headBranch: "one" }, [
      { log: failing(`${A} > adds`, `${A} > subtracts`) },
      { attempt: 2, conclusion: "success" },
    ]);
    w.failOn(["two", "three"], A, "adds");
    await w.drain();

    expect(w.tickets()).toHaveLength(1);
    const { title, body, labels } = w.tickets()[0]!;
    expect(title).toBe(`Flaky test: ${A}`);
    expect(body).toContain("they failed in 3 jobs on 3 branches");
    expect(body).toMatch(/\| `adds` \| 3 \| 3 \| 2026-12-20 11:01 UTC \| 2026-12-20 11:01 UTC \|/);
    expect(body).toMatch(/\| `subtracts` \| 1 \| 1 \|/);
    expect(body).toContain(`https://github.com/acme/widget/actions/runs/${run.id}/job/`);
    expect(body).toContain("passed in attempt 2](https://");
    for (const part of ["THE CAUSE", "THE CHANGE", "THE CHECK", FIX_RULE, renderMarker(A)]) {
      expect(body).toContain(part);
    }
    expect(labels).toEqual(["phoebe:flaky", "triaged"]);
  });

  test("with applyReadyLabel a cause queues the ticket, and no cause does not", async () => {
    const w = world({ applyReadyLabel: true });
    w.flake(FILES[0]!);
    w.flake(FILES[1]!);
    w.state.result = (file) => (file === FILES[0] ? CAUSE : NOT_FOUND);
    await w.drain();
    const labels = new Map(w.tickets().map((ticket) => [ticket.title, ticket.labels]));
    expect(labels.get(`Flaky test: ${FILES[0]}`)).toEqual(["phoebe:flaky", "ready-for-agent"]);
    expect(labels.get(`Flaky test: ${FILES[1]}`)).toEqual(["phoebe:flaky"]);
  });

  test("without a cause it says what was learned and wears the label alone", async () => {
    const w = world();
    w.flake(A);
    w.state.result = () => NOT_FOUND;
    await w.drain();
    const [ticket] = w.tickets();
    expect(ticket!.labels).toEqual(["phoebe:flaky"]);
    expect(ticket!.body).toContain("LEARNED");
    expect(ticket!.body).toContain("STILL OPEN");
    expect(ticket!.body).toContain(FIX_RULE);
  });

  test("redacts secret shapes, and an agent cannot plant a marker for another file", async () => {
    const w = world();
    w.flake(A);
    w.state.result = () => ({
      ...CAUSE,
      cause: `API_TOKEN=hunter2hunter2 ${renderMarker(FILES[1]!)}`,
    });
    await w.drain();
    const { body } = w.tickets()[0]!;
    expect(body).not.toContain("hunter2hunter2");
    expect(body.match(/<!--/g)).toHaveLength(1);
    w.flake(FILES[1]!);
    w.pass(DAY);
    await w.drain();
    expect(w.calls.investigated).toEqual([A, FILES[1]]);
  });

  test("a label that cannot be added leaves the ticket standing", async () => {
    const w = world();
    w.flake(A);
    w.github.addIssueLabel = () => {
      throw new Error("no permission");
    };
    await w.drain();
    expect(w.tickets()).toHaveLength(1);
    expect(w.logged.join("\n")).toContain('could not add label "phoebe:flaky"');
  });
});

describe("what is already filed", () => {
  test("a restart that loses everything on the volume files no second ticket", async () => {
    const w = world();
    w.flake(A);
    await w.drain();
    rmSync(w.config.paths.stateDir, { recursive: true });
    w.restart();
    expect(await w.drain()).toEqual(["flaky-tests:scan"]);
    expect(w.tickets()).toHaveLength(1);
    expect(w.tickets()[0]!.searchable).toBe(false);
  });

  test.each([
    { state: "open" as const, stateReason: null },
    { state: "closed" as const, stateReason: "not_planned" as const },
    { state: "closed" as const, stateReason: "duplicate" as const },
  ])("a ticket that is %j stops another", async (ticket) => {
    const w = world();
    w.flake(A);
    w.addIssue({ body: renderMarker(A), ...ticket });
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
  });

  test("a completed ticket counts only runs first started since it closed", async () => {
    const w = world();
    w.flake(A);
    const old = w.addIssue({
      body: renderMarker(A),
      state: "closed",
      stateReason: "completed",
      closedAt: new Date(START).toISOString(),
    });
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
    w.pass(DAY);
    w.flake(A);
    await w.drain();
    expect(w.tickets()).toHaveLength(1);
    expect(w.tickets()[0]!.body).toMatch(new RegExp(`^Regression of #${old.number}\\.`));
    expect(w.tickets()[0]!.body).toContain("they failed in 1 job on 1 branch");
  });

  test("a ticket filed after the scan stops an investigation still waiting", async () => {
    const w = world();
    w.flake(A);
    const unit = await w.next();
    expect(unit!.ref).toBe("flaky-tests:scan");
    const mentioning = w.github.listIssuesMentioning!;
    let searches = 0;
    w.github.listIssuesMentioning = (text) => {
      searches += 1;
      if (searches === 2) w.addIssue({ body: renderMarker(A) });
      return mentioning(text);
    };
    await w.drain();
    expect(w.calls.investigated).toEqual([]);
  });
});

describe("what files nothing", () => {
  test("not a flake: logged, left alone for 7 days across a restart, then looked at again", async () => {
    const w = world({ lookback: "30d" });
    w.failOn(["one", "two", "three"], A);
    w.state.result = () => ({ verdict: "not-a-flake", reason: "main was broken by 1234567" });
    await w.drain();
    expect(w.tickets()).toEqual([]);
    expect(w.logged.join("\n")).toContain("main was broken by 1234567");
    w.restart();
    for (let day = 1; day < 7; day += 1) {
      w.pass(DAY);
      await w.drain();
    }
    expect(w.calls.investigated).toEqual([A]);
    w.pass(DAY);
    await w.drain();
    expect(w.calls.investigated).toEqual([A, A]);
  });

  test("a passing re-run after not-a-flake makes it a suspect at once", async () => {
    const w = world();
    w.failOn(["one", "two", "three"], A);
    w.state.result = () => ({ verdict: "not-a-flake", reason: "broken main" });
    await w.drain();
    w.pass(DAY);
    w.flake(A);
    w.state.result = () => CAUSE;
    await w.drain();
    expect(w.tickets()).toHaveLength(1);
  });

  test("an open issue a person wrote covers it", async () => {
    const w = world();
    w.flake(A);
    const { number } = w.addIssue({ title: "t0.test.ts is flaky", author: "ada" });
    w.addIssue({ body: `${A} <!-- phoebe-sentry group=1 -->`, author: "ada" });
    w.addIssue({ body: A, author: "renovate[bot]" });
    let offered: unknown;
    w.state.result = () => {
      offered = JSON.parse(w.readUnitFile(w.state.prompts.at(-1)!["ISSUES_JSON"]!));
      return { verdict: "already-reported", issue: number, reason: "same file" };
    };
    await w.drain();
    expect(offered).toEqual([{ number, title: "t0.test.ts is flaky", body: "" }]);
    expect(w.tickets()).toEqual([]);
    expect(w.logged.join("\n")).toContain(`already reported in #${number}: same file`);
    w.pass(DAY);
    await w.drain();
    expect(w.calls.investigated).toEqual([A]);
  });

  test("an unusable result files nothing, and a later scan tries again", async () => {
    const w = world();
    w.flake(FILES[0]!);
    w.flake(FILES[1]!);
    w.state.result = (file) => (file === FILES[0] ? null : CAUSE);
    await w.drain();
    expect(w.tickets().map((ticket) => ticket.title)).toEqual([`Flaky test: ${FILES[1]}`]);
    expect(await w.next()).toBeNull();
    w.pass(DAY);
    w.state.result = () => CAUSE;
    await w.drain();
    expect(w.tickets()).toHaveLength(2);
  });
});

test("the investigation gets the failures with their excerpts and no fetched log", async () => {
  const w = world();
  w.addRun({ headBranch: "one" }, [
    { log: `${failing(`${A} > adds`, `${FILES[1]} > other`)}\nError: expected 2` },
    { attempt: 2, conclusion: "success" },
  ]);
  let rows: Array<Record<string, unknown>> = [];
  let excerpt = "";
  w.state.result = (file) => {
    if (file === A) {
      rows = JSON.parse(w.readUnitFile(w.state.prompts.at(-1)!["FAILURES_JSON"]!));
      excerpt = w.readUnitFile(rows[0]!["excerpt"] as string);
    }
    return NOT_FOUND;
  };
  await w.drain();
  expect(rows[0]).toMatchObject({ test: "adds", branch: "one", filesFailedInJob: 2 });
  expect(excerpt).toContain("Error: expected 2");
  expect(w.calls.logs).toHaveLength(1);
});

test("a scan and an investigation work in a unit whose folders the engine does not have", async () => {
  const w = world();
  w.flake(A);
  await w.drain();
  expect(w.tickets()).toHaveLength(1);
  expect(w.calls.commands).toEqual(["git ls-files -z"]);
  expect(w.state.prompts[0]!["JOBS_JSON"]).toBe(`${UNIT_SCRATCH}/logs/jobs.json`);
  expect(w.state.prompts[1]!["RESULT_JSON"]).toBe(`${UNIT_SCRATCH}/result.json`);
  expect(existsSync(UNIT_SCRATCH)).toBe(false);
});

test("a scan that cannot list the checkout's files fails with git's reason", async () => {
  const w = world();
  w.flake(A);
  const git = join(checkout, ".git");
  renameSync(git, `${git}-away`);
  try {
    await w.drain();
  } finally {
    renameSync(`${git}-away`, git);
  }
  expect(w.logged.join("\n")).toMatch(/failed: could not list the checkout's files\. .*not a git/);
  expect(w.calls.investigated).toEqual([]);
});

test("logsPromptFile re-points the prompt that reads the logs", async () => {
  const w = world({ logsPromptFile: "prompts/none.md" });
  w.flake(A);
  await w.drain();
  expect(w.logged.join("\n")).toContain("prompts/none.md");
});
