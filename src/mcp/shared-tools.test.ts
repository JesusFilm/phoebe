import { describe, expect, test } from "vite-plus/test";
import { stubKindGitHub } from "../github-stub.ts";
import { BLOCKED_MARKER } from "../blocked.ts";
import {
  emptyUnitToolOutcome,
  kindPauseRecorder,
  sharedUnitTools,
  type AskHumanAllowance,
} from "./shared-tools.ts";
import { createUnitToolGitHub, type AsyncGh, type UnitToolGitHub } from "./unit-github.ts";
import {
  UnitToolRefusal,
  type UnitToolContext,
  type UnitToolPause,
  type UnitToolTarget,
} from "./unit-tool.ts";

const unused = (): never => {
  throw new Error("not in this test");
};

function fakeGitHub(overrides: Partial<UnitToolGitHub> = {}) {
  const posted: Array<{ number: number; body: string }> = [];
  const github: UnitToolGitHub = {
    issue: async (number) => ({
      number,
      title: "Fix the widget",
      body: "The widget is broken.",
      state: "open",
      author: "alice",
      assignees: [],
      labels: ["ready-for-agent"],
      url: `https://github.com/acme/widgets/issues/${number}`,
      isPullRequest: false,
    }),
    pull: async (number) => ({
      number,
      headRef: "phoebe/issue-7",
      headSha: "abc123",
      baseRef: "main",
      draft: false,
      mergeable: true,
    }),
    comments: async () => [
      { author: "alice", createdAt: "2026-12-01T00:00:00Z", body: "first" },
      { author: null, createdAt: "2026-12-02T00:00:00Z", body: "second" },
    ],
    checkRuns: async () => [
      { id: 11, name: "test", status: "completed", conclusion: "failure", url: "https://x/11" },
      { id: 12, name: "lint", status: "in_progress", conclusion: null, url: null },
    ],
    checkRunLog: async (id) => `log of ${id}`,
    postComment: async (number, body) => {
      posted.push({ number, body });
    },
    editIssueBody: unused,
    closeIssue: unused,
    createIssue: unused,
    addLabels: unused,
    retitlePull: unused,
    reviewThreads: unused,
    replyToReviewThread: unused,
    resolveReviewThread: unused,
    checkJob: unused,
    rerunFailedJobs: unused,
    ...overrides,
  };
  return { github, posted };
}

function ctxFor(target: UnitToolTarget | null): UnitToolContext {
  return {
    repo: "acme/widgets",
    pipeline: "work",
    kind: "issues",
    ref: "issue:7",
    target,
    env: {},
    github: stubKindGitHub(),
    signal: new AbortController().signal,
    log: () => {},
  };
}

function toolsFor(target: UnitToolTarget | null, github: UnitToolGitHub) {
  const outcome = emptyUnitToolOutcome();
  const tools = new Map(
    sharedUnitTools({ github, target, outcome }).map((tool) => [tool.name, tool]),
  );
  const run = async (name: string, args: Record<string, unknown> = {}) =>
    (await tools.get(name)!.handler(args, ctxFor(target))) as string;
  return { tools, outcome, run };
}

