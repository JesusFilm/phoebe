import { spawn } from "node:child_process";
import type {
  DoctorFailure,
  DoctorReport,
  DoctorSection,
  DoctorTrigger,
} from "../src/contracts/doctor.ts";
import { DOCTOR_DEADLINE_MS } from "../src/doctor-deadline.ts";
import { DOCTOR_LEASE_ENV, encodeDoctorLeases, type DoctorLeases } from "../src/doctor-lease.ts";
import { engineNodeArgs } from "./compile-cache.mjs";

/** The fixed schedule (#507 §6): four runs a day, jittered per deployment. */
export const DOCTOR_SCHEDULE_MS = 6 * 60 * 60 * 1000;

/**
 * How far a deployment's own schedule may sit off the six-hour boundary. Fixed
 * at startup and applied to every wait, so a host running twenty containers
 * does not send twenty doctors at GitHub in the same second.
 */
export const DOCTOR_SCHEDULE_JITTER_MS = 30 * 60 * 1000;

/** The backstop after doctor's own deadline: it had five minutes, then thirty seconds. */
export const DOCTOR_KILL_GRACE_MS = 30 * 1000;

const DOCTOR_SIGKILL_AFTER_MS = 5 * 1000;

const DOCTOR_STDOUT_LIMIT = 4 * 1024 * 1024;

/** What one run produced: a report, or the reason there is none. */
export type DoctorRunResult =
  | { outcome: "ok"; report: DoctorReport }
  | { outcome: DoctorFailure; detail: string };

/**
 * What became of one ask, answered the moment it lands. Two halves, because a
 * device and the report want different things: `outcome` is the word a receipt
 * carries back within the moment, and `result` is the run itself, which may be
 * five minutes away.
 *
 * `started` and `joined` are the whole of it on a running deployment. `refused`
 * is the one that is not about doctor at all — a container on its way down,
 * where the honest answer is that nothing will run.
 */
export type DoctorAsk = {
  outcome: "started" | "joined" | "refused";
  /** Why, for `refused`. Absent otherwise: a run that began explains itself. */
  detail?: string;
  /** The run this ask belongs to, whether it began it or joined it. */
  result: Promise<DoctorRunResult>;
};

export type DoctorRunner = {
  /**
   * Ask for a run. A run already in flight is joined rather than doubled, and a
   * reconcile parks the ask until the fleet is back up — so `result` is "the
   * result of the run your trigger belongs to", which is what the report needs
   * it to be, and `outcome` is which of those two happened, which is what a
   * device's receipt needs it to be.
   */
  request: (trigger: DoctorTrigger, by?: string) => DoctorAsk;
  /** The engine axis is moving: park triggers until the fleet comes back. */
  noteReconcile: () => void;
  /**
   * A child was spawned, so the fleet is up. The first one is this deployment's
   * boot trigger; a later one releases whatever the reconcile parked.
   */
  noteFleetUp: () => void;
  /** Arm the six-hour schedule. */
  start: () => void;
  /** Drop the schedule. The container is going down; nothing is cancelled mid-run. */
  stop: () => void;
};

type Timer = { clear: () => void };

export type DoctorRunnerDeps = {
  /** Start one run. Injected so the supervisor's tests never spawn anything. */
  run: (trigger: DoctorTrigger) => Promise<DoctorRunResult>;
  /** The section as it now stands, for the deployment report. */
  onSection: (section: Omit<DoctorSection, "updatedAt">) => void;
  now?: () => number;
  scheduleMs?: number;
  /** A fraction in [0, 1) — this deployment's place in the jitter window. */
  jitter?: () => number;
  /** Injected for tests; the real one is an unrefed `setTimeout`. */
  setTimer?: (ms: number, fire: () => void) => Timer;
  /** A run that produced nothing. One log line, so a silent doctor is not silent. */
  onFailure?: (result: { outcome: DoctorFailure; detail: string }) => void;
};

const defaultTimer = (ms: number, fire: () => void): Timer => {
  const handle = setTimeout(fire, ms);
  handle.unref?.();
  return { clear: () => clearTimeout(handle) };
};

/**
 * Build the runner. Nothing runs until {@link DoctorRunner.start} arms the
 * schedule and the fleet's first child reports up.
 */
