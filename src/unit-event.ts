import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CurrentUnit, StatusSnapshot, UnitRef } from "./contracts/status-snapshot.ts";

export type { CurrentUnit, StatusSnapshot, UnitRef } from "./contracts/status-snapshot.ts";

/** Snapshot filename inside a pipeline's own dir under `state/` (#62/#63/#418). */
export const STATUS_FILE = "status.json";

/**
 * Where one pipeline's snapshot lives: `state/<pipeline>/status.json`.
 *
 * Per pipeline rather than per tenant because the snapshot has exactly one
 * writer by design — and a tenant now runs several engine processes. Sharing
 * one file, each would drop the other's units from `currentUnits` on every
 * event. The directory is the ownership boundary: one process writes it,
 * `phoebe list` and an operator read it.
 */
export function statusPathFor(stateDir: string, pipeline: string): string {
  return join(stateDir, pipeline, STATUS_FILE);
}

/**
 * What happened to a work unit — the event vocabulary on the rail. `skipped`
 * is the one outcome that is nobody's fault: the unit was picked, and then its
 * worktree turned out to be leased by another pipeline (#418), so this cycle
 * leaves it alone. `waiting-for-slot` is the one event about a unit that has
 * not started: the pass selected it and is parked on the broker's grant (#422).
 */
export type UnitEventName =
  | "started"
  | "waiting-for-slot"
  | "completed"
  | "failed"
  | "timed-out"
  | "quarantined"
  | "skipped"
  | "paused"
  | "lost";

/** One structured unit event (#73 Decision 5). */
export type UnitEvent = {
  ts: string;
  tenant: string;
  pipeline: string;
  unit: UnitRef;
  event: UnitEventName;
  detail?: string;
  /**
   * The unit's whole-run wall-clock budget, carried on `started` so the
   * snapshot can say how long a running unit has before its deadline (#422).
   * The loop always names it; anything else leaves it unset and the snapshot
   * records `null` rather than inventing a number.
   */
  runBudgetMs?: number;
  /**
   * The provider, model and effort the unit runs on, carried on `started` so
   * the snapshot can name them if the process dies before the unit settles
   * (#928). Unset, the snapshot records `null`.
   */
  provider?: string;
  model?: string;
  effort?: string;
  /** The number of the step-up entry those settings came from. Absent on a first run. */
  stepUp?: number;
};

/**
 * The stdout tag every pipeline line carries, the engine's and its agent's alike.
 * Solo mode uses its config's `repoSlug` and the implicit `work` pipeline,
 * never bare and never half-tagged.
 */
export function unitTag(deployment: string, tenant: string, pipeline: string): string {
  return `[${deployment}:${tenant}:${pipeline}]`;
}

/**
 * The name the bracket opens with: what the bootstrapper's `deploymentName`
 * computed, handed down as `PHOEBE_DEPLOYMENT_NAME`. An engine running without
 * a bootstrapper has nobody to ask, so it names itself the way `deploymentName`
 * names a solo tenant — by its own `repoSlug`, never by the constant `phoebe`.
 */
export function deploymentNameFrom(env: NodeJS.ProcessEnv, repoSlug: string): string {
  const name = env["PHOEBE_DEPLOYMENT_NAME"];
  return name !== undefined && name !== "" ? name : repoSlug;
}

/**
 * The engine's three tagged output channels. Every line one engine process
 * writes goes through one of these, so the tag is a property of the process
 * rather than of the 60-odd call sites that would otherwise each have to
 * remember it — which is what "every line" in #418 actually costs.
 */
export type EngineLog = {
  /** The tag itself, for the handful of lines that build their own prefix. */
  tag: string;
  say(line: string): void;
  warn(line: string): void;
  fail(line: string): void;
};

export function createEngineLog(deployment: string, tenant: string, pipeline: string): EngineLog {
  const tag = unitTag(deployment, tenant, pipeline);
  return {
    tag,
    say: (line) => console.log(`${tag} ${line}`),
    warn: (line) => console.warn(`${tag} ${line}`),
    fail: (line) => console.error(`${tag} ${line}`),
  };
}

/** A tagged, human-readable stdout line for one event. `id` is the unit's
 *  kind-owned ref (`pr:123`, `issue:88`) and prints as-is (#348). */
export function formatUnitEventLine(deployment: string, event: UnitEvent): string {
  const head =
    `${unitTag(deployment, event.tenant, event.pipeline)} ${event.event} ` +
    `${event.unit.kind} ${event.unit.id}`;
  return event.detail ? `${head} — ${event.detail}` : head;
}

