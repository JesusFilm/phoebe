import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { inShell } from "./execution-backend.ts";
import { work, world, type Turn } from "./issue-run-harness.ts";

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
