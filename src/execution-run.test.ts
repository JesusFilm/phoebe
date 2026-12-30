import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vite-plus/test";
import { asBranchRef } from "./branded.ts";
import { inShell } from "./execution-backend.ts";
import { gitSubcommand } from "./git-auth.ts";
import { BRANCH, git, pushedLog, work, world, type Turn, type World } from "./issue-run-harness.ts";
import { derivePaths } from "./paths.ts";
import { COMMITLINT_TIMEOUT_MS } from "./pr-title.ts";
import { defineWorkKind } from "./work-kinds/definition.ts";

const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const noObjections: Turn = async (run) => {
  await run.call("report_objections", { objections: [] });
};

const isRunning = (pidFile: string): boolean => {
  try {
    return process.kill(Number(readFileSync(pidFile, "utf8")), 0);
  } catch {
    return false;
  }
};

describe("a unit's execution (#1299)", () => {
  test("starts the install, each prompt shell block and every agent run, then closes", async () => {
    const w = world();
    writeFileSync(join(w.root, "issue.md"), "IMPLEMENT !`echo the issue` ON !`echo main`");
    writeFileSync(join(w.root, "review.md"), "REVIEW !`echo the diff`");
    const { units, runs, record } = await work(w, [commit, noObjections], {
      config: { installCommand: "echo installing" },
      kind: {
        preReview: { provider: "claude", promptFile: join(w.root, "review.md") },
      },
    });
    expect(record.outcome).toBe("completed");
    expect(units).toHaveLength(1);
    const [unit] = units;
    expect(unit!.place).toMatchObject({ unit: record.unit });
    expect(unit!.closed).toBe(true);
    const commands = unit!.commands.filter(({ file }) => file !== "git");
    expect(commands.map(({ file, args }) => ({ file, args }))).toEqual([
      inShell("echo installing"),
      inShell("echo the issue"),
      inShell("echo main"),
      { file: runs[0]!.file, args: runs[0]!.args },
      inShell("echo the diff"),
      { file: runs[1]!.file, args: runs[1]!.args },
    ]);
    expect(new Set(unit!.commands.map(({ cwd }) => cwd))).toEqual(new Set([runs[0]!.cwd]));
    expect(runs.map(({ prompt }) => prompt)).toEqual([
      "IMPLEMENT the issue ON main",
      "REVIEW the diff",
    ]);
  });

  test("closes when the unit fails", async () => {
    const w = world();
    const { units, runs, record, log } = await work(w, [], {
      config: { installCommand: "echo broken; exit 9" },
    });
    expect(record).toMatchObject({ outcome: "failed", detail: expect.stringContaining("exit 9") });
    expect(log).toContain("broken");
    expect(runs).toEqual([]);
    expect(units.map(({ closed }) => closed)).toEqual([true]);
  });

  test("ends what the install left running once the unit is over, and not before", async () => {
    const w = world();
    const pidFile = join(w.root, "pid");
    const duringTheRun: boolean[] = [];
    const { record } = await work(
      w,
      [
        (run) => {
          duringTheRun.push(isRunning(pidFile));
          return commit(run);
        },
      ],
      { config: { installCommand: `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}` } },
    );
    expect(record.outcome).toBe("completed");
    expect(duringTheRun).toEqual([true]);
    await expect.poll(() => isRunning(pidFile), { timeout: 5_000 }).toBe(false);
  });

  test("a deadline that passes during the install ends the install", async () => {
    const w = world();
    const pidFile = join(w.root, "pid");
    const timers: Array<() => void> = [];
    const working = work(w, [], {
      config: { installCommand: `echo $$ > ${pidFile}; sleep 60; true` },
      onTimer: (fire) => void timers.push(fire),
    });
    await expect.poll(() => isRunning(pidFile), { timeout: 5_000 }).toBe(true);
    timers[0]!();
    const { units, runs, record } = await working;
    expect(record).toMatchObject({ outcome: "timed-out" });
    await expect.poll(() => isRunning(pidFile), { timeout: 5_000 }).toBe(false);
    await expect.poll(() => units[0]!.closed).toBe(true);
    expect(runs).toEqual([]);
  });

  test("a run stopped by its deadline still has its commits pushed", async () => {
    const w = world();
    const timers: Array<() => void> = [];
    const { units, record } = await work(
      w,
      [
        async (run) => {
          run.commit({ "b.ts": "export const b = 1;\n" }, "work");
          timers[0]!();
          await run.killed;
          return 143;
        },
      ],
      { onTimer: (fire) => void timers.push(fire) },
    );
    expect(record).toMatchObject({ outcome: "timed-out" });
    await vi.waitFor(() => expect(w.pr.body).not.toBeNull());
    expect(pushedLog(w)).toEqual(["work"]);
    await vi.waitFor(() => expect(units[0]!.closed).toBe(true));
  });
});

