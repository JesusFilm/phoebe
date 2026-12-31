import { describe, expect, test } from "vite-plus/test";
import { stubKindGitHub } from "../github-stub.ts";
import { REVIEWS_FAILURE_HEADING } from "../config-schema.ts";
import {
  appendDecisionPointer,
  checkClosingReferences,
  compareAndSwapIssueBody,
  isControlLabel,
  kindUnitToolNames,
  kindUnitTools,
  type KindToolPolicy,
} from "./kind-tools.ts";
import { emptyUnitToolOutcome, SHARED_UNIT_TOOL_NAMES } from "./shared-tools.ts";
import type { UnitIssue, UnitReviewThread, UnitToolGitHub } from "./unit-github.ts";
import {
  UnitToolRefusal,
  type UnitToolContext,
  type UnitToolTarget,
  checkToolArguments,
} from "./unit-tool.ts";

const POLICY: KindToolPolicy = {
  readyLabel: "ready-for-agent",
  processingLabel: "processing",
  researchLabel: "wayfinder:research",
  prOptOutLabel: "ready-for-human",
  mergedLabel: "merged-to-feature",
  featureLabel: "phoebe:feature",
  reviewsSuccessHeading: "## Review feedback handled",
  blockedByPattern: String.raw`Blocked by\s+#(\d+)`,
};

const ISSUE: UnitToolTarget = { objectType: "issue", id: 7 };
const PR: UnitToolTarget = { objectType: "pr", id: 9 };

function anIssue(number: number, over: Partial<UnitIssue> = {}): UnitIssue {
  return {
    number,
    title: `Issue ${number}`,
    body: "",
    state: "open",
    author: "alice",
    assignees: [],
    labels: [],
    url: `https://github.com/acme/widgets/issues/${number}`,
    isPullRequest: false,
    ...over,
  };
}

function aThread(id: string, over: Partial<UnitReviewThread> = {}): UnitReviewThread {
  return {
    id,
    isResolved: false,
    isOutdated: false,
    path: "src/a.ts",
    line: 3,
    originalLine: 3,
    comments: [{ author: "bob", createdAt: "2026-12-01T00:00:00Z", body: `fix ${id}` }],
    ...over,
  };
}

function fakeGitHub(opts: { issues?: Record<number, UnitIssue>; threads?: UnitReviewThread[] }) {
  const writes: string[] = [];
  const issues = new Map(Object.entries(opts.issues ?? {}).map(([k, v]) => [Number(k), v]));
  const reads = { count: 0, before: [] as Array<(n: number) => void> };
  const github: UnitToolGitHub = {
    issue: async (number) => {
      reads.count += 1;
      reads.before.shift()?.(number);
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`no #${number}`);
      return { ...issue, labels: [...issue.labels] };
    },
    pull: async (number) => ({
      number,
      headRef: "phoebe/issue-7",
      headSha: "head1",
      baseRef: "main",
      draft: false,
      mergeable: true,
    }),
    comments: async () => [],
    checkRuns: async () => [],
    checkRunLog: async () => "",
    postComment: async (number, body) => {
      writes.push(`comment #${number} ${body}`);
    },
    editIssueBody: async (number, body) => {
      writes.push(`edit #${number}`);
      issues.set(number, { ...issues.get(number)!, body });
    },
    closeIssue: async (number) => {
      writes.push(`close #${number}`);
    },
    createIssue: async ({ title, body }) => {
      writes.push(`create ${title}\n${body}`);
      return { number: 100, url: "https://github.com/acme/widgets/issues/100" };
    },
    addLabels: async (number, labels) => {
      writes.push(`label #${number} ${labels.join(",")}`);
    },
    retitlePull: async (number, title) => {
      writes.push(`retitle #${number} ${title}`);
    },
    reviewThreads: async () => opts.threads ?? [],
    replyToReviewThread: async (id, body) => {
      writes.push(`reply ${id} ${body}`);
    },
    resolveReviewThread: async (id) => {
      writes.push(`resolve ${id}`);
    },
    checkJob: async (id) => ({ runId: id * 10, headSha: id === 666 ? "stale" : "head1" }),
    rerunFailedJobs: async (runId) => {
      writes.push(`rerun ${runId}`);
    },
  };
  return { github, writes, issues, reads };
}

