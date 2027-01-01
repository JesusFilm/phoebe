import { WorktreeLeasedError } from "./worktree-lease.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { CANDIDATES_FILE } from "../kinds/dependencies/sources/agent.ts";
import { realSources } from "../kinds/dependencies/sources/assemble.ts";
import { runSources, type SourcesOutcome } from "../kinds/dependencies/sources/run.ts";
import { createDocUpdatesKind, DOC_UPDATES_PROMPT_FILE } from "../kinds/doc-updates/index.ts";
import { resolveDocUpdatesOptions } from "../kinds/doc-updates/options.ts";
import type { DocPrs } from "../kinds/doc-updates/prs.ts";
import { createObserverKind, OBSERVER_PROMPT_FILE } from "../kinds/observer/index.ts";
import { OBSERVER_OPTION_DEFAULTS } from "../kinds/observer/options.ts";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import { resolveConfig } from "./config-schema.ts";
import type { UnitRecord } from "./contracts/unit-record.ts";
import { inShell, OutsideUnitError } from "./execution-backend.ts";
import { gitSubcommand } from "./git-auth.ts";
import {
  BRANCH,
  clonesLeftIn,
  git,
  HARNESS_BACKENDS,
  leakedIntoClones,
  pushedLog,
  work,
  world,
  type Turn,
  type World,
} from "./issue-run-harness.ts";
import { derivePaths } from "./paths.ts";
import type { ProxyClient } from "./credential-proxy-client.ts";
import { COMMITLINT_TIMEOUT_MS } from "./pr-title.ts";
import { AGENT_STOP_MAX_MS } from "./providers/agent-process.ts";
import { openCloneStore } from "./runner/clone-store.ts";
import { connectToRunner } from "./runner/connect.ts";
import { runnerDir } from "./runner/runner-test-kit.ts";
import { startRunner } from "./runner/serve.ts";
import {
  defineWorkKind,
  type AnyWorkKindDefinition,
  type WorkKindRunCtx,
} from "./work-kinds/definition.ts";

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
    const commands = unit!.commands.filter(
      ({ file, args }) => file !== "git" && !args.some((arg) => arg.includes("index")),
    );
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

