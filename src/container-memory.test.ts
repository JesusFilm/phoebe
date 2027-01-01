import { EventEmitter } from "node:events";
import { describe, expect, test } from "vite-plus/test";
import {
  pushedLog,
  startRunnerOf,
  work,
  world,
  type Turn,
  type World,
} from "./issue-run-harness.ts";
import { describeMemoryLimit, watchAgent } from "./container-memory.ts";
import { defineWorkKind } from "./work-kinds/definition.ts";
import type { AgentChild } from "./providers/types.ts";
import { PHOEBE_QUARANTINE_LABEL } from "./quarantine.ts";
import { RunnerError } from "./runner/connect.ts";
import type { MemoryKills } from "./runner/protocol.ts";
import type { UnitRecordInput } from "./unit-record.ts";

const GIB = 1024 ** 3;
const commit: Turn = (run) => run.commit({ "b.ts": "export const b = 1;\n" }, "work");
const settled = (count: number) => (records: readonly UnitRecordInput[]) => records.length >= count;
const outcomes = (records: readonly UnitRecordInput[]) => records.map(({ outcome }) => outcome);

function containerOf(w: World, limitBytes: number | null = 8 * GIB) {
  let kills = 5;
  const runners: { stop(): Promise<void> }[] = [];
  return {
    kill: () => void (kills += 1),
    goDown: async () => await runners.at(-1)!.stop(),
    connect: async (memoryKills: () => MemoryKills | null = () => ({ kills, limitBytes })) => {
      const runner = await startRunnerOf(w, { memoryKills });
      runners.push(runner);
      const connection = await runner.connect();
      return {
        ...connection,
        close: async () => {
          await connection.close();
          await runner.stop();
        },
      };
    },
  };
}

type Container = ReturnType<typeof containerOf>;

const killedForMemory =
  (container: Container): Turn =>
  async (run) => {
    run.commit({ "lost.ts": "export {};\n" }, "lost");
    container.kill();
    return "SIGKILL" as const;
  };

const inContainer = (container: Container) =>
  ({ backend: "runner", connect: () => container.connect() }) as const;

describe.skipIf(process.platform !== "linux")("an agent that was killed for memory (#1321)", () => {
  test("is lost, and starts from scratch", async () => {
    const w = world();
    const container = containerOf(w);
    const { records, writes, log, runs } = await work(w, [killedForMemory(container), commit], {
      ...inContainer(container),
      until: settled(2),
    });
    expect(outcomes(records)).toEqual(["lost", "completed"]);
    expect(records[0]).toMatchObject({
      quarantined: false,
      memoryKills: 1,
      detail:
        "The agent was killed, because memory ran out. The container's memory limit is 8 GiB.",
    });
    expect(records[1]).not.toHaveProperty("memoryKills");
    expect(runs[1]!.cwd).not.toBe(runs[0]!.cwd);
    expect(writes[0]).toBe("unlabel processing");
    expect(writes.filter((write) => write.startsWith("comment"))).toEqual([]);
    expect(log).toContain("1 of 3 in a row before quarantine");
    expect(log).toContain("Removed unit clone");
    expect(pushedLog(w)).toEqual(["work"]);
  });

  test("is quarantined on the third loss in a row, with a comment that names the limit", async () => {
    const w = world();
    const container = containerOf(w);
    const turn = killedForMemory(container);
    const { records, writes } = await work(w, [turn, turn, turn], {
      ...inContainer(container),
      until: settled(3),
    });
    expect(records.map(({ outcome, quarantined }) => [outcome, quarantined])).toEqual([
      ["lost", false],
      ["lost", false],
      ["lost", true],
    ]);
    const comments = writes.filter((write) => write.startsWith("comment"));
    expect(writes).toContain(`label ${PHOEBE_QUARANTINE_LABEL}`);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("the agent was killed each of the last 3 times");
    expect(comments[0]).toContain("memory limit is 8 GiB");
  });

  test("counts together with losses of the container", async () => {
    const w = world();
    const container = containerOf(w);
    const takesItDown: Turn = async () => {
      await container.goDown();
      await new Promise(() => {});
    };
    const turn = killedForMemory(container);
    const { records, writes } = await work(w, [turn, takesItDown, turn], {
      ...inContainer(container),
      until: settled(3),
    });
    expect(outcomes(records)).toEqual(["lost", "lost", "lost"]);
    expect(records[2]!.quarantined).toBe(true);
    expect(writes.at(-1)).toContain("the agent was killed in 2 of them");
  });

  test("that the kind caught does not make a later failure a loss", async () => {
    const w = world();
    const container = containerOf(w);
    const custom = defineWorkKind({
      name: "mine",
      oneShotEligible: true,
      promptFile: "issue.md",
      workspace: "scratch",
      usesExecutionBackend: true,
      report: { noun: "unit(s)", describe: () => "a unit" },
      fetch: () => Promise.resolve({}),
      select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
      run: async (_unit, ctx) => {
        await ctx.agent.run().catch(() => {});
        throw new Error("publishing failed");
      },
    });
    const { record } = await work(w, [killedForMemory(container)], {
      ...inContainer(container),
      custom,
    });
    expect(record).toMatchObject({ outcome: "failed", detail: "publishing failed" });
  });

  test("a container without a limit is said to have none", async () => {
    const w = world();
    const container = containerOf(w, null);
    const { record } = await work(w, [killedForMemory(container)], inContainer(container));
    expect(record).toMatchObject({
      outcome: "lost",
      detail: expect.stringContaining("no memory limit"),
    });
  });
});

