import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { inShell } from "./execution-backend.ts";
import { git, pushedLog, work, world, type Turn, type World } from "./issue-run-harness.ts";
import { derivePaths } from "./paths.ts";
import { COMMITLINT_TIMEOUT_MS } from "./pr-title.ts";

const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const noObjections: Turn = async (run) => {
  await run.call("report_objections", { objections: [] });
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
    expect(unit!.commands.map(({ file, args }) => ({ file, args }))).toEqual([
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
    const isRunning = (): boolean => {
      try {
        return process.kill(Number(readFileSync(pidFile, "utf8")), 0);
      } catch {
        return false;
      }
    };
    const duringTheRun: boolean[] = [];
    const { record } = await work(
      w,
      [
        (run) => {
          duringTheRun.push(isRunning());
          return commit(run);
        },
      ],
      { config: { installCommand: `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}` } },
    );
    expect(record.outcome).toBe("completed");
    expect(duringTheRun).toEqual([true]);
    await expect.poll(isRunning, { timeout: 5_000 }).toBe(false);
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

  const heldCommitlint = (w: World) => {
    const [started, go] = [join(w.root, "started"), join(w.root, "go")];
    const installCommand = withCommitlint(
      w,
      `touch '${started}'; while [ ! -e '${go}' ]; do sleep 0.02; done`,
    );
    const timers: Array<{ fire: () => void; ms: number }> = [];
    const running = work(w, [describing("feat: export b")], {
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
});