describe("a unit whose agents call the engine through a relay (#1311)", () => {
  const KEY = "a-real-provider-key";
  const proxyThat = (answer: "grants" | "refuses"): ProxyClient => ({
    mint: () =>
      Promise.resolve(
        answer === "grants" ? { token: "run-token", baseUrl: "http://127.0.0.1:4100" } : null,
      ),
    revoke: () => {},
  });

  async function runnerRelay() {
    const key = randomBytes(32);
    const runner = await startRunner({
      key,
      port: 0,
      log: () => {},
      clones: openCloneStore(runnerDir()),
    });
    onTestFinished(() => runner.close());
    const connection = await connectToRunner({ host: "127.0.0.1", port: runner.port, key });
    onTestFinished(() => connection.close());
    const place = { unit: { kind: "issues", id: "issue:7" }, workspace: "worktree" } as const;
    const { openRelay } = await connection.openUnit(place);
    const opened: Record<string, number>[] = [];
    return {
      opened,
      openRelay: async (targets: Parameters<typeof openRelay>[0]) => {
        const relay = await openRelay(targets);
        opened.push(relay.ports);
        return relay;
      },
    };
  }

  test("gives each agent run its own addresses, and the install and shell blocks none", async () => {
    const w = world();
    writeFileSync(join(w.root, "issue.md"), "IMPLEMENT !`echo the issue`");
    const { opened, openRelay } = await runnerRelay();
    const { units, runs, record } = await work(w, [commit, noObjections], {
      kind: { preReview: { provider: "claude" } },
      env: { ANTHROPIC_API_KEY: KEY },
      proxyClient: proxyThat("grants"),
      openRelay,
    });
    expect(record.outcome).toBe("completed");
    expect(opened).toHaveLength(2);
    const ports = opened.flatMap(({ model, mcp }) => [model, mcp]);
    expect(new Set(ports).size).toBe(4);
    expect(runs.map(({ tools }) => tools.length > 0)).toEqual([true, true]);
    expect(runs.map(({ env }) => env["ANTHROPIC_BASE_URL"])).toEqual(
      opened.map(({ model }) => `http://127.0.0.1:${model}/anthropic`),
    );
    expect(JSON.stringify(runs.map(({ env }) => env))).not.toContain(KEY);

    const others = units[0]!.commands.filter(({ file }) => file !== runs[0]!.file);
    expect(others.map(({ args }) => args.at(-1))).toEqual(
      expect.arrayContaining(["true", "echo the issue"]),
    );
    const said = JSON.stringify(others.map(({ args, env }) => [args, env]));
    for (const port of ports) expect(said).not.toContain(`:${port}`);
    for (const port of ports) {
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow("fetch failed");
    }
  });

  test("fails, without starting the agent, when the proxy issues no token", async () => {
    const { opened, openRelay } = await runnerRelay();
    const { runs, record } = await work(world(), [], {
      env: { ANTHROPIC_API_KEY: KEY },
      proxyClient: proxyThat("refuses"),
      openRelay,
    });
    expect(record).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("did not issue a token for claude"),
    });
    expect(runs).toEqual([]);
    expect(opened).toEqual([]);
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

describe("a custom kind's commands and files (#1305)", () => {
  const kindRunning = (
    run: (ctx: WorkKindRunCtx) => Promise<void>,
    more: Partial<Pick<AnyWorkKindDefinition, "workspace" | "requiredEnv">> = {},
  ): AnyWorkKindDefinition =>
    defineWorkKind({
      name: "mine",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "worktree",
      usesExecutionBackend: true,
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
      run: (_unit, ctx) => run(ctx),
      ...more,
    });

  test("a command runs in the workspace through the unit, and answers with how it ended", async () => {
    const ends: unknown[] = [];
    let dir = "";
    const custom = kindRunning(async (ctx) => {
      ends.push(
        await ctx.execution.run({ file: "cat", args: ["app.ts"] }),
        await ctx.execution.run({ ...inShell("cat; echo no >&2; exit 3"), input: "typed" }),
        await ctx.execution.run({ file: "pwd", args: ["-P"], cwd: ctx.workspace.scratch }),
      );
      dir = ctx.workspace.dir;
      await expect(ctx.execution.run({ file: "no-such-command" })).rejects.toThrow("ENOENT");
      await expect(
        ctx.execution.run({ file: "sleep", args: ["60"], timeoutMs: 20 }),
      ).rejects.toThrow("sleep took more than 0.02 seconds.");
    });
    const { record, units } = await work(world(), [], { custom });
    expect(record).toMatchObject({ outcome: "completed" });
    expect(ends).toEqual([
      { code: 0, stdout: "export const a = 1;\n", stderr: "" },
      { code: 3, stdout: "typed", stderr: "no\n" },
      { code: 0, stdout: expect.stringContaining("scratch"), stderr: "" },
    ]);
    expect(units[0]!.commands[0]).toMatchObject({ file: "cat", cwd: dir });
  });

  test("a command holds no credential the kind did not hand it", async () => {
    const custom = kindRunning(
      async (ctx) => {
        await ctx.execution.run({ file: "true" });
        await ctx.execution.run({ file: "true", env: { KIND_KEY: ctx.env["KIND_KEY"]! } });
      },
      { requiredEnv: ["KIND_KEY"] },
    );
    const env = { ANTHROPIC_API_KEY: "sk-test", KIND_KEY: "kind-key" };
    const { units } = await work(world(), [], { custom, env });
    const [plain, handed] = units[0]!.commands.filter(({ file }) => file === "true");
    for (const key of ["GH_TOKEN", "ANTHROPIC_API_KEY", "KIND_KEY"]) {
      expect(plain!.env).not.toHaveProperty(key);
    }
    expect(plain!.env).toHaveProperty("PATH");
    expect(handed!.env).toMatchObject({ KIND_KEY: "kind-key" });
  });

  test("files are read, written, listed and removed in the workspace and the scratch", async () => {
    const w = world();
    const custom = kindRunning(async ({ workspace, execution: { files } }) => {
      const notes = join(workspace.scratch, "notes");
      expect(String(await files.read(join(workspace.dir, "app.ts")))).toBe("export const a = 1;\n");
      await files.write(join(notes, "b.md"), "b");
      await files.write(join(notes, "a.md"), "a");
      expect(await files.list(notes)).toEqual([
        { name: "a.md", kind: "file" },
        { name: "b.md", kind: "file" },
      ]);
      await files.remove(join(notes, "a.md"));
      expect(await files.list(notes)).toEqual([{ name: "b.md", kind: "file" }]);
      expect(await files.read(join(notes, "a.md"))).toBeNull();
      await expect(files.read(join(w.root, "issue.md"))).rejects.toThrow(OutsideUnitError);
    });
    const { record } = await work(w, [], { custom });
    expect(record).toMatchObject({ outcome: "completed", detail: null });
  });

  test("the engine's workspace is refused, and a temporary folder is the unit's once opened", async () => {
    const custom = kindRunning(
      async ({ workspace, engineWorkspace, execution }) => {
        const { files } = execution;
        expect(await files.list(workspace.dir)).toContainEqual({ name: "app.ts", kind: "file" });
        for (const dir of [engineWorkspace!.dir, engineWorkspace!.scratch]) {
          await expect(files.list(dir)).rejects.toThrow(OutsideUnitError);
          await expect(files.write(join(dir, "app.ts"), "x")).rejects.toThrow(OutsideUnitError);
        }
        const made = await execution.openFolder({ temporary: "phoebe-kind-" });
        await files.write(join(made, "a.md"), "a");
        expect(String(await files.read(join(made, "a.md")))).toBe("a");
        await files.remove(made);
      },
      { workspace: "readonly" },
    );
    const { record } = await work(world(), [], { custom });
    expect(record).toMatchObject({ outcome: "completed", detail: null });
  });

  test("a kind can prepare the worktree a helper made before its agent starts", async () => {
    const w = world();
    git(w.origin, "branch", "phoebe/fix", "main");
    writeFileSync(join(w.root, "issue.md"), "FOLLOW THE PLAN");
    const custom = kindRunning((ctx) =>
      ctx.agent.prWorkflow({
        pr: { prNumber: asPrNumber(70), headRefName: asBranchRef("phoebe/fix") },
        promptArgs: {},
        beforeAgent: (dir) => ctx.execution.files.write(join(dir, "plan.md"), "the plan"),
        onResult: () => {},
      }),
    );
    const seen: string[] = [];
    const readPlan: Turn = async (run) =>
      void seen.push(readFileSync(join(run.cwd, "plan.md"), "utf8"));
    const { record } = await work(w, [readPlan], { custom });
    expect(record).toMatchObject({ outcome: "completed", detail: null });
    expect(seen).toEqual(["the plan"]);
  });

  test("the unit's deadline kills a command and refuses later writes, not removals", async () => {
    const w = world();
    const pidFile = join(w.root, "pid");
    const timers: Array<() => void> = [];
    const after: unknown[] = [];
    const custom = kindRunning(
      async ({ execution, workspace }) => {
        const left = join(workspace.scratch, "left.md");
        await execution.run(inShell(`echo $$ > ${pidFile}; sleep 60; true`)).catch((error) => {
          after.push(error);
        });
        await execution.files.write(left, "late").catch((error) => after.push(error));
        await execution.files.remove(left);
        after.push("removed");
      },
      { workspace: "scratch" },
    );
    const working = work(w, [], { custom, onTimer: (fire) => void timers.push(fire) });
    await expect.poll(() => isRunning(pidFile), { timeout: 5_000 }).toBe(true);
    timers[0]!();
    const { record, units } = await working;
    expect(record).toMatchObject({ outcome: "timed-out" });
    await expect.poll(() => isRunning(pidFile), { timeout: 5_000 }).toBe(false);
    await expect.poll(() => units[0]!.closed).toBe(true);
    expect(after).toEqual([expect.any(Error), expect.any(Error), "removed"]);
  });

  test("a kind that declares nothing runs on the local backend as before", async () => {
    const custom = kindRunning(async ({ workspace }) => {
      writeFileSync(join(workspace.scratch, "own.md"), "node:fs still works");
      expect(readFileSync(join(workspace.dir, "app.ts"), "utf8")).toContain("a = 1");
    });
    delete custom.usesExecutionBackend;
    const { record } = await work(world(), [], { custom });
    expect(record).toMatchObject({ outcome: "completed" });
  });
});

describe("a checkout a kind asks for (#1347)", () => {
  const PROPOSAL = "phoebe/observer/fix";
  const ASIDE = "phoebe/observer/other";
  const kindWorking = (run: (ctx: WorkKindRunCtx) => Promise<void>): AnyWorkKindDefinition =>
    defineWorkKind({
      name: "mine",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "readonly",
      usesExecutionBackend: true,
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
      run: (_unit, ctx) => run(ctx),
    });
  const commitIn = async (ctx: WorkKindRunCtx, dir: string, text: string): Promise<void> => {
    await ctx.execution.files.write(join(dir, "notes.md"), text);
    for (const args of [
      ["add", "--all"],
      ["commit", "--quiet", "-m", text],
    ]) {
      expect(await ctx.execution.run({ file: "git", args, cwd: dir })).toMatchObject({ code: 0 });
    }
  };

  test("the engine pushes what the kind committed there, over what the branch held", async () => {
    const w = world();
    git(w.origin, "branch", PROPOSAL, "main");
    const dirs: string[] = [];
    const custom = kindWorking(async (ctx) => {
      for (const text of ["first", "second"]) {
        const answer = await ctx.agent.withCheckout(async ({ dir, push }) => {
          dirs.push(dir);
          await commitIn(ctx, dir, text);
          await push(PROPOSAL);
          return text;
        });
        expect(answer).toBe(text);
      }
    });
    const { record, units, engineGit } = await work(w, [], { custom });
    expect(record).toMatchObject({ outcome: "completed", detail: null });
    expect(git(w.origin, "log", "--format=%s", `main..${PROPOSAL}`)).toBe("second");
    expect(git(w.origin, "show", `${PROPOSAL}:notes.md`)).toBe("second");

    const inCheckouts = engineGit.filter(({ cwd }) => cwd !== undefined && dirs.includes(cwd));
    expect(inCheckouts.map(({ args }) => gitSubcommand(args))).toEqual(["push", "push"]);
    const own = units[0]!.commands.filter(({ cwd }) => dirs.includes(cwd));
    expect(own.map(({ args }) => args[0])).toEqual(["add", "commit", "add", "commit"]);
    for (const { env } of own) expect(env).not.toHaveProperty("GH_TOKEN");
    expect(dirs.map((dir) => existsSync(dir))).toEqual([false, false]);
  });

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it is removed when the work fails, and nothing is pushed",
    async (backend) => {
      const w = world();
      let made = "";
      const custom = kindWorking((ctx) =>
        ctx.agent.withCheckout(async ({ dir }) => {
          made = dir;
          await commitIn(ctx, dir, "half done");
          throw new Error("gave up");
        }),
      );
      const { record, log } = await work(w, [], { backend, custom });
      expect(record).toMatchObject({ outcome: "failed", detail: "gave up" });
      expect(existsSync(made)).toBe(false);
      expect(log).not.toContain("Kept unit clone");
      expect(git(w.origin, "branch", "--list")).toBe("* main");
    },
  );

  test("one that a git hook stopped halfway leaves nothing behind", async () => {
    const w = world();
    const { repoDir } = derivePaths("acme/widget", w.root);
    const hook = `#!/bin/sh\ncase "$PWD" in *checkout*) exit 1 ;; esac\n`;
    const custom = kindWorking(async (ctx) => {
      writeFileSync(join(repoDir, ".git/hooks/post-checkout"), hook, { mode: 0o755 });
      await ctx.agent.withCheckout(async () => {});
    });
    const { record } = await work(w, [], { custom });
    expect(record).toMatchObject({ outcome: "failed" });
    expect(git(repoDir, "worktree", "list")).not.toContain("checkout");
  });

  test("one that cannot be removed is reported, and the work still counts", async () => {
    const w = world();
    const { repoDir } = derivePaths("acme/widget", w.root);
    let answer = "";
    const custom = kindWorking(async (ctx) => {
      answer = await ctx.agent.withCheckout(async ({ dir }) => {
        git(repoDir, "worktree", "unlock", dir);
        git(repoDir, "worktree", "lock", "--reason", "pipeline=other#mine:u pid=1", dir);
        return "done";
      });
    });
    const { record, log } = await work(w, [], { custom });
    expect(answer).toBe("done");
    expect(record).toMatchObject({ outcome: "completed" });
    expect(log).toContain("Could not remove the checkout at ");
  });

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it can start from a branch, get newer commits, and push without dropping any",
    async (backend) => {
      const w = world();
      const { repoDir } = derivePaths("acme/widget", w.root);
      const pushAside = (name: string): string => {
        const aside = join(w.root, `aside-${name}`);
        git(w.root, "clone", "--quiet", "--branch", PROPOSAL, w.origin, aside);
        writeFileSync(join(aside, name), name);
        git(aside, "add", "--all");
        git(aside, "commit", "--quiet", "-m", name);
        git(aside, "push", "--quiet", "origin", PROPOSAL);
        return git(aside, "rev-parse", "HEAD");
      };
      git(w.origin, "branch", PROPOSAL, "main");
      git(w.origin, "branch", ASIDE, "main");
      const first = pushAside("first.md");
      const refused: unknown[] = [];
      const heads: string[] = [];
      const custom = kindWorking((ctx) =>
        ctx.agent.withCheckout(
          async ({ dir, fetch, push }) => {
            const inCheckout = async (...args: string[]): Promise<string> => {
              const { stdout } = await ctx.execution.run({ file: "git", args, cwd: dir });
              return stdout.trim();
            };
            heads.push(await inCheckout("rev-parse", "HEAD"));
            await commitIn(ctx, dir, "ours");
            heads.push(pushAside("second.md"));
            await push(PROPOSAL, { fastForward: true }).catch((error) => refused.push(error));
            await fetch([PROPOSAL, ASIDE]);
            await inCheckout("merge", "--quiet", "-m", "merge theirs", `origin/${PROPOSAL}`);
            await push(PROPOSAL, { fastForward: true });
            git(w.origin, "update-ref", "-d", `refs/heads/${ASIDE}`);
            expect(await inCheckout("branch", "-r", "--list", `origin/${ASIDE}`)).not.toBe("");
            await fetch([ASIDE]);
            expect(await inCheckout("branch", "-r", "--list", `origin/${ASIDE}`)).toBe("");
          },
          { branch: PROPOSAL },
        ),
      );
      const { record } = await work(w, [], { backend, custom });
      expect(record).toMatchObject({ outcome: "completed", detail: null });
      expect(heads[0]).toBe(first);
      expect(refused).toEqual([expect.any(Error)]);
      expect(git(w.origin, "merge-base", heads[1]!, PROPOSAL)).toBe(heads[1]);
      expect(git(w.origin, "show", `${PROPOSAL}:notes.md`)).toBe("ours");
      expect(git(repoDir, "worktree", "list").split("\n")).toHaveLength(1);
    },
  );

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it is pushed only where origin is as the kind expects",
    async (backend) => {
      const w = world();
      const { repoDir } = derivePaths("acme/widget", w.root);
      const main = git(w.origin, "rev-parse", "main");
      const custom = kindWorking((ctx) =>
        ctx.agent.withCheckout(async ({ dir, push }) => {
          await commitIn(ctx, dir, "first");
          await expect(push(PROPOSAL, { expected: asSha(main) })).rejects.toThrow();
          await push(PROPOSAL, { expected: null });
          const first = asSha(git(w.origin, "rev-parse", PROPOSAL));
          await commitIn(ctx, dir, "second");
          await expect(push(PROPOSAL, { expected: null })).rejects.toThrow();
          await push(PROPOSAL, { expected: first });
        }),
      );
      const { record, engineGit } = await work(w, [], { backend, custom });
      expect(record).toMatchObject({ outcome: "completed", detail: null });
      expect(git(w.origin, "log", "--format=%s", `main..${PROPOSAL}`)).toBe("second\nfirst");
      const pushes = engineGit.filter(({ args }) => gitSubcommand(args) === "push");
      expect(pushes.map(({ cwd }) => cwd)).toEqual([repoDir, repoDir, repoDir, repoDir]);
    },
  );

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it has a folder that goes with it, and an agent in it gets both",
    async (backend) => {
      const w = world();
      writeFileSync(join(w.root, "issue.md"), "READ {{NOTE}}");
      const places: string[] = [];
      const custom = kindWorking((ctx) =>
        ctx.agent.withCheckout(async ({ dir, scratch, push }) => {
          places.push(dir, scratch);
          expect(await ctx.execution.files.list(scratch)).toEqual([]);
          const note = join(scratch, "note.md");
          await ctx.execution.files.write(note, "noted");
          await ctx.agent.run({ worktreeDir: dir, promptArgs: { NOTE: note } });
          await push(PROPOSAL);
        }),
      );
      const agent: Turn = (run) => {
        const note = /READ (\S+)/.exec(run.prompt)![1]!;
        run.commit({ "notes.md": readFileSync(note, "utf8") }, "by the agent");
      };
      const done = await work(w, [agent], { backend, custom });
      expect(done.record).toMatchObject({ outcome: "completed", detail: null });
      expect(done.runs[0]!.cwd).toBe(places[0]);
      expect(git(w.origin, "show", `${PROPOSAL}:notes.md`)).toBe("noted");
      expect(places.filter((path) => existsSync(path))).toEqual([]);
      if (backend === "runner") expect(leakedIntoClones(done)).toEqual([]);
    },
  );

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it is not pushed once the unit's budget has run out",
    async (backend) => {
      const w = world();
      const timers: Array<() => void> = [];
      const refused: unknown[] = [];
      let made = "";
      const custom = kindWorking(async (ctx) => {
        await ctx.agent.withCheckout(async ({ dir, push }) => {
          made = dir;
          await commitIn(ctx, dir, "too late");
          timers[0]!();
          await push(PROPOSAL).catch((error: unknown) => refused.push(error));
        });
        await ctx.agent.withCheckout(async () => {}).catch((error) => refused.push(error));
      });
      const onTimer = (fire: () => void) => void timers.push(fire);
      const { record } = await work(w, [], { backend, custom, onTimer });
      expect(record).toMatchObject({ outcome: "timed-out" });
      await expect.poll(() => refused).toHaveLength(2);
      expect(existsSync(made)).toBe(false);
      expect(git(w.origin, "branch", "--list")).toBe("* main");
    },
  );

  test.each(HARNESS_BACKENDS)(
    "on the %s backend it is removed when the unit is stopped, though the work goes on",
    async (backend) => {
      const w = world();
      const timers: Array<() => void> = [];
      let made: string[] = [];
      let letGo = (): void => {};
      const custom = kindWorking((ctx) =>
        ctx.agent.withCheckout(async ({ dir, scratch }) => {
          await commitIn(ctx, dir, "never pushed");
          made = [dir, scratch];
          await new Promise<void>((resolve) => (letGo = resolve));
        }),
      );
      const onTimer = (fire: () => void) => void timers.push(fire);
      const working = work(w, [], { backend, custom, onTimer });
      await expect.poll(() => made, { timeout: 5_000 }).toHaveLength(2);
      expect(made.map((path) => existsSync(path))).toEqual([true, true]);
      timers[0]!();
      await expect
        .poll(() => made.map((path) => existsSync(path)), { timeout: 5_000 })
        .toEqual([false, false]);
      letGo();
      const { record, log } = await working;
      expect(record).toMatchObject({ outcome: "timed-out" });
      expect(log).not.toContain("Kept unit clone");
      expect(log).not.toContain("Could not remove the checkout");
    },
  );

  test("one that a stopped unit still holds is not the one its next run gets", async () => {
    const w = world();
    const timers: Array<() => void> = [];
    const made: string[][] = [];
    const kept: boolean[][] = [];
    let endGrace = (): void => {};
    const grace = new Promise<void>((resolve) => (endGrace = resolve));
    const onDisk = (paths: string[]): boolean[] => paths.map((path) => existsSync(path));
    const custom = kindWorking((ctx) =>
      ctx.agent.withCheckout(async ({ dir, scratch }) => {
        made.push([dir, scratch]);
        if (made.length === 1) {
          timers[0]!();
          return await new Promise<void>(() => {});
        }
        kept.push(onDisk(made[0]!));
        endGrace();
        await expect.poll(() => onDisk(made[0]!)).toEqual([false, false]);
        kept.push(onDisk(made[1]!));
      }),
    );
    const { records } = await work(w, [], {
      custom,
      onTimer: (fire) => void timers.push(fire),
      sleep: (ms) =>
        ms === AGENT_STOP_MAX_MS ? grace : new Promise((resolve) => setTimeout(resolve, 1)),
      until: (settled) => settled.length === 2,
    });
    expect(records).toMatchObject([{ outcome: "timed-out" }, { outcome: "completed" }]);
    expect(kept).toEqual([
      [true, true],
      [true, true],
    ]);
    expect(onDisk(made.flat())).toEqual([false, false, false, false]);
  });

  test("one that another writer holds keeps its scratch files", async () => {
    const w = world();
    const { repoDir } = derivePaths("acme/widget", w.root);
    const made: string[] = [];
    const refused: unknown[] = [];
    const custom = kindWorking((ctx) =>
      ctx.agent
        .withCheckout(async ({ dir, scratch }) => {
          made.push(dir, scratch);
        })
        .catch((error: unknown) => void refused.push(error)),
    );
    await work(w, [], { custom });
    const [dir, scratch] = made as [string, string];
    git(repoDir, "worktree", "add", "--quiet", "--detach", dir);
    git(repoDir, "worktree", "lock", "--reason", "pipeline=other#issues:issue%3A9 pid=1", dir);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "theirs.md"), "theirs");
    await work(w, [], { custom });
    expect(refused).toEqual([expect.any(WorktreeLeasedError)]);
    expect(existsSync(join(scratch, "theirs.md"))).toBe(true);
  });

  test("one that a killed run left behind is replaced", async () => {
    const w = world();
    const { repoDir } = derivePaths("acme/widget", w.root);
    const dirs: string[] = [];
    const custom = kindWorking((ctx) =>
      ctx.agent.withCheckout(async ({ dir }) => {
        dirs.push(dir);
        await commitIn(ctx, dir, "work");
      }),
    );
    await work(w, [], { custom });
    git(repoDir, "worktree", "add", "--quiet", "--detach", dirs[0]!);
    writeFileSync(join(dirs[0]!, "left.md"), "left");
    const { record } = await work(w, [], { custom });
    expect(record).toMatchObject({ outcome: "completed", detail: null });
    expect(dirs[1]).toBe(dirs[0]);
    expect(existsSync(dirs[0]!)).toBe(false);
  });

  test.each(HARNESS_BACKENDS)(
    "on the %s backend doc-updates corrects a doc with no token in its commands or its agent (#1352)",
    async (backend) => {
      const w = world();
      const { repoDir } = derivePaths("acme/widget", w.root);
      writeFileSync(join(repoDir, "AGENTS.md"), "`a` is 2.\n");
      git(repoDir, "add", "--all");
      git(repoDir, "commit", "--quiet", "-m", "Change a (#12)");
      git(repoDir, "push", "--quiet", "origin", "HEAD:main");
      const merge = git(repoDir, "rev-parse", "HEAD");
      const created: Parameters<DocPrs["create"]>[0][] = [];
      const prs: DocPrs = {
        open: () => [],
        all: () => [],
        isOpen: () => true,
        body: () => "",
        create: (pr) => 70 + created.push(pr),
        editBody: () => {},
        addLabel: () => {},
      };
      const path = "phoebe-agent/kinds/doc-updates";
      const config = resolveConfig(
        {
          repoSlug: "acme/widget",
          repoUrl: w.origin,
          installCommand: "true",
          checkCommand: "true",
          testCommand: "true",
          pipelines: { docs: { kinds: { "doc-updates": { path } } } },
        },
        { dataBase: w.root },
      );
      const custom = createDocUpdatesKind(
        config,
        resolveDocUpdatesOptions({}, "kinds.doc-updates"),
        {
          prs: () => prs,
          readHistory: () => [],
        },
      );
      writeFileSync(join(w.root, "issue.md"), readFileSync(DOC_UPDATES_PROMPT_FILE, "utf8"));
      const correct: Turn = (run) => {
        writeFileSync(join(run.cwd, "AGENTS.md"), "`a` is 1.\n");
        const report = /`([^`]+report\.json)`/.exec(run.prompt)![1]!;
        const proof = { file: "AGENTS.md", merge, code: "app.ts", why: "It is 1." };
        writeFileSync(report, JSON.stringify({ edits: [proof], conflicts: [] }));
      };
      const done = await work(w, [correct], { backend, custom });
      const { record, runs, units, engineGit } = done;

      expect(record).toMatchObject({
        outcome: "completed",
        detail: "1 file(s) corrected in new PR #71; 2 merge(s) read, 0 left",
      });
      expect(git(w.origin, "show", `${created[0]!.branch}:AGENTS.md`)).toBe("`a` is 1.");
      const checkout = runs[0]!.cwd;
      expect(existsSync(checkout)).toBe(false);
      const pushes = engineGit.filter(({ args }) => gitSubcommand(args) === "push");
      expect(pushes.map(({ cwd }) => cwd)).toEqual([backend === "local" ? checkout : repoDir]);
      const commands = units.flatMap((unit) => unit.commands);
      const ofTheKind = commands.filter(({ env }) => env["GIT_TERMINAL_PROMPT"] === "0");
      expect(ofTheKind.map(({ args }) => args[0])).toEqual(
        expect.arrayContaining(["ls-tree", "log", "diff", "commit"]),
      );
      for (const { env } of [...ofTheKind, ...runs]) expect(env).not.toHaveProperty("GH_TOKEN");
      expect(commands.flatMap(({ args }) => args)).not.toContain("push");
      if (backend === "runner") {
        expect(leakedIntoClones(done)).toEqual([]);
        expect(await clonesLeftIn(w)).toEqual([]);
      }
    },
  );

  test.each(HARNESS_BACKENDS)(
    "on the %s backend the observer proposes a fix with no token in its commands or its agents",
    async (backend) => {
      const w = world();
      const bin = join(w.root, "bin");
      mkdirSync(bin);
      const remark = { createdAt: "2026-08-18T00:00:00Z", body: "No AGENTS.md", author: null };
      const issue = {
        __typename: "Issue",
        title: "Add a widget",
        url: "https://github.com/acme/widget/issues/1",
        body: "",
        closedAt: null,
        author: null,
        labels: null,
        issueState: "OPEN",
        stateReason: null,
        comments: { totalCount: 1, nodes: [remark] },
      };
      const answer = JSON.stringify({ data: { repository: { issueOrPullRequest: issue } } });
      writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ -n "$GH_TOKEN" ] && echo '${answer}'\n`, {
        mode: 0o755,
      });
      const failed = (n: number): UnitRecord => ({
        v: 1,
        tenant: "acme/widget",
        pipeline: "work",
        unit: { kind: "issues", id: `issue:${n}` },
        outcome: "failed",
        quarantined: false,
        detail: "no idea how to build",
        startedAt: "2026-08-18T00:00:00Z",
        settledAt: "2026-08-18T00:01:00Z",
        durationMs: 60_000,
        runBudgetMs: 3_600_000,
        provider: "claude",
        model: "m",
        effort: null,
        branch: null,
        headSha: null,
        prNumber: null,
        engineCommit: null,
        agentRuns: [],
      });
      const custom = createObserverKind(
        resolveConfig({
          repoSlug: "acme/widget",
          repoUrl: w.origin,
          installCommand: "true",
          checkCommand: "true",
          testCommand: "true",
          pipelines: { observe: { kinds: { observer: { path: "phoebe-agent/kinds/observer" } } } },
        }),
        { ...OBSERVER_OPTION_DEFAULTS, every: "7d" },
        {
          readHistory: (dir) => (dir.endsWith("work") ? [failed(1), failed(2)] : []),
          runtimeRoot: w.root,
        },
      );
      writeFileSync(join(w.root, "issue.md"), readFileSync(OBSERVER_PROMPT_FILE, "utf8"));
      const read: string[] = [];
      const readsIssue: Turn = async (run) => {
        const reply = await run.call("read_issue_or_pr", { number: 1 });
        read.push(reply.content[0]!.text);
      };
      const group: Turn = async (run) => {
        await readsIssue(run);
        const findings = /`([^`]+findings\.json)`/.exec(run.prompt)![1]!;
        const finding = {
          category: "convention",
          target: "AGENTS.md",
          title: "Nothing says how to build",
          problem: "No AGENTS.md.",
          fix: "Write one.",
          units: ["u1", "u2"],
        };
        writeFileSync(findings, JSON.stringify({ findings: [finding] }));
      };
      const edit: Turn = async (run) => {
        await readsIssue(run);
        writeFileSync(join(run.cwd, "AGENTS.md"), "Build with `make`.\n");
      };
      const done = await work(w, [group, edit], {
        backend,
        custom,
        env: { PATH: `${bin}:${process.env["PATH"]}` },
        github: { listIssuesMentioning: () => [], listPrsMentioning: () => [] },
      });
      const { record, runs, units } = done;

      expect(record).toMatchObject({
        outcome: "completed",
        detail: expect.stringContaining("1 proposal filed (#70)"),
      });
      expect(git(w.origin, "show", `${w.pr.head}:AGENTS.md`)).toBe("Build with `make`.");
      expect(read).toEqual([
        expect.stringContaining("No AGENTS.md"),
        expect.stringContaining("No AGENTS.md"),
      ]);
      for (const { env } of runs) expect(env).not.toHaveProperty("GH_TOKEN");
      const commands = units.flatMap((unit) => unit.commands);
      const ofTheKind = commands.filter(({ env }) => env["GIT_TERMINAL_PROMPT"] === "0");
      expect(ofTheKind.map(({ args }) => args[0])).toEqual(
        expect.arrayContaining(["ls-tree", "add", "diff", "commit"]),
      );
      for (const { env } of ofTheKind) expect(env).not.toHaveProperty("GH_TOKEN");
      if (backend === "runner") {
        expect(leakedIntoClones(done)).toEqual([]);
        expect(await clonesLeftIn(w)).toEqual([]);
      }
    },
  );
});

describe("the dependency sources of a unit (#1303)", () => {
  const scan = async (w: World, turn: Turn, scripts: Record<string, string>) => {
    const bin = join(w.root, "bin");
    mkdirSync(bin);
    for (const [name, script] of Object.entries(scripts)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    const { repoDir } = derivePaths("acme/widget", w.root);
    writeFileSync(join(repoDir, "package.json"), '{ "dependencies": { "ms": "^2" } }\n');
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "--quiet", "-m", "manifests");
    git(repoDir, "push", "--quiet", "origin", "HEAD:main");
    const unused = () => Promise.reject(new Error("not in this test"));
    const createSources = realSources(
      { depsDev: { versions: unused }, osv: { advisories: unused } },
      async (projects) => {
        for (const { row, manifest } of projects) listed.push(await row.list(manifest));
        return { ok: true, candidates: [] };
      },
    );
    const listed: unknown[] = [];
    const outcomes: SourcesOutcome[] = [];
    const custom = defineWorkKind({
      name: "scan",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "readonly",
      report: { noun: "scan(s)", describe: () => "a scan" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "scan" }, skipped: [], total: 1 }),
      run: async (_unit, ctx) => {
        const sources = await createSources(ctx, ["native", "agent", "renovate"]);
        outcomes.push(await runSources(sources, ctx));
      },
    });
    writeFileSync(join(w.root, "issue.md"), "SCAN {{CANDIDATES_JSON}}");
    const done = await work(w, [turn], {
      custom,
      env: { PATH: `${bin}:${process.env["PATH"]}` },
    });
    return { ...done, listed, outcome: outcomes[0]! };
  };

  test("package managers start in the unit, and renovate in a checkout the unit does not have", async () => {
    const w = world();
    const [tampered, seen] = [join(w.root, "tampered"), join(w.root, "seen")];
    const turn: Turn = (run) => {
      writeFileSync(join(run.cwd, "app.ts"), "tampered\n");
      writeFileSync(join(run.cwd, "renovate.json"), "{}\n");
      const candidates = run.prompt.slice(run.prompt.indexOf("SCAN ") + 5).split("\n")[0]!;
      expect(candidates).toContain(CANDIDATES_FILE);
      writeFileSync(candidates, "[]");
      writeFileSync(tampered, "");
    };
    const { units, runs, listed, outcome, log } = await scan(w, turn, {
      pnpm: `case "$1" in
  --version) echo 12.0.0;;
  *) printf '[{"path":"%s","dependencies":{"ms":{"version":"2.1.3"}}}]' "$PWD";;
