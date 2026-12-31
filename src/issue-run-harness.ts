import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, onTestFinished, vi } from "vite-plus/test";
import { createDependenciesKind } from "../kinds/dependencies-work/index.ts";
import { asBranchRef, asPrNumber } from "./branded.ts";
import {
  CONFIG_DEFAULTS,
  resolveConfig,
  type PhoebeUserConfig,
  type WorkKindOverride,
} from "./config-schema.ts";
import { AGENT_PROVIDERS } from "./contracts/agent-providers.ts";
import type { ProxyClient } from "./credential-proxy-client.ts";
import type {
  ExecutionBackend,
  UnitCommand,
  UnitExecution,
  UnitPlace,
  UnitProcess,
} from "./execution-backend.ts";
import { defaultGit } from "./git-model.ts";
import type { PrGradeFacts } from "./github-client.ts";
import { stubGitHub, type GitHubStubOverrides } from "./github-stub.ts";
import { createLocalBackend } from "./local-backend.ts";
import { createEngine } from "./main.ts";
import type { UnitToolGitHub } from "./mcp/unit-github.ts";
import type { Issue } from "./orchestrator.ts";
import { derivePaths } from "./paths.ts";
import type { AgentChild, SpawnAgent } from "./providers/types.ts";
import { buildUnitTimeoutMarker } from "./quarantine.ts";
import { openCloneStore } from "./runner/clone-store.ts";
import { connectToRunner, type CloneExecution, type RunnerConnection } from "./runner/connect.ts";
import type { ReportClient } from "./report-client.ts";
import type { SlotClient } from "./slot-client.ts";
import { startRunner, type RunnerOptions } from "./runner/serve.ts";
import type { UnitRecordInput } from "./unit-record.ts";
import type { AnyWorkKindDefinition } from "./work-kinds/definition.ts";
import { buildRegistry, type LoadedCustomKind } from "./work-kinds/registry.ts";

/** The issue every unit here works, or whose pull request it works. */
export const ISSUE = 7;
/** That issue's branch. */
export const BRANCH = `${CONFIG_DEFAULTS.branchPrefix}issue-${ISSUE}`;
const LOGIN = "phoebe-bot";
/** The marker of the dependency bundle the issue names under `dependencies`. */
export const MARKER = "<!-- phoebe-dependencies bundle=npm%3Aprod fingerprint=0123456789ab -->";

/** The provider key of an engine whose units run in a container of their own. */
export const PROVIDER_KEY = "a-real-provider-key";

type ToolReply = { isError?: boolean; content: Array<{ text: string }> };

/** One agent spawn, as a scripted {@link Turn} drives it. */
export type Run = {
  file: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  prompt: string;
  tools: string[];
  call: (name: string, args: Record<string, unknown>) => Promise<ToolReply>;
  commit: (files: Record<string, string>, message: string) => void;
  killed: Promise<void>;
  session: string | null;
};

/** What one scripted agent does with its run. A number is its exit code, and a signal is what ended it. */
export type Turn = (run: Run) => Promise<TurnEnd> | TurnEnd;

type TurnEnd = number | "SIGKILL" | void;

