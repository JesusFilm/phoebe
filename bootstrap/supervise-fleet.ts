import {
  detectChange,
  type EngineExit,
  type EngineRun,
  type LaunchedEngine,
  type StopLatch,
} from "./reconcile.ts";
import { engineSourcesEqual } from "./engine-source.ts";
import { HEALTHY_RUN_MS } from "./crash-loop.ts";
import {
  diffPipelines,
  HOT_PIPELINE_FIELDS,
  IMPLICIT_WORK_PIPELINE,
  pipelineId,
  type Pipeline,
  type PipelineSample,
  type SupervisedPipeline,
} from "./pipelines.ts";
import type { StateSweepOutcome, StateSweepTrigger } from "./state-sweep.ts";
import {
  diffFleet,
  DuplicateOriginSlugError,
  DuplicateTenantSlugError,
  WorkspaceStructuralChangeError,
  WorkspaceTenantAxisSkip,
  type FleetDiscoverResult,
  type TenantSample,
} from "./tenants.ts";

/** How long to wait before respawning a pipeline's child that died on its own. */
export const CHILD_RESPAWN_BACKOFF_MS = 10_000;
/** Default fleet poll cadence (shared with the single-engine watch). */
export const DEFAULT_FLEET_INTERVAL_MS = 60_000;

/**
 * How long a drain waits for a child to exit after `SIGTERM` before escalating
 * to `SIGKILL` (#79). The engine treats `SIGTERM` as a graceful drain — finish
 * the work unit in flight, start no new one, exit (src/drain.ts) — and that unit
 * is itself bounded by the engine's per-unit run timeout (#72, default 45 min).
 * This grace sits comfortably above that so a legitimately draining unit is never
 * force-killed; it exists only for a child that ignores `SIGTERM` (or whose unit
 * timeout also fails), guaranteeing `drain` — and therefore `drainAll`, which
 * gates both the container-stop path and the in-process engine-relaunch path —
 * always completes rather than hanging on the container's stop grace alone.
 * It is 55 min, 5 min under the 1h `stop_grace_period` the scaffolded compose
 * file sets, so boot escalates and winds down before Docker sends its own
 * `SIGKILL` to the container.
 */
export const DEFAULT_DRAIN_TIMEOUT_MS = 3_300_000;

function hotKnobs(pipeline: Pipeline): string {
  return JSON.stringify(HOT_PIPELINE_FIELDS.map((field) => pipeline[field] ?? null));
}

/** A supervised pipeline's child — enough to drain it and await its exit. */
export type FleetChild = {
  kill: (signal: NodeJS.Signals) => void;
  exited: Promise<EngineExit>;
  /** The child's `stderr` tail, read once `exited` resolves. */
  stderr?: () => readonly string[];
  /** When the process physically exited, on the supervisor's clock; null while it runs. */
  exitedAt?: () => number | null;
};

/**
 * A cancelable one-shot timer backing the drain escalation. Injected — like the
 * poll clock — so the `SIGKILL` path is unit-tested without real timers. `cancel`
 * runs when the child exits within the grace, so a graceful drain leaves no
 * pending timer behind.
 */
export type DrainTimer = (ms: number) => { expired: Promise<void>; cancel: () => void };

const defaultDrainTimer: DrainTimer = (ms) => {
  let cancel = (): void => {};
  const expired = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    cancel = () => clearTimeout(timer);
  });
  return { expired, cancel };
};

/** Discover may be sync or async; samples alone, or samples + hold ids (#86/#91). */
export type FleetDiscoverInput =
  | TenantSample[]
  | FleetDiscoverResult
  | Promise<TenantSample[] | FleetDiscoverResult>;

function normalizeDiscover(raw: TenantSample[] | FleetDiscoverResult): FleetDiscoverResult {
  if (Array.isArray(raw)) return { samples: raw };
  return raw;
}

/** A finished run of one pipeline: {@link EngineRun} plus which pipeline ran it. */
export type FleetRun = EngineRun & {
  /** `<tenantId>#<pipeline>` — the child-map key, broker owner and lease id. */
  pipelineId: string;
  /** The tenant half of {@link pipelineId}, for hooks that answer per tenant. */
  tenantId: string;
  pipeline: SupervisedPipeline;
  /**
   * The universality rule (#401): every pipeline that ran this engine has now
   * crash-looped. False while any sibling is up, which is what makes one pipeline's
   * death survivable — and what keeps a single pipeline's fast crash out of the
   * engine crash-loop guard's count.
   */
  everyPipelineCrashLooping: boolean;
  /** The child's `stderr` tail as it stood when the run ended; empty past the healthy window. */
  stderr?: readonly string[];
};