export function emptyStatus(tenant: string, pipeline: string): StatusSnapshot {
  return {
    tenant,
    pipeline,
    currentUnits: [],
    waitingForSlot: false,
    lastError: null,
    lastErrorAt: null,
    lastTimeoutAt: null,
    updatedAt: "1970-01-01T00:00:00.000Z",
  };
}

function sameUnit(a: UnitRef, b: UnitRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/**
 * Fold a unit event into the snapshot (pure). `started` adds the unit to
 * `currentUnits`; every settling event (`completed`, `failed`, `timed-out`,
 * `quarantined`, `skipped`) removes that one unit and leaves its siblings
 * alone, which is the whole difference concurrency makes here. `failed` and
 * `quarantined` also record the reason as `lastError`, and when as
 * `lastErrorAt`, so `phoebe list` can tell a repo that keeps failing from one
 * that succeeds; `completed` clears both, because a pipeline that has finished
 * a unit since is not failing now (#1053). `timed-out` stamps `lastTimeoutAt`;
 * `skipped` records nothing, because a unit deferred to its lease holder is not
 * this pipeline's error. `lost` records nothing either: the unit's runner went
 * away, and the unit starts again by itself.
 *
 * `waitingForSlot` is set by `waiting-for-slot` and cleared only by `started`.
 * Not by the settling events: a sibling finishing while a pass is parked on the
 * broker says nothing about whether that pass got its slot.
 *
 * Every event refreshes `updatedAt` so a wedged supervisor is visible as a
 * stale timestamp (#63).
 */
export function applyUnitEvent(prev: StatusSnapshot, event: UnitEvent): StatusSnapshot {
  const next: StatusSnapshot = { ...prev, updatedAt: event.ts };
  const without = (): CurrentUnit[] =>
    prev.currentUnits.filter((current) => !sameUnit(current.unit, event.unit));
  switch (event.event) {
    case "started":
      next.currentUnits = [
        ...without(),
        {
          unit: event.unit,
          startedAt: event.ts,
          runBudgetMs: event.runBudgetMs ?? null,
          provider: event.provider ?? null,
          model: event.model ?? null,
          effort: event.effort ?? null,
          ...(event.stepUp !== undefined ? { stepUp: event.stepUp } : {}),
        },
      ];
      next.waitingForSlot = false;
      break;
    case "waiting-for-slot":
      next.waitingForSlot = true;
      break;
    case "completed":
      next.currentUnits = without();
      next.lastError = null;
      next.lastErrorAt = null;
      break;
    case "skipped":
    case "paused":
    case "lost":
      next.currentUnits = without();
      break;
    case "failed":
      next.currentUnits = without();
      next.lastError = event.detail ?? "failed";
      next.lastErrorAt = event.ts;
      break;
    case "timed-out":
      next.currentUnits = without();
      next.lastTimeoutAt = event.ts;
      break;
    case "quarantined":
      next.currentUnits = without();
      next.lastError = event.detail ?? "quarantined";
      next.lastErrorAt = event.ts;
      break;
  }
  return next;
}

/** What a starting child found in its snapshot that no process is doing. */
export type Inherited = {
  /** The snapshot with those claims gone, stamped `ts`. */
  next: StatusSnapshot;
  /** The abandoned units: a previous child started them and never settled them, oldest first. */
  abandoned: CurrentUnit[];
  /** A previous child's pass was parked on the broker when it went away. */
  wasWaitingForSlot: boolean;
  /** `lastError` or `lastTimeoutAt` was set, and was cleared because the caller asked. */
  clearedErrors: boolean;
};

/** What a starting child drops beyond the claims no process is making. */
export type ForgetOptions = {
  /**
   * Also drop `lastError`, `lastErrorAt` and `lastTimeoutAt`, so the report starts this
   * child's life with no warning a previous one left. The tenant's
   * `clearErrorsOnStart`.
   */
  clearErrors?: boolean;
};

/**
 * Drop what a snapshot says is in flight that its new writer is not doing
 * (pure, #670). `null` when there is nothing to drop, so a clean boot writes
 * nothing.
 *
 * The file outlives the process that wrote it, and {@link applyUnitEvent} only
 * removes a unit when that unit's own settling event arrives. A child killed
 * mid-unit never emits one, so its unit stays in `currentUnits` for good: every
 * later child inherits it, and the report reads the pipeline as `working` and
 * `wedged? unit past its budget` for as long as the file exists.
 * `waitingForSlot` lingers the same way, and more quietly: only `started`
 * clears it, so a pass that drained while parked on the broker leaves it set,
 * and a set flag switches off the `no pass` clause that would notice the next
 * child's loop stopping.
 *
 * A pipeline's snapshot has one writer, and a writer that has just started has
 * admitted nothing and is waiting on nothing. So both claims are, at that
 * moment, a dead process's. `lastError`, `lastErrorAt` and `lastTimeoutAt`
 * are left as they were: a restart says nothing about whether the failure is
 * fixed, and the next completed unit is what clears `lastError`. The exception
 * is `options.clearErrors`, the operator's choice that each start begins with
 * none.
 */
export function forgetInherited(
  prev: StatusSnapshot,
  ts: string,
  options: ForgetOptions = {},
): Inherited | null {
  const clearedErrors =
    options.clearErrors === true && (prev.lastError !== null || prev.lastTimeoutAt !== null);
  if (prev.currentUnits.length === 0 && !prev.waitingForSlot && !clearedErrors) return null;
  return {
    next: {
      ...prev,
      currentUnits: [],
      waitingForSlot: false,
      ...(clearedErrors ? { lastError: null, lastErrorAt: null, lastTimeoutAt: null } : {}),
      updatedAt: ts,
    },
    abandoned: prev.currentUnits,
    wasWaitingForSlot: prev.waitingForSlot,
    clearedErrors,
  };
}

/**
 * Read one snapshot, normalized onto the current shape. The file outlives the
 * engine that wrote it — `phoebe boot` relaunches the engine at a new ref
 * against the same state dir — so a snapshot written before `currentUnit`
 * became `currentUnits` (#422) is a live case, not a hypothetical. Filling the
 * missing fields here keeps that an upgrade rather than a migration, and keeps
 * every reader from having to know both shapes.
 */
export function readStatus(path: string): StatusSnapshot | null {
  let parsed: Partial<StatusSnapshot> & { currentUnit?: UnitRef | null };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as typeof parsed;
  } catch {
    return null;
  }
  const empty = emptyStatus(parsed.tenant ?? "", parsed.pipeline ?? "");
  const legacy: CurrentUnit[] = parsed.currentUnit
    ? [
        {
          unit: parsed.currentUnit,
          startedAt: parsed.updatedAt ?? empty.updatedAt,
          runBudgetMs: null,
          provider: null,
          model: null,
          effort: null,
        },
      ]
    : [];
  const currentUnits = (parsed.currentUnits ?? legacy).map(
    (current: Partial<CurrentUnit> & Pick<CurrentUnit, "unit" | "startedAt">): CurrentUnit => ({
      unit: current.unit,
      startedAt: current.startedAt,
      runBudgetMs: current.runBudgetMs ?? null,
      provider: current.provider ?? null,
      model: current.model ?? null,
      effort: current.effort ?? null,
      ...(current.stepUp !== undefined ? { stepUp: current.stepUp } : {}),
    }),
  );
  return {
    tenant: parsed.tenant ?? empty.tenant,
    pipeline: parsed.pipeline ?? empty.pipeline,
    currentUnits,
    waitingForSlot: parsed.waitingForSlot ?? empty.waitingForSlot,
    lastError: parsed.lastError ?? empty.lastError,
    lastErrorAt: parsed.lastErrorAt ?? empty.lastErrorAt,
    lastTimeoutAt: parsed.lastTimeoutAt ?? empty.lastTimeoutAt,
    ...(parsed.containerOutOfDate !== undefined
      ? { containerOutOfDate: parsed.containerOutOfDate }
      : {}),
    updatedAt: parsed.updatedAt ?? empty.updatedAt,
  };
}

