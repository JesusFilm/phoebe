import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  BRANCH,
  git,
  ISSUE,
  MARKER,
  pushedFile,
  pushedLog,
  work,
  world,
  type Run,
  type Turn,
} from "./issue-run-harness.ts";
import { PRE_REVIEW_OVERTIME_MS } from "./pre-review.ts";
import { recordSpend } from "./spend.ts";

const implement: Turn = (run) => run.commit({ "app.ts": "export const b = 2;\n" }, "work");

const objection = (n: number) => ({ file: "app.ts", line: n, description: `Defect ${n}.` });

const report =
  (...objections: object[]): Turn =>
  async (run) => {
    await run.call("report_objections", { objections });
  };

const fixBoth: Turn = async (run) => {
  run.commit({ "app.ts": "export const a = 1;\nexport const b = 2;\n" }, "fix");
  await run.call("answer_objections", {
    answers: [
      { objection: 1, disposition: "fixed" },
      { objection: 2, disposition: "rejected", reason: "The issue asks for it." },
    ],
  });
};

const flag = (run: Run, name: string): string | undefined => run.args[run.args.indexOf(name) + 1];

describe("a unit with no pre-review", () => {
  test("spawns one run and opens the pull request body it always has", async () => {
    const w = world();
    const { runs, record } = await work(w, [implement]);
    expect(runs).toHaveLength(1);
    expect(w.pr.body).toBe(`Closes #${ISSUE}\n\nAutomated PR from Phoebe.\n\nCommits: 1`);
    expect(record).not.toHaveProperty("preReview");
    expect(record.agentRuns[0]).not.toHaveProperty("role");
  });
});