/** What the supervisor does with a pipeline that ended a run of its own accord. */
export type PipelineExitAction = "respawn" | "relaunch" | "exit";

/**
 * How a pipeline dying on its own is answered, once the universality rule lets the
 * question be asked at all (#401/#416). `decide` is consulted only when every
 * supervised pipeline is crash-looping; a pipeline that dies while a sibling is still up
 * is reaped and respawned whatever the policy would have said, because a pipeline's
 * death alone is never fatal. A solo deployment has one pipeline, so universality is
 * whatever that pipeline just did and the policy sees every death — which is how
 * "the engine exited, so the container exits" survives unchanged.
 */
export type PipelineExitPolicy = {
  /**
   * Is this finished run a crash-loop tick for its pipeline? The universality rule's
   * atom. Defaults to "it died on its own inside {@link SuperviseFleetDeps.healthyRunMs}",
   * matching the crash-loop guard's own healthy window.
   */
  crashLooping?: (run: FleetRun) => boolean;
  /**
   * What to do with the dead pipeline. Consulted once, before the backoff, and
   * handed the backoff the supervisor will wait before acting on the answer.
   */
  decide: (run: FleetRun, backoffMs: number) => PipelineExitAction;
  /**
   * Whether a container stop exits with the supervised pipeline's own status rather
   * than a clean 0. Solo sets it: boot has always given the container its
   * engine's exit, and a shutdown must not launder a failing engine into a clean
   * stop. A fleet cannot — N pipelines have no single status to propagate.
   */
  propagateOnStop?: boolean;
};

