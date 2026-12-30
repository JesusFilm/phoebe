import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { startLocalProcess } from "./local-backend.ts";
import { PromptShellTimeoutError, runPromptShell } from "./prompt-shell.ts";

const ENV: NodeJS.ProcessEnv = { PATH: process.env["PATH"] };

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return !existsSync("/proc/self/stat");
  }
  return !/^\d+ \(.*\) Z/.test(stat);
}

async function waitFor(check: () => boolean, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

describe("runPromptShell", () => {
  let dir: string;
  let pidFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "phoebe-prompt-shell-"));
    pidFile = join(dir, "pids");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function startedPids(): Promise<number[]> {
    await waitFor(
      () => existsSync(pidFile) && readFileSync(pidFile, "utf8").split("\n").length > 2,
    );
    return readFileSync(pidFile, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map(Number);
  }

  function longCommand(opts: { ignoreTerm: boolean }): string {
    const trap = opts.ignoreTerm ? "trap '' TERM; " : "";
    return `${trap}echo $$ > pids; sleep 30 & echo $! >> pids; echo >> pids; wait`;
  }

  test("resolves with the command's stdout, run in cwd with only the env it is given", async () => {
    process.env["PHOEBE_PROMPT_SHELL_LEAK"] = "leaked";
    try {
      const out = await runPromptShell({
        start: startLocalProcess,
        command: 'printf "%s|%s|%s\\n" "$GREETING" "$PHOEBE_PROMPT_SHELL_LEAK" "$(pwd)"',
        cwd: dir,
        env: { ...ENV, GREETING: "hello" },
        timeoutMs: 10_000,
      });
      expect(out).toBe(`hello||${dir}\n`);
    } finally {
      delete process.env["PHOEBE_PROMPT_SHELL_LEAK"];
    }
  });

  test("rejects naming the exit code when the command fails", async () => {
    await expect(
      runPromptShell({
        start: startLocalProcess,
        command: "exit 3",
        cwd: dir,
        env: ENV,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow("Prompt command failed with exit 3: exit 3");
  });

  test("does not start the command when the signal has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runPromptShell({
        start: startLocalProcess,
        command: "touch ran",
        cwd: dir,
        env: ENV,
        timeoutMs: 10_000,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort/i);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  test("an interrupt terminates the command and everything it started", async () => {
    const controller = new AbortController();
    const running = runPromptShell({
      start: startLocalProcess,
      command: longCommand({ ignoreTerm: false }),
      cwd: dir,
      env: ENV,
      timeoutMs: 60_000,
      signal: controller.signal,
      killGraceMs: 10_000,
    });
    const pids = await startedPids();
    const started = Date.now();
    controller.abort();
    await expect(running).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await waitFor(() => pids.every((pid) => !isRunning(pid)))).toBe(true);
  }, 20_000);

  test("the timeout terminates the command and rejects", async () => {
    const running = runPromptShell({
      start: startLocalProcess,
      command: longCommand({ ignoreTerm: false }),
      cwd: dir,
      env: ENV,
      timeoutMs: 300,
      killGraceMs: 10_000,
    });
    const pids = await startedPids();
    await expect(running).rejects.toThrow(PromptShellTimeoutError);
    expect(await waitFor(() => pids.every((pid) => !isRunning(pid)))).toBe(true);
  }, 20_000);

  test.each(["interrupt", "timeout"] as const)(
    "a command that ignores SIGTERM is killed after the grace on %s",
    async (cause) => {
      const controller = new AbortController();
      const running = runPromptShell({
        start: startLocalProcess,
        command: longCommand({ ignoreTerm: true }),
        cwd: dir,
        env: ENV,
        timeoutMs: cause === "timeout" ? 300 : 60_000,
        signal: controller.signal,
        killGraceMs: 300,
      });
      const pids = await startedPids();
      const started = Date.now();
      if (cause === "interrupt") controller.abort();
      await expect(running).rejects.toThrow(
        cause === "interrupt" ? /abort/i : PromptShellTimeoutError,
      );
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await waitFor(() => pids.every((pid) => !isRunning(pid)))).toBe(true);
    },
    20_000,
  );
});