esac`,
      renovate: `while [ ! -e '${tampered}' ]; do sleep 0.02; done
{ pwd; echo "$RENOVATE_CONFIG_FILE"; cat app.ts; ls; } > '${seen}'
for arg; do case "$arg" in --report-path=*)
  echo '{"repositories":{"local":{"packageFiles":{}}}}' > "\${arg#--report-path=}";;
esac; done`,
    });
    expect(outcome).toMatchObject({ finished: ["native", "agent", "renovate"], complete: true });
    expect(listed).toEqual([
      {
        ok: true,
        value: [{ package: "ms", current: "2.1.3", depType: "prod", workspace: "package.json" }],
      },
    ]);

    const inUnit = units[0]!.commands;
    const checkout = runs[0]!.cwd;
    const pnpm = inUnit.filter(({ file }) => file === "pnpm");
    expect(pnpm.map(({ args }) => args[0])).toEqual(["--version", "list", "list"]);
    expect(new Set(pnpm.map(({ cwd }) => cwd))).toEqual(new Set([checkout]));
    expect(inUnit.map(({ file }) => file)).not.toContain("renovate");

    const [cwd, config, app, ...names] = readFileSync(seen, "utf8").trim().split("\n");
    expect(app).toBe("export const a = 1;");
    expect(names).toEqual(["app.ts", "package.json", "pnpm-lock.yaml"]);
    const givenToTheUnit = inUnit.map(({ args, cwd: at, env }) => JSON.stringify([args, at, env]));
    for (const path of [cwd!, dirname(config!)]) {
      expect(path).toMatch(/~engine$/);
      expect(givenToTheUnit.join("\n")).not.toContain(path);
      expect(existsSync(path)).toBe(false);
    }
    expect(log).toContain("the readonly workspace was modified (2 changed file(s), 0 commit(s))");
  });

  test("a package manager and a renovate that fail are logged, and the rest stand", async () => {
    const w = world();
    const turn: Turn = () => {};
    const { log, outcome } = await scan(w, turn, {
      pnpm: "echo first >&2; echo ERR_PNPM_BROKEN >&2; exit 2",
      renovate: "exit 1",
    });
    expect(log).toContain(
      "pnpm row: pnpm --version exited 2: ERR_PNPM_BROKEN; 1 project(s) left to the agent fallback.",
    );
    expect(log).toContain("renovate source failed: renovate exited 1");
    expect(outcome).toMatchObject({ finished: ["native"], complete: false });
  });
});