export type SuperviseFleetDeps = {
  /** Materialize the shared engine (entry + sha + engine-axis `sample`). */
  launch: () => Promise<LaunchedEngine> | LaunchedEngine;
  /**
   * The tenants that should be running now, with their config fingerprints.
   * May include `hold` ids for still-present dirs with a transiently unusable
   * config so those children are not drained (#86).
   */
  discover: () => FleetDiscoverInput;
  /** Spawn one engine child for a pipeline, running the shared engine's entry. */
  spawn: (pipeline: SupervisedPipeline, engine: LaunchedEngine) => FleetChild;
  stop: StopLatch;
  intervalMs?: number;
  now?: () => number;
  /**
   * How long a pipeline must stay up before it stops counting as crash-looping.
   * Defaults to the crash-loop guard's healthy window, so "this pipeline has proved
   * itself" means one thing across the two policies that ask.
   */
  healthyRunMs?: number;
  onEngineChange?: (reason: "config" | "ref") => void;
  /**
   * Handed the loop's wake function once, before the first poll. Calling it
   * breaks the current wait so the next poll runs now — which is all a config
   * edit's write needs (#536): the loop then re-reads the fingerprint and
   * reconciles exactly as it would for a hand edit. Nothing is passed with it,
   * because a nudge is never a reason to skip a check.
   */
  onNudge?: (nudge: () => void) => void;
  /** Pipeline ids added / drained / relaunched by one poll of the pipeline axis. */
  onPipelineChange?: (change: { added: string[]; removed: string[]; changed: string[] }) => void;
  /**
   * The live pipeline matrix, every poll that could see it move — the hot knobs the
   * supervisor consumes without relaunching a pipeline, and the reshape that may move
   * the derived slot cap (#407). `reshaped` is true only when this poll added,
   * removed or relaunched a pipeline; a poll that merely re-read a pipeline's `priority`
   * fires with false, so nothing resizes a semaphore mid-flight. Held tenants'
   * running pipelines are included: they are live, whatever their enumeration did.
   */
  onPipelines?: (matrix: { pipelines: readonly SupervisedPipeline[]; reshaped: boolean }) => void;
  onChildExit?: (info: {
    pipeline: SupervisedPipeline;
    exit: EngineExit;
    expected: boolean;
  }) => void;
  onLaunchError?: (error: unknown) => void;
  /**
   * The engine axis could not be sampled (an `ls-remote` blip, an unreadable
   * mount) — nothing changed, look again next poll. Falls back to
   * {@link onLaunchError} when unset, which is what the workspace arm relies on.
   */
  onSampleError?: (error: unknown) => void;
  /** A tenant-discovery poll threw (unknown state) — the axis was skipped, not drained. */
  onDiscoverError?: (error: unknown) => void;
  /**
   * One tenant's pipelines could not be enumerated. That tenant is held — its
   * running pipelines keep running, it contributes no new ones, and the next poll
   * tries again — so this fires once per poll for as long as the fault lasts.
   */
  onPipelinesError?: (info: { tenantId: string; error: unknown }) => void;
  /** One tenant's stale-state sweep finished — what it reclaimed and what it refused. */
  onStateSweep?: (info: {
    tenantId: string;
    trigger: StateSweepTrigger;
    outcome: StateSweepOutcome;
  }) => void;
  /**
   * One tenant's sweep failed as a whole. Its disk is untouched and its pipelines
   * spawn anyway: reclaiming stale state is never worth a pipeline not running.
   */
  onStateSweepError?: (info: {
    tenantId: string;
    trigger: StateSweepTrigger;
    error: unknown;
  }) => void;
  /**
   * Every finished run of every pipeline, however it ended — drained for a reconcile,
   * stopped with the container, or crashed. The crash-loop guard's bookkeeping
   * hook: this is where boot learns a commit ran healthily, or died on startup.
   */
  onRunEnd?: (run: FleetRun) => void;
  /**
   * Each poll, for each pipeline still up, with how long it has been running. The
   * guard's other half: it banks a commit as proven while it is still running,
   * so an engine up for weeks and then killed outright still leaves a fallback
   * target behind.
   */
  onRunTick?: (tick: {
    pipelineId: string;
    tenantId: string;
    engine: LaunchedEngine;
    elapsedMs: number;
  }) => void;
  /**
   * Narrow the engine's pipeline fingerprint with what only the supervisor knows:
   * the tenant's `.env` as *this pipeline* would hold it (#425). Returning null for
   * a null input keeps the "unknown never counts as a change" rule — the
   * implicit pipeline of a checkout that cannot enumerate has no fingerprint to
   * narrow, and relaunches on the tenant axis as it always has.
   *
   * This is what makes a declared-key rotation relaunch one pipeline: the rotated
   * key moves only the digest of the pipelines that can see it, and a tenant whose
   * fingerprint moved with at least one pipeline of its own to show for it does not
   * fan out to its siblings.
   */
  pipelineFingerprint?: (pipeline: SupervisedPipeline, enumerated: string | null) => string | null;
  /** What a pipeline exiting on its own means for the container ({@link PipelineExitPolicy}). */
  pipelineExit?: PipelineExitPolicy;
  /** Reap a child we intentionally drained (relaunch/remove); the broker owner id. */
  onReap?: (pipelineId: string) => void;
  crashBackoffMs?: number;
  /** Grace after `SIGTERM` before a drain escalates to `SIGKILL` (#79). */
  drainTimeoutMs?: number;
  /** Cancelable timer backing the drain escalation; injected for tests (#79). */
  drainTimer?: DrainTimer;
};

type ChildRecord = {
  pipeline: SupervisedPipeline;
  child: FleetChild;
  fingerprint: string | null;
  engine: LaunchedEngine;
  startedAt: number;
  draining: boolean;
  exited: EngineExit | null;
  finished: FleetRun | null;
};

/**
 * Supervise a fleet of tenant children until the container stops. Resolves 0
 * when drained by a container stop — a fleet has no single "engine exit" to
 * propagate, and a lone pipeline's death is handled in-loop rather than by exiting.
 * The two ways that changes are both injected: a {@link PipelineExitPolicy} that
 * answers `"exit"` ends supervision with the dead pipeline's status, and one that
 * sets `propagateOnStop` keeps that status through a stop landing mid-respawn.
 */