function ctxFor(target: UnitToolTarget | null, kind: string): UnitToolContext {
  return {
    repo: "acme/widgets",
    pipeline: "work",
    kind,
    ref: target === null ? "none" : `${target.objectType}:${target.id}`,
    target,
    env: {},
    github: stubKindGitHub(),
    signal: new AbortController().signal,
    log: () => {},
  };
}

function toolsFor(kind: string, target: UnitToolTarget | null, github: UnitToolGitHub) {
  const outcome = emptyUnitToolOutcome();
  const tools = new Map(
    kindUnitTools({ kind, target, github, outcome, policy: POLICY }).map((t) => [t.name, t]),
  );
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`${kind} has no ${name}`);
    return tool.handler(args, ctxFor(target, kind));
  };
  return { tools, outcome, run };
}

describe("which kind tools a run gets", () => {
  const { github } = fakeGitHub({});
  const names = (kind: string, target: UnitToolTarget | null) => [
    ...toolsFor(kind, target, github).tools.keys(),
  ];

  test("each kind gets its own write tools", () => {
    expect(names("issues", ISSUE)).toEqual([
      "set_pr_description",
      "mark_blocked_by",
      "comment_on_unit",
    ]);
    expect(names("dependencies", ISSUE)).toEqual(["set_pr_description", "comment_on_unit"]);
    expect(names("research", ISSUE)).toEqual([
      "resolve_research",
      "mark_blocked_by",
      "comment_on_unit",
    ]);
    expect(names("reviews", PR)).toEqual([
      "list_review_threads",
      "reply_to_review_thread",
      "resolve_review_thread",
      "finish_review",
    ]);
    expect(names("checks", PR)).toEqual([
      "retitle_pr",
      "add_pr_label",
      "rerun_failed_check",
      "file_baseline_failure_issue",
      "comment_on_unit",
    ]);
    expect(names("conflicts", PR)).toEqual(["comment_on_unit", "file_baseline_failure_issue"]);
  });

  test("a custom kind, a unit with no target, or the wrong target gets none", () => {
    expect(names("sentry", ISSUE)).toEqual([]);
    expect(names("toString", ISSUE)).toEqual([]);
    expect(names("issues", null)).toEqual([]);
    expect(names("issues", PR)).toEqual([]);
    expect(names("reviews", ISSUE)).toEqual([]);
    expect(kindUnitToolNames("sentry")).toEqual([]);
    expect(kindUnitToolNames("checks")).toContain("rerun_failed_check");
  });

  test("no kind tool shadows a shared one, takes a repository, or skips a deadline", () => {
    for (const [kind, target] of [
      ["issues", ISSUE],
      ["dependencies", ISSUE],
      ["research", ISSUE],
      ["reviews", PR],
      ["checks", PR],
      ["conflicts", PR],
    ] as const) {
      for (const tool of toolsFor(kind, target, github).tools.values()) {
        expect(SHARED_UNIT_TOOL_NAMES as readonly string[]).not.toContain(tool.name);
        expect(tool.timeoutMs).toBeGreaterThan(0);
        expect(tool.inputSchema.additionalProperties).toBe(false);
        const params = Object.keys(tool.inputSchema.properties ?? {});
        expect(params).not.toContain("repo");
        expect(params).not.toContain("pr_number");
      }
    }
  });
});

describe("Phoebe's control labels", () => {
  test.each([
    "ready-for-agent",
    "processing",
    "wayfinder:research",
    "ready-for-human",
    "merged-to-feature",
    "phoebe:blocked",
    "phoebe:paused",
    "phoebe:quarantined",
    "phoebe:dependencies",
    "phoebe:feature",
    "wayfinder:map",
    "vouch:trusted",
    " Processing ",
  ])("%s is one", (label) => {
    expect(isControlLabel(label, POLICY)).toBe(true);
  });

  test.each(["skip-changeset", "bug", "dependencies", "phoebe"])("%s is not", (label) => {
    expect(isControlLabel(label, POLICY)).toBe(false);
  });
});

