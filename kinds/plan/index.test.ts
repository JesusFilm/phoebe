import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { SpawnAgent } from "../../src/providers/types.ts";
import { resolveConfig, type PhoebeUserConfig } from "../../src/config-schema.ts";
import type { UnitRecordInput } from "../../src/unit-record.ts";
import type { MentioningIssue, PauseThread, SubIssue } from "../../src/github-client.ts";
import { stubGitHub, type GitHubStubOverrides } from "../../src/github-stub.ts";
import { createEngine } from "../../src/main.ts";
import type { OriginHub } from "../../src/origin-hub.ts";
import { enumeratePipelines } from "../../src/pipeline-enumerate.ts";
import { selectPipeline } from "../../src/pipeline.ts";
import { createWorkKindRegistry } from "../../src/work-kinds/load-custom.ts";
import { PLAN_PROMPT_FILE } from "./index.ts";

const SPEC = 88;
const BOT = "phoebe-bot";
const NOW = "2026-12-24T00:00:00.000Z";
const LATER = "2026-12-24T01:00:00.000Z";

type FakeIssue = {
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  parent: number | null;
  blockedBy: number[];
  isPullRequest?: true;
};

type Failure = { on: string; times: number; then?: () => void };

function issue(overrides: Partial<FakeIssue> = {}): FakeIssue {
  return {
    title: "Widgets",
    body: "The spec.",
    state: "open",
    labels: [],
    parent: null,
    blockedBy: [],
    ...overrides,
  };
}

function fakeTracker(issues: Record<number, FakeIssue>) {
  const all = new Map(Object.entries(issues).map(([number, value]) => [Number(number), value]));
  const comments: string[] = [];
  const createdLabels: string[] = [];
  const failures: Failure[] = [];
  const thread: PauseThread = { state: "open", labels: [], comments: [] };
  let next = 101;

  const get = (number: number): FakeIssue => {
    const found = all.get(number);
    if (found === undefined) throw new Error("gh: Not Found (HTTP 404)");
    return found;
  };
  const failIfAsked = (call: string): void => {
    const failure = failures.find((candidate) => candidate.on === call && candidate.times > 0);
    if (failure === undefined) return;
    failure.times -= 1;
    failure.then?.();
    throw new Error(`GitHub said no to ${call}`);
  };
  const addLabel = (number: number, label: string): void => {
    if (!get(number).labels.includes(label)) get(number).labels.push(label);
  };
  const removeLabel = (number: number, label: string): void => {
    get(number).labels = get(number).labels.filter((worn) => worn !== label);
  };

  const github: GitHubStubOverrides = {
    resolveLogin: () => BOT,
    newestUnitMarkerAuthor: () => BOT,
    listQuarantinedIssues: () => [],
    listNativelyStackedPrs: () => [],
    listFeatureIntegrationPrs: () => [],
    blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
    issueTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
    unitTitle: (target) => get(target.id).title,
    createLabel: (name) => {
      createdLabels.push(name);
    },
    listLabeledIssues: (label) =>
      [...all]
        .filter(([, value]) => value.state === "open" && value.labels.includes(label))
        .map(([number, value]) => ({
          number,
          title: value.title,
          body: value.body,
          labels: [...value.labels],
          createdAt: NOW,
        })),
    issueBody: (number) => get(number).body,
    issueLabels: (number) => [...get(number).labels],
    issueState: (number) => ({ state: get(number).state, stateReason: null, closedAt: null }),
    issueGraphNode: (number) => {
      const found = get(number);
      return {
        number,
        title: found.title,
        labels: found.labels,
        body: found.body,
        closed: found.state === "closed",
        parentNumber: found.parent,
        ...(found.isPullRequest === true ? { isPullRequest: true } : {}),
      };
    },
    addIssueLabel: addLabel,
    addUnitLabel: (target, label) => addLabel(target.id, label),
    removeIssueLabel: (number, label) => {
      failIfAsked(`removeIssueLabel ${label}`);
      removeLabel(number, label);
    },
    removeUnitLabel: (target, label) => removeLabel(target.id, label),
    postUnitComment: (target, body) => {
      failIfAsked("postUnitComment");
      comments.push(`#${target.id} ${body}`);
      if (body.includes("<!-- phoebe-paused id=")) thread.comments.length = 0;
    },
    createIssue: ({ title, body }) => {
      failIfAsked("createIssue");
      const number = next++;
      all.set(number, issue({ title, body }));
      failIfAsked("createIssue answered");
      return number;
    },
    addSubIssue: (parent, child) => {
      failIfAsked("addSubIssue");
      get(child).parent = parent;
    },
    listSubIssues: (parent) =>
      [...all]
        .filter(([, value]) => value.parent === parent)
        .map(([number, value]): SubIssue => ({ number, title: value.title, state: value.state })),
    addBlockedBy: (number, blocker) => {
      if (!get(number).blockedBy.includes(blocker)) get(number).blockedBy.push(blocker);
    },
    listNewestIssues: () => [...all].map(([number, value]) => ({ number, body: value.body })),
    listIssuesMentioning: (text) =>
      [...all]
        .filter(([, value]) => value.body.includes(text))
        .map(([number, value]): MentioningIssue => ({
          number,
          title: value.title,
          body: value.body,
          state: value.state,
          stateReason: null,
          closedAt: null,
          labels: value.labels,
        })),
    pauseThread: () => ({ ...thread, labels: [...get(SPEC).labels] }),
  };

  return {
    github,
    comments,
    createdLabels,
    get,
    created: () => [...all].filter(([number]) => number > 100).map(([, value]) => value),
    fail: (on: string, times: number, then?: () => void) =>
      failures.push({ on, times, ...(then !== undefined ? { then } : {}) }),
    reply: (body: string) =>
      thread.comments.push({
        id: thread.comments.length + 1,
        body,
        createdAt: LATER,
        authorLogin: "octo",
        authorAssociation: "MEMBER",
        authorIsBot: false,
      }),
  };
}