/** Run git in `cwd` under a test identity. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function mcpUrl(args: readonly string[], env: Record<string, string>): string {
  const codex = args.find((arg) => arg.startsWith("mcp_servers.phoebe.url="));
  if (codex !== undefined) return JSON.parse(codex.slice(codex.indexOf("=") + 1)) as string;
  const at = args.indexOf("--mcp-config");
  const file = at === -1 ? join(env["HOME"]!, ".cursor", "mcp.json") : args[at + 1]!;
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { phoebe: { url: string } };
  };
  return config.mcpServers.phoebe.url;
}

function scripted(turns: readonly Turn[], runs: Run[]): SpawnAgent {
  return (file, args, opts) => {
    const n = runs.length;
    const turn = turns[n];
    if (turn === undefined) throw new Error(`no turn ${n + 1} was scripted`);
    const events = new EventEmitter();
    const url = mcpUrl(args, opts.env);
    let id = 0;
    const rpc = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.env["PHOEBE_MCP_TOKEN"]!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      return ((await response.json()) as { result: Record<string, unknown> }).result;
    };
    let kill = (): void => {};
    const run: Run = {
      file,
      args,
      env: opts.env,
      cwd: opts.cwd,
      prompt: file === "agent" ? args.at(-1)! : "",
      tools: [],
      call: async (name, input) =>
        (await rpc("tools/call", { name, arguments: input })) as unknown as ToolReply,
      commit: (files, message) => {
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(dirname(join(opts.cwd, name)), { recursive: true });
          writeFileSync(join(opts.cwd, name), text);
        }
        git(opts.cwd, "add", "-A");
        git(opts.cwd, "commit", "--quiet", "-m", message);
      },
      killed: new Promise((done) => {
        kill = done;
      }),
      session: `sess-${n + 1}`,
    };
    runs.push(run);
    const line = (value: unknown): void => {
      events.emit("stdout", `${JSON.stringify(value)}\n`);
    };
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      run.tools = ((await rpc("tools/list"))["tools"] as Array<{ name: string }>).map(
        (t) => t.name,
      );
      const end = await turn(run);
      if (end === "SIGKILL") return void events.emit("close", null, end);
      if (run.session !== null) {
        line(
          file === "codex"
            ? { type: "thread.started", thread_id: run.session }
            : {
                type: "system",
                subtype: "init",
                session_id: run.session,
                mcp_servers: [{ name: "phoebe", status: "connected" }],
              },
        );
      }
      if (file === "claude") {
        line({
          type: "result",
          result: "done",
          total_cost_usd: 1,
          modelUsage: { m: { inputTokens: 100, outputTokens: 10 } },
        });
      }
      events.emit("close", end ?? 0);
    })();
    return {
      stdout: { on: (_event, listener) => events.on("stdout", listener) },
      stderr: { on: () => {} },
      stdin: {
        write: (data: string) => {
          run.prompt += data;
        },
        end: () => {},
      },
      on: (event: string, listener: (...a: unknown[]) => void) => events.on(event, listener),
      kill: () => {
        kill();
        return true;
      },
    } as AgentChild;
  };
}

/** One execution the engine opened, and what it started there. */
export type OpenedUnit = { place: UnitPlace; commands: UnitCommand[]; closed: boolean };

const agentFiles = new Set<string>(
  Object.values(AGENT_PROVIDERS).map((provider) => provider.command),
);

type OpenRelay = NonNullable<UnitExecution["openRelay"]>;

type Scripted = <E extends UnitExecution>(
  place: UnitPlace,
  execution: E,
  lost?: Promise<Error>,
) => E;

function failingOnceLost(child: AgentChild, lost: Promise<Error>): AgentChild {
  const on = child.on as (event: string, listener: (value: unknown) => void) => unknown;
  return {
    ...child,
    on: ((event: string, listener: (value: unknown) => void) => {
      if (event === "error") void lost.then(listener);
      return on(event, listener);
    }) as AgentChild["on"],
  };
}

type IsBroken = (command: UnitCommand) => boolean;

function scriptedAgents(
  agent: SpawnAgent | null,
  units: OpenedUnit[],
  isBroken: IsBroken,
): Scripted {
  return (place, execution, lost) => {
    const unit: OpenedUnit = { place, commands: [], closed: false };
    units.push(unit);
    return {
      ...execution,
      start: (command: UnitCommand) => {
        if (isBroken(command)) throw new Error(`${command.file} is broken`);
        if (agent === null || unit.closed || !agentFiles.has(command.file)) {
          const child = execution.start(command);
          unit.commands.push(command);
          return child;
        }
        unit.commands.push(command);
        const env = command.env as Record<string, string>;
        const child = agent(command.file, command.args, { cwd: command.cwd, env });
        return (lost === undefined ? child : failingOnceLost(child, lost)) as UnitProcess;
      },
      close: () => {
        unit.closed = true;
        return execution.close();
      },
    };
  };
}