describe("issues: set_pr_description", () => {
  test("records the title and body for the engine and writes nothing", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    const text = await run("set_pr_description", {
      title: "Fix the widget",
      body: "Closes #7\n\nIt works now.",
    });
    expect(outcome.prDescription).toEqual({
      title: "Fix the widget",
      body: "Closes #7\n\nIt works now.",
    });
    expect(writes).toEqual([]);
    expect(text).toMatch(/engine pushes/);
  });

  test("a later call replaces the earlier one", async () => {
    const { github } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    await run("set_pr_description", { title: "One", body: "a" });
    await run("set_pr_description", { title: "Two", body: "b" });
    expect(outcome.prDescription).toEqual({ title: "Two", body: "b" });
  });

  const stop = (over: Record<string, unknown> = {}) => ({
    path: "src/widget.ts",
    line: 12,
    note: "Retries stop at three, since the API locks out after four.",
    ...over,
  });

  test("records a tour's stops in the order given", async () => {
    const { github } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    await run("set_pr_description", {
      title: "One",
      body: "a",
      tour: [stop({ path: "src/b.ts", line: 3 }), stop({ path: "src/a.ts", line: 90 })],
    });
    expect(outcome.prDescription?.tour?.map(({ path, line }) => [path, line])).toEqual([
      ["src/b.ts", 3],
      ["src/a.ts", 90],
    ]);
  });

  test("keeps a stop's path exactly as given, spaces and all", async () => {
    const { github } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    await run("set_pr_description", {
      title: "One",
      body: "a",
      tour: [stop({ path: "src/widget.ts ", note: "  Spaced.  " })],
    });
    expect(outcome.prDescription?.tour).toEqual([
      { path: "src/widget.ts ", line: 12, note: "Spaced." },
    ]);
  });

  test("records the labels for the engine to add", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("dependencies", ISSUE, github);
    await run("set_pr_description", { title: "t", body: "b", labels: [" skip-changeset "] });
    expect(outcome.prDescription).toEqual({ title: "t", body: "b", labels: ["skip-changeset"] });
    expect(writes).toEqual([]);
  });

  test("takes eight stops and refuses nine, naming the limit", async () => {
    const { github } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    const call = run("set_pr_description", {
      title: "t",
      body: "b",
      tour: Array.from({ length: 9 }, () => stop()),
    });
    await expect(call).rejects.toThrow("9 stops. The limit is 8");
    await expect(call).rejects.toBeInstanceOf(UnitToolRefusal);
    expect(outcome.prDescription).toBeNull();
    await run("set_pr_description", {
      title: "t",
      body: "b",
      tour: Array.from({ length: 8 }, () => stop()),
    });
    expect(outcome.prDescription).toMatchObject({ tour: { length: 8 } });
  });

  test("the schema takes a stop only with a path, a whole line number and a note", () => {
    const { github } = fakeGitHub({});
    const schema = toolsFor("issues", ISSUE, github).tools.get("set_pr_description")!.inputSchema;
    const problems = (tour: unknown) => checkToolArguments({ title: "t", body: "b", tour }, schema);
    expect(problems([stop()])).toEqual([]);
    expect(problems([{ path: "a.ts", line: 1 }])).toEqual(["arguments.tour[0].note is required"]);
    expect(problems([stop({ line: 1.5 })])[0]).toMatch(/line must be integer/);
    expect(problems([stop({ end_line: 3 })])[0]).toMatch(/end_line is not a known argument/);
  });

  test.each([
    [{ title: "t", body: "b", tour: [stop({ path: " " })] }, /tour\[0\]\.path must not be empty/],
    [{ title: "t", body: "b", tour: [stop({ path: "a\nb.ts" })] }, /tour\[0\]\.path must be one/],
    [
      { title: "t", body: "b", tour: [stop(), stop({ note: "a\nb" })] },
      /tour\[1\]\.note must be one/,
    ],
    [{ title: "t", body: "b", tour: [stop({ note: "Fixes #8" })] }, /would close another ticket/],
    [{ title: "t", body: "b", tour: [stop({ note: "<!-- phoebe-blocked -->" })] }, /marker/],
    [{ title: "t", body: "b", labels: ["ok", " "] }, /labels\[1\] must not be empty/],
    [{ title: "t", body: "b", labels: ["ready-for-agent"] }, /control labels/],
    [{ title: "two\nlines", body: "b" }, /one line/],
    [{ title: " ", body: "b" }, /title must not be empty/],
    [{ title: "t", body: "Fixes #8" }, /would close another ticket/],
    [{ title: "t", body: "closes other/repo#7" }, /would close another ticket/],
    [{ title: "t", body: "x\n<!-- phoebe-blocked -->" }, /marker/],
  ])("refuses %j", async (args, reason) => {
    const { github } = fakeGitHub({});
    const { outcome, run } = toolsFor("issues", ISSUE, github);
    const call = run("set_pr_description", args);
    await expect(call).rejects.toThrow(reason);
    await expect(call).rejects.toBeInstanceOf(UnitToolRefusal);
    expect(outcome.prDescription).toBeNull();
  });

  test("closing references to the unit's own issue pass, in any spelling", () => {
    for (const body of ["Closes #7", "fixes: #7", "Resolved acme/widgets#7", "See #8"]) {
      expect(() => checkClosingReferences(body, "acme/widgets", 7)).not.toThrow();
    }
  });
});