type Tracker = ReturnType<typeof fakeTracker>;

function userConfig(
  block: Record<string, unknown> = {},
  extra: Partial<PhoebeUserConfig> = {},
): PhoebeUserConfig {
  return {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    defaultProvider: "claude",
    pipelines: {
      planning: { kinds: { plan: { path: "phoebe-agent/kinds/plan", ...block } } },
    },
    ...extra,
  } as PhoebeUserConfig;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-plan-kind-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type ToolCall = { name: string; arguments: Record<string, unknown> };
type ToolReply = { content: Array<{ text: string }>; isError?: boolean };
type AgentRun = { prompt: string; args: readonly string[]; replies: ToolReply[]; tools: string[] };

async function rpc(url: string, token: string, method: string, params: unknown = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await response.json()) as { result: unknown }).result;
}

function mcpUrlOf(args: readonly string[]): string {
  const file = args[args.indexOf("--mcp-config") + 1]!;
  const config = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { phoebe: { url: string } };
  };
  return config.mcpServers.phoebe.url;
}

function scriptedAgent(turns: ToolCall[][], runs: AgentRun[]): SpawnAgent {
  return (_file, args, { env }) => {
    const calls = turns[runs.length] ?? [];
    const run: AgentRun = { prompt: "", args, replies: [], tools: [] };
    runs.push(run);
    const events = new EventEmitter();
    const say = (value: unknown): boolean =>
      events.emit("stdout", Buffer.from(`${JSON.stringify(value)}\n`));
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      say({
        type: "system",
        subtype: "init",
        session_id: "sess-1",
        mcp_servers: [{ name: "phoebe", status: "connected" }],
      });
      const url = mcpUrlOf(args);
      const token = env["PHOEBE_MCP_TOKEN"]!;
      const listed = (await rpc(url, token, "tools/list")) as { tools: Array<{ name: string }> };
      run.tools = listed.tools.map((tool) => tool.name);
      for (const call of calls) {
        run.replies.push((await rpc(url, token, "tools/call", call)) as ToolReply);
      }
      say({ type: "result", result: "done", total_cost_usd: 0.1, modelUsage: {} });
      events.emit("close", 0);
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
      kill: () => true,
    } as ReturnType<SpawnAgent>;
  };
}