describe("git in a unit's checkout (#1301)", () => {
  type Work = Awaited<ReturnType<typeof work>>;
  const subcommands = (commands: readonly { args: readonly string[] }[]) =>
    new Set(commands.map(({ args }) => gitSubcommand(args)));
  const throughTheUnit = ({ units }: Work) =>
    subcommands(units[0]!.commands.filter(({ file }) => file === "git"));
  const byTheEngineInAWorktree = ({ engineGit }: Work, root: string) => {
    const { worktreesDir } = derivePaths("acme/widget", root);
    const inWorktree = (dir: string | undefined): boolean => dir?.startsWith(worktreesDir) === true;
    return subcommands(
      engineGit.filter(
        ({ args, cwd }) => inWorktree(cwd) || (args[0] === "-C" && inWorktree(args[1])),
      ),
    );
  };

  test("an issue run snapshots, puts back, counts and credits through the unit, and only pushes itself", async () => {
    const w = world();
    const meddle: Turn = async (run) => {
      run.commit({ "sneak.ts": "export {};\n" }, "sneak");
      await run.call("report_objections", { objections: [] });
    };
    const done = await work(w, [commit, meddle], {
      config: { creditIssueAuthor: true },
      kind: { preReview: true },
      env: { ANTHROPIC_API_KEY: "sk-test", GH_APP_PRIVATE_KEY: "app-key" },
      github: {
        issueAuthorLogin: () => "octocat",
        lookupUser: () => ({ login: "octocat", id: 583231, type: "User" }) as never,
      },
    });
    expect(done.record.outcome).toBe("completed");
    expect(done.log).toContain("changed the worktree or its branch; put both back");
    expect(pushedLog(w)).toEqual(["work"]);
    expect(git(w.origin, "log", "-1", "--format=%B", BRANCH)).toContain(
      "Co-authored-by: octocat <583231+octocat@users.noreply.github.com>",
    );
    expect(byTheEngineInAWorktree(done, w.root)).toEqual(new Set(["push"]));
    expect([...throughTheUnit(done)]).toEqual(
      expect.arrayContaining(["write-tree", "reset", "rev-list", "rebase"]),
    );
    for (const { env } of done.units[0]!.commands.filter(({ file }) => file === "git")) {
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("GH_APP_PRIVATE_KEY");
    }
  });

  test("a clean merge is pushed, and a conflicted one is aborted and reported", async () => {
    const w = world();
    const seed = join(w.root, "seed");
    git(w.root, "clone", "--quiet", w.origin, seed);
    const push = (branch: string, name: string, text: string): void => {
      git(seed, "checkout", "--quiet", "-B", branch, "origin/main");
      writeFileSync(join(seed, name), text);
      git(seed, "add", "-A");
      git(seed, "commit", "--quiet", "-m", branch);
      git(seed, "push", "--quiet", "origin", `HEAD:${branch}`);
    };
    push("phoebe/clean", "other.ts", "export {};\n");
    push("phoebe/clashing", "app.ts", "export const a = 2;\n");
    push("main", "app.ts", "export const a = 3;\n");
    const outcomes: string[] = [];
    const custom = defineWorkKind({
      name: "catch-up",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "scratch",
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
      run: async (_unit, ctx) => {
        ctx.origin.fetch();
        outcomes.push(await ctx.agent.cleanMerge(asBranchRef("phoebe/clean")));
        outcomes.push(await ctx.agent.cleanMerge(asBranchRef("phoebe/clashing")));
      },
    });
    const done = await work(w, [], { custom });
    expect(done.record.outcome).toBe("completed");
    expect(outcomes).toEqual(["pushed", "conflicted"]);
    expect(git(w.origin, "show", "phoebe/clean:app.ts")).toBe("export const a = 3;");
    expect(git(w.origin, "log", "--format=%s", "main..phoebe/clashing")).toBe("phoebe/clashing");
    expect(byTheEngineInAWorktree(done, w.root)).toEqual(new Set(["push"]));
    expect(throughTheUnit(done)).toEqual(new Set(["merge", "diff"]));
  });
});

