import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STOP_GRACE_MS,
  type ExecutionBackend,
  type OpenExecution,
  type StartProcess,
  type UnitCommand,
  type UnitOutput,
  type UnitProcess,
} from "./execution-backend.ts";
import { createLocalFiles } from "./local-files.ts";

const KILLED_EXIT_MAX_MS = 1_000;

const NO_INPUT: UnitProcess["stdin"] = { write: () => {}, end: () => {}, on: () => {} };
const NO_OUTPUT: UnitOutput = { on: () => {}, destroy: () => {} };

function spawnChild(command: UnitCommand, stdout: "pipe" | number): ChildProcess {
  return spawn(command.file, command.args, {
    cwd: command.cwd,
    env: command.env,
    detached: true,
    stdio: [
      command.stdin === "none" ? "ignore" : "pipe",
      stdout,
      command.stderr === "engine" ? "inherit" : "pipe",
    ],
  });
}

type LocalProcess = UnitProcess & { endOnceGraceIsOver(): Promise<void> };

function isPidTaken(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(leader: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(-leader, signal);
  } catch {
    return false;
  }
}

function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function processOf(child: ChildProcess, command: UnitCommand, stdout?: UnitOutput): LocalProcess {
  const { pid } = child;
  const sigtermToTree = command.sigterm === "tree";
  let ended = pid === undefined;
  let stopping = false;

  const signalTree = (signal: NodeJS.Signals): boolean => {
    if (pid === undefined) return false;
    const pidWasReused = ended && isPidTaken(pid);
    return !pidWasReused && signalGroup(pid, signal);
  };
  const exit = new Promise<void>((resolve) => {
    if (ended) resolve();
    child.on("exit", () => {
      ended = true;
      if (stopping && !sigtermToTree) signalTree("SIGKILL");
      resolve();
    });
  });

  return {
    stdin: child.stdin ?? NO_INPUT,
    stdout: stdout ?? child.stdout ?? NO_OUTPUT,
    stderr: child.stderr ?? NO_OUTPUT,
    on: (event, listener) => child.on(event, listener),
    kill: (signal = "SIGTERM") => {
      stopping = true;
      if (signal === "SIGKILL" || sigtermToTree) return signalTree(signal);
      return ended ? signalTree("SIGKILL") : child.kill(signal);
    },
    endOnceGraceIsOver: async () => {
      if (stopping) await settledWithin(exit, STOP_GRACE_MS);
      signalTree("SIGKILL");
      await settledWithin(exit, KILLED_EXIT_MAX_MS);
    },
  };
}

function startWithStdoutInFile(command: UnitCommand, stdoutDir: string): LocalProcess {
  const dir = mkdtempSync(join(stdoutDir, "phoebe-stdout-"));
  const path = join(dir, "stdout");
  const removeDir = (): void => rmSync(dir, { recursive: true, force: true });
  const spawnInto = (fd: number): ChildProcess => {
    try {
      return spawnChild(command, fd);
    } finally {
      closeSync(fd);
    }
  };
  try {
    const child = spawnInto(openSync(path, "w", 0o600));
    const stdout = new EventEmitter();
    child.on("error", removeDir);
    child.on("close", () => {
      if (existsSync(path)) stdout.emit("data", readFileSync(path));
      removeDir();
    });
    return processOf(child, command, {
      on: (event, listener) => stdout.on(event, listener),
      destroy: () => stdout.removeAllListeners(),
    });
  } catch (error) {
    removeDir();
    throw error;
  }
}

function startProcess(command: UnitCommand, stdoutDir = tmpdir()): LocalProcess {
  return command.stdout === "file"
    ? startWithStdoutInFile(command, stdoutDir)
    : processOf(spawnChild(command, "pipe"), command);
}

/** Starts a command as a child process of the engine. */
export const startLocalProcess: StartProcess = (command) => startProcess(command);

/** An execution on this machine that belongs to no unit, for a caller that was given none. */
export function localExecution(): OpenExecution {
  return { start: startLocalProcess, ...createLocalFiles(() => {}) };
}

/**
 * The backend that runs unit work in the engine's own container, as child
 * processes of the engine. Each process leads a process group, and stopping it
 * or closing its unit kills that group. A child that starts a session of its
 * own has left the group and keeps running. `stdoutDir` is where output that a
 * command asked to have collected in a file goes, instead of the temporary folder.
 */
export function createLocalBackend(opts: { stdoutDir?: string } = {}): ExecutionBackend {
  return {
    openUnit: ({ unit }) => {
      const started: LocalProcess[] = [];
      let closing: Promise<void> | null = null;
      const assertOpen = (refused: string): void => {
        if (closing !== null) throw new Error(`${unit.kind} ${unit.id} is over; not ${refused}.`);
      };
      const endAll = async (): Promise<void> => {
        await Promise.all(started.map((child) => child.endOnceGraceIsOver()));
      };
      return Promise.resolve({
        start: (command) => {
          assertOpen(`starting ${command.file}`);
          const child = startProcess(command, opts.stdoutDir);
          started.push(child);
          return child;
        },
        ...createLocalFiles(assertOpen),
        close: () => (closing ??= endAll()),
      });
    },
  };
}