function stubHub(worktrees: string): OriginHub {
  const hub: Partial<OriginHub> = {
    fetch: () => {},
    branchHead: () => "a".repeat(40) as ReturnType<OriginHub["branchHead"]>,
    worktreeLease: () => ({ locked: false }) as ReturnType<OriginHub["worktreeLease"]>,
    addWorktreeDetached: ({ worktreeDir }) => {
      mkdirSync(worktreeDir, { recursive: true });
    },
    removeWorktree: (dir) => {
      expect(dir.startsWith(worktrees)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
    },
    lockWorktree: () => {},
    unlockWorktree: () => {},
    dirtyFileCount: () => 0,
    commitCount: () => 0,
    listWorktrees: () => [],
    withOutput: () => stubbed,
  };
  const stubbed: OriginHub = new Proxy(hub as OriginHub, {
    get: (target, key) =>
      Reflect.get(target, key) ??
      (() => {
        throw new Error(`the plan kind reached for originHub.${String(key)}`);
      }),
  });
  return stubbed;
}

async function planning(
  tracker: Tracker,
  opts: {
    turns?: ToolCall[][];
    block?: Record<string, unknown>;
    dataBase?: string;
    dryRun?: boolean;
  } = {},
) {
  const dataBase = opts.dataBase ?? tempDir();
  const promptFile = join(dataBase, "prompt.md");
  writeFileSync(promptFile, "Plan #{{ISSUE_NUMBER}} in {{MAX_TICKETS}}.\n{{EXISTING_SUB_ISSUES}}");
  const config = selectPipeline(
    resolveConfig(userConfig({ promptFile, ...opts.block }), { dataBase }),
    "planning",
  );
  const records: UnitRecordInput[] = [];
  const runs: AgentRun[] = [];
  const posted: string[] = [];
  let requested = false;
  let wake = (): void => {};
  const drain = {
    get requested() {
      return requested;
    },
    request: () => {
      requested = true;
      wake();
    },
    wait: () =>
      new Promise<void>((resolve) => {
        wake = resolve;
        if (requested) resolve();
      }),
  };
  const engine = createEngine({
    config,
    pipeline: "planning",
    registry: await createWorkKindRegistry(config, dataBase),
    env: { GH_TOKEN: "t", HOME: dataBase },
    inContainer: true,
    github: stubGitHub(tracker.github),
    git: () => "",
    originHub: stubHub(config.paths.worktreesDir),
    clock: { sleep: () => Promise.resolve(), now: () => new Date(NOW) },
    spawnAgent: scriptedAgent(opts.turns ?? [], runs),
    unitToolGitHub: {
      postComment: async (_number: number, body: string) => {
        posted.push(body);
      },
    } as never,
    drain: drain as never,
    slotClient: {
      acquire: () => new Promise((resolve) => setTimeout(resolve, 0)),
      release: () => {},
    },
    credentialClient: null,
    emitUnitEvent: () => {},
    recordUnit: (record) => records.push(record),
    run: { runOnce: false, dryRun: opts.dryRun ?? false, pollIntervalMs: 1_000, concurrency: 1 },
  });
  const loop = engine.runLoop();
  const nextPass = async (): Promise<void> => {
    wake();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return {
    records,
    runs,
    posted,
    nextPass,
    async recorded(count: number) {
      await vi.waitFor(async () => {
        if (records.length < count) await nextPass();
        expect(records.length).toBeGreaterThanOrEqual(count);
      });
    },
    async stop() {
      drain.request();
      await loop;
    },
  };
}

type Proposed = Record<string, unknown>;

function ticket(id: string, overrides: Proposed = {}): Proposed {
  return {
    id,
    title: `Title of ${id}`,
    what_to_build: `Behaviour of ${id}.`,
    acceptance_criteria: [`${id} works`],
    out_of_scope: [`Not ${id}`],
    blocked_by_tickets: [],
    blocked_by_issues: [],
    ...overrides,
  };
}

function propose(...tickets: Proposed[]): ToolCall {
  return { name: "propose_plan", arguments: { tickets } };
}

const THREE = propose(
  ticket("report", { blocked_by_tickets: ["store", "form"] }),
  ticket("store"),
  ticket("form"),
);

function spec(overrides: Partial<FakeIssue> = {}): FakeIssue {
  return issue({ labels: ["phoebe:plan"], ...overrides });
}

async function proposed(
  tracker: Tracker,
  call: ToolCall = THREE,
  opts: { dataBase?: string; block?: Record<string, unknown> } = {},
): Promise<string> {
  const dataBase = opts.dataBase ?? tempDir();
  const run = await planning(tracker, { ...opts, dataBase, turns: [[call]] });
  await run.recorded(1);
  await run.stop();
  expect(run.records[0]).toMatchObject({ outcome: "paused" });
  return dataBase;
}

describe("proposing a plan", () => {
  test("three tickets are listed in blocking order with both choices, and the spec is paused", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    await proposed(tracker);

    expect(tracker.get(SPEC).labels).toEqual(["phoebe:plan", "phoebe:paused"]);
    expect(tracker.created()).toEqual([]);
    const [comment] = tracker.comments;
    expect(comment).toContain(
      "- **T1** Title of store\n- **T2** Title of form\n- **T3** Title of report, blocked by T1, T2\n",
    );
    expect(comment).toContain("<summary>T3: Title of report</summary>");
    expect(comment).toContain("Behaviour of report.");
    expect(comment).toContain("- [ ] report works");
    expect(comment).toContain("- Not report");
    expect(comment).toContain("\n1. Approve\n2. Revise\n");
    expect(comment).toContain("or an answer of your own");
  });

  test("the agent is shown the ticket limit and every sub-issue, open and closed", async () => {
    const tracker = fakeTracker({
      [SPEC]: spec(),
      40: issue({ title: "Store it", body: "Keep widgets.", parent: SPEC, state: "closed" }),
      41: issue({ title: "Show it", body: "", parent: SPEC }),
    });
    const run = await planning(tracker, { turns: [[THREE]], block: { maxTickets: 5 } });
    await run.recorded(1);
    await run.stop();
    expect(run.runs[0]!.prompt).toBe(
      "Plan #88 in 5.\n### #40 (closed) Store it\n\nKeep widgets.\n\n### #41 (open) Show it\n\n(empty body)",
    );
    expect(run.runs[0]!.tools).toEqual([
      "get_unit",
      "get_thread",
      "mark_blocked",
      "ask_human",
      "propose_plan",
    ]);
  });

  const many = (count: number): Proposed[] =>
    Array.from({ length: count }, (_, i) => ticket(`t${i}`));

  test.each([
    ["13 tickets under the default limit", many(13), "13 tickets and the limit is 12"],
    ["no tickets", [], "the plan has no tickets"],
    [
      "a cycle",
      [
        ticket("a", { blocked_by_tickets: ["b"] }),
        ticket("b", { blocked_by_tickets: ["c"] }),
        ticket("c", { blocked_by_tickets: ["b"] }),
      ],
      "b is blocked by c is blocked by b",
    ],
    [
      "a ticket that blocks itself",
      [ticket("a", { blocked_by_tickets: ["a"] })],
      "a is blocked by a",
    ],
    [
      "a blocker that is no proposed ticket",
      [ticket("a", { blocked_by_tickets: ["ghost"] })],
      'blocked by "ghost", which is no ticket',
    ],
    [
      "a blocker that is no issue",
      [ticket("a", { blocked_by_issues: [404] })],
      "names #404, which is no issue in this repository",
    ],
    [
      "a blocker that is a pull request",
      [ticket("a", { blocked_by_issues: [50] })],
      "#50, a pull request",
    ],
    ["the spec as a blocker", [ticket("a", { blocked_by_issues: [SPEC] })], "the spec itself"],
    ["two tickets with one id", [ticket("a"), ticket("a")], 'two tickets have the id "a"'],
    [
      "a Phoebe marker",
      [ticket("a", { what_to_build: "Do it.\n<!-- phoebe-blocked -->" })],
      "carries a <!-- phoebe… --> marker",
    ],
    ["no acceptance criteria", [ticket("a", { acceptance_criteria: [] })], "at least one item"],
    [
      "more text than one comment holds",
      [ticket("a", { what_to_build: "x".repeat(66_000) })],
      "GitHub takes 65536",
    ],
  ])("%s is refused, and the agent reads why", async (_name, tickets, reason) => {
    const tracker = fakeTracker({
      [SPEC]: spec(),
      50: issue({ isPullRequest: true }),
    });
    const run = await planning(tracker, { turns: [[propose(...tickets), propose(ticket("ok"))]] });
    await run.recorded(1);
    await run.stop();
    expect(run.runs[0]!.replies[0]).toMatchObject({ isError: true });
    expect(run.runs[0]!.replies[0]!.content[0]!.text).toContain(reason);
    expect(run.runs[0]!.replies[1]!.isError).toBeUndefined();
    expect(run.records[0]).toMatchObject({ outcome: "paused" });
  });

  test("a spec the agent parks is labelled phoebe:blocked and creates nothing", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const run = await planning(tracker, {
      turns: [[{ name: "mark_blocked", arguments: { reason: "Too large for one plan." } }]],
    });
    await run.recorded(1);
    await run.stop();
    expect(tracker.get(SPEC).labels).toEqual(["phoebe:plan", "phoebe:blocked"]);
    expect(run.posted[0]).toContain("Too large for one plan.");
    expect(tracker.created()).toEqual([]);
  });
});