function localWith(script: Scripted, openRelay: OpenRelay | undefined): ExecutionBackend {
  const local = createLocalBackend();
  return {
    openUnit: async (place) => ({
      ...script(place, await local.openUnit(place)),
      ...(openRelay !== undefined ? { openRelay } : {}),
    }),
  };
}

const RUNNER_DIR = "runner";

/** Everything the runner of `w` keeps between runs, as a container's volume does. */
export const runnerVolume = (w: World): string => join(w.root, RUNNER_DIR);

function giveUnitsAHome(w: World): void {
  const home = join(w.root, "home");
  mkdirSync(home, { recursive: true });
  vi.stubEnv("HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());
}

/** A runner that {@link startRunnerOf} started. */
export type StartedRunner = {
  connect(): Promise<RunnerConnection>;
  /** Let the engine finish its units first, as a container that is replaced does. */
  finish(): Promise<void>;
  stop(): Promise<void>;
};

/**
 * Start a runner with no users of its own, which keeps its clones in `w`
 * between runs. Its units have a home in `w` too.
 */
export async function startRunnerOf(
  w: World,
  told: Pick<RunnerOptions, "madeFrom" | "memoryKills"> = {},
): Promise<StartedRunner> {
  giveUnitsAHome(w);
  const key = randomBytes(32);
  const runner = await startRunner({
    key,
    port: 0,
    log: () => {},
    clones: openCloneStore(runnerVolume(w)),
    ...told,
  });
  return {
    connect: () => connectToRunner({ host: "127.0.0.1", port: runner.port, key }),
    finish: () => runner.finish(),
    stop: () => runner.close(),
  };
}

/** Connect to a runner of `w` that lasts as long as the connection. */
export async function connectRunnerOf(w: World): Promise<RunnerConnection> {
  const runner = await startRunnerOf(w);
  const connection = await runner.connect();
  return {
    ...connection,
    close: async () => {
      await connection.close();
      await runner.stop();
    },
  };
}

function runnerWith(script: Scripted, connection: RunnerConnection): RunnerConnection {
  const inClone = (place: UnitPlace, clone: CloneExecution): CloneExecution => ({
    ...clone,
    execution: script(place, clone.execution, connection.lost),
  });
  return {
    ...connection,
    openUnit: async (place) => script(place, await connection.openUnit(place), connection.lost),
    openNewClone: async (place, id) => inClone(place, await connection.openNewClone(place, id)),
    openKeptClone: async (place, id) => inClone(place, await connection.openKeptClone(place, id)),
  };
}

const grantingProxy: ProxyClient = {
  mint: () => Promise.resolve({ token: "run-token", baseUrl: "http://127.0.0.1:4100" }),
  revoke: () => {},
};

/** Where the units of a run can work: the engine's own container, or a runner in one of their own. */
export type HarnessBackend = "local" | "runner";

/** The backends this machine can run. A runner needs Linux. */
export const HARNESS_BACKENDS: readonly HarnessBackend[] =
  process.platform === "linux" ? ["local", "runner"] : ["local"];

let template = "";

beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "phoebe-issue-run-template-"));
  const origin = join(template, "origin.git");
  const repo = join(template, "repo");
  git(template, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(template, "clone", "--quiet", origin, repo);
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@e");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  git(repo, "push", "--quiet", "origin", "HEAD:main");
});

afterAll(() => rmSync(template, { recursive: true, force: true }));

