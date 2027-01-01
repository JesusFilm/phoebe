import type { ChildProcess } from "node:child_process";
import { readFileSync, readSync, writeFileSync, writeSync } from "node:fs";
import type { Socket } from "node:net";

/** Where a unit's host asks the runner to change the host's mark. */
export const MARK_FD = 4;

const HOST_MARK = 500;
const COMMAND_MARK = 1_000;
const RAISE = 1;
const LOWER = 0;

function ownMark(): number {
  return Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
}

/**
 * Mark a unit's host, so that the kernel kills it before the runner when memory
 * runs out, and raise that mark for as long as the host starts a command. A
 * command begins with the mark its host has at that moment. When the runner has
 * `CAP_SYS_RESOURCE`, the kernel lets nobody without it go below the mark the
 * runner set last, so a command cannot lower its own. The host is no less bound
 * by that, which is why the runner changes the mark for it.
 */
export function keepMarked(host: ChildProcess, requests: Socket): void {
  const atRest = Math.max(HOST_MARK, ownMark());
  const mark = (score: number): void => {
    if (host.pid === undefined || host.exitCode !== null || host.signalCode !== null) return;
    try {
      writeFileSync(`/proc/${host.pid}/oom_score_adj`, String(score));
    } catch {}
  };
  mark(atRest);
  requests.on("error", () => {});
  requests.on("data", (asked: Buffer) => {
    for (const request of asked) {
      mark(request === RAISE ? COMMAND_MARK : atRest);
      if (request === RAISE) requests.write(Buffer.of(RAISE));
    }
  });
}

/**
 * Call `start`, which starts a command, while this process has the mark that
 * commands get. For a host whose runner called {@link keepMarked}. It waits for
 * the runner, so that no command begins with a lower mark.
 */
export function withCommandMark<T>(start: () => T): T {
  writeSync(MARK_FD, Buffer.of(RAISE));
  readSync(MARK_FD, Buffer.alloc(1));
  try {
    return start();
  } finally {
    writeSync(MARK_FD, Buffer.of(LOWER));
  }
}