describe("answering a plan", () => {
  test("approval creates the tickets, links them and closes the unit with no agent run", async () => {
    const tracker = fakeTracker({ [SPEC]: spec(), 40: issue({ title: "Existing" }) });
    const dataBase = await proposed(
      tracker,
      propose(
        ticket("report", { blocked_by_tickets: ["store", "form"] }),
        ticket("store"),
        ticket("form", { blocked_by_issues: [40] }),
      ),
    );
    tracker.reply("1");
    const run = await planning(tracker, { dataBase });
    await run.recorded(1);
    await run.stop();

    expect(run.runs).toEqual([]);
    const [store, form, report] = tracker.created();
    expect(tracker.created()).toHaveLength(3);
    expect([store!.title, form!.title, report!.title]).toEqual([
      "Title of store",
      "Title of form",
      "Title of report",
    ]);
    expect(tracker.created().map((created) => created.parent)).toEqual([SPEC, SPEC, SPEC]);
    expect(report!.body).toContain("Behaviour of report.");
    expect(report!.body).toContain("- [ ] report works");
    expect(report!.body).toContain("\nBlocked by #101\n\nBlocked by #102\n");
    expect(report!.blockedBy).toEqual([101, 102]);
    expect(form!.body).toContain("\nBlocked by #40\n");
    expect(form!.blockedBy).toEqual([40]);
    expect(store!.body).not.toContain("Blocked by");
    expect(tracker.created().map((created) => created.labels)).toEqual([[], [], []]);

    expect(tracker.get(SPEC)).toMatchObject({ state: "open", labels: [] });
    expect(tracker.get(40)).toEqual(issue({ title: "Existing" }));
    expect(tracker.comments.at(-1)).toContain(
      "1. #101 Title of store\n2. #102 Title of form, blocked by #40\n3. #103 Title of report, blocked by #101, #102\n",
    );
    expect(run.records).toHaveLength(1);
    expect(run.records[0]).toMatchObject({
      outcome: "completed",
      detail: "3 tickets created (#101, #102, #103)",
      agentRuns: [],
    });
  });

  test("with applyReadyLabel on, every created ticket wears the ready label", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const block = { applyReadyLabel: true };
    const dataBase = await proposed(tracker, THREE, { block });
    tracker.reply("Approve");
    const run = await planning(tracker, { dataBase, block });
    await run.recorded(1);
    await run.stop();
    expect(tracker.created().map((created) => created.labels)).toEqual([
      ["ready-for-agent"],
      ["ready-for-agent"],
      ["ready-for-agent"],
    ]);
  });

  test("a reply that says more than approve creates nothing and resumes the session with it", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const dataBase = await proposed(tracker);
    tracker.reply("approve, but drop the second ticket");
    const run = await planning(tracker, {
      dataBase,
      turns: [[propose(ticket("store"), ticket("report", { blocked_by_tickets: ["store"] }))]],
    });
    await run.recorded(1);
    await run.stop();

    expect(tracker.created()).toEqual([]);
    expect(run.runs[0]!.args).toContain("--resume");
    expect(run.runs[0]!.prompt).toContain("approve, but drop the second ticket");
    expect(run.records[0]).toMatchObject({ outcome: "paused" });
    expect(tracker.comments).toHaveLength(2);
    expect(tracker.comments[1]).toContain("**Phoebe has a question** (2 of 3)");
    expect(tracker.comments[1]).not.toContain("Title of form");
  });

  test("a claim label the engine failed to take off neither drops a reply nor stays on a planned spec", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    tracker.fail("removeIssueLabel processing", 2);
    const run = await planning(tracker, { turns: [[THREE], [propose(ticket("store"))]] });
    await run.recorded(1);
    expect(tracker.get(SPEC).labels).toContain("processing");
    tracker.reply("Drop all but T1");
    await run.recorded(2);
    expect(run.runs[1]!.prompt).toContain("Drop all but T1");
    expect(tracker.get(SPEC).labels).toContain("processing");
    tracker.reply("1");
    await run.recorded(3);
    await run.stop();
    expect(run.records.map((record) => record.outcome)).toEqual(["paused", "paused", "completed"]);
    expect(tracker.created()).toHaveLength(1);
    expect(tracker.get(SPEC).labels).toEqual([]);
  });

  test("a plan sent back past the question budget is posted whole and parks the spec", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const dataBase = tempDir();
    await proposed(tracker, THREE, { dataBase });
    for (let round = 0; round < 2; round++) {
      tracker.reply("Revise");
      const again = await planning(tracker, { dataBase, turns: [[THREE]] });
      await again.recorded(1);
      await again.stop();
    }
    tracker.reply("Revise");
    const last = await planning(tracker, { dataBase, turns: [[THREE]] });
    await last.recorded(1);
    await last.stop();
    expect(tracker.get(SPEC).labels).toContain("phoebe:blocked");
    expect(last.posted[0]).toContain("- **T1** Title of store\n- **T2** Title of form\n");
  });
});