describe("shared unit tools", () => {
  test("which tools a run gets depends on its target", () => {
    const { github } = fakeGitHub();
    const names = (target: UnitToolTarget | null) => [...toolsFor(target, github).tools.keys()];
    expect(names(null)).toEqual(["get_unit"]);
    expect(names({ objectType: "issue", id: 7 })).toEqual([
      "get_unit",
      "get_thread",
      "mark_blocked",
    ]);
    expect(names({ objectType: "pr", id: 9 })).toEqual([
      "get_unit",
      "get_thread",
      "list_checks",
      "get_check_log",
    ]);
  });

  test("every shared tool declares a deadline and takes no target argument", () => {
    const { github } = fakeGitHub();
    for (const target of [
      { objectType: "issue", id: 7 },
      { objectType: "pr", id: 9 },
    ] as const) {
      for (const tool of toolsFor(target, github).tools.values()) {
        expect(tool.timeoutMs).toBeGreaterThan(0);
        expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("number");
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
    }
  });

  test("get_unit reads the bound issue", async () => {
    const { github } = fakeGitHub();
    const text = await toolsFor({ objectType: "issue", id: 7 }, github).run("get_unit");
    expect(text).toContain("repository: acme/widgets");
    expect(text).toContain("target: issue #7");
    expect(text).toContain("title: Fix the widget");
    expect(text).toContain("labels: ready-for-agent");
    expect(text).toMatch(/\n\nThe widget is broken\.$/);
  });

  test("get_unit on a PR adds its head and base", async () => {
    const { github } = fakeGitHub();
    const text = await toolsFor({ objectType: "pr", id: 9 }, github).run("get_unit");
    expect(text).toContain("target: PR #9");
    expect(text).toContain("head: phoebe/issue-7 @ abc123");
    expect(text).toContain("base: main");
  });

  test("get_unit with no target names the unit alone", async () => {
    const { github } = fakeGitHub();
    const text = await toolsFor(null, github).run("get_unit");
    expect(text).toContain("target: none");
  });

  test("get_thread reads comments oldest first and keeps its newest on a cut", async () => {
    const { github } = fakeGitHub();
    const { tools, run } = toolsFor({ objectType: "issue", id: 7 }, github);
    const text = await run("get_thread");
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
    expect(text).toContain("--- (deleted account) at 2026-12-02T00:00:00Z");
    expect(tools.get("get_thread")!.truncate).toBe("tail");
  });

  test("list_checks reads the PR head's check runs", async () => {
    const { github } = fakeGitHub();
    const text = await toolsFor({ objectType: "pr", id: 9 }, github).run("list_checks");
    expect(text).toContain("11\ttest\tfailure\thttps://x/11");
    expect(text).toContain("12\tlint\tin_progress");
  });

  test("get_check_log fetches only a check run on the bound PR's head", async () => {
    const { github } = fakeGitHub();
    const { tools, run } = toolsFor({ objectType: "pr", id: 9 }, github);
    expect(await run("get_check_log", { check_run_id: 11 })).toBe("log of 11");
    await expect(run("get_check_log", { check_run_id: 404 })).rejects.toThrow(
      /not on PR #9's head/,
    );
    expect(tools.get("get_check_log")!.truncate).toBe("tail");
    expect(tools.get("get_check_log")!.timeoutMs).toBe(60_000);
  });

  test("mark_blocked posts the reason with the legacy marker and records the outcome", async () => {
    const { github, posted } = fakeGitHub();
    const { outcome, run, tools } = toolsFor({ objectType: "issue", id: 7 }, github);
    const text = await run("mark_blocked", { reason: "Which API should this call?" });
    expect(posted).toEqual([
      { number: 7, body: "Which API should this call?\n\n<!-- phoebe-blocked -->" },
    ]);
    expect(outcome.blocked).toEqual({ reason: "Which API should this call?" });
    expect(text).toMatch(/End your turn now/);
    expect(tools.get("mark_blocked")!.timeoutMs).toBe(45_000);
  });

  test("mark_blocked records nothing when its comment fails", async () => {
    const { github } = fakeGitHub({
      postComment: async () => {
        throw new Error("403");
      },
    });
    const { outcome, run } = toolsFor({ objectType: "issue", id: 7 }, github);
    await expect(run("mark_blocked", { reason: "x" })).rejects.toThrow("403");
    expect(outcome.blocked).toBeNull();
  });
});

describe("createUnitToolGitHub", () => {
  function recordingGh(reply: (args: readonly string[]) => string) {
    const calls: Array<{ args: readonly string[]; input?: string }> = [];
    const gh: AsyncGh = async (args, opts) => {
      calls.push({ args, ...(opts.input !== undefined ? { input: opts.input } : {}) });
      return reply(args);
    };
    return { gh, calls };
  }
  const signal = new AbortController().signal;

  test("reads every object from the tenant's own repository", async () => {
    const { gh, calls } = recordingGh((args) => {
      if (args[1]!.endsWith("/issues/7")) {
        return JSON.stringify({
          number: 7,
          title: "t",
          body: null,
          state: "open",
          user: null,
          labels: [{ name: "a" }],
          html_url: "u",
        });
      }
      if (args[1]!.endsWith("/pulls/9")) {
        return JSON.stringify({
          number: 9,
          head: { ref: "h", sha: "s" },
          base: { ref: "main" },
          mergeable: null,
        });
      }
      return '{"id":1,"name":"n","status":"completed","conclusion":"success","url":null}\n';
    });
    const client = createUnitToolGitHub("acme/widgets", gh);
    expect(await client.issue(7, signal)).toMatchObject({ body: "", author: null, labels: ["a"] });
    expect(await client.pull(9, signal)).toMatchObject({ headSha: "s", draft: false });
    expect(await client.checkRuns("s", signal)).toEqual([
      { id: 1, name: "n", status: "completed", conclusion: "success", url: null },
    ]);
    await client.checkRunLog(1, signal);
    await client.postComment(7, "hello", signal);
    const paths = calls.map((call) => call.args.find((arg) => arg.startsWith("repos/")));
    expect(paths.every((path) => path?.startsWith("repos/acme/widgets/"))).toBe(true);
    expect(calls.at(-1)).toEqual({
      args: [
        "api",
        "--method",
        "POST",
        "repos/acme/widgets/issues/7/comments",
        "--input",
        "-",
        "--jq",
        ".html_url",
      ],
      input: '{"body":"hello"}',
    });
  });

  test("the kind tools' writes go to the tenant's repository with JSON bodies on stdin", async () => {
    const { gh, calls } = recordingGh((args) => {
      if (args.includes("repos/acme/widgets/issues") && args.includes("POST")) {
        return '{"number":100,"html_url":"https://github.com/acme/widgets/issues/100"}';
      }
      if (args[1] === "repos/acme/widgets/actions/jobs/11") {
        return '{"run_id":110,"head_sha":"abc"}';
      }
      if (args.includes("--paginate")) {
        return '{"id":"T1","isResolved":false,"isOutdated":true,"path":"a.ts","line":null,"originalLine":4,"comments":[]}\n';
      }
      return "{}";
    });
    const client = createUnitToolGitHub("acme/widgets", gh);
    await client.editIssueBody(7, "new body", signal);
    await client.closeIssue(7, signal);
    expect(await client.createIssue({ title: "t", body: "b" }, signal)).toEqual({
      number: 100,
      url: "https://github.com/acme/widgets/issues/100",
    });
    await client.addLabels(9, ["skip-changeset"], signal);
    await client.retitlePull(9, "fix: x", signal);
    expect(await client.checkJob(11, signal)).toEqual({ runId: 110, headSha: "abc" });
    await client.rerunFailedJobs(110, signal);
    expect(await client.reviewThreads(9, signal)).toEqual([
      {
        id: "T1",
        isResolved: false,
        isOutdated: true,
        path: "a.ts",
        line: null,
        originalLine: 4,
        comments: [],
      },
    ]);
    await client.replyToReviewThread("T1", "reply", signal);
    await client.resolveReviewThread("T1", signal);

    expect(calls.slice(0, 5)).toEqual([
      {
        args: ["api", "--method", "PATCH", "repos/acme/widgets/issues/7", "--input", "-"],
        input: '{"body":"new body"}',
      },
      {
        args: ["api", "--method", "PATCH", "repos/acme/widgets/issues/7", "--input", "-"],
        input: '{"state":"closed","state_reason":"completed"}',
      },
      {
        args: ["api", "--method", "POST", "repos/acme/widgets/issues", "--input", "-"],
        input: '{"title":"t","body":"b"}',
      },
      {
        args: ["api", "--method", "POST", "repos/acme/widgets/issues/9/labels", "--input", "-"],
        input: '{"labels":["skip-changeset"]}',
      },
      {
        args: ["api", "--method", "PATCH", "repos/acme/widgets/pulls/9", "--input", "-"],
        input: '{"title":"fix: x"}',
      },
    ]);
    expect(calls[6]!.args).toEqual([
      "api",
      "--method",
      "POST",
      "repos/acme/widgets/actions/runs/110/rerun-failed-jobs",
    ]);
    const threads = calls[7]!.args;
    expect(threads.slice(0, 3)).toEqual(["api", "graphql", "--paginate"]);
    expect(threads).toEqual(expect.arrayContaining(["owner=acme", "name=widgets", "pr=9"]));
    expect(threads.find((arg) => arg.startsWith("query="))).toContain("$endCursor");
    expect(calls[8]!.args).toEqual(expect.arrayContaining(["threadId=T1", "body=reply"]));
    expect(calls[9]!.args.find((arg) => arg.startsWith("query="))).toContain("resolveReviewThread");
  });
});

describe("ask_human", () => {
  function askingTools(target: UnitToolTarget | null, askHuman: AskHumanAllowance | null) {
    const { github, posted } = fakeGitHub();
    const outcome = emptyUnitToolOutcome();
    const tools = new Map(
      sharedUnitTools({ github, target, outcome, askHuman }).map((tool) => [tool.name, tool]),
    );
    const ask = async (args: Record<string, unknown>) =>
      tools.get("ask_human")!.handler(args, ctxFor(target));
    return { tools, outcome, posted, ask };
  }

  test("is served only to a pausable run, whatever its target, and ends the run", () => {
    const issue = { objectType: "issue", id: 7 } as const;
    expect(askingTools(issue, null).tools.has("ask_human")).toBe(false);
    expect([...askingTools(null, { asked: 0, max: 3 }).tools.keys()]).toEqual([
      "get_unit",
      "ask_human",
    ]);
    expect(
      askingTools({ objectType: "pr", id: 9 }, { asked: 0, max: 3 }).tools.has("ask_human"),
    ).toBe(true);
    expect(askingTools(issue, { asked: 0, max: 3 }).tools.get("ask_human")?.endsRun).toBe(true);
  });

  test("records the question for the engine and posts nothing", async () => {
    const { outcome, posted, ask } = askingTools(
      { objectType: "issue", id: 7 },
      { asked: 1, max: 3 },
    );
    const reply = await ask({
      question: " REST or gRPC? ",
      context: "Both clients exist.",
      choices: ["REST", "gRPC", " "],
      allowFreeform: false,
    });
    expect(reply).toBe("Question recorded; stopping run to wait for human answer.");
    expect(outcome.paused).toEqual({
      question: "REST or gRPC?",
      context: "Both clients exist.",
      choices: ["REST", "gRPC"],
      allowFreeform: false,
    });
    expect(outcome.blocked).toBeNull();
    expect(posted).toEqual([]);
  });

  test("refuses, without pausing, while the workspace holds work a pause cannot save", async () => {
    let unsavable: string | null = "a pause cannot save work inside submodules (lib)";
    const { outcome, posted, ask } = askingTools(
      { objectType: "issue", id: 7 },
      { asked: 0, max: 3, unsavable: () => Promise.resolve(unsavable) },
    );
    const refused = ask({ question: "REST or gRPC?" });
    await expect(refused).rejects.toBeInstanceOf(UnitToolRefusal);
    await expect(refused).rejects.toThrow(
      "a pause cannot save work inside submodules (lib). Finish without asking, or undo that work and ask again.",
    );
    expect(outcome.paused).toBeNull();
    expect(posted).toEqual([]);

    unsavable = null;
    await expect(ask({ question: "REST or gRPC?" })).resolves.toMatch(/Question recorded/);
    expect(outcome.paused?.question).toBe("REST or gRPC?");
  });

  test("takes at most five choices, and needs one when freeform answers are off", async () => {
    const { outcome, ask } = askingTools(null, { asked: 0, max: 3 });
    await expect(
      ask({ question: "Pick", choices: ["1", "2", "3", "4", "5", "6"] }),
    ).rejects.toThrow(/at most 5 choices/);
    await expect(ask({ question: "Pick", allowFreeform: false })).rejects.toThrow(
      /needs at least one choice/,
    );
    await expect(ask({ question: "  " })).rejects.toThrow(/must not be empty/);
    expect(outcome.paused).toBeNull();
  });

  test("past the unit's question limit it posts the question with the blocked marker and parks the unit", async () => {
    const { outcome, posted, ask } = askingTools(
      { objectType: "issue", id: 7 },
      { asked: 3, max: 3 },
    );
    const reply = await ask({ question: "One more?", choices: ["yes"] });
    expect(reply).toMatch(/already asked 3 questions/);
    expect(outcome.paused).toBeNull();
    expect(outcome.blocked?.reason).toContain("> One more?");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.number).toBe(7);
    expect(posted[0]!.body).toContain("already asked 3 questions");
    expect(posted[0]!.body).toContain("1. yes");
    expect(posted[0]!.body.endsWith(BLOCKED_MARKER)).toBe(true);
  });
});