function withCommitlint(w: World, script: string): string {
  const { repoDir } = derivePaths("acme/widget", w.root);
  writeFileSync(join(repoDir, "commitlint.config.js"), "module.exports = {};\n");
  writeFileSync(join(repoDir, ".gitignore"), "node_modules\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "--quiet", "-m", "chore: lint titles");
  git(repoDir, "push", "--quiet", "origin", "HEAD:main");
  const source = join(w.root, "commitlint");
  writeFileSync(source, `#!/bin/sh\n${script}\n`);
  return `mkdir -p node_modules/.bin && cp '${source}' node_modules/.bin/ && chmod +x node_modules/.bin/commitlint`;
}

const describing =
  (title: string): Turn =>
  async (run) => {
    run.commit({ "b.ts": "export const b = 1;\n" }, "feat: work");
    await run.call("set_pr_description", { title, body: "What it does." });
  };

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("a unit's title check (#1302)", () => {
  test("runs the checkout's own commitlint through the execution", async () => {
    const w = world();
    const installCommand = withCommitlint(w, "read title; test \"$title\" = 'chore: export b'");
    const titles: string[] = [];
    const { units, runs, log } = await work(w, [describing("feat: something else")], {
      config: { installCommand },
      github: {
        createPullRequest: (pr) => {
          titles.push(pr.title);
          return 70 as never;
        },
      },
    });
    const bin = join(runs[0]!.cwd, "node_modules", ".bin", "commitlint");
    expect(units[0]!.commands.filter(({ file }) => file === bin)).toHaveLength(2);
    expect(log).toContain('The agent\'s PR title "feat: something else" breaks the title rule');
    expect(titles).toEqual(["chore: export b"]);
  });

  const heldCommitlint = (w: World, turn: Turn = describing("feat: export b")) => {
    const [started, go] = [join(w.root, "started"), join(w.root, "go")];
    const installCommand = withCommitlint(
      w,
      `touch '${started}'; while [ ! -e '${go}' ]; do sleep 0.02; done`,
    );
    const timers: Array<{ fire: () => void; ms: number }> = [];
    const running = work(w, [turn], {
      config: { installCommand },
      onTimer: (fire, ms) => void timers.push({ fire, ms }),
    });
    return { started, go, timers, running };
  };

  test("a budget that ends during it still opens the pull request", async () => {
    const w = world();
    const { started, go, timers, running } = heldCommitlint(w);
    await until(() => existsSync(started));
    timers[0]!.fire();
    writeFileSync(go, "");
    const { record, writes } = await running;
    expect(timers.at(-1)!.ms).toBeGreaterThanOrEqual(COMMITLINT_TIMEOUT_MS);
    expect(record).toMatchObject({ outcome: "completed" });
    expect(writes).toContain("open");
    expect(pushedLog(w)).toEqual(["feat: work"]);
  });

  test("a unit that is over by the time it answers pushes nothing", async () => {
    const w = world();
    const { started, go, timers, running } = heldCommitlint(w);
    await until(() => existsSync(started));
    timers[0]!.fire();
    timers.at(-1)!.fire();
    const { record, writes } = await running;
    expect(record).toMatchObject({ outcome: "timed-out" });
    const { repoDir } = derivePaths("acme/widget", w.root);
    writeFileSync(go, "");
    await until(() => !git(repoDir, "worktree", "list").includes("issue-7"));
    expect(git(w.origin, "branch", "--list")).toBe("* main");
    expect(writes).not.toContain("open");
  });

  test("a unit that is over while an open PR's title is checked stops there", async () => {
    const w = world();
    w.pr.body = "Already open.";
    const { started, go, timers, running } = heldCommitlint(w, commit);
    await until(() => existsSync(started));
    timers[0]!.fire();
    timers.at(-1)!.fire();
    expect((await running).record).toMatchObject({ outcome: "timed-out" });
    const said = vi.spyOn(console, "log");
    const { repoDir } = derivePaths("acme/widget", w.root);
    writeFileSync(go, "");
    await until(() => !git(repoDir, "worktree", "list").includes("issue-7"));
    expect(said.mock.calls.join("\n")).not.toContain("Could not check PR #70's title");
    said.mockRestore();
  });
});