async function failedOnce(
  tracker: Tracker,
  dataBase: string,
  on: string,
  block: Record<string, unknown> = {},
): Promise<UnitRecordInput[]> {
  let stop = (): void => {};
  tracker.fail(on, 1, () => stop());
  const run = await planning(tracker, { dataBase, block });
  stop = () => void run.stop();
  await run.recorded(1);
  await run.stop();
  return run.records;
}

describe("creation that fails", () => {
  const never = (): [] => [];

  test.each<[string, string, GitHubStubOverrides]>([
    ["linking the first ticket", "addSubIssue", {}],
    [
      "a create GitHub made but did not answer, before search shows it",
      "createIssue answered",
      { listIssuesMentioning: never },
    ],
    [
      "a create GitHub made but did not answer, once it is no longer among the newest",
      "createIssue answered",
      { listNewestIssues: never },
    ],
    ["the closing comment", "postUnitComment", {}],
  ])("a retry after %s ends with each ticket created once", async (_name, on, reads) => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    Object.assign(tracker.github, reads);
    const dataBase = await proposed(tracker);
    tracker.reply("1");
    const first = await failedOnce(tracker, dataBase, on);
    const second = await planning(tracker, { dataBase });
    await second.recorded(1);
    await second.stop();

    expect(first).toMatchObject([{ outcome: "failed", agentRuns: [] }]);
    expect(tracker.created().map((created) => created.title)).toEqual([
      "Title of store",
      "Title of form",
      "Title of report",
    ]);
    expect(tracker.created().map((created) => created.parent)).toEqual([SPEC, SPEC, SPEC]);
    expect(tracker.created()[2]!.blockedBy).toEqual([101, 102]);
    expect(second.records).toMatchObject([{ outcome: "completed", agentRuns: [] }]);
    expect(tracker.get(SPEC).labels).toEqual([]);
  });

  test("a ticket that was finished is not labelled ready again by a retry", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const block = { applyReadyLabel: true };
    const dataBase = await proposed(tracker, THREE, { block });
    tracker.reply("1");
    await failedOnce(tracker, dataBase, "postUnitComment", block);
    tracker.get(101).labels = ["processing"];
    const second = await planning(tracker, { dataBase, block });
    await second.recorded(1);
    await second.stop();
    expect(tracker.get(101).labels).toEqual(["processing"]);
  });

  test("creation that never finishes parks the spec and says which tickets exist", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const dataBase = await proposed(tracker);
    tracker.reply("1");
    tracker.fail("addSubIssue", 99);
    const run = await planning(tracker, { dataBase });
    await run.recorded(3);
    await run.stop();

    expect(tracker.created()).toHaveLength(1);
    expect(tracker.get(SPEC).labels).toEqual(["phoebe:plan", "phoebe:blocked"]);
    const comment = tracker.comments.at(-1)!;
    expect(comment).toContain("Created 1 of the plan's 3 tickets.");
    expect(comment).toMatch(/These exist:\n\s+- #101 Title of store/);
    expect(comment).toMatch(/These do not:\n\s+- Title of form\n\s+- Title of report/);
    expect(comment).toContain("GitHub said no to addSubIssue");
  });
});

