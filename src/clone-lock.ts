import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSleepSync, type SleepSync } from "./backoff.ts";

/** The lock directory inside a tenant's `state/` dir. */
export const CLONE_LOCK_DIR = "clone.lock";

const POLL_MS = 500;

const STALE_AFTER_MS = 30 * 60 * 1000;

export type CloneLockOptions = {
  sleepSync?: SleepSync;
  now?: () => number;
  staleAfterMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
};

function lockAgeMs(lockDir: string, now: number): number | null {
  try {
    return now - statSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Run `fn` holding the tenant's clone lock, waiting for whoever holds it now.
 * Released in `finally`, so a throwing `fn` does not strand the next process.
 *
 * The waiter breaks a lock older than `staleAfterMs` rather than waiting
 * forever on a dead holder, and says so — an unexplained break is the kind of
 * thing an operator finds out about from the damage.
 */
export function withCloneLock<T>(stateDir: string, fn: () => T, opts: CloneLockOptions = {}): T {
  const sleepSync = opts.sleepSync ?? defaultSleepSync;
  const now = opts.now ?? (() => Date.now());
  const staleAfterMs = opts.staleAfterMs ?? STALE_AFTER_MS;
  const pollMs = opts.pollMs ?? POLL_MS;
  const log = opts.log ?? ((line: string) => console.log(line));
  const lockDir = join(stateDir, CLONE_LOCK_DIR);

  mkdirSync(stateDir, { recursive: true });
  let waiting = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!waiting) {
        log(`waiting for the clone lock at ${lockDir} — another pipeline is cloning.`);
        waiting = true;
      }
      const age = lockAgeMs(lockDir, now());
      if (age !== null && age > staleAfterMs) {
        log(
          `breaking the clone lock at ${lockDir} — held for ` +
            `${Math.round(age / 60_000)}min, so its holder is gone.`,
        );
        rmSync(lockDir, { recursive: true, force: true });
      }
      sleepSync(pollMs);
    }
  }

  try {
    writeFileSync(join(lockDir, "owner"), `pid=${process.pid}\n`);
  } catch {}
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}
