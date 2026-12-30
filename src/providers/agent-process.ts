import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentChild, AgentRun, AgentRunRequest, AgentRunResult, SpawnAgent } from "./types.ts";

/** Grace between SIGTERM and SIGKILL when a run is stopped or aborted (#72). */
export const AGENT_KILL_GRACE_MS = 5_000;

/**
 * The longest a stopped run takes to settle: the SIGTERM grace, then as long
 * again for the SIGKILLed child to close its output. A child whose output is
 * still open by then, held by a process it left behind, is given up on.
 */
export const AGENT_STOP_MAX_MS = 2 * AGENT_KILL_GRACE_MS;

/** How long a provider's command gets to print a session's usage before it is killed. */
export const SESSION_USAGE_TIMEOUT_MS = 10_000;

/** The longest reading a session's usage takes to settle, its command's stop included. */
export const SESSION_USAGE_MAX_MS = SESSION_USAGE_TIMEOUT_MS + AGENT_STOP_MAX_MS;

const defaultSpawn: SpawnAgent = (file, args, opts) =>
  nodeSpawn(file, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });

/**
 * Spawns a command with a file as its stdout, and hands over what the file
 * holds once the command has exited. For a command that exits without waiting
 * for its output to be read, which on a pipe loses all but the first part.
 */
export const spawnWithStdoutInFile: SpawnAgent = (file, args, opts) => {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-stdout-"));
  const path = join(dir, "stdout");
  const removeDir = (): void => rmSync(dir, { recursive: true, force: true });
  const spawnInto = (fd: number) => {
    try {
      return nodeSpawn(file, args, { ...opts, stdio: ["pipe", fd, "pipe"] });
    } finally {
      closeSync(fd);
    }
  };
  try {
    const child = spawnInto(openSync(path, "w", 0o600));
    const { stdin, stderr } = child;
    if (stdin === null || stderr === null) throw new Error(`${file} started without its pipes.`);
    const stdout = new EventEmitter();
    child.on("error", removeDir);
    child.on("close", () => {
      if (existsSync(path)) stdout.emit("data", readFileSync(path));
      removeDir();
    });
    return Object.assign(child, { stdin, stdout, stderr });
  } catch (error) {
    removeDir();
    throw error;
  }
};

/** An agent's child process, as the driver talking to it sees it. */
export type AgentProcess = {
  write(text: string): void;
  /** Close stdin. Safe to call more than once. */
  end(): void;
  /** SIGTERM, then SIGKILL once {@link AGENT_KILL_GRACE_MS} runs out. */
  stop(): void;
};

/** What a driver does with its child: {@link superviseAgent} owns everything else. */
export type AgentProcessDriver = {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  /** The child is up. Called once, with the first writes to make. */
  readonly onStart: (process: AgentProcess) => void;
  readonly onLine: (line: string) => void;
  readonly onStderr: (text: string) => void;
  /** Called once when a stop is asked for, before the child is signalled. */
  readonly onStop?: (process: AgentProcess) => void;
  /** The run's result, read when the child has exited or was given up on. */
  readonly result: (code: number | null) => AgentRunResult;
  /** Called once when the run settles, however it does. */
  readonly cleanup: () => void;
};

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

/** Spawns an agent's process and sees it through to its exit, stopping it on request or abort. */
export function superviseAgent(
  request: Pick<AgentRunRequest, "cwd" | "signal" | "spawn">,
  driver: AgentProcessDriver,
): AgentRun {
  const spawn = request.spawn ?? defaultSpawn;
  let stop: () => void = () => {};

  const done = new Promise<AgentRunResult>((resolve, reject) => {
    let exited = false;
    const release = (): boolean => {
      if (exited) return false;
      exited = true;
      request.signal?.removeEventListener("abort", stop);
      driver.cleanup();
      return true;
    };

    let child: AgentChild;
    try {
      child = spawn(driver.file, driver.args, { cwd: request.cwd, env: driver.env });
    } catch (error) {
      release();
      reject(error);
      return;
    }
    const kill = child.kill?.bind(child);

    let inputOpen = true;
    let signalled = false;
    const agent: AgentProcess = {
      write: (text) => {
        if (inputOpen && !exited) child.stdin.write(text);
      },
      end: () => {
        if (!inputOpen) return;
        inputOpen = false;
        child.stdin.end();
      },
      stop: () => {
        if (signalled || exited || !kill) return;
        signalled = true;
        kill("SIGTERM");
        unrefTimer(
          setTimeout(() => {
            if (exited) return;
            kill("SIGKILL");
            unrefTimer(setTimeout(settle, AGENT_STOP_MAX_MS - AGENT_KILL_GRACE_MS, 1));
          }, AGENT_KILL_GRACE_MS),
        );
      },
    };

    let stopAsked = false;
    stop = (): void => {
      if (stopAsked || exited) return;
      stopAsked = true;
      driver.onStop?.(agent);
      agent.stop();
    };

    const decoder = new StringDecoder("utf8");
    let stdoutBuffer = "";

    const settle = (code: number | null): void => {
      if (exited) return;
      stdoutBuffer += decoder.end();
      if (stdoutBuffer) driver.onLine(stdoutBuffer);
      release();
      resolve(driver.result(code));
    };

    child.stdout.on("data", (chunk) => {
      if (exited) return;
      stdoutBuffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) driver.onLine(line);
    });
    child.stderr.on("data", (chunk) => {
      driver.onStderr(chunk.toString());
    });
    child.stdin.on?.("error", () => {
      inputOpen = false;
    });
    child.on("error", (error) => {
      if (release()) reject(error);
    });
    child.on("close", settle);

    if (request.signal) {
      if (request.signal.aborted) stop();
      else request.signal.addEventListener("abort", stop, { once: true });
    }
    driver.onStart(agent);
  });

  return { done, stop: () => stop() };
}