describe("planning twice", () => {
  test("putting the label back leaves every existing sub-issue as it was", async () => {
    const before = {
      40: issue({ title: "Store it", parent: SPEC, state: "closed", labels: ["done"] }),
      41: issue({ title: "Show it", parent: SPEC, blockedBy: [40], body: "Blocked by #40" }),
    };
    const tracker = fakeTracker({ [SPEC]: spec(), ...structuredClone(before) });
    const dataBase = await proposed(tracker, propose(ticket("rest", { blocked_by_issues: [41] })));
    tracker.reply("1");
    const run = await planning(tracker, { dataBase });
    await run.recorded(1);
    await run.stop();
    expect({ 40: tracker.get(40), 41: tracker.get(41) }).toEqual(before);
    expect(tracker.created()).toHaveLength(1);
  });

  test("a second plan for one spec does not mistake the first plan's tickets for its own", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const dataBase = await proposed(tracker, propose(ticket("a")));
    tracker.reply("1");
    const first = await planning(tracker, { dataBase });
    await first.recorded(1);
    await first.stop();

    tracker.get(SPEC).labels.push("phoebe:plan");
    await proposed(tracker, propose(ticket("b")), { dataBase });
    tracker.reply("1");
    const second = await planning(tracker, { dataBase });
    await second.recorded(1);
    await second.stop();
    expect(tracker.created().map((created) => created.title)).toEqual(["Title of a", "Title of b"]);
  });
});