/**
 * Persist the snapshot atomically: write a sibling temp file, then `rename` it
 * over `path`. `rename` is atomic within a filesystem, so a concurrent reader
 * (`phoebe list`, or the next emit's `readStatus`) only ever sees the complete
 * old file or the complete new one — never a half-written one, which would parse
 * as invalid JSON and silently fold the event onto `emptyStatus`, discarding
 * `lastError`/`lastTimeoutAt`. The temp name carries the pid so two processes
 * writing the same dir cannot clobber each other's partial file.
 */
export function writeStatus(path: string, snapshot: StatusSnapshot): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${process.pid}.status.json.tmp`);
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`);
  renameSync(tmp, path);
}

export type EmitUnitEvent = (event: Omit<UnitEvent, "tenant" | "pipeline" | "ts">) => void;

/** What one pipeline's snapshot writer is built from — its two entry points share it. */
export type SnapshotWriterDeps = {
  /** The deployment's name, which opens every line the writer logs (#686). */
  deployment: string;
  tenant: string;
  pipeline: string;
  statusPath: string;
  now?: () => string;
  log?: (line: string) => void;
  read?: (path: string) => StatusSnapshot | null;
  write?: (path: string, snapshot: StatusSnapshot) => void;
  /**
   * The snapshot a write folded to, once it is safely on disk. How a
   * supervised engine tells its bootstrapper that the file moved (#532): the
   * deployment report carries the raw snapshot, and the bootstrapper learns of
   * a change over the IPC channel it already has rather than by watching the
   * filesystem. Unset for a standalone engine, which has nobody to tell.
   */
  onSnapshot?: (snapshot: StatusSnapshot) => void;
};

