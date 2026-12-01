/** How long one doctor run has to answer before its unfinished checks go unknown. */
export const DOCTOR_DEADLINE_MS = 5 * 60 * 1000;

/** What a check that ran out of time says, in the `detail` every check carries. */
export const DEADLINE_DETAIL = "deadline passed — this check did not finish";

/** The result of racing work against the clock: it finished, or the clock won. */
export type Raced<T> = { done: true; value: T } | { done: false };

export type Deadline = {
  /** Has the clock run out? Ask before starting a check that cannot be raced. */
  expired: () => boolean;
  /** Wait for `work`, or give up on it when the deadline passes first. */
  race: <T>(work: Promise<T>) => Promise<Raced<T>>;
  /** Drop the timer. A CLI process must not be held open by its own deadline. */
  cancel: () => void;
};

/**
 * Start the clock. The timer is unrefed as well as cancellable, so a run that
 * finishes early never keeps the process alive waiting for its own deadline —
 * and a caller that forgets to cancel is not a hang.
 */
export function createDeadline(ms: number, now: () => number = Date.now): Deadline {
  const startedAt = now();
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const passed = new Promise<void>((resolve) => {
    timer = setTimeout(
      () => {
        fired = true;
        resolve();
      },
      Math.max(0, ms),
    );
    timer.unref?.();
  });
  return {
    expired: () => fired || now() - startedAt >= ms,
    race: async <T>(work: Promise<T>): Promise<Raced<T>> => {
      const settled = work.then(
        (value): { ok: true; value: T } | { ok: false; error: unknown } => ({ ok: true, value }),
        (error: unknown): { ok: true; value: T } | { ok: false; error: unknown } => ({
          ok: false,
          error,
        }),
      );
      const outcome = await Promise.race([settled, passed.then(() => null)]);
      if (outcome === null) return { done: false };
      if (!outcome.ok) throw outcome.error;
      return { done: true, value: outcome.value };
    },
    cancel: () => {
      if (timer !== null) clearTimeout(timer);
    },
  };
}

/** A clock that never runs out — the default for a caller that passes none. */
export function noDeadline(): Deadline {
  return {
    expired: () => false,
    race: async <T>(work: Promise<T>): Promise<Raced<T>> => ({ done: true, value: await work }),
    cancel: () => {},
  };
}