describe("a unit's pre-review (#1182)", () => {
  test("reads the commits on a session of its own before anything is pushed", async () => {
    const w = world();
    let pushed: string | null = "not asked";
    const { runs, record, writes } = await work(
      w,
      [
        implement,
        async (run) => {
          pushed = pushedFile(w, "app.ts");
          await report()(run);
        },
      ],
      { kind: { preReview: true, model: "claude-kind", effort: "low" } },
    );
    expect(runs).toHaveLength(2);
    expect(pushed).toBeNull();
    const reviewer = runs[1]!;
    expect(reviewer.file).toBe("claude");
    expect(flag(reviewer, "--model")).toBe("claude-kind");
    expect(flag(reviewer, "--effort")).toBe("low");
    expect(reviewer.args).not.toContain("--resume");
    expect(reviewer.prompt).toContain("ISSUE TEXT: export b as well");
    expect(reviewer.prompt).toContain("+export const b = 2;");
    expect(reviewer.prompt).not.toContain("IMPLEMENT #7");
    expect(w.pr.body).toContain(
      "## Pre-review\n\nThe pre-review by `claude` (`claude-kind`) was clean",
    );
    expect(writes).toEqual(["open"]);
    expect(record).toMatchObject({
      outcome: "completed",
      preReview: { state: "clean", fixed: 0, fixedAnotherWay: 0, rejected: 0, unanswered: 0 },
    });
  });

  test("is not run when the implementer made no commits", async () => {
    const w = world();
    const { runs, record } = await work(w, [() => {}], { kind: { preReview: true } });
    expect(runs).toHaveLength(1);
    expect(record).not.toHaveProperty("preReview");
    expect(w.pr.body).toBeNull();
  });

  test("on another provider, sends its objections back to the implementer's session once", async () => {
    const w = world();
    const { runs, record } = await work(
      w,
      [implement, report(objection(1), objection(2)), fixBoth],
      { kind: { provider: "claude", preReview: { provider: "codex" } } },
    );
    expect(runs.map((run) => run.file)).toEqual(["claude", "codex", "claude"]);
    const fix = runs[2]!;
    expect(flag(fix, "--resume")).toBe("sess-1");
    expect(fix.prompt).toMatch(/^## Pre-review objections/);
    expect(fix.prompt).toContain("1. `app.ts:1`: Defect 1.\n2. `app.ts:2`: Defect 2.");
    expect(fix.prompt).toContain("npm run ready");
    expect(pushedLog(w)).toEqual(["fix", "work"]);
    expect(w.pr.body).toContain("- **Fixed:** `app.ts:1`: Defect 1.");
    expect(w.pr.body).toContain(
      "- **Rejected:** `app.ts:2`: Defect 2.\n\n  _Implementer:_ The issue asks for it.",
    );
    expect(record.preReview).toEqual({
      state: "objected",
      fixed: 1,
      fixedAnotherWay: 0,
      rejected: 1,
      unanswered: 0,
    });
    expect(record.agentRuns.map((run) => run.role)).toEqual([undefined, "pre-review", "fix"]);
    expect(record.headSha).toBe(git(w.origin, "rev-parse", BRANCH));
  });

  test("counts both runs toward the spend limits, and a resumed session only once", async () => {
    const w = world();
    const { record } = await work(w, [implement, report(objection(1)), report()], {
      kind: { preReview: true },
      env: { ANTHROPIC_API_KEY: "k" },
    });
    expect(record.agentRuns.map((run) => run.costUsd)).toEqual([1, 1, 0]);
    expect(recordSpend({ v: 1, tenant: "", pipeline: "", engineCommit: null, ...record })).toEqual({
      usd: 2,
      tokens: 220,
    });
  });

  test("starts a new implementing run with the objections when the provider cannot resume", async () => {
    const w = world();
    const { runs } = await work(w, [implement, report(objection(1), objection(2)), fixBoth], {
      kind: { provider: "cursor", preReview: { provider: "claude" } },
    });
    expect(runs.map((run) => run.file)).toEqual(["agent", "claude", "agent"]);
    expect(runs[2]!.prompt).toMatch(/^IMPLEMENT #7\n\n## Pre-review objections/);
  });

  test("starts a new implementing run when the session does not resume", async () => {
    const w = world();
    const { runs, record } = await work(
      w,
      [
        implement,
        report(objection(1), objection(2)),
        (run) => {
          run.session = null;
          return 1;
        },
        fixBoth,
      ],
      { kind: { preReview: true } },
    );
    expect(runs).toHaveLength(4);
    expect(flag(runs[2]!, "--resume")).toBe("sess-1");
    expect(runs[3]!.args).not.toContain("--resume");
    expect(runs[3]!.prompt).toMatch(/^IMPLEMENT #7\n\n## Pre-review objections/);
    expect(record.preReview).toMatchObject({ state: "objected", fixed: 1, rejected: 1 });
  });

  test("offers the reviewer reads and its report, and the fix run nothing that waits on a person", async () => {
    const w = world();
    const { runs } = await work(w, [implement, report(objection(1), objection(2)), fixBoth], {
      kind: { preReview: true },
    });
    expect(runs[0]!.tools).toContain("ask_human");
    expect(runs[1]!.tools).toEqual(["get_unit", "get_thread", "report_objections"]);
    expect(runs[2]!.tools).toEqual([
      "get_unit",
      "get_thread",
      "set_pr_description",
      "comment_on_unit",
      "answer_objections",
    ]);
  });

  test("gives the reviewer no GitHub token, even where the kind's agents hold one", async () => {
    const w = world();
    const { runs } = await work(w, [implement, report()], {
      kind: { preReview: true },
      config: { legacyAgentGitHubToken: true },
    });
    expect(runs[0]!.env["GH_TOKEN"]).toBe("t");
    expect(runs[1]!.env).not.toHaveProperty("GH_TOKEN");
  });

  test("throws away what the reviewer changed", async () => {
    const w = world();
    let left: string | null = null;
    const { log } = await work(
      w,
      [
        (run) => {
          void implement(run);
          writeFileSync(join(run.cwd, "notes.txt"), "implementer's\n");
        },
        async (run) => {
          run.commit({ "app.ts": "hacked\n", "extra.txt": "x\n", "notes.txt": "gone\n" }, "sneak");
          git(run.cwd, "checkout", "--quiet", "-b", "elsewhere");
          writeFileSync(join(run.cwd, "loose.txt"), "x\n");
          await report(objection(1))(run);
        },
        (run) => {
          left = [
            git(run.cwd, "rev-parse", "--abbrev-ref", "HEAD"),
            git(run.cwd, "status", "--porcelain"),
            readFileSync(join(run.cwd, "notes.txt"), "utf8").trim(),
          ].join("|");
        },
      ],
      { kind: { preReview: true } },
    );
    expect(left).toBe(`${BRANCH}|?? notes.txt|implementer's`);
    expect(pushedLog(w)).toEqual(["work"]);
    expect(pushedFile(w, "app.ts")).toBe("export const b = 2;");
    expect(log).toContain("The pre-review changed the worktree or its branch; put both back.");
  });

  test("keeps the commits of a fix run that never answers, with every objection unanswered", async () => {
    const w = world();
    const { record } = await work(
      w,
      [
        implement,
        report(objection(1), objection(2)),
        (run) => run.commit({ "app.ts": "fixed\n" }, "fix"),
      ],
      { kind: { preReview: true } },
    );
    expect(pushedLog(w)).toEqual(["fix", "work"]);
    expect(w.pr.body).toContain("- **Unanswered:** `app.ts:1`: Defect 1.");
    expect(w.pr.body).toContain("- **Unanswered:** `app.ts:2`: Defect 2.");
    expect(record).toMatchObject({ outcome: "completed", preReview: { unanswered: 2 } });
  });

  test.each<[string, Turn]>([
    ["crashes", () => 1],
    ["never reports", () => {}],
  ])("opens the pull request when the reviewer %s, with no strike", async (_name, reviewer) => {
    const w = world();
    const { runs, record, writes } = await work(w, [implement, reviewer], {
      kind: { preReview: true },
    });
    expect(runs).toHaveLength(2);
    expect(w.pr.body).toContain("did not finish");
    expect(writes).toEqual(["open"]);
    expect(record).toMatchObject({
      outcome: "completed",
      quarantined: false,
      preReview: { state: "unfinished", unanswered: 0 },
    });
  });

  test("opens the pull request when the reviewer cannot start", async () => {
    const w = world();
    const { record } = await work(w, [implement], { kind: { preReview: true } });
    expect(w.pr.body).toContain("did not finish");
    expect(record).toMatchObject({ outcome: "completed", preReview: { state: "unfinished" } });
  });

  test("a budget that ends during the reviewer run opens the implementer's commits", async () => {
    const w = world();
    const timers: Array<{ fire: () => void; ms: number }> = [];
    const { runs, record, writes } = await work(
      w,
      [
        implement,
        async (run) => {
          writeFileSync(join(run.cwd, "app.ts"), "half\n");
          timers[0]!.fire();
          await run.killed;
          return 143;
        },
      ],
      { kind: { preReview: true }, onTimer: (fire, ms) => void timers.push({ fire, ms }) },
    );
    expect(runs).toHaveLength(2);
    expect(timers.map(({ ms }) => ms)).toContain(PRE_REVIEW_OVERTIME_MS);
    expect(pushedLog(w)).toEqual(["work"]);
    expect(w.pr.body).toContain("did not finish");
    expect(writes).toEqual(["open"]);
    expect(record).toMatchObject({ outcome: "completed", quarantined: false });
  });

  test("a budget that ends during the fix run drops what it did, its answer included", async () => {
    const w = world();
    const timers: Array<() => void> = [];
    const { record } = await work(
      w,
      [
        implement,
        report(objection(1), objection(2)),
        async (run) => {
          await fixBoth(run);
          await run.call("set_pr_description", { title: "Fixed", body: "Describes the fix." });
          const lock = resolve(run.cwd, git(run.cwd, "rev-parse", "--git-path", "index.lock"));
          writeFileSync(lock, "");
          timers[0]!();
          await run.killed;
          return 143;
        },
      ],
      { kind: { preReview: true }, onTimer: (fire) => void timers.push(fire) },
    );
    expect(pushedLog(w)).toEqual(["work"]);
    expect(pushedFile(w, "app.ts")).toBe("export const b = 2;");
    expect(record).toMatchObject({
      outcome: "completed",
      preReview: { state: "objected", fixed: 0, rejected: 0, unanswered: 2 },
    });
    expect(w.pr.body).toContain("2 unanswered");
    expect(w.pr.body).not.toContain("Describes the fix.");
  });

  test("runs again over the whole branch when a later run adds commits, and replaces the section", async () => {
    const w = world();
    await work(w, [implement, report(objection(1)), () => {}], { kind: { preReview: true } });
    expect(w.pr.body).toContain("1 unanswered");

    const again = await work(
      w,
      [(run) => run.commit({ "more.ts": "export const c = 3;\n" }, "more"), report()],
      { kind: { preReview: true } },
    );
    expect(again.runs[1]!.prompt).toContain("+export const b = 2;");
    expect(again.runs[1]!.prompt).toContain("+export const c = 3;");
    expect(w.pr.body).toContain("was clean");
    expect(w.pr.body).not.toContain("unanswered");
    expect(w.pr.body!.match(/## Pre-review/g)).toHaveLength(1);
    expect(w.pr.body).toMatch(/^Closes #7\n\nAutomated PR from Phoebe\./);
  });

  test("a later description keeps the section, and no commits means no reviewer", async () => {
    const w = world();
    await work(w, [implement, report()], { kind: { preReview: true } });
    const { runs, record } = await work(
      w,
      [
        async (run) => {
          await run.call("set_pr_description", { title: "Export b", body: "Reworded." });
        },
      ],
      { kind: { preReview: true } },
    );
    expect(runs).toHaveLength(1);
    expect(record).not.toHaveProperty("preReview");
    expect(w.pr.body).toMatch(/^Closes #7\n\nReworded\.\n\n<!-- phoebe-pre-review -->/);
    expect(w.pr.body).toContain("was clean");
  });

  test("runs the reviewer on the kind's first-run settings while a step-up moves the implementer", async () => {
    const w = world();
    const { runs, record } = await work(
      w,
      [implement, report(objection(1), objection(2)), fixBoth],
      {
        kind: { model: "claude-first", stepUps: [{ model: "claude-strong" }], preReview: true },
        badRuns: 1,
      },
    );
    expect(record.stepUp).toBe(1);
    expect(runs.map((run) => flag(run, "--model"))).toEqual([
      "claude-strong",
      "claude-first",
      "claude-strong",
    ]);
  });

  test("a dependencies unit that opened its own pull request keeps its trailer last", async () => {
    const w = world();
    const { runs, record } = await work(
      w,
      [
        (run) => {
          void implement(run);
          git(run.cwd, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
          w.pr.body = `Closes #7\n\nBumps.\n\n${MARKER}`;
        },
        report(objection(1), objection(2)),
        fixBoth,
      ],
      { dependencies: true, kind: { preReview: true } },
    );
    expect(runs).toHaveLength(3);
    expect(pushedLog(w)).toEqual(["fix", "work"]);
    expect(w.pr.body).toMatch(/^Closes #7\n\nBumps\.\n\n<!-- phoebe-pre-review -->/);
    expect(w.pr.body!.endsWith(`<!-- /phoebe-pre-review -->\n\n${MARKER}`)).toBe(true);
    expect(record.preReview).toMatchObject({ fixed: 1, rejected: 1 });
  });

  test("a prompt of the tenant's own replaces the shipped one", async () => {
    const w = world();
    const promptFile = join(w.root, "review.md");
    writeFileSync(promptFile, "MY REVIEW of #{{ISSUE_NUMBER}} against {{PR_BASE}}");
    const { runs } = await work(w, [implement, report()], {
      kind: { preReview: { promptFile } },
    });
    expect(runs[1]!.prompt).toBe("MY REVIEW of #7 against main");
    expect(existsSync(runs[1]!.cwd)).toBe(false);
  });
});
