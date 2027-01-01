import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import type { ImageRecord } from "./image-record.ts";
import {
  git,
  pushedLog,
  startRunnerOf,
  work,
  world,
  type StartedRunner,
  type Turn,
  type World,
} from "./issue-run-harness.ts";
import { CONTAINER_IS_STOPPING } from "./tenant-container.ts";
import { defineWorkKind } from "./work-kinds/definition.ts";

const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const noObjections: Turn = async (run) => {
  await run.call("report_objections", { objections: [] });
};

const twoUnits = (started: string[], isSecondOffered: () => boolean) =>
  defineWorkKind({
    name: "mine",
    oneShotEligible: true,
    promptFile: "issue.md",
    workspace: "scratch",
    usesExecutionBackend: true,
    report: { noun: "unit(s)", describe: () => "a unit" },
    fetch: () => Promise.resolve({}),
    select: () => ({
      unit: started.length === 0 ? { ref: "u1" } : isSecondOffered() ? { ref: "u2" } : null,
      skipped: [],
      total: 1,
    }),
    run: async (unit, ctx) => {
      started.push(unit.ref);
      await ctx.agent.run();
    },
  });

describe.skipIf(process.platform !== "linux")(
  "a tenant whose container is replaced (#1316)",
  () => {
    test("a whole unit finishes on the runner that is stopping, its pre-review included", async () => {
      const w = world();
      let runner: StartedRunner | null = null;
      let left: Promise<void> | null = null;
      const replaced: Turn = async (run) => {
        left = runner!.finish();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await commit(run);
      };
      const notes = new Set<string | null>();
      const { record, log } = await work(w, [replaced, noObjections], {
        backend: "runner",
        connect: async () => await (runner = await startRunnerOf(w)).connect(),
        kind: { preReview: true },
        noteContainer: (note) => void notes.add(note),
      });
      await left;
      expect(record.outcome).toBe("completed");
      expect(pushedLog(w)).toEqual(["work"]);
      expect(log).toContain("The runner is stopping. Starting no new units");
      expect([...notes]).toEqual([null, CONTAINER_IS_STOPPING]);
    });

    test("the next unit waits for the new runner, and none is lost", async () => {
      const w = world();
      writeFileSync(join(w.root, "issue.md"), "GO");
      const started: string[] = [];
      const runners: StartedRunner[] = [];
      let isReplaced = false;
      let isStopping = false;
      const startedWhileStopping: number[] = [];
      const first: Turn = async () => {
        void runners[0]!.finish().then(() => (isReplaced = true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        isStopping = true;
        await new Promise((resolve) => setTimeout(resolve, 100));
        startedWhileStopping.push(started.length);
      };
      const { records, log } = await work(
        w,
        [
          first,
          () => {
            expect(isReplaced).toBe(true);
            expect(runners).toHaveLength(2);
          },
        ],
        {
          backend: "runner",
          custom: twoUnits(started, () => isStopping && started.length < 2),
          concurrency: 2,
          connect: async () => {
            if (runners.length === 0 || isReplaced) runners.push(await startRunnerOf(w));
            return await runners.at(-1)!.connect();
          },
          until: (all) => all.length >= 2,
        },
      );
      expect(startedWhileStopping).toEqual([1]);
      expect(records.map(({ outcome }) => outcome)).toEqual(["completed", "completed"]);
      expect(log).toContain("Left the runner. Starting no units until it is back.");
    });

    test("units go on in an image that is out of date, and the engine says that it is", async () => {
      const notedWith = async (blobIn: (w: World) => string): Promise<(string | null)[]> => {
        const w = world();
        const notes = new Set<string | null>();
        const madeFrom: ImageRecord = {
          file: "Dockerfile",
          target: null,
          files: { "app.ts": blobIn(w), "missing.json": null },
        };
        const runner = await startRunnerOf(w, { madeFrom: JSON.stringify(madeFrom) });
        const { record } = await work(w, [commit], {
          backend: "runner",
          connect: runner.connect,
          noteContainer: (note) => void notes.add(note),
        });
        await runner.stop();
        expect(record.outcome).toBe("completed");
        return [...notes];
      };
      expect(await notedWith((w) => git(w.origin, "rev-parse", "main:app.ts"))).toEqual([null]);
      expect(await notedWith(() => "0".repeat(40))).toEqual([
        expect.stringContaining("app.ts changed on main"),
      ]);
    });

    test("a tenant with no container of its own has none that is out of date", async () => {
      const notes = new Set<string | null>();
      const w = world();
      await work(w, [commit], { noteContainer: (note) => void notes.add(note) });
      expect([...notes]).toEqual([null]);
    });
  },
);
