import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutionBackend,
  OpenExecution,
  StartProcess,
  UnitCommand,
  UnitOutput,
  UnitProcess,
} from "./execution-backend.ts";
import { createLocalFiles } from "./local-files.ts";

const NO_INPUT: UnitProcess["stdin"] = { write: () => {}, end: () => {}, on: () => {} };
const NO_OUTPUT: UnitOutput = { on: () => {}, destroy: () => {} };

function spawnChild(command: UnitCommand, stdout: "pipe" | number): ChildProcess {
  return spawn(command.file, command.args, {
    cwd: command.cwd,
    env: command.env,
    detached: command.killTree === true,
    stdio: [
      command.stdin === "none" ? "ignore" : "pipe",
      stdout,
      command.stderr === "engine" ? "inherit" : "pipe",
    ],
  });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (child.pid === undefined) return child.kill(signal);
  try {
    return process.kill(-child.pid, signal);
  } catch {
    return child.kill(signal);
  }
}

function processOf(child: ChildProcess, command: UnitCommand, stdout?: UnitOutput): UnitProcess {
  return {
    stdin: child.stdin ?? NO_INPUT,
    stdout: stdout ?? child.stdout ?? NO_OUTPUT,
    stderr: child.stderr ?? NO_OUTPUT,
    on: (event, listener) => child.on(event, listener),
    kill: (signal = "SIGTERM") =>
      command.killTree === true ? killTree(child, signal) : child.kill(signal),
  };
}

function startWithStdoutInFile(command: UnitCommand): UnitProcess {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-stdout-"));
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

/** Starts a command as a child process of the engine. */
export const startLocalProcess: StartProcess = (command) =>
  command.stdout === "file"
    ? startWithStdoutInFile(command)
    : processOf(spawnChild(command, "pipe"), command);

/** An execution on this machine that belongs to no unit, for a caller that was given none. */
export function localExecution(): OpenExecution {
  return { start: startLocalProcess, ...createLocalFiles(() => {}) };
}

/**
 * The backend that runs unit work in the engine's own container, as child
 * processes of the engine. Closing a unit leaves its running processes alone,
 * so an agent that is being stopped keeps its grace to save its session.
 */
export function createLocalBackend(): ExecutionBackend {
  return {
    openUnit: ({ unit }) => {
      let closed = false;
      const assertOpen = (refused: string): void => {
        if (closed) throw new Error(`${unit.kind} ${unit.id} is over; not ${refused}.`);
      };
      return Promise.resolve({
        start: (command) => {
          assertOpen(`starting ${command.file}`);
          return startLocalProcess(command);
        },
        ...createLocalFiles(assertOpen),
        close: () => {
          closed = true;
          return Promise.resolve();
        },
      });
    },
  };
}