describe("issues and research: mark_blocked_by", () => {
  test("appends a Blocked by line to the bound issue and posts the reason", async () => {
    const { github, writes, issues } = fakeGitHub({
      issues: { 7: anIssue(7, { body: "Do it." }), 3: anIssue(3) },
    });
    const { run } = toolsFor("issues", ISSUE, github);
    const text = await run("mark_blocked_by", {
      issue_number: 3,
      reason: "Needs the API from #3.",
    });
    expect(issues.get(7)!.body).toBe("Do it.\n\nBlocked by #3\n");
    expect(writes).toEqual(["edit #7", "comment #7 Needs the API from #3."]);
    expect(text).toMatch(/blocked by #3/);
  });

  test("leaves a body that already names the blocker alone", async () => {
    const { github, writes } = fakeGitHub({
      issues: { 7: anIssue(7, { body: "Blocked by  #3" }), 3: anIssue(3) },
    });
    const { run } = toolsFor("research", ISSUE, github);
    await run("mark_blocked_by", { issue_number: 3, reason: "r" });
    expect(writes).toEqual(["comment #7 r"]);
  });

  test("refuses the issue itself, a pull request, and a pattern that cannot read the line", async () => {
    const { github, writes } = fakeGitHub({
      issues: { 7: anIssue(7), 4: anIssue(4, { isPullRequest: true }), 3: anIssue(3) },
    });
    const { run } = toolsFor("issues", ISSUE, github);
    await expect(run("mark_blocked_by", { issue_number: 7, reason: "r" })).rejects.toThrow(
      /cannot block itself/,
    );
    await expect(run("mark_blocked_by", { issue_number: 4, reason: "r" })).rejects.toThrow(
      /pull request/,
    );
    const strict = kindUnitTools({
      kind: "issues",
      target: ISSUE,
      github,
      outcome: emptyUnitToolOutcome(),
      policy: { ...POLICY, blockedByPattern: String.raw`Depends on #(\d+)` },
    }).find((tool) => tool.name === "mark_blocked_by")!;
    await expect(
      strict.handler({ issue_number: 3, reason: "r" }, ctxFor(ISSUE, "issues")),
    ).rejects.toThrow(/blockedByPattern/);
    expect(writes).toEqual([]);
  });
});

describe("comment_on_unit", () => {
  test("posts on the bound issue or PR", async () => {
    const { github, writes } = fakeGitHub({});
    await toolsFor("conflicts", PR, github).run("comment_on_unit", { body: "Could not merge." });
    await toolsFor("issues", ISSUE, github).run("comment_on_unit", { body: "Note." });
    expect(writes).toEqual(["comment #9 Could not merge.", "comment #7 Note."]);
  });

  test("refuses a comment that carries an engine marker", async () => {
    const { github, writes } = fakeGitHub({});
    await expect(
      toolsFor("checks", PR, github).run("comment_on_unit", {
        body: "<!-- phoebe-checks-fail: abc -->",
      }),
    ).rejects.toThrow(/marker/);
    expect(writes).toEqual([]);
  });
});

describe("compareAndSwapIssueBody", () => {
  test("writes when nothing moved, and confirms the edit stuck", async () => {
    const { github, writes, reads } = fakeGitHub({ issues: { 5: anIssue(5, { body: "a" }) } });
    const result = await compareAndSwapIssueBody({
      github,
      issueNumber: 5,
      signal: new AbortController().signal,
      transform: (body) => (body.endsWith("+") ? null : `${body}+`),
    });
    expect(result).toBe("written");
    expect(writes).toEqual(["edit #5"]);
    expect(reads.count).toBe(3);
  });

  test("starts over when the body changes between the two reads, and keeps the other edit", async () => {
    const fake = fakeGitHub({ issues: { 5: anIssue(5, { body: "a" }) } });
    fake.reads.before.push(
      () => {},
      () => fake.issues.set(5, { ...fake.issues.get(5)!, body: "a\nother" }),
    );
    await compareAndSwapIssueBody({
      github: fake.github,
      issueNumber: 5,
      signal: new AbortController().signal,
      transform: (body) => (body.endsWith("+") ? null : `${body}+`),
    });
    expect(fake.issues.get(5)!.body).toBe("a\nother+");
    expect(fake.writes).toEqual(["edit #5"]);
  });

  test("gives up after its tries without writing over a body that never holds still", async () => {
    const fake = fakeGitHub({ issues: { 5: anIssue(5, { body: "a" }) } });
    let n = 0;
    for (let i = 0; i < 20; i++) {
      fake.reads.before.push(() => {
        n += 1;
        fake.issues.set(5, { ...fake.issues.get(5)!, body: `a${n}` });
      });
    }
    await expect(
      compareAndSwapIssueBody({
        github: fake.github,
        issueNumber: 5,
        signal: new AbortController().signal,
        transform: (body) => `${body}+`,
      }),
    ).rejects.toThrow(/kept changing/);
    expect(fake.writes).toEqual([]);
  });

  test("starts over when the edit was overwritten before the confirming read", async () => {
    const fake = fakeGitHub({ issues: { 5: anIssue(5, { body: "a" }) } });
    fake.reads.before.push(
      () => {},
      () => {},
      () => fake.issues.set(5, { ...fake.issues.get(5)!, body: "b" }),
    );
    await compareAndSwapIssueBody({
      github: fake.github,
      issueNumber: 5,
      signal: new AbortController().signal,
      transform: (body) => (body.endsWith("+") ? null : `${body}+`),
    });
    expect(fake.issues.get(5)!.body).toBe("b+");
    expect(fake.writes).toEqual(["edit #5", "edit #5"]);
  });
});

describe("appendDecisionPointer", () => {
  const url = "https://github.com/acme/widgets/issues/7";
  const pointer = `- [Q](${url}) — yes`;

  test("adds the pointer as the last line of the section", () => {
    const body = "## Goal\n\nShip.\n\n## Decisions so far\n\n- [A](x) — a\n\n## Notes\n\nn";
    expect(appendDecisionPointer(body, pointer, url)).toBe(
      `## Goal\n\nShip.\n\n## Decisions so far\n\n- [A](x) — a\n${pointer}\n\n## Notes\n\nn`,
    );
  });

  test("fills an empty section, and keeps CRLF line ends", () => {
    expect(appendDecisionPointer("## Decisions so far\r\n## Notes", pointer, url)).toBe(
      `## Decisions so far\r\n\r\n${pointer}\r\n## Notes`,
    );
  });

  test("creates the section when the map has none", () => {
    expect(appendDecisionPointer("Map.\n", pointer, url)).toBe(
      `Map.\n\n## Decisions so far\n\n${pointer}\n`,
    );
  });

  test("is null once a line links the ticket", () => {
    expect(appendDecisionPointer(`## Decisions so far\n\n${pointer}`, "- other", url)).toBeNull();
    expect(appendDecisionPointer(`## Decisions so far\n\n- [x](${url}0)`, pointer, url)).not.toBe(
      null,
    );
  });
});

describe("research: resolve_research", () => {
  const MAP = 50;
  function researchGitHub(mapLabels = ["wayfinder:map"]) {
    return fakeGitHub({
      issues: {
        7: anIssue(7, { title: "Which [API] to call?" }),
        [MAP]: anIssue(MAP, { labels: mapLabels, body: "## Decisions so far\n\n- [A](a) — a" }),
      },
    });
  }

  test("comments, appends the pointer to the map, then closes the ticket", async () => {
    const { github, writes, issues } = researchGitHub();
    const text = await toolsFor("research", ISSUE, github).run("resolve_research", {
      map_issue_number: MAP,
      answer: "Use v2. Source: docs.",
      gist: "use v2",
    });
    expect(writes).toEqual(["comment #7 Use v2. Source: docs.", `edit #${MAP}`, "close #7"]);
    expect(issues.get(MAP)!.body).toBe(
      "## Decisions so far\n\n- [A](a) — a\n" +
        "- [Which \\[API\\] to call?](https://github.com/acme/widgets/issues/7) — use v2",
    );
    expect(text).toMatch(/closed it/);
  });

  test("leaves the ticket open for the PR when a doc was committed", async () => {
    const { github, writes } = researchGitHub();
    await toolsFor("research", ISSUE, github).run("resolve_research", {
      map_issue_number: MAP,
      answer: "See docs/research/x.md.",
      gist: "use v2",
      committed_doc: true,
    });
    expect(writes).toEqual(["comment #7 See docs/research/x.md.", `edit #${MAP}`]);
  });

  test("refuses a target that is not a wayfinder map, writing nothing", async () => {
    const { github, writes } = researchGitHub(["bug"]);
    const { run } = toolsFor("research", ISSUE, github);
    await expect(
      run("resolve_research", { map_issue_number: MAP, answer: "a", gist: "g" }),
    ).rejects.toThrow(/wayfinder:map/);
    await expect(
      run("resolve_research", { map_issue_number: 7, answer: "a", gist: "g" }),
    ).rejects.toThrow(/its own map/);
    expect(writes).toEqual([]);
  });

  test("a map that never holds still leaves the ticket open and says so", async () => {
    const fake = researchGitHub();
    let n = 0;
    fake.reads.before.push(
      () => {},
      () => {},
      ...Array.from({ length: 20 }, () => () => {
        n += 1;
        fake.issues.set(MAP, { ...fake.issues.get(MAP)!, body: `## Decisions so far\n\n- ${n}` });
      }),
    );
    await expect(
      toolsFor("research", ISSUE, fake.github).run("resolve_research", {
        map_issue_number: MAP,
        answer: "a",
        gist: "g",
      }),
    ).rejects.toThrow(/still open/);
    expect(fake.writes).toEqual(["comment #7 a"]);
  });
});

describe("reviews tools", () => {
  const threads = [aThread("T1"), aThread("T2", { isResolved: true, line: null })];

  test("list_review_threads lists the unresolved threads unless asked for all", async () => {
    const { github } = fakeGitHub({ threads });
    const { run, tools } = toolsFor("reviews", PR, github);
    const open = await run("list_review_threads");
    expect(open).toContain("thread T1 — src/a.ts:3");
    expect(open).toContain("--- bob at 2026-12-01T00:00:00Z\nfix T1");
    expect(open).not.toContain("T2");
    const all = await run("list_review_threads", { include_resolved: true });
    expect(all).toContain("thread T2 — src/a.ts (was line 3) [resolved]");
    expect(tools.get("list_review_threads")!.timeoutMs).toBe(30_000);
  });

  test("reply and resolve act only on a thread of the bound PR", async () => {
    const { github, writes } = fakeGitHub({ threads });
    const { run } = toolsFor("reviews", PR, github);
    await run("reply_to_review_thread", { thread_id: "T1", body: "I disagree." });
    await run("resolve_review_thread", { thread_id: "T1" });
    expect(await run("resolve_review_thread", { thread_id: "T2" })).toMatch(/already resolved/);
    await expect(run("resolve_review_thread", { thread_id: "ELSEWHERE" })).rejects.toThrow(
      /not on PR #9/,
    );
    await expect(
      run("reply_to_review_thread", { thread_id: "ELSEWHERE", body: "x" }),
    ).rejects.toThrow(/not on PR #9/);
    expect(writes).toEqual(["reply T1 I disagree.", "resolve T1"]);
  });

  test("finish_review posts the success summary and records a handled run", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("reviews", PR, github);
    await run("finish_review", { status: "handled", fixed: 2, challenged: 1, skipped: 0 });
    expect(outcome.review).toEqual({ handled: true });
    expect(writes).toEqual([
      "comment #9 ## Review feedback handled\n\n**Fixed:** 2 thread(s)\n" +
        "**Challenged:** 1 thread(s) — see inline replies\n" +
        "**Skipped:** 0 thread(s) (already addressed / not actionable)",
    ]);
    await expect(run("finish_review", { status: "handled" })).rejects.toThrow(/already called/);
  });

  test("finish_review not_handled needs notes and posts the failure heading", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("reviews", PR, github);
    await expect(run("finish_review", { status: "not_handled" })).rejects.toThrow(/notes/);
    expect(outcome.review).toBeNull();
    await run("finish_review", { status: "not_handled", notes: "The gate stayed red." });
    expect(outcome.review).toEqual({ handled: false });
    expect(writes).toEqual([`comment #9 ${REVIEWS_FAILURE_HEADING}\n\nThe gate stayed red.`]);
  });
});