describe.skipIf(process.platform !== "linux")("what is not an agent killed for memory", () => {
  test("a command that was killed leaves a note on the unit's record", async () => {
    const w = world();
    const container = containerOf(w);
    const turn: Turn = (run) => {
      container.kill();
      container.kill();
      return commit(run);
    };
    const { record, log } = await work(w, [turn], inContainer(container));
    expect(record).toMatchObject({ outcome: "completed", memoryKills: 2 });
    expect(log).toContain("Memory ran out in the tenant's container while this unit was running");
    expect(pushedLog(w)).toEqual(["work"]);
  });

  test("a kill that Phoebe asked for is not one, even when memory ran out as well", async () => {
    const w = world();
    const container = containerOf(w);
    const timers: (() => void)[] = [];
    const turn: Turn = async (run) => {
      for (const fire of timers) fire();
      await run.killed;
      container.kill();
      return "SIGKILL" as const;
    };
    const { record, writes } = await work(w, [turn], {
      ...inContainer(container),
      onTimer: (fire) => void timers.push(fire),
    });
    expect(record.outcome).toBe("timed-out");
    expect(writes.join("\n")).not.toContain("memory");
  });

  test("a SIGKILL while no memory ran out is not one", async () => {
    const w = world();
    const container = containerOf(w);
    const { record } = await work(w, [() => "SIGKILL"], {
      ...inContainer(container),
      until: settled(1),
    });
    expect(record.outcome).toBe("unproductive");
    expect(record).not.toHaveProperty("memoryKills");
  });

  test("an agent that marked its unit blocked while the count was read is not lost", async () => {
    const w = world();
    const container = containerOf(w);
    let duringQuery: (() => Promise<unknown>) | undefined;
    const turn: Turn = (run) => {
      container.kill();
      duringQuery = () => run.call("mark_blocked", { reason: "needs a key" });
      return "SIGKILL" as const;
    };
    const comments: string[] = [];
    const { record } = await work(w, [turn], {
      backend: "runner",
      unitToolGitHub: {
        postComment: async (_number, body) => {
          comments.push(body);
          return undefined;
        },
      },
      connect: async () => {
        const connection = await container.connect();
        return {
          ...connection,
          memoryKills: async () => {
            const call = duringQuery;
            duringQuery = undefined;
            await call?.();
            return await connection.memoryKills();
          },
        };
      },
    });
    expect(comments.join("\n")).toContain("needs a key");
    expect(record.outcome).not.toBe("lost");
  });

  test("a runner that cannot tell reports none", async () => {
    const w = world();
    const container = containerOf(w);
    const { record } = await work(w, [killedForMemory(container)], {
      backend: "runner",
      connect: () => container.connect(() => null),
    });
    expect(record.outcome).toBe("completed");
    expect(record).not.toHaveProperty("memoryKills");
  });

  test("a pre-review whose agent was killed costs the unit nothing but the pre-review", async () => {
    const w = world();
    const container = containerOf(w);
    const reviewer: Turn = () => {
      container.kill();
      return "SIGKILL" as const;
    };
    const { record } = await work(w, [commit, reviewer], {
      ...inContainer(container),
      kind: { preReview: true },
    });
    expect(record).toMatchObject({
      outcome: "completed",
      memoryKills: 1,
      preReview: { state: "unfinished" },
    });
    expect(pushedLog(w)).toEqual(["work"]);
  });
});

describe("watching an agent's process", () => {
  const watched = () => {
    const children: EventEmitter[] = [];
    const kills: (string | undefined)[] = [];
    const agent = watchAgent(() => {
      const child = new EventEmitter();
      children.push(child);
      const kill = (signal?: string): boolean => kills.push(signal) > 0;
      return Object.assign(child, { kill }) as unknown as AgentChild;
    });
    const start = (): AgentChild => agent.spawn("agent", [], { cwd: "/", env: {} });
    return { agent, children, kills, start };
  };

  test("what a killed agent left running is ended, since it may hold the output open", () => {
    const { agent, children, kills, start } = watched();
    start();
    children[0]!.emit("exit", null, "SIGKILL");
    expect(agent.wasKilled()).toBe(true);
    expect(kills).toEqual(["SIGKILL"]);
    children[0]!.emit("close", null, "SIGKILL");
    expect(kills).toHaveLength(1);
  });

  test("a wrapper that passes the signal on as an exit code counts too", () => {
    const { agent, children, start } = watched();
    start();
    children[0]!.emit("close", 137, null);
    expect(agent.wasKilled()).toBe(true);
  });

  test("the loss of what carries the unit out is the agent's end as well", () => {
    const { agent, children, start } = watched();
    start().on("error", () => {});
    children[0]!.emit("error", new RunnerError("lost", "gone"));
    expect(agent.wasKilled()).toBe(true);
  });

  test("a kill that was asked for, another exit and a later command are not its kill", () => {
    const asked = watched();
    asked.start().kill!("SIGTERM");
    asked.children[0]!.emit("exit", null, "SIGKILL");
    expect(asked.agent.wasKilled()).toBe(false);

    const exited = watched();
    exited.start();
    exited.children[0]!.emit("exit", 1, null);
    exited.start();
    exited.children[1]!.emit("exit", null, "SIGKILL");
    expect(exited.agent.wasKilled()).toBe(false);
    expect(exited.kills).toEqual([]);
  });
});

test.each([
  [8 * GIB, "8 GiB"],
  [1.5 * GIB, "1.5 GiB"],
  [512 * 1024 ** 2, "512 MiB"],
])("%i bytes read as %s", (bytes, text) => {
  expect(describeMemoryLimit(bytes)).toBe(text);
});
