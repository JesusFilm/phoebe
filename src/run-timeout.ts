import { workKindOverride, type WorkKindsField } from "./config-schema.ts";
import { envNames, kindEnvNames, readNumber, settingAt } from "./settings-catalogue.ts";

const RUN_TIMEOUT_SETTING = settingAt("runTimeoutMs");

/** 45 minutes — the shipped default whole-unit budget (config `runTimeoutMs`). */
export const DEFAULT_RUN_TIMEOUT_MS = 2_700_000;

/** Thrown when a unit exceeds its wall-clock budget. */
export class RunTimeoutError extends Error {
  readonly elapsedMs: number;
  constructor(elapsedMs: number) {
    super(`Work unit exceeded its ${elapsedMs}ms wall-clock budget and was aborted.`);
    this.name = "RunTimeoutError";
    this.elapsedMs = elapsedMs;
  }
}

/**
 * Resolve the run timeout: `PHOEBE_RUN_TIMEOUT_MS` (a positive number) wins,
 * else the config field, else the shipped default — env beats file at the
 * `runTimeoutMs` path, which is the catalogue's one rule at its shallowest.
 */
export function resolveRunTimeoutMs(
  env: NodeJS.ProcessEnv,
  configValue: number = DEFAULT_RUN_TIMEOUT_MS,
): number {
  const fromEnv = readNumber(env, envNames(RUN_TIMEOUT_SETTING));
  if (fromEnv !== undefined) return fromEnv;
  return configValue > 0 ? configValue : DEFAULT_RUN_TIMEOUT_MS;
}

/**
 * One kind's run timeout (#415), on the same ladder the provider knobs use:
 *
 *   1. per-kind env    (`PHOEBE_ISSUES_RUN_TIMEOUT_MS`)
 *   2. per-kind config (`kinds.issues.runTimeoutMs`)
 *   3. global env      (`PHOEBE_RUN_TIMEOUT_MS`)
 *   4. the tenant's    `runTimeoutMs`, else the shipped default
 *
 * Per-kind config outranks the global env var for the reason it does there: a
 * kind's block is durable policy, and only the kind-specific var pushes it
 * aside. An intake sweep that should die after two minutes and an
 * implementation kind that legitimately runs an hour no longer have to agree.
 */
export function resolveRunTimeoutMsForKind(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  workKinds: WorkKindsField;
  configValue?: number;
}): number {
  const { kind, env, workKinds } = opts;
  const perKind = readNumber(env, kindEnvNames(RUN_TIMEOUT_SETTING, kind));
  if (perKind !== undefined) return perKind;
  const declared = workKindOverride(workKinds, kind)?.runTimeoutMs;
  if (declared !== undefined && declared > 0) return declared;
  return resolveRunTimeoutMs(env, opts.configValue);
}

/** The timers a deadline runs on; a test hands in ones it fires by hand. */
export type DeadlineTimers = {
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

const realTimers: DeadlineTimers = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Run `work` under a wall-clock deadline. `work` receives an `AbortSignal` that
 * fires when the budget expires; it must wire that signal to whatever it spawns
 * (the agent child) so the abort actually kills the hung process. If the
 * deadline wins the race, this rejects with `RunTimeoutError` after signalling
 * the abort; otherwise it resolves/rejects with `work`'s own result and the
 * timer is always cleared.
 *
 * `overtimeMs` is asked once, when the budget runs out. A positive answer
 * holds the deadline that much longer without aborting, and `work` that
 * settles inside it settles the run as if it had finished in time.
 */
export async function runWithDeadline<T>(opts: {
  ms: number;
  work: (signal: AbortSignal) => Promise<T>;
  overtimeMs?: () => number;
  timers?: DeadlineTimers;
}): Promise<T> {
  const timers = opts.timers ?? realTimers;
  const controller = new AbortController();
  let timedOut = false;
  let handle: unknown;

  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    const expire = (): void => {
      timedOut = true;
      controller.abort();
      resolve({ kind: "timeout" });
    };
    handle = timers.setTimer(() => {
      const overtime = opts.overtimeMs?.() ?? 0;
      if (overtime > 0) handle = timers.setTimer(expire, overtime);
      else expire();
    }, opts.ms);
  });
  const settled = opts.work(controller.signal).then(
    (value) => ({ kind: "ok" as const, value }),
    (error: unknown) => ({ kind: "error" as const, error }),
  );

  try {
    const outcome = await Promise.race([settled, timeout]);
    if (timedOut || outcome.kind === "timeout") throw new RunTimeoutError(opts.ms);
    if (outcome.kind === "error") throw outcome.error;
    return outcome.value;
  } finally {
    timers.clearTimer(handle);
  }
}