describe("checks tools", () => {
  test("retitle_pr retitles the bound PR with one line", async () => {
    const { github, writes } = fakeGitHub({});
    const { run } = toolsFor("checks", PR, github);
    await run("retitle_pr", { title: "fix: stop the crash" });
    await expect(run("retitle_pr", { title: "a\nb" })).rejects.toThrow(/one line/);
    expect(writes).toEqual(["retitle #9 fix: stop the crash"]);
  });

  test("add_pr_label adds a policy label and refuses every control label", async () => {
    const { github, writes } = fakeGitHub({});
    const { run } = toolsFor("checks", PR, github);
    await run("add_pr_label", { label: "skip-changeset" });
    for (const label of ["processing", "ready-for-agent", "phoebe:paused", "wayfinder:map"]) {
      const call = run("add_pr_label", { label });
      await expect(call).rejects.toThrow(/control labels/);
      await expect(call).rejects.toBeInstanceOf(UnitToolRefusal);
    }
    expect(writes).toEqual(["label #9 skip-changeset"]);
  });

  test("rerun_failed_check reruns a run on the PR head once per workflow run", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("checks", PR, github);
    expect(await run("rerun_failed_check", { check_run_id: 11 })).toMatch(/workflow run 110/);
    await expect(run("rerun_failed_check", { check_run_id: 11 })).rejects.toThrow(/already rerun/);
    await run("rerun_failed_check", { check_run_id: 12 });
    await expect(run("rerun_failed_check", { check_run_id: 666 })).rejects.toThrow(
      /not on PR #9's head/,
    );
    expect(writes).toEqual(["rerun 110", "rerun 120"]);
    expect(outcome.reranWorkflowRuns).toEqual([110, 120]);
  });

  describe("a rerun GitHub did not accept", () => {
    const failure = (stderr: string) =>
      Object.assign(new Error(`gh api failed: ${stderr}`), { stderr });
    const refused = failure("gh: Resource not accessible by personal access token (HTTP 403)");
    const limited = failure("gh: API rate limit exceeded for user ID 1. (HTTP 403)");

    function failingOnce(error: Error) {
      const { github, writes } = fakeGitHub({});
      let failed = false;
      const rerunFailedJobs: UnitToolGitHub["rerunFailedJobs"] = async (runId, signal) => {
        if (failed) return github.rerunFailedJobs(runId, signal);
        failed = true;
        throw error;
      };
      return { github: { ...github, rerunFailedJobs }, writes };
    }

    test("a permission refusal says nothing was rerun and links the workflow run", async () => {
      const { run } = toolsFor("checks", PR, failingOnce(refused).github);
      const call = run("rerun_failed_check", { check_run_id: 11 });
      await expect(call).rejects.toBeInstanceOf(UnitToolRefusal);
      await expect(call).rejects.toThrow(/this token cannot rerun jobs/);
      await expect(call).rejects.toThrow(/Nothing was rerun, and trying again will not help/);
      await expect(call).rejects.toThrow("https://github.com/acme/widgets/actions/runs/110");
    });

    test("a rate limit keeps its own message", async () => {
      const { run } = toolsFor("checks", PR, failingOnce(limited).github);
      const call = run("rerun_failed_check", { check_run_id: 11 });
      await expect(call).rejects.toBe(limited);
    });

    test.each([
      ["permission refusal", refused],
      ["rate limit", limited],
    ])("a %s does not use up the rerun", async (_name, error) => {
      const { github, writes } = failingOnce(error);
      const { outcome, run } = toolsFor("checks", PR, github);
      await expect(run("rerun_failed_check", { check_run_id: 11 })).rejects.toThrow();
      expect(outcome.reranWorkflowRuns).toEqual([]);
      await run("rerun_failed_check", { check_run_id: 11 });
      await expect(run("rerun_failed_check", { check_run_id: 11 })).rejects.toThrow(
        /already rerun/,
      );
      expect(writes).toEqual(["rerun 110"]);
    });

    test.each([
      ["lost answer", new Error("timed out")],
      ["server error", failure("gh: Server Error (HTTP 502)")],
    ])("a %s blocks another request without counting a rerun", async (_name, error) => {
      const { github, writes } = failingOnce(error);
      const { outcome, run } = toolsFor("checks", PR, github);
      await expect(run("rerun_failed_check", { check_run_id: 11 })).rejects.toThrow(
        /did not confirm .* may have started/,
      );
      await expect(run("rerun_failed_check", { check_run_id: 11 })).rejects.toThrow(
        /has not confirmed it/,
      );
      expect(writes).toEqual([]);
      expect(outcome.reranWorkflowRuns).toEqual([]);
    });

    test("two calls at once for one workflow run ask GitHub once", async () => {
      const { github, writes } = fakeGitHub({});
      const { run } = toolsFor("checks", PR, github);
      const both = await Promise.allSettled([
        run("rerun_failed_check", { check_run_id: 11 }),
        run("rerun_failed_check", { check_run_id: 11 }),
      ]);
      expect(both.map((call) => call.status)).toEqual(["fulfilled", "rejected"]);
      expect(writes).toEqual(["rerun 110"]);
    });
  });

  test("the rerun cap holds across agent runs in one unit", async () => {
    const { github } = fakeGitHub({});
    const outcome = emptyUnitToolOutcome();
    const tool = () =>
      kindUnitTools({ kind: "checks", target: PR, github, outcome, policy: POLICY }).find(
        (t) => t.name === "rerun_failed_check",
      )!;
    await tool().handler({ check_run_id: 11 }, ctxFor(PR, "checks"));
    await expect(tool().handler({ check_run_id: 11 }, ctxFor(PR, "checks"))).rejects.toThrow(
      /already rerun/,
    );
  });

  test("file_baseline_failure_issue opens one unlabelled issue per unit", async () => {
    const { github, writes } = fakeGitHub({});
    const { outcome, run } = toolsFor("checks", PR, github);
    expect(await run("file_baseline_failure_issue", { title: "lint red", body: "on main" })).toBe(
      "Opened #100: https://github.com/acme/widgets/issues/100",
    );
    await expect(
      run("file_baseline_failure_issue", { title: "another", body: "b" }),
    ).rejects.toThrow(/already filed/);
    expect(writes).toEqual(["create lint red\non main\n\nFound by Phoebe while working PR #9."]);
    expect(outcome.baselineIssueFiled).toBe(true);
  });

  test("conflicts shares the one-issue cap through its unit's outcome", async () => {
    const { github } = fakeGitHub({});
    const { run } = toolsFor("conflicts", PR, github);
    await run("file_baseline_failure_issue", { title: "t", body: "b" });
    await expect(run("file_baseline_failure_issue", { title: "t", body: "b" })).rejects.toThrow(
      /already filed/,
    );
  });
});