export async function superviseFleet(deps: SuperviseFleetDeps): Promise<EngineExit> {
  const intervalMs = deps.intervalMs ?? DEFAULT_FLEET_INTERVAL_MS;
  const backoffMs = deps.crashBackoffMs ?? CHILD_RESPAWN_BACKOFF_MS;
  const drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const drainTimer = deps.drainTimer ?? defaultDrainTimer;
  const now = deps.now ?? Date.now;
  const healthyRunMs = deps.healthyRunMs ?? HEALTHY_RUN_MS;
  const onSampleError = deps.onSampleError ?? deps.onLaunchError;
  const children = new Map<string, ChildRecord>();
  const clean: EngineExit = { code: 0, signal: null };
  let pendingExit: EngineExit | null = null;

  const tenantFingerprints = new Map<string, string | null>();

  const crashLooping = new Map<string, boolean>();

  const isCrashLooping =
    deps.pipelineExit?.crashLooping ?? ((run: FleetRun) => run.elapsedMs < healthyRunMs);

  const everyPipelineCrashLooping = (): boolean =>
    crashLooping.size > 0 && [...crashLooping.values()].every(Boolean);

  const runOf = (record: ChildRecord, exit: EngineExit, requestedStop: boolean): FleetRun => ({
    pipelineId: record.pipeline.id,
    tenantId: record.pipeline.tenant.id,
    pipeline: record.pipeline,
    engine: record.engine,
    exit,
    elapsedMs: (record.child.exitedAt?.() ?? now()) - record.startedAt,
    requestedStop,
    everyPipelineCrashLooping: false,
    stderr: record.child.stderr?.() ?? [],
  });

  const expand = (
    samples: readonly TenantSample[],
  ): { pipelines: PipelineSample[]; held: Set<string> } => {
    const sampled: PipelineSample[] = [];
    const held = new Set<string>();
    const enumerator = engine.pipelines?.supported() === true ? engine.pipelines : null;
    for (const { tenant, fingerprint } of samples) {
      let declared: readonly Pipeline[];
      try {
        declared =
          enumerator === null
            ? [IMPLICIT_WORK_PIPELINE]
            : enumerator.pipelinesFor({
                configPath: tenant.configPath,
                cwd: tenant.dir,
                fingerprint,
              });
      } catch (error) {
        held.add(tenant.id);
        deps.onPipelinesError?.({ tenantId: tenant.id, error });
        continue;
      }
      for (const pipeline of declared) {
        const supervised: SupervisedPipeline = {
          id: pipelineId(tenant.id, pipeline.name),
          tenant,
          pipeline,
          enumerated: enumerator !== null,
          siblingEnv: [
            ...new Set(declared.filter((p) => p !== pipeline).flatMap((p) => p.env)),
          ].sort(),
        };
        sampled.push({
          pipeline: supervised,
          fingerprint:
            deps.pipelineFingerprint?.(supervised, pipeline.fingerprint) ?? pipeline.fingerprint,
        });
      }
    }
    return { pipelines: sampled, held };
  };

  let wake: () => void = () => {};
  const rearm = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });
  let waking = rearm();
  deps.onNudge?.(() => wake());

  const sweepStaleState = (
    samples: readonly TenantSample[],
    tenantIds: ReadonlySet<string>,
    trigger: StateSweepTrigger,
  ): void => {
    const sweeper = engine.stateSweep;
    if (sweeper === undefined) return;
    for (const { tenant } of samples) {
      if (!tenantIds.has(tenant.id)) continue;
      try {
        const outcome = sweeper.sweep({ configPath: tenant.configPath, cwd: tenant.dir });
        deps.onStateSweep?.({ tenantId: tenant.id, trigger, outcome });
      } catch (error) {
        deps.onStateSweepError?.({ tenantId: tenant.id, trigger, error });
      }
    }
  };

  const spawnFleetFromDiscovery = async (opts: { sweep?: boolean } = {}): Promise<void> => {
    const samples = normalizeDiscover(await deps.discover()).samples;
    const { pipelines, held } = expand(samples);
    for (const { tenant, fingerprint } of samples) {
      if (!held.has(tenant.id)) tenantFingerprints.set(tenant.id, fingerprint);
    }
    if (opts.sweep === true) {
      const enumerated = new Set(
        samples.map(({ tenant }) => tenant.id).filter((id) => !held.has(id)),
      );
      sweepStaleState(samples, enumerated, "boot");
    }
    deps.onPipelines?.({ pipelines: pipelines.map((sample) => sample.pipeline), reshaped: true });
    for (const { pipeline, fingerprint } of pipelines) spawnFor(pipeline, fingerprint);
  };

  const relaunchFleet = async (): Promise<void> => {
    await drainAll();
    if (deps.stop.requested) return;
    try {
      engine = await deps.launch();
      crashLooping.clear();
      await spawnFleetFromDiscovery();
    } catch (error) {
      deps.onLaunchError?.(error);
    }
  };

  const relaunchEngineAndFleet = async (reason: "config" | "ref"): Promise<void> => {
    deps.onEngineChange?.(reason);
    await relaunchFleet();
  };

  let engine = await deps.launch();

  const spawnFor = (pipeline: SupervisedPipeline, fingerprint: string | null): void => {
    const child = deps.spawn(pipeline, engine);
    const record: ChildRecord = {
      pipeline,
      child,
      fingerprint,
      engine,
      startedAt: now(),
      draining: false,
      exited: null,
      finished: null,
    };
    children.set(pipeline.id, record);
    if (!crashLooping.has(pipeline.id)) crashLooping.set(pipeline.id, false);
    pendingExit = null;
    void child.exited.then((exit) => {
      record.exited = exit;
      const run = runOf(record, exit, false);
      record.finished = run;
      if (!record.draining) crashLooping.set(pipeline.id, isCrashLooping(run));
      wake();
    });
  };

  const drain = async (record: ChildRecord): Promise<EngineExit> => {
    record.draining = true;
    record.child.kill("SIGTERM");
    const timer = drainTimer(drainTimeoutMs);
    const outcome = await Promise.race([
      record.child.exited.then(() => "exited" as const),
      timer.expired.then(() => "timeout" as const),
    ]);
    if (outcome === "timeout") {
      record.child.kill("SIGKILL");
      await record.child.exited;
    } else {
      timer.cancel();
    }
    const exit = await record.child.exited;
    deps.onRunEnd?.(runOf(record, exit, true));
    crashLooping.delete(record.pipeline.id);
    deps.onReap?.(record.pipeline.id);
    return exit;
  };

  const drainAll = async (): Promise<EngineExit[]> => {
    const exits = await Promise.all([...children.values()].map((record) => drain(record)));
    children.clear();
    return exits;
  };

  const stopAndDrain = async (): Promise<EngineExit> => {
    const drained = await drainAll();
    if (deps.pipelineExit?.propagateOnStop !== true) return clean;
    return drained[0] ?? pendingExit ?? clean;
  };

  await spawnFleetFromDiscovery({ sweep: true });

  while (true) {
    if (deps.stop.requested) return await stopAndDrain();

    await Promise.race([deps.stop.wait(intervalMs), waking]);
    waking = rearm();

    if (deps.stop.requested) return await stopAndDrain();

    for (const record of children.values()) {
      if (record.exited !== null || record.draining) continue;
      if (record.child.exitedAt?.() != null) continue;
      const elapsedMs = now() - record.startedAt;
      if (elapsedMs >= healthyRunMs) crashLooping.set(record.pipeline.id, false);
      deps.onRunTick?.({
        pipelineId: record.pipeline.id,
        tenantId: record.pipeline.tenant.id,
        engine: record.engine,
        elapsedMs,
      });
    }

    const records = Array.from(children.values());
    let relaunched = false;
    for (const record of records) {
      if (record.exited === null || record.draining) continue;
      const exit = record.exited;
      deps.onChildExit?.({ pipeline: record.pipeline, exit, expected: false });
      const universal = everyPipelineCrashLooping();
      const run = { ...(record.finished ?? runOf(record, exit, false)) };
      run.everyPipelineCrashLooping = universal;
      children.delete(record.pipeline.id);
      deps.onRunEnd?.(run);
      pendingExit = exit;
      const action = universal
        ? (deps.pipelineExit?.decide(run, backoffMs) ?? "respawn")
        : "respawn";
      if (action === "exit") {
        await drainAll();
        return exit;
      }
      await deps.stop.wait(backoffMs);
      if (deps.stop.requested) break;
      if (action === "relaunch") {
        relaunched = true;
        await relaunchFleet();
        break;
      }
      if (!children.has(record.pipeline.id)) spawnFor(record.pipeline, record.fingerprint);
    }
    if (deps.stop.requested) return await stopAndDrain();
    if (relaunched) continue;

    let current;
    try {
      current = engine.sample();
    } catch (error) {
      onSampleError?.(error);
      current = null;
    }
    if (current) {
      const reason = detectChange({
        launched: { config: engine.config, sha: engine.sha, quarantinedSha: engine.quarantinedSha },
        current,
      });
      if (reason) {
        if (reason === "config" && engine.confirmEngineSource) {
          try {
            const confirmed = await engine.confirmEngineSource();
            if (engineSourcesEqual(engine.source, confirmed)) {
              engine = { ...engine, config: current.config };
            } else {
              await relaunchEngineAndFleet(reason);
              continue;
            }
          } catch (error) {
            onSampleError?.(error);
            continue;
          }
        } else {
          await relaunchEngineAndFleet(reason);
          continue;
        }
      }
    }

    let samples: TenantSample[];
    let tenantHold = new Set<string>();
    try {
      const discovered = normalizeDiscover(await deps.discover());
      samples = discovered.samples;
      tenantHold = new Set(discovered.hold ?? []);
    } catch (error) {
      if (error instanceof WorkspaceTenantAxisSkip) {
        deps.onDiscoverError?.(error);
        continue;
      }
      if (
        error instanceof DuplicateTenantSlugError ||
        error instanceof DuplicateOriginSlugError ||
        error instanceof WorkspaceStructuralChangeError
      ) {
        await drainAll();
        throw error;
      }
      deps.onDiscoverError?.(error);
      continue;
    }

    const previous = new Map<string, string | null>(
      [...children.values()].map((r) => [r.pipeline.id, r.fingerprint] as const),
    );
    const { pipelines: desired, held } = expand(samples);
    const pipelineHold = new Set<string>();
    for (const record of children.values()) {
      const tenantId = record.pipeline.tenant.id;
      if (held.has(tenantId) || tenantHold.has(tenantId)) pipelineHold.add(record.pipeline.id);
    }
    const diff = diffPipelines(previous, desired, pipelineHold);

    const accounted = new Set<string>();
    for (const pipeline of [...diff.added, ...diff.changed]) accounted.add(pipeline.tenant.id);
    const relaunching = new Set(diff.changed.map((pipeline) => pipeline.id));
    for (const { pipeline } of desired) {
      const record = children.get(pipeline.id);
      if (record === undefined || relaunching.has(pipeline.id)) continue;
      if (hotKnobs(record.pipeline.pipeline) !== hotKnobs(pipeline.pipeline))
        accounted.add(pipeline.tenant.id);
      record.pipeline = pipeline;
    }
    for (const id of diff.removed) {
      const record = children.get(id);
      if (record) accounted.add(record.pipeline.tenant.id);
    }
    const fanOut: SupervisedPipeline[] = [];
    for (const tenant of diffFleet(tenantFingerprints, samples, tenantHold).changed) {
      if (held.has(tenant.id) || accounted.has(tenant.id)) continue;
      for (const { pipeline } of desired)
        if (pipeline.tenant.id === tenant.id) fanOut.push(pipeline);
    }
    const changed = [...diff.changed, ...fanOut];

    for (const { tenant, fingerprint } of samples) {
      if (!held.has(tenant.id)) tenantFingerprints.set(tenant.id, fingerprint);
    }
    const present = new Set(samples.map((s) => s.tenant.id));
    for (const id of tenantFingerprints.keys()) {
      if (!present.has(id) && !tenantHold.has(id)) tenantFingerprints.delete(id);
    }

    const reshaped = diff.added.length > 0 || diff.removed.length > 0 || changed.length > 0;
    if (reshaped) {
      deps.onPipelineChange?.({
        added: diff.added.map((pipeline) => pipeline.id),
        removed: diff.removed,
        changed: changed.map((pipeline) => pipeline.id),
      });
    }
    const live = desired.map((sample) => sample.pipeline);
    const desiredIds = new Set(live.map((pipeline) => pipeline.id));
    for (const record of children.values()) {
      if (!desiredIds.has(record.pipeline.id) && pipelineHold.has(record.pipeline.id))
        live.push(record.pipeline);
    }
    deps.onPipelines?.({ pipelines: live, reshaped });
    const fingerprintById = new Map(desired.map((s) => [s.pipeline.id, s.fingerprint] as const));
    const sweepable = new Set<string>();
    const draining: Array<Promise<EngineExit>> = [];
    for (const id of diff.removed) {
      const record = children.get(id);
      if (record) {
        sweepable.add(record.pipeline.tenant.id);
        children.delete(id);
        draining.push(drain(record));
      }
    }
    for (const pipeline of changed) {
      const record = children.get(pipeline.id);
      if (record) {
        sweepable.add(pipeline.tenant.id);
        children.delete(pipeline.id);
        draining.push(drain(record));
      }
    }
    await Promise.all(draining);
    for (const id of [...sweepable]) {
      if (held.has(id) || tenantHold.has(id)) sweepable.delete(id);
    }
    if (sweepable.size > 0) sweepStaleState(samples, sweepable, "pipeline-change");
    for (const pipeline of changed) {
      spawnFor(pipeline, fingerprintById.get(pipeline.id) ?? null);
    }
    for (const pipeline of diff.added) {
      spawnFor(pipeline, fingerprintById.get(pipeline.id) ?? null);
    }
  }
}
