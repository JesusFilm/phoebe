import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vite-plus/test";
import { DEFAULT_DRAIN_TIMEOUT_MS } from "../bootstrap/supervise-fleet.ts";

const ENGINE_IPC_URL = new URL("./engine-ipc.ts", import.meta.url).href;
const DRAIN_URL = new URL("./drain.ts", import.meta.url).href;
const EXIT_WITHIN_MS = 5_000;

const dir = mkdtempSync(join(tmpdir(), "phoebe-engine-ipc-test-"));
const entry = join(dir, "engine.mjs");
writeFileSync(
  entry,
  [
    `import { createEngineIpc, processChannel } from ${JSON.stringify(ENGINE_IPC_URL)};`,
    `import { installDrainSignal } from ${JSON.stringify(DRAIN_URL)};`,
    `const ipc = createEngineIpc(processChannel(), { schedules: () => true, log: () => {} });`,
    `const drain = installDrainSignal();`,
    `process.send({ type: "ready" });`,
    `await drain.wait(${DEFAULT_DRAIN_TIMEOUT_MS});`,
    `drain.dispose();`,
    `if (process.argv[2] !== "keep-listeners") ipc.dispose();`,
  ].join("\n"),
);

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function drainedEngine(args: string[]): Promise<ChildProcess> {
  const child = fork(entry, args, { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once("message", () => resolve());
    child.once("exit", (code, signal) => reject(new Error(`exited early: ${code ?? signal}`)));
  });
  child.kill("SIGTERM");
  return child;
}

function exitWithin(child: ChildProcess, ms: number): Promise<number | null | "still running"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("still running"), ms);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe("an engine forked with IPC, after a drain", () => {
  test("exits 0 on its own once its loop returns", async () => {
    const child = await drainedEngine([]);
    expect(await exitWithin(child, EXIT_WITHIN_MS)).toBe(0);
  });

  test("stays up while its message listeners are left on the channel", async () => {
    const child = await drainedEngine(["keep-listeners"]);
    expect(await exitWithin(child, 1_500)).toBe("still running");
  });
});
