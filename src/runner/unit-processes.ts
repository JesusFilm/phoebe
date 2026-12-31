import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

type RunningProcess = { readonly pid: number; readonly parent: number; readonly session: number };

/**
 * The variable that names the run a process belongs to. A process inherits it, so
 * it still tells the run after the parent has exited.
 */
export const RUN_VARIABLE = "PHOEBE_RUN";

const MAX_ROUNDS = 100;
const ROUND_MS = 20;

function runningProcess(pid: number, uid: number): RunningProcess | null {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null;
  }
  const field = (name: string): string =>
    new RegExp(`^${name}:\\s+(\\S+)`, "m").exec(status)?.[1] ?? "";
  const hasEnded = ["Z", "X"].includes(field("State"));
  if (hasEnded || Number(field("Uid")) !== uid) return null;
  return { pid, parent: Number(field("PPid")), session: Number(field("NSsid")) };
}

function processesOf(uid: number): RunningProcess[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map((name) => runningProcess(Number(name), uid))
    .filter((found) => found !== null);
}

function runOf(pid: number): string | null {
  let environment: string;
  try {
    environment = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return null;
  }
  const prefix = `${RUN_VARIABLE}=`;
  return environment.split("\0").find((entry) => entry.startsWith(prefix)) ?? null;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function without(all: readonly RunningProcess[], leaders: ReadonlySet<number>): RunningProcess[] {
  const byPid = new Map(all.map((found) => [found.pid, found]));
  const sparedRuns = new Set([...leaders].map(runOf).filter((run) => run !== null));
  const isInASparedRun = ({ pid }: RunningProcess): boolean => {
    const run = runOf(pid);
    return run !== null && sparedRuns.has(run);
  };
  const isSpared = (found: RunningProcess): boolean => {
    for (let at: RunningProcess | undefined = found; at !== undefined; at = byPid.get(at.parent)) {
      if (leaders.has(at.pid) || leaders.has(at.session) || isInASparedRun(at)) return true;
    }
    return false;
  };
  return all.filter((found) => !isSpared(found));
}

/**
 * Kill everything this process's own user runs, apart from this process and what
 * is in a session, a descendant, or of the run of one of `leaders`. For a process
 * that has a user to itself: with no leaders, whatever else shares the user is
 * killed too.
 */
export function killTheRestOfOwnUser(leaders: readonly number[]): void {
  if (leaders.length === 0) return kill(-1);
  const uid = process.getuid!();
  const spared = new Set(leaders);
  const killed = new Set([process.pid]);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const rest = without(processesOf(uid), spared).filter(({ pid }) => !killed.has(pid));
    if (rest.length === 0) return;
    for (const { pid } of rest) {
      kill(pid);
      killed.add(pid);
    }
  }
}

function killAllAsTheUser(ids: { readonly uid: number; readonly gid: number }): Promise<void> {
  return new Promise((resolve) => {
    const shell = spawn("/bin/sh", ["-c", "kill -KILL -1"], {
      ...ids,
      cwd: "/",
      env: {},
      stdio: "ignore",
    });
    shell.on("error", () => resolve());
    shell.on("exit", () => resolve());
  });
}

/**
 * Kill everything another user runs, whatever group or session it is in. The
 * user's own `kill -1` reaches all of it at once, so nothing can outrun it by
 * forking. False when something was still running after many tries.
 */
export async function killAllOfUser(ids: {
  readonly uid: number;
  readonly gid: number;
}): Promise<boolean> {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    await killAllAsTheUser(ids);
    const left = processesOf(ids.uid);
    if (left.length === 0) return true;
    for (const { pid } of left) kill(pid);
    await sleep(ROUND_MS);
  }
  return false;
}