/**
 * Build the `emitUnitEvent` chokepoint for one tenant: it prints the tagged
 * stdout line and refreshes the `status.json` snapshot on disk. Impurities
 * (clock, logger, fs) are injected so it is unit-tested without a real
 * filesystem. A snapshot write failure is swallowed after logging — observability
 * must never take a work unit down.
 */
export function createEmitUnitEvent(deps: SnapshotWriterDeps): EmitUnitEvent {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((line) => console.log(line));
  const read = deps.read ?? readStatus;
  const write = deps.write ?? writeStatus;

  return (partial) => {
    const event: UnitEvent = {
      ...partial,
      tenant: deps.tenant,
      pipeline: deps.pipeline,
      ts: now(),
    };
    log(formatUnitEventLine(deps.deployment, event));
    try {
      const prev = read(deps.statusPath) ?? emptyStatus(deps.tenant, deps.pipeline);
      const next = applyUnitEvent(prev, event);
      write(deps.statusPath, next);
      deps.onSnapshot?.(next);
    } catch (error) {
      log(
        `${unitTag(deps.deployment, deps.tenant, deps.pipeline)} could not refresh status.json — ${String(error)}`,
      );
    }
  };
}

/**
 * Build the boot-time half of the snapshot writer (#670): the call a starting
 * child makes once, before its first pass, to drop what {@link forgetInherited}
 * finds. Each abandoned unit gets one line naming it and when it had started, so
 * the log says a unit was abandoned and not only that the report went quiet.
 * Each one is also handed to `recordAbandoned` (#928), which writes its unit
 * record — after the snapshot is on disk, so a boot that could not drop the
 * unit leaves it for the next boot rather than recording it twice.
 *
 * Same dependencies as {@link createEmitUnitEvent}, and the same posture: a
 * snapshot that cannot be read or written is one log line, never a boot that
 * failed.
 */
export function createForgetInherited(
  deps: SnapshotWriterDeps,
  recordAbandoned?: (abandoned: CurrentUnit) => void,
  options: ForgetOptions = {},
): () => void {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((line) => console.log(line));
  const read = deps.read ?? readStatus;
  const write = deps.write ?? writeStatus;
  const tag = unitTag(deps.deployment, deps.tenant, deps.pipeline);

  return () => {
    try {
      const prev = read(deps.statusPath);
      if (prev === null) return;
      const inherited = forgetInherited(prev, now(), options);
      if (inherited === null) return;
      write(deps.statusPath, inherited.next);
      for (const abandoned of inherited.abandoned) {
        const { unit, startedAt } = abandoned;
        log(
          `${tag} dropped ${unit.kind} ${unit.id} from status.json — started ${startedAt} ` +
            `by a process that is gone, and never settled.`,
        );
        recordAbandoned?.(abandoned);
      }
      if (inherited.wasWaitingForSlot) {
        log(`${tag} cleared a slot wait in status.json — the pass that was parked is gone.`);
      }
      if (inherited.clearedErrors) {
        log(
          `${tag} cleared the last error and timeout from status.json — clearErrorsOnStart is on.`,
        );
      }
      deps.onSnapshot?.(inherited.next);
    } catch (error) {
      log(`${tag} could not clear inherited state from status.json — ${String(error)}`);
    }
  };
}

/**
 * Build the call that keeps `containerOutOfDate` in the snapshot current. It
 * writes only when that changed, so the loop can make it on every pass.
 */
export function createNoteContainer(deps: SnapshotWriterDeps): (outOfDate: string | null) => void {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((line) => console.log(line));
  const read = deps.read ?? readStatus;
  const write = deps.write ?? writeStatus;

  return (outOfDate) => {
    try {
      const prev = read(deps.statusPath) ?? emptyStatus(deps.tenant, deps.pipeline);
      const { containerOutOfDate = null, ...rest } = prev;
      if (containerOutOfDate === outOfDate) return;
      const next: StatusSnapshot = {
        ...rest,
        ...(outOfDate !== null ? { containerOutOfDate: outOfDate } : {}),
        updatedAt: now(),
      };
      write(deps.statusPath, next);
      deps.onSnapshot?.(next);
    } catch (error) {
      log(
        `${unitTag(deps.deployment, deps.tenant, deps.pipeline)} could not note in status.json ` +
          `whether the container is out of date — ${String(error)}`,
      );
    }
  };
}
