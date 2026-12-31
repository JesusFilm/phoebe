import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished } from "vite-plus/test";
import {
  inShell,
  type UnitCommand,
  type UnitExecution,
  type UnitProcess,
} from "../execution-backend.ts";
import { connectToRunner, type RunnerAddress, type RunnerConnection } from "./connect.ts";

export const HOST = "127.0.0.1";
export const PLACE = { unit: { kind: "issues", id: "issue:7" }, workspace: "scratch" } as const;
export const PATH = "/usr/local/bin:/usr/bin:/bin";
export const LEAVES_A_CHILD = "sleep 60 >/dev/null 2>&1 & echo $!; wait";
export const MAIN = join(import.meta.dirname, "main.ts");

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "phoebe-runner-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A folder for a runner to keep its copy and the clones in. */
export function runnerDir(): string {
  const parent = mkdtempSync(join(tmpdir(), "phoebe-runner-data-"));
  chmodSync(parent, 0o755);
  onTestFinished(() => {
    try {
      rmSync(parent, { recursive: true, force: true });
    } catch {}
  });
  return join(parent, "data");
}

export async function connected(address: Omit<RunnerAddress, "host">): Promise<RunnerConnection> {
  const connection = await connectToRunner({ host: HOST, ...address });
  onTestFinished(() => connection.close());
  return connection;
}

export function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

export const expectGone = (pid: number): Promise<void> =>
  expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);

export function startIn(
  execution: UnitExecution,
  script: string,
  opts: Partial<UnitCommand> = {},
): UnitProcess {
  return execution.start({ ...inShell(script), cwd: tmpdir(), env: { PATH }, ...opts });
}

export async function firstOutput(child: UnitProcess): Promise<string> {
  return await new Promise((done) => child.stdout.on("data", (chunk) => done(chunk.toString())));
}

export const failure = (child: UnitProcess): Promise<Error> =>
  new Promise((done) => child.on("error", done));

export const closed = (child: UnitProcess): Promise<number | null> =>
  new Promise((done) => child.on("close", done));

export type RunnerProcess = {
  readonly child: ChildProcess;
  readonly port: Promise<number>;
  readonly exit: Promise<number | null>;
  log(): string;
};

/** Start the runner the way a container does, as a process with nothing but `env`. */
export function runMain(env: Record<string, string>): RunnerProcess {
  const child = spawn(process.execPath, [MAIN], {
    cwd: env["TMPDIR"],
    env: { PATH, PHOEBE_RUNNER_PORT: "0", PHOEBE_RUNNER_DIR: runnerDir(), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const port = new Promise<number>((done) => {
    const read = (chunk: Buffer): void => {
      log += chunk.toString();
      const listening = /Listening on port (\d+)/.exec(log);
      if (listening) done(Number(listening[1]));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
  });
  const exit = new Promise<number | null>((done) => child.on("close", done));
  onTestFinished(async () => {
    child.kill("SIGTERM");
    await exit;
  });
  return { child, port, exit, log: () => log };
}
