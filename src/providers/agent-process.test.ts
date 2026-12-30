import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { createLocalBackend } from "../local-backend.ts";
import { AGENT_KILL_GRACE_MS, spawnThrough } from "./agent-process.ts";
import { PROVIDERS } from "./providers.ts";

const SAVES_ITS_SESSION = `#!/bin/sh
trap 'sleep 0.3; echo "the conversation" > session; exit 0' TERM
sleep 60 &
echo $! > child
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
while :; do sleep 0.05; done
`;

const IGNORES_THE_STOP = `#!/bin/sh
trap '' TERM
sleep 60 &
echo $! > child
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
while :; do sleep 0.05; done
`;

async function startAgent(script: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "phoebe-agent-process-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "claude"), script);
  chmodSync(join(dir, "claude"), 0o755);
  const execution = await createLocalBackend().openUnit({
    unit: { kind: "issues", id: "issue:7" },
    workspace: "scratch",
  });
  onTestFinished(() => execution.close());
  const deadline = new AbortController();
  let up = (): void => {};
  const started = new Promise<void>((resolve) => {
    up = resolve;
  });
  const run = PROVIDERS.claude.startRun({
    prompt: "p",
    model: "m",
    cwd: dir,
    env: { PATH: `${dir}:/usr/local/bin:/usr/bin:/bin` },
    signal: deadline.signal,
    spawn: spawnThrough(execution.start),
    onEvent: (event) => {
      if (event.type === "session") up();
    },
  });
  await started;
  const childOfTheAgent = Number(readFileSync(join(dir, "child"), "utf8"));
  const childIsRunning = (): boolean => {
    try {
      return process.kill(childOfTheAgent, 0);
    } catch {
      return false;
    }
  };
  expect(childIsRunning()).toBe(true);
  const savedSession = (): string => readFileSync(join(dir, "session"), "utf8");
  return { execution, deadline, run, childIsRunning, savedSession };
}

describe("stopping an agent that started a child", () => {
  test("the agent saves its session, then its child is killed", async () => {
    const { run, childIsRunning, savedSession } = await startAgent(SAVES_ITS_SESSION);
    run.stop();
    expect(await run.done).toMatchObject({ exitCode: 0, sessionId: "sess-1" });
    expect(savedSession()).toBe("the conversation\n");
    await expect.poll(childIsRunning, { timeout: 5_000 }).toBe(false);
  });

  test("a unit that closes right after its deadline still lets the agent save its session", async () => {
    const { execution, deadline, childIsRunning, savedSession } =
      await startAgent(SAVES_ITS_SESSION);
    deadline.abort();
    await execution.close();
    expect(savedSession()).toBe("the conversation\n");
    await expect.poll(childIsRunning, { timeout: 5_000 }).toBe(false);
  });

  test("an agent that ignores the stop is killed with its child when the grace ends", async () => {
    const { run, childIsRunning } = await startAgent(IGNORES_THE_STOP);
    const stoppedAt = Date.now();
    run.stop();
    expect(await run.done).toMatchObject({ exitCode: 1, sessionId: "sess-1" });
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(AGENT_KILL_GRACE_MS - 50);
    await expect.poll(childIsRunning, { timeout: 5_000 }).toBe(false);
  }, 20_000);
});
