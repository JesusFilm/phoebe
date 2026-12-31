import { randomBytes } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import type { DrainSignal } from "./drain.ts";
import { openCloneStore } from "./runner/clone-store.ts";
import { runnerDir } from "./runner/runner-test-kit.ts";
import { DEFAULT_RUNNER_PORT } from "./runner/protocol.ts";
import { startRunner, type Runner } from "./runner/serve.ts";
import { runOverRunner, takeRunnerAddress } from "./runner-session.ts";

const HOST = "127.0.0.1";
const KEY = "c".repeat(64);

describe("takeRunnerAddress", () => {
  test("takes the host and the key, and leaves neither for a command to inherit", () => {
    const env = { PHOEBE_RUNNER_HOST: "tenant-a", PHOEBE_RUNNER_KEY: KEY, PATH: "/bin" };
    expect(takeRunnerAddress(env)).toEqual({
      host: "tenant-a",
      port: DEFAULT_RUNNER_PORT,
      key: Buffer.from(KEY, "hex"),
    });
    expect(env).toEqual({ PATH: "/bin" });
  });

  test("is null when the bootstrapper named no runner", () => {
    expect(takeRunnerAddress({})).toBeNull();
    expect(takeRunnerAddress({ PHOEBE_RUNNER_KEY: KEY })).toBeNull();
  });
});

function drainSwitch(): DrainSignal & { request(): void } {
  let requested = false;
  let wake = (): void => {};
  const asked = new Promise<void>((done) => (wake = done));
  return {
    get requested() {
      return requested;
    },
    wait: (ms) => Promise.race([new Promise<void>((done) => setTimeout(done, ms)), asked]),
    dispose: () => {},
    request: () => {
      requested = true;
      wake();
    },
  };
}

function session() {
  const key = randomBytes(32);
  const dir = runnerDir();
  const drain = drainSwitch();
  const lines: string[] = [];
  const log = { say: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };
  const start = async (port: number): Promise<Runner> => {
    const runner = await startRunner({ key, port, log: () => {}, clones: openCloneStore(dir) });
    onTestFinished(() => runner.close());
    return runner;
  };
  return { key, drain, lines, log, start };
}

describe("runOverRunner", () => {
  test("waits for the runner, says so once, and starts again after the connection is lost", async () => {
    const { key, drain, lines, log, start } = session();
    const first = await start(0);
    const { port } = first;
    await first.close();

    let loops = 0;
    const running = runOverRunner({
      address: { host: HOST, port, key },
      drain,
      log,
      retryMs: 5,
      runLoop: async (_runner, untilLost) => {
        loops += 1;
        while (!untilLost.requested) await untilLost.wait(60_000);
      },
    });
    await expect.poll(() => lines.length).toBe(1);
    expect(lines[0]).toContain("starts no units until its container answers");
    await new Promise((done) => setTimeout(done, 50));
    expect(lines).toHaveLength(1);

    const second = await start(port);
    await expect.poll(() => loops).toBe(1);
    await second.close();
    await expect.poll(() => lines.some((line) => line.includes("was lost"))).toBe(true);
    await start(port);
    await expect.poll(() => loops).toBe(2);

    drain.request();
    await running;
    expect(loops).toBe(2);
  });

  test("ends with the loop, and does not call its own goodbye a loss", async () => {
    const { key, drain, lines, log, start } = session();
    const { port } = await start(0);
    await runOverRunner({
      address: { host: HOST, port, key },
      drain,
      log,
      runLoop: () => Promise.resolve(),
    });
    expect(lines).toEqual(["Connected to this tenant's container."]);
  });

  test("a drain ends the wait for a runner that never answers", async () => {
    const { key, drain, lines, log, start } = session();
    const runner = await start(0);
    await runner.close();
    const running = runOverRunner({
      address: { host: HOST, port: runner.port, key },
      drain,
      log,
      runLoop: () => Promise.reject(new Error("no loop without a runner")),
    });
    await expect.poll(() => lines.length).toBe(1);
    drain.request();
    await running;
  });
});