describe("the queue", () => {
  test("a planned spec that search still lists under the label is not planned again", async () => {
    const tracker = fakeTracker({ [SPEC]: spec() });
    const dataBase = await proposed(tracker);
    const stale = tracker.github.listLabeledIssues!("phoebe:plan");
    tracker.github.listLabeledIssues = (label) => (label === "phoebe:plan" ? stale : []);
    tracker.reply("1");
    const run = await planning(tracker, { dataBase });
    await run.recorded(1);
    await run.nextPass();
    await run.nextPass();
    await run.stop();
    expect(run.records).toHaveLength(1);
    expect(run.runs).toEqual([]);
  });

  test.each(["phoebe:blocked", "phoebe:quarantined"])(
    "a spec wearing %s is not planned",
    async (label) => {
      const tracker = fakeTracker({
        [SPEC]: spec({ labels: ["phoebe:plan", label] }),
        89: issue({ title: "Next", labels: ["phoebe:plan"] }),
      });
      const run = await planning(tracker, { turns: [[propose(ticket("a"))]] });
      await run.recorded(1);
      await run.stop();
      expect(run.records[0]!.unit).toEqual({ kind: "plan", id: "issue:89" });
    },
  );

  test("the label is created when no spec wears it, once, and never by a dry run", async () => {
    const tracker = fakeTracker({ [SPEC]: issue() });
    const dry = await planning(tracker, { dryRun: true });
    await dry.stop();
    expect(tracker.createdLabels).toEqual([]);
    const run = await planning(tracker);
    await run.nextPass();
    await run.nextPass();
    await run.stop();
    expect(tracker.createdLabels).toEqual(["phoebe:plan"]);
    expect(run.records).toEqual([]);
  });
});