describe("a pause a kind's own tool returns", () => {
  const issue = { objectType: "issue", id: 7 } as const;

  function recorder(allowance: Parameters<typeof kindPauseRecorder>[0]["allowance"]) {
    const { github, posted } = fakeGitHub();
    const outcome = emptyUnitToolOutcome();
    const record = kindPauseRecorder({ github, outcome, allowance });
    return {
      outcome,
      posted,
      pause: (pause: UnitToolPause["pause"]) => record(pause, "propose_plan", ctxFor(issue)),
    };
  }

  test("records the question as ask_human would, and keeps the data beside it", async () => {
    const { outcome, pause } = recorder({ asked: 0, max: 3 });
    const data = { tickets: [1, 2] };
    await expect(
      pause({ question: " Ship it? ", context: undefined, choices: ["Yes", "No"], data } as never),
    ).resolves.toBe("Question recorded; stopping run to wait for human answer.");
    data.tickets.push(3);
    expect(outcome.paused).toEqual({
      question: "Ship it?",
      context: null,
      choices: ["Yes", "No"],
      allowFreeform: true,
    });
    expect(outcome.kindPause).toEqual({ tool: "propose_plan", data: { tickets: [1, 2] } });
  });

  test("refuses a question ask_human would refuse, and data a restart would change", async () => {
    const { outcome, pause } = recorder({ asked: 0, max: 3 });
    await expect(pause({} as never)).rejects.toThrow("pause.question is required");
    await expect(pause({ question: "Ship it?", allowFreeform: false })).rejects.toThrow(
      /needs at least one choice/,
    );
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    for (const data of [new Date(), new Map([["a", 1]]), { at: Number.NaN }, cycle]) {
      await expect(pause({ question: "Ship it?", data })).rejects.toThrow(/must be plain JSON/);
    }
    expect(outcome).toEqual(emptyUnitToolOutcome());
  });

  test("past the unit's question limit it parks the unit, and a run without ask_human says why it cannot pause", async () => {
    const over = recorder({ asked: 3, max: 3 });
    await expect(over.pause({ question: "Ship it?" })).resolves.toMatch(/already asked 3/);
    expect(over.outcome).toMatchObject({ paused: null, kindPause: null });
    expect(over.outcome.blocked).not.toBeNull();
    expect(over.posted).toHaveLength(1);

    const off = recorder({ notOffered: "the bench kind is not pausable" });
    const refused = off.pause({ question: "Ship it?" });
    await expect(refused).rejects.toBeInstanceOf(UnitToolRefusal);
    await expect(refused).rejects.toThrow("the bench kind is not pausable");
  });
});
