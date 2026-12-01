export interface DrainSignal {
  /** True once a drain has been requested; never flips back. */
  readonly requested: boolean;
  /**
   * Resolve after `ms`, or immediately once a drain is requested — whichever
   * comes first. A drain arriving mid-wait wakes it so the loop stops promptly
   * rather than sleeping out the full poll interval.
   *
   * Several waits may be outstanding at once. The engine loop races this
   * against its in-flight units settling (#422), so a wait it stopped caring
   * about is still pending when the next one starts — and a wait that keeps a
   * single shared waker slot would have the abandoned timer clear the live
   * one's, leaving a later SIGTERM with nothing to wake.
   */
  wait(ms: number): Promise<void>;
  /** Remove the signal listeners and cancel any pending wait. Idempotent. */
  dispose(): void;
}

export function installDrainSignal(
  emitter: NodeJS.EventEmitter = process,
  signals: readonly NodeJS.Signals[] = ["SIGTERM"],
): DrainSignal {
  let requested = false;
  const wakers = new Set<() => void>();

  const onSignal = () => {
    requested = true;
    for (const wake of wakers) wake();
  };
  for (const signal of signals) emitter.on(signal, onSignal);

  return {
    get requested() {
      return requested;
    },
    wait(ms: number): Promise<void> {
      if (requested) return Promise.resolve();
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const settle = (): void => {
          clearTimeout(timer);
          wakers.delete(settle);
          resolve();
        };
        timer = setTimeout(settle, ms);
        wakers.add(settle);
      });
    },
    dispose() {
      for (const signal of signals) emitter.off(signal, onSignal);
      for (const wake of wakers) wake();
    },
  };
}