describe("declaring the kind", () => {
  const enumerate = (config: PhoebeUserConfig) => enumeratePipelines(resolveConfig(config), "/");

  test("only a pipeline that declares it schedules it, and the shipped prompt loads", async () => {
    const pipelines = await enumerate(
      userConfig({}, {
        pipelines: { work: {}, planning: { kinds: { plan: "phoebe-agent/kinds/plan" } } },
      } as Partial<PhoebeUserConfig>),
    );
    expect(
      Object.fromEntries(pipelines.map(({ name, kinds }) => [name, kinds.includes("plan")])),
    ).toEqual({ work: false, planning: true });

    const config = selectPipeline(resolveConfig(userConfig()), "planning");
    const registry = await createWorkKindRegistry(config, "/");
    expect(registry.get("plan")!.definition).toMatchObject({
      promptFile: PLAN_PROMPT_FILE,
      workspace: "readonly",
      pausable: true,
      unitLabel: "phoebe:plan",
    });
  });

  test.each([
    [{ maxTicket: 3 }, "kinds.plan: unknown option `maxTicket`"],
    [{ maxTickets: 0 }, "`maxTickets` must be a positive integer"],
    [{ label: " " }, "`label` must be a non-empty string"],
    [{ applyReadyLabel: "yes" }, "`applyReadyLabel` must be a boolean"],
    [{ pausable: false }, "`pausable: false`"],
    [{ provider: "cursor" }, '"cursor", cannot resume one'],
    [{ stepUps: [{ provider: "cursor" }] }, 'on step-up 1, "cursor", cannot resume one'],
  ])("%j fails registration", async (block, message) => {
    await expect(enumerate(userConfig(block))).rejects.toThrow(message);
  });

  test("a provider the environment picks is checked too", async () => {
    vi.stubEnv("PHOEBE_PLAN_PROVIDER", "cursor");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await expect(enumerate(userConfig())).rejects.toThrow('"cursor"');
  });
});