export function createDoctorRunner(deps: DoctorRunnerDeps): DoctorRunner {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? defaultTimer;
  const scheduleMs = deps.scheduleMs ?? DOCTOR_SCHEDULE_MS;
  const jitter = deps.jitter ?? Math.random;
  const offsetMs = Math.floor(jitter() * DOCTOR_SCHEDULE_JITTER_MS);

  const iso = (ms: number): string => new Date(ms).toISOString();

  let report: DoctorReport | null = null;
  let at: string | null = null;
  let trigger: DoctorTrigger | null = null;
  let by: string | undefined;
  let running: { since: string; trigger: DoctorTrigger } | undefined;
  let lastAttempt: { at: string; outcome: DoctorFailure } | undefined;

  let inFlight: Promise<DoctorRunResult> | null = null;
  let reconciling = false;
  let booted = false;
  let schedule: Timer | null = null;
  let stopped = false;
  let parked: {
    trigger: DoctorTrigger;
    by?: string;
    promise: Promise<DoctorRunResult>;
    release: (result: Promise<DoctorRunResult>) => void;
  } | null = null;

  const publish = (): void => {
    deps.onSection({
      report,
      at,
      trigger,
      ...(by !== undefined ? { by } : {}),
      ...(running !== undefined ? { running } : {}),
      ...(lastAttempt !== undefined ? { lastAttempt } : {}),
    });
  };

  const arm = (): void => {
    if (stopped) return;
    schedule?.clear();
    schedule = setTimer(scheduleMs + offsetMs, () => {
      void beginRun("schedule").catch(() => {});
    });
  };

  const beginRun = (nextTrigger: DoctorTrigger, nextBy?: string): Promise<DoctorRunResult> => {
    if (inFlight !== null) return inFlight;
    running = { since: iso(now()), trigger: nextTrigger };
    publish();
    const run = deps
      .run(nextTrigger)
      .catch((error: unknown): DoctorRunResult => ({
        outcome: "crashed",
        detail: error instanceof Error ? error.message : String(error),
      }))
      .then((result) => {
        inFlight = null;
        running = undefined;
        if (result.outcome === "ok") {
          report = result.report;
          at = iso(now());
          trigger = nextTrigger;
          by = nextBy;
          lastAttempt = undefined;
        } else {
          lastAttempt = { at: iso(now()), outcome: result.outcome };
          deps.onFailure?.(result);
        }
        publish();
        arm();
        return result;
      });
    inFlight = run;
    return run;
  };

  const park = (nextTrigger: DoctorTrigger, nextBy?: string): Promise<DoctorRunResult> => {
    if (parked !== null) return parked.promise;
    let release!: (result: Promise<DoctorRunResult>) => void;
    const promise = new Promise<DoctorRunResult>((resolve) => {
      release = (result) => resolve(result);
    });
    parked = {
      trigger: nextTrigger,
      ...(nextBy !== undefined ? { by: nextBy } : {}),
      promise,
      release,
    };
    return promise;
  };

  const request = (nextTrigger: DoctorTrigger, nextBy?: string): DoctorAsk => {
    if (stopped) {
      const detail = "the deployment is shutting down";
      return {
        outcome: "refused",
        detail,
        result: Promise.resolve({ outcome: "crashed", detail }),
      };
    }
    if (inFlight !== null) return { outcome: "joined", result: inFlight };
    if (reconciling) return { outcome: "joined", result: park(nextTrigger, nextBy) };
    return { outcome: "started", result: beginRun(nextTrigger, nextBy) };
  };

  return {
    request,

    noteReconcile() {
      reconciling = true;
      void park("reconcile").catch(() => {});
    },

    noteFleetUp() {
      const first = !booted;
      booted = true;
      reconciling = false;
      const waiting = parked;
      parked = null;
      if (waiting !== null) {
        waiting.release(beginRun(waiting.trigger, waiting.by));
        return;
      }
      if (first) void request("boot").result.catch(() => {});
    },

    start() {
      stopped = false;
      arm();
    },

    stop() {
      stopped = true;
      schedule?.clear();
      schedule = null;
    },
  };
}

/**
 * Spawn `phoebe doctor --json` from the bootstrapper's own installed package
 * and read the report off its stdout.
 *
 * stdout is captured because it carries the report; stderr is inherited, so a
 * doctor that complains does it into the container's log where an operator
 * already looks. The JSON is taken from the last line that looks like an
 * object: a kind module loaded by the declared-key scan is free to print, and
 * one stray line on stdout must not cost the report.
 */
export function spawnDoctor(opts: {
  entry: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  leases: DoctorLeases;
  killAfterMs?: number;
}): Promise<DoctorRunResult> {
  const killAfterMs = opts.killAfterMs ?? DOCTOR_DEADLINE_MS + DOCTOR_KILL_GRACE_MS;
  const leases = encodeDoctorLeases(opts.leases);
  return new Promise<DoctorRunResult>((resolve) => {
    let settled = false;
    const settle = (result: DoctorRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
      resolve(result);
    };

    const child = spawn(process.execPath, engineNodeArgs(opts.entry, ["doctor", "--json"]), {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...opts.env,
        ...(leases === "" ? {} : { [DOCTOR_LEASE_ENV]: leases }),
      },
    });

    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < DOCTOR_STDOUT_LIMIT) stdout += chunk;
    });

    let killed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineTimer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), DOCTOR_SIGKILL_AFTER_MS);
      killTimer.unref?.();
    }, killAfterMs);
    deadlineTimer.unref?.();

    child.on("error", (error: Error) => {
      settle({ outcome: "crashed", detail: error.message });
    });

    child.on("close", (code, signal) => {
      const report = parseDoctorStdout(stdout);
      if (report !== null) {
        settle({ outcome: "ok", report });
        return;
      }
      if (killed) {
        settle({
          outcome: "timed-out",
          detail: `killed after ${Math.round(killAfterMs / 1000)}s without a report`,
        });
        return;
      }
      settle({
        outcome: "crashed",
        detail:
          signal !== null
            ? `doctor died on ${signal} without a report`
            : `doctor exited ${code ?? "?"} without a report on stdout`,
      });
    });
  });
}

/**
 * The report out of a child's stdout, or null when there is none to have. The
 * last JSON-object line wins — `--json` prints the report last, and anything a
 * check printed on the way past is behind it.
 */
export function parseDoctorStdout(stdout: string): DoctorReport | null {
  const lines = stdout.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isDoctorReport(parsed)) return parsed;
  }
  return null;
}

function isDoctorReport(value: unknown): value is DoctorReport {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DoctorReport>;
  return (
    Array.isArray(candidate.checks) &&
    Array.isArray(candidate.tenants) &&
    typeof candidate.ok === "boolean"
  );
}
