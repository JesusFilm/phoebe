import { describe, expect, test } from "vite-plus/test";
import { emptyUnitToolOutcome, sharedUnitTools } from "./shared-tools.ts";
import { createUnitToolGitHub, type AsyncGh, type UnitToolGitHub } from "./unit-github.ts";
import type { UnitToolContext, UnitToolTarget } from "./unit-tool.ts";

function fakeGitHub(overrides: Partial<UnitToolGitHub> = {}) {
  const posted: Array<{ number: number; body: string }> = [];
  const github: UnitToolGitHub = {
    issue: async (number) => ({
      number,
      title: "Fix the widget",
      body: "The widget is broken.",
      state: "open",
      author: "alice",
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
    tools.get(name)!.handler(args, ctxFor(target));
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
      args: ["api", "--method", "POST", "repos/acme/widgets/issues/7/comments", "--input", "-"],
      input: '{"body":"hello"}',
    });
  });
});