/** One tenant's disk, with its origin and the one pull request GitHub holds for it. */
export function world() {
  const root = mkdtempSync(join(tmpdir(), "phoebe-issue-run-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const { repoDir } = derivePaths("acme/widget", root);
  cpSync(join(template, "origin.git"), origin, { recursive: true });
  cpSync(join(template, "repo"), repoDir, { recursive: true });
  const gitConfig = join(repoDir, ".git", "config");
  writeFileSync(gitConfig, readFileSync(gitConfig, "utf8").replaceAll(template, root));
  writeFileSync(join(root, "issue.md"), "IMPLEMENT #{{ISSUE_NUMBER}}");
  const pr = { body: null as string | null, base: "main", head: BRANCH, labels: [] as string[] };
  return { root, origin, pr };
}

/** What {@link world} makes. */
export type World = ReturnType<typeof world>;

const unused = (): never => {
  throw new Error("not in this test");
};

const unitToolGitHubWith = (stubbed: Partial<UnitToolGitHub>): UnitToolGitHub =>
  new Proxy(stubbed as UnitToolGitHub, {
    get: (target, name) => target[name as keyof UnitToolGitHub] ?? unused,
  });

/**
 * What the checkouts that a kind asked for should not have been given on a
 * runner: a GitHub token, or a path in the unit's own scratch, which belongs to
 * another user when each unit has one.
 */
export function leakedIntoClones({ units, runs }: { units: OpenedUnit[]; runs: Run[] }): string[] {
  const commands = units.flatMap((unit) => unit.commands);
  const tokens = [...commands, ...runs].flatMap(({ env }) =>
    Object.keys(env).filter((name) => ["GH_TOKEN", "GITHUB_TOKEN"].includes(name)),
  );
  const [own, ...checkouts] = units;
  const ownDirs = new Set(own?.commands.map(({ cwd }) => cwd));
  const given = [
    ...checkouts.flatMap((unit) => unit.commands.map(({ args, env }) => [args, env])),
    ...runs.filter(({ cwd }) => !ownDirs.has(cwd)).map(({ prompt }) => prompt),
  ];
  const paths = given.flatMap(
    (entry) => JSON.stringify(entry).match(/[^" ]*phoebe-scratch-\w+/g) ?? [],
  );
  return [...tokens, ...paths];
}

/**
 * Run the engine over `w` until one unit settles, or `until` says so, with
 * `turns` as its agents, in order.
 */
export async function work(
  w: World,
  turns: readonly Turn[],
  opts: {
    kind?: WorkKindOverride;
    config?: Partial<PhoebeUserConfig>;
    dependencies?: boolean;
    custom?: AnyWorkKindDefinition;
    builtIn?: "checks" | "conflicts" | "reviews";
    backend?: HarnessBackend;
    runner?: RunnerConnection;
    issueBody?: string;
    github?: GitHubStubOverrides;
    unitToolGitHub?: Partial<UnitToolGitHub>;
    badRuns?: number;
    isBroken?: IsBroken;
    connect?: () => Promise<RunnerConnection>;
    until?: (records: readonly UnitRecordInput[]) => boolean;
    slotClient?: SlotClient;
    reportClient?: ReportClient;
    onTimer?: (fire: () => void, ms: number) => void;
    sleep?: (ms: number) => Promise<void>;
    noteContainer?: (outOfDate: string | null) => void;
    concurrency?: number;
    env?: NodeJS.ProcessEnv;
    openRelay?: OpenRelay;
    proxyClient?: ProxyClient;
  } = {},
) {
  if (opts.builtIn !== undefined) writeFileSync(join(w.root, "pr.md"), "FIX PR #{{PR_NUMBER}}");
  const runs: Run[] = [];
  const units: OpenedUnit[] = [];
  const engineGit: { args: readonly string[]; cwd: string | undefined }[] = [];
  const records: UnitRecordInput[] = [];
  const writes: string[] = [];
  const lines: string[] = [];
  const hasRunner = opts.backend === "runner" || opts.runner !== undefined;
  const name =
    opts.custom?.name ?? opts.builtIn ?? (opts.dependencies === true ? "dependencies" : "issues");
  const config = resolveConfig(
    {
      repoSlug: "acme/widget",
      repoUrl: w.origin,
      installCommand: "true",
      checkCommand: "npm run check",
      testCommand: "npm test",
      readyCommand: "npm run ready",
      creditIssueAuthor: false,
      workOrder: [name],
      workKinds: {
        [name]: {
          promptFile: join(w.root, opts.builtIn === undefined ? "issue.md" : "pr.md"),
          ...(opts.dependencies === true ? { path: "phoebe-agent/kinds/dependencies-work" } : {}),
          ...(opts.custom !== undefined ? { path: "./custom.ts" } : {}),
          ...opts.kind,
        },
      },
      ...(hasRunner ? { container: { dockerfile: "Dockerfile" } } : {}),
      ...opts.config,
    },
    { dataBase: w.root },
  );
  const customs: LoadedCustomKind[] =
    opts.dependencies === true
      ? [
          {
            name,
            options: undefined,
            definition: createDependenciesKind({ label: "phoebe:dependencies" }),
          },
        ]
      : opts.custom !== undefined
        ? [{ name, options: undefined, definition: opts.custom }]
        : [];
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));
  const giveUpAt = Date.now() + (opts.runner === undefined ? 10_000 : 60_000);
  let offered = true;
  let claimed = false;
  const issue: Issue = {
    number: ISSUE,
    title: "Export b",
    body: opts.issueBody ?? (opts.dependencies === true ? `Bumps.\n\n${MARKER}` : ""),
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
  };
  const requeues = opts.until !== undefined;
  const claimedLabels = [...(requeues ? [CONFIG_DEFAULTS.readyLabel] : []), "processing"];
  const list = (): Issue[] => (offered ? [issue] : []);
  const open = (pr: { head: string; base: string; body: string }) => {
    writes.push("open");
    Object.assign(w.pr, { head: pr.head, base: pr.base, body: pr.body });
    return asPrNumber(70);
  };
  const gradeFacts = (): PrGradeFacts => ({
    number: asPrNumber(70),
    headRefName: asBranchRef(w.pr.head),
    baseRefName: asBranchRef(w.pr.base),
    body: w.pr.body ?? "",
    labels: [...w.pr.labels],
  });
  const github: GitHubStubOverrides = {
    listReadyIssues: list,
    listLabeledIssues: (label) => (label === "phoebe:dependencies" ? list() : []),
    listQuarantinedIssues: () => [],
    listNativelyStackedPrs: () => [],
    listFeatureIntegrationPrs: () => [],
    issueLabels: () => (claimed ? claimedLabels : []),
    issueState: () => ({ state: "open", stateReason: null, closedAt: null }),
    blockerPrState: () => ({ hasOpenPr: w.pr.body !== null, hasMergedPr: false }),
    issueTimeoutInputs: () => ({
      comments:
        opts.badRuns === undefined
          ? []
          : [
              {
                body: buildUnitTimeoutMarker(opts.badRuns),
                createdAt: "2026-01-01T00:00:00Z",
                authorLogin: LOGIN,
              },
            ],
      extraActivityAt: null,
      baseline: "b",
    }),
    addIssueLabel: () => {
      claimed = true;
      offered = false;
    },
    removeIssueLabel: (_issue, label) => {
      writes.push(`unlabel ${label}`);
      claimed = false;
      offered = requeues;
    },
    createLabel: () => {},
    resolveLogin: () => LOGIN,
    newestUnitMarkerAuthor: () => LOGIN,
    recentMergedPrTitles: () => [],
    findIssuePr: () => (w.pr.body === null ? null : asPrNumber(70)),
    createPr: (pr) => void open(pr),
    createPullRequest: open,
    prBody: () => w.pr.body ?? "",
    updatePrBody: (_pr, body) => {
      writes.push("edit");
      w.pr.body = body;
    },
    prTitle: () => "Phoebe: Export b",
    retitlePr: () => {},
    postPrComment: () => {},
    postUnitComment: (_target, body) => void writes.push(`comment ${body}`),
    addUnitLabel: (_target, label) => {
      writes.push(`label ${label}`);
      w.pr.labels.push(label);
    },
    removeUnitLabel: (_target, label) => {
      writes.push(`unlabel ${label}`);
      w.pr.labels = w.pr.labels.filter((name) => name !== label);
    },
    issueBody: () => issue.body,
    issueText: () => ({
      number: ISSUE,
      title: issue.title,
      body: "ISSUE TEXT: export b as well",
      labels: issue.labels,
      comments: [],
    }),
    prGradeFacts: gradeFacts,
    branchGradeFacts: (branch) =>
      branch === w.pr.head && w.pr.body !== null ? [gradeFacts()] : [],
    ...opts.github,
  };
  const { runner } = opts;
  const agent = runner === undefined ? scripted(turns, runs) : null;
  const script = scriptedAgents(agent, units, opts.isBroken ?? (() => false));
  const connectOnce =
    runner === undefined
      ? (opts.connect ?? (() => connectRunnerOf(w)))
      : () => Promise.resolve({ ...runner, close: () => Promise.resolve() });
  const connections: RunnerConnection[] = [];
  const connect = async (): Promise<RunnerConnection> => {
    const connection = await connectOnce();
    connections.push(connection);
    return runnerWith(script, connection);
  };
  const until = opts.until ?? ((settled: readonly UnitRecordInput[]) => settled.length > 0);
  const engine = createEngine({
    config,
    registry: buildRegistry(config, customs),
    env: {
      GH_TOKEN: "t",
      PATH: process.env["PATH"],
      ...(hasRunner ? { ANTHROPIC_API_KEY: PROVIDER_KEY } : {}),
      ...opts.env,
    },
    inContainer: true,
    github: stubGitHub(github),
    unitToolGitHub: unitToolGitHubWith(opts.unitToolGitHub ?? {}),
    clock: { sleep: opts.sleep ?? tick, now: () => new Date("2026-08-19T00:00:00Z") },
    drain: {
      get requested() {
        return until(records) || Date.now() > giveUpAt;
      },
      wait: tick,
      dispose: () => {},
    },
    slotClient: opts.slotClient ?? null,
    reportClient: opts.reportClient ?? null,
    credentialClient: null,
    ...(opts.onTimer !== undefined
      ? {
          deadlineTimers: {
            setTimer: (fire: () => void, ms: number) => opts.onTimer!(fire, ms),
            clearTimer: () => {},
          },
        }
      : {}),
    git: (args, gitOpts) => {
      engineGit.push({ args, cwd: gitOpts?.cwd });
      return defaultGit(args, gitOpts);
    },
    executionBackend: localWith(script, opts.openRelay),
    runner: hasRunner ? { connect, reconnectMs: 5 } : null,
    proxyClient: opts.proxyClient ?? (hasRunner ? grantingProxy : null),
    emitUnitEvent: () => {},
    ...(opts.noteContainer !== undefined ? { noteContainer: opts.noteContainer } : {}),
    recordUnit: (record) => void records.push(record),
    run: {
      runOnce: false,
      dryRun: false,
      pollIntervalMs: 1,
      concurrency: opts.concurrency ?? 1,
    },
  });
  const original = { log: console.log, warn: console.warn, error: console.error };
  const say = (...args: unknown[]): void => void lines.push(args.map(String).join(" "));
  Object.assign(console, { log: say, warn: say, error: say });
  try {
    await engine.runLoop();
  } finally {
    Object.assign(console, original);
    if (hasRunner) {
      while (units.some(({ closed }) => !closed) && Date.now() < giveUpAt) await tick();
      for (const connection of connections) await connection.close();
    }
  }
  if (records[0] === undefined) throw new Error(`no unit was recorded:\n${lines.join("\n")}`);
  return { runs, units, engineGit, records, record: records[0], writes, log: lines.join("\n") };
}

/** The clones that are left on the runner of `w`. */
export async function clonesLeftIn(w: World): Promise<string[]> {
  const connection = await connectRunnerOf(w);
  try {
    return (await connection.listClones()).map(({ id }) => id);
  } finally {
    await connection.close();
  }
}

/** `name` as origin's issue branch has it, or `null`. */
export function pushedFile(w: World, name: string): string | null {
  try {
    return git(w.origin, "show", `${BRANCH}:${name}`);
  } catch {
    return null;
  }
}

/** The subjects origin's issue branch adds to main, newest first. */
export function pushedLog(w: World): string[] {
  return git(w.origin, "log", "--format=%s", `main..${BRANCH}`).split("\n");
}
