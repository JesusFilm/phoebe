import { describe, expect, test } from "vite-plus/test";
import type { EngineExit, LaunchedEngine, WatchState } from "./reconcile.ts";
import type { DiscoveredTenant, TenantSample } from "./tenants.ts";
import { DuplicateOriginSlugError } from "./tenants.ts";
import {
  PipelineEnumerationError,
  pipelineId,
  type Pipeline,
  type PipelineEnumerator,
  type SupervisedPipeline,
} from "./pipelines.ts";
import {
  superviseFleet,
  type DrainTimer,
  type FleetChild,
  type FleetRun,
  type PipelineExitAction,
} from "./supervise-fleet.ts";

const DEFAULT_ENGINE_SOURCE = {
  source: "github" as const,
  ref: "main",
  repo: "JesusFilm/phoebe",
};

function tenant(slug: string): DiscoveredTenant {
  return {
    id: `/etc/phoebe/repos/${slug}`,
    slug,
    dir: `/etc/phoebe/repos/${slug}`,
    configPath: `/etc/phoebe/repos/${slug}/phoebe.config.ts`,
    envPath: `/etc/phoebe/repos/${slug}/.env`,
    gitIdentity: null,
  };
}

function sample(slug: string, fingerprint: string | null): TenantSample {
  return { tenant: tenant(slug), fingerprint };
}

function fakeChild(): { child: FleetChild; kills: string[]; exit: (e?: EngineExit) => void } {
  const kills: string[] = [];
  let settle!: (e: EngineExit) => void;
  const exited = new Promise<EngineExit>((resolve) => {
    settle = resolve;
  });
  return {
    kills,
    child: {
      kill: (signal) => {
        kills.push(signal);
        settle({ code: 0, signal: null });
      },
      exited,
    },
    exit: (e = { code: 0, signal: null }) => settle(e),
  };
}

function stubbornChild(): { child: FleetChild; kills: string[] } {
  const kills: string[] = [];
  let settle!: (e: EngineExit) => void;
  const exited = new Promise<EngineExit>((resolve) => {
    settle = resolve;
  });
  return {
    kills,
    child: {
      kill: (signal) => {
        kills.push(signal);
        if (signal === "SIGKILL") settle({ code: null, signal: "SIGKILL" });
      },
      exited,
    },
  };
}

function gatedTimers(): { make: DrainTimer; fireAll: () => void; canceledCount: () => number } {
  const pending: Array<{ resolve: () => void; canceled: boolean }> = [];
  return {
    make: (_ms: number) => {
      const entry = { resolve: () => {}, canceled: false };
      const expired = new Promise<void>((resolve) => {
        entry.resolve = resolve;
      });
      pending.push(entry);
      return {
        expired,
        cancel: () => {
          entry.canceled = true;
        },
      };
    },
    fireAll: () => {
      for (const entry of pending) if (!entry.canceled) entry.resolve();
    },
    canceledCount: () => pending.filter((e) => e.canceled).length,
  };
}

function gatedClock(): { wait: () => Promise<void>; tick: () => void } {
  const pending: Array<() => void> = [];
  return {
    wait: () => new Promise<void>((resolve) => pending.push(resolve)),
    tick: () => {
      for (const resolve of pending.splice(0)) resolve();
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
}

function harness(
  initial: TenantSample[],
  hooks: {
    onLaunchError?: (error: unknown) => void;
    onSampleError?: (error: unknown) => void;
  } = {},
) {
  const clock = gatedClock();
  const engineState = {
    config: "1:1",
    remoteSha: "a".repeat(40),
    source: { ...DEFAULT_ENGINE_SOURCE },
  };
  let tenants = [...initial];
  const spawned: Array<{ slug: string | null; fake: ReturnType<typeof fakeChild> }> = [];
  let stopRequested = false;
  let launches = 0;
  let throwOnDiscover = false;
  let sampleFailure: Error | null = null;
  let confirmFailure: Error | null = null;
  let launchFailure: Error | null = null;
  let engineChanges = 0;
  let nudge: () => void = () => {};
  const discoverErrors: unknown[] = [];

  const engine = (): LaunchedEngine => ({
    entry: "/data/engine/src/cli.ts",
    sha: engineState.remoteSha,
    config: engineState.config,
    source: { ...engineState.source },
    quarantinedSha: null,
    guarded: true,
    confirmEngineSource: async () => {
      if (confirmFailure) throw confirmFailure;
      return { ...engineState.source };
    },
    sample: () => {
      if (sampleFailure) throw sampleFailure;
      return { config: engineState.config, remoteSha: engineState.remoteSha };
    },
  });

  const result = superviseFleet({
    intervalMs: 1000,
    crashBackoffMs: 500,
    ...hooks,
    onNudge: (fn) => {
      nudge = fn;
    },
    launch: () => {
      launches += 1;
      if (launchFailure) throw launchFailure;
      return engine();
    },
    discover: () => {
      if (throwOnDiscover) throw new Error("EACCES: repos/ momentarily unreadable");
      return tenants;
    },
    onDiscoverError: (e) => discoverErrors.push(e),
    onEngineChange: () => {
      engineChanges += 1;
    },
    spawn: (t) => {
      const fake = fakeChild();
      spawned.push({ slug: t.tenant.slug, fake });
      return fake.child;
    },
    stop: {
      get requested() {
        return stopRequested;
      },
      wait: clock.wait,
    },
  });

  return {
    result,
    spawned,
    get launches() {
      return launches;
    },
    get engineChanges() {
      return engineChanges;
    },
    setTenants: (next: TenantSample[]) => {
      tenants = next;
    },
    moveEngineConfig: (config: string) => {
      engineState.config = config;
    },
    moveEngineSource: (ref: string) => {
      engineState.source = { ...DEFAULT_ENGINE_SOURCE, ref };
    },
    setThrowOnDiscover: (v: boolean) => {
      throwOnDiscover = v;
    },
    failSample: (error: Error | null) => {
      sampleFailure = error;
    },
    failConfirm: (error: Error | null) => {
      confirmFailure = error;
    },
    failLaunch: (error: Error | null) => {
      launchFailure = error;
    },
    get discoverErrors() {
      return discoverErrors;
    },
    moveEngineRef: (sha: string) => {
      engineState.remoteSha = sha;
    },
    tick: clock.tick,
    nudge: () => nudge(),
    requestStop: () => {
      stopRequested = true;
      clock.tick();
    },
  };
}

describe("superviseFleet", () => {
  test("spawns one child per discovered tenant at start", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const slugs = h.spawned.map((s) => s.slug).sort((a, b) => (a ?? "").localeCompare(b ?? ""));
    expect(slugs).toEqual(["acme/gadget", "acme/widget"]);
  });

  test("a nudge polls now instead of waiting out the interval (#536)", async () => {
    const h = harness([sample("acme/widget", "fp1")]);
    await settle();
    expect(h.spawned).toHaveLength(1);

    h.setTenants([sample("acme/widget", "fp2")]);
    h.nudge();
    await settle();
    expect(h.spawned).toHaveLength(2);

    h.setTenants([sample("acme/widget", "fp3")]);
    h.nudge();
    await settle();
    expect(h.spawned).toHaveLength(3);
  });

  test("hot-adds a tenant that appears", async () => {
    const h = harness([sample("acme/widget", "fp1")]);
    await settle();
    expect(h.spawned).toHaveLength(1);

    h.setTenants([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    h.tick();
    await settle();
    expect(h.spawned.map((s) => s.slug)).toContain("acme/gadget");
    expect(h.spawned).toHaveLength(2);
  });

  test("hot-removes a tenant that vanishes, draining its child", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const gadget = h.spawned.find((s) => s.slug === "acme/gadget")!;

    h.setTenants([sample("acme/widget", "fp1")]);
    h.tick();
    await settle();
    expect(gadget.fake.kills).toContain("SIGTERM");
  });

  test("relaunches only the changed tenant on a config-fingerprint move", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const widget = h.spawned.find((s) => s.slug === "acme/widget")!;

    h.setTenants([sample("acme/widget", "fp2"), sample("acme/gadget", "fp1")]);
    h.tick();
    await settle();
    expect(widget.fake.kills).toContain("SIGTERM");
    expect(h.spawned.filter((s) => s.slug === "acme/widget")).toHaveLength(2);
    expect(h.spawned.filter((s) => s.slug === "acme/gadget")).toHaveLength(1);
  });

  test("a shared-engine ref move drains and respawns the whole fleet", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const initial = [...h.spawned];

    h.moveEngineRef("b".repeat(40));
    h.tick();
    await settle();
    for (const s of initial) expect(s.fake.kills).toContain("SIGTERM");
    expect(h.launches).toBe(2);
    expect(h.spawned).toHaveLength(4);
  });

  test("a failed reconcile poll skips the poll without reporting a launch error (#1019)", async () => {
    const launchErrors: unknown[] = [];
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")], {
      onLaunchError: (e) => launchErrors.push(e),
    });
    await settle();
    const initial = [...h.spawned];

    h.failSample(new Error("Could not resolve host: github.com"));
    h.tick();
    await settle();
    expect(launchErrors).toEqual([]);
    expect(h.launches).toBe(1);
    for (const s of initial) expect(s.fake.kills).toEqual([]);

    h.failSample(null);
    h.tick();
    await settle();
    expect(launchErrors).toEqual([]);
    expect(h.launches).toBe(1);
    expect(h.spawned).toHaveLength(2);
    for (const s of initial) expect(s.fake.kills).toEqual([]);
  });

  test("a failed reconcile poll goes to onSampleError, not onLaunchError (#1019)", async () => {
    const launchErrors: unknown[] = [];
    const sampleErrors: unknown[] = [];
    const h = harness([sample("acme/widget", "fp1")], {
      onLaunchError: (e) => launchErrors.push(e),
      onSampleError: (e) => sampleErrors.push(e),
    });
    await settle();

    const failure = new Error("Could not resolve host: github.com");
    h.failSample(failure);
    h.tick();
    await settle();
    expect(sampleErrors).toEqual([failure]);
    expect(launchErrors).toEqual([]);
    expect(h.launches).toBe(1);
  });

  test("a failed engine relaunch still reports through onLaunchError (#1019)", async () => {
    const launchErrors: unknown[] = [];
    const sampleErrors: unknown[] = [];
    const h = harness([sample("acme/widget", "fp1")], {
      onLaunchError: (e) => launchErrors.push(e),
      onSampleError: (e) => sampleErrors.push(e),
    });
    await settle();

    const failure = new Error("engine checkout failed");
    h.failLaunch(failure);
    h.moveEngineRef("b".repeat(40));
    h.tick();
    await settle();
    expect(launchErrors.length).toBeGreaterThan(0);
    for (const error of launchErrors) expect(error).toBe(failure);
    expect(sampleErrors).toEqual([]);
  });

  test("a failed engine-source confirmation goes to onSampleError, not onLaunchError (#1019)", async () => {
    const launchErrors: unknown[] = [];
    const sampleErrors: unknown[] = [];
    const h = harness([sample("acme/widget", "fp1")], {
      onLaunchError: (e) => launchErrors.push(e),
      onSampleError: (e) => sampleErrors.push(e),
    });
    await settle();
    const initial = [...h.spawned];

    const failure = new Error("Could not resolve host: github.com");
    h.failConfirm(failure);
    h.moveEngineConfig("2:2");
    h.tick();
    await settle();
    expect(sampleErrors).toEqual([failure]);
    expect(launchErrors).toEqual([]);
    expect(h.launches).toBe(1);
    for (const s of initial) expect(s.fake.kills).toEqual([]);
  });

  test("a root config edit that does not move the engine source does not drain the fleet", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const initial = [...h.spawned];

    h.moveEngineConfig("2:2");
    h.tick();
    await settle();
    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.launches).toBe(1);
    expect(h.engineChanges).toBe(0);
  });

  test("rebasing the engine fingerprint prevents config churn every poll (#138)", async () => {
    const h = harness([sample("acme/widget", "fp1")]);
    await settle();
    const initial = [...h.spawned];

    h.moveEngineConfig("2:2");
    h.tick();
    await settle();
    h.moveEngineConfig("3:3");
    h.tick();
    await settle();

    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.launches).toBe(1);
    expect(h.engineChanges).toBe(0);
    expect(h.spawned).toHaveLength(1);
  });

  test("a root config edit that moves the engine source drains and relaunches", async () => {
    const h = harness([sample("acme/widget", "fp1")]);
    await settle();
    const initial = [...h.spawned];

    h.moveEngineConfig("2:2");
    h.moveEngineSource("next");
    h.tick();
    await settle();
    for (const s of initial) expect(s.fake.kills).toContain("SIGTERM");
    expect(h.launches).toBe(2);
    expect(h.engineChanges).toBe(1);
  });

  test("a throwing discovery skips the tenant axis instead of draining the fleet", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const initial = [...h.spawned];

    h.setThrowOnDiscover(true);
    h.tick();
    await settle();
    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.discoverErrors).toHaveLength(1);

    h.setThrowOnDiscover(false);
    h.tick();
    await settle();
    expect(h.spawned).toHaveLength(2);
  });

  test("DuplicateOriginSlugError drains the fleet before aborting (#138)", async () => {
    const clock = gatedClock();
    let throwDuplicateOrigin = false;
    const spawned: Array<ReturnType<typeof fakeChild>> = [];

    const result = superviseFleet({
      intervalMs: 1000,
      launch: () => ({
        entry: "/data/engine/src/cli.ts",
        sha: "a".repeat(40),
        config: "1:1",
        source: { ...DEFAULT_ENGINE_SOURCE },
        quarantinedSha: null,
        guarded: true,
        sample: () => ({ config: "1:1", remoteSha: "a".repeat(40) }),
      }),
      discover: () => {
        if (throwDuplicateOrigin) {
          throw new DuplicateOriginSlugError("acme/widget", "/a", "/b");
        }
        return [sample("acme/widget", "fp1")];
      },
      spawn: () => {
        const fake = fakeChild();
        spawned.push(fake);
        return fake.child;
      },
      stop: {
        get requested() {
          return false;
        },
        wait: clock.wait,
      },
    });

    await settle();
    expect(spawned).toHaveLength(1);

    throwDuplicateOrigin = true;
    clock.tick();
    const rejection = expect(result).rejects.toBeInstanceOf(DuplicateOriginSlugError);
    await settle();
    expect(spawned[0]!.kills).toContain("SIGTERM");
    await rejection;
  });

  test("a hold id keeps a missing sample from draining (#86/#91)", async () => {
    const clock = gatedClock();
    const engineState = {
      config: "1:1",
      remoteSha: "a".repeat(40),
      source: { ...DEFAULT_ENGINE_SOURCE },
    };
    let samples: TenantSample[] = [sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")];
    let hold: string[] = [];
    const spawned: Array<{ slug: string | null; fake: ReturnType<typeof fakeChild> }> = [];
    let stopRequested = false;

    const result = superviseFleet({
      intervalMs: 1000,
      crashBackoffMs: 500,
      launch: () => ({
        entry: "/data/engine/src/cli.ts",
        sha: engineState.remoteSha,
        config: engineState.config,
        source: { ...engineState.source },
        quarantinedSha: null,
        guarded: true,
        confirmEngineSource: async () => ({ ...engineState.source }),
        sample: () => ({ config: engineState.config, remoteSha: engineState.remoteSha }),
      }),
      discover: () => ({ samples, hold }),
      spawn: (t) => {
        const fake = fakeChild();
        spawned.push({ slug: t.tenant.slug, fake });
        return fake.child;
      },
      stop: {
        get requested() {
          return stopRequested;
        },
        wait: clock.wait,
      },
    });

    await settle();
    expect(spawned).toHaveLength(2);
    const gadgetDir = tenant("acme/gadget").id;

    samples = [sample("acme/widget", "fp1")];
    hold = [gadgetDir];
    clock.tick();
    await settle();
    const gadget = spawned.find((s) => s.slug === "acme/gadget")!;
    expect(gadget.fake.kills).toEqual([]);

    hold = [];
    clock.tick();
    await settle();
    expect(gadget.fake.kills).toContain("SIGTERM");

    stopRequested = true;
    clock.tick();
    for (const s of spawned) s.fake.exit();
    await result;
  });

  test("respawns a child that died on its own (per-tenant supervision)", async () => {
    const h = harness([sample("acme/widget", "fp1")]);
    await settle();
    const first = h.spawned[0]!;

    first.fake.exit({ code: 1, signal: null });
    await settle();
    h.tick();
    await settle();
    expect(h.spawned.filter((s) => s.slug === "acme/widget")).toHaveLength(2);
  });

  test("a container stop drains every child and resolves 0", async () => {
    const h = harness([sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")]);
    await settle();
    const all = [...h.spawned];

    h.requestStop();
    for (const s of all) s.fake.exit();
    const exit = await h.result;
    expect(exit).toEqual({ code: 0, signal: null });
    for (const s of all) expect(s.fake.kills).toContain("SIGTERM");
  });

  test("SIGKILLs a child that ignores SIGTERM after the drain grace (#79)", async () => {
    const clock = gatedClock();
    const timers = gatedTimers();
    const stubborn = stubbornChild();
    const reaped: string[] = [];
    let stopRequested = false;

    const result = superviseFleet({
      intervalMs: 1000,
      drainTimer: timers.make,
      launch: () => ({
        entry: "/data/engine/src/cli.ts",
        sha: "a".repeat(40),
        config: "1:1",
        source: { ...DEFAULT_ENGINE_SOURCE },
        quarantinedSha: null,
        guarded: true,
        sample: () => ({ config: "1:1", remoteSha: "a".repeat(40) }),
      }),
      discover: () => [sample("acme/widget", "fp1")],
      spawn: () => stubborn.child,
      onReap: (id) => reaped.push(id),
      stop: {
        get requested() {
          return stopRequested;
        },
        wait: clock.wait,
      },
    });

    await settle();
    expect(stubborn.kills).toEqual([]);

    stopRequested = true;
    clock.tick();
    await settle();
    expect(stubborn.kills).toEqual(["SIGTERM"]);

    timers.fireAll();
    const exit = await result;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(stubborn.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(reaped).toEqual([pipelineId(tenant("acme/widget").id, "work")]);
  });

  test("a graceful drain cancels the grace timer and never SIGKILLs (#79)", async () => {
    const clock = gatedClock();
    const timers = gatedTimers();
    const spawned: Array<ReturnType<typeof fakeChild>> = [];
    let stopRequested = false;

    const result = superviseFleet({
      intervalMs: 1000,
      drainTimer: timers.make,
      launch: () => ({
        entry: "/data/engine/src/cli.ts",
        sha: "a".repeat(40),
        config: "1:1",
        source: { ...DEFAULT_ENGINE_SOURCE },
        quarantinedSha: null,
        guarded: true,
        sample: () => ({ config: "1:1", remoteSha: "a".repeat(40) }),
      }),
      discover: () => [sample("acme/widget", "fp1")],
      spawn: () => {
        const fake = fakeChild();
        spawned.push(fake);
        return fake.child;
      },
      stop: {
        get requested() {
          return stopRequested;
        },
        wait: clock.wait,
      },
    });

    await settle();
    stopRequested = true;
    clock.tick();
    const exit = await result;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(spawned[0]!.kills).toEqual(["SIGTERM"]);
    expect(timers.canceledCount()).toBe(1);
  });
});

const SOLO_TENANT: DiscoveredTenant = {
  id: "/etc/phoebe",
  slug: null,
  dir: "/etc/phoebe",
  configPath: "/etc/phoebe/phoebe.config.ts",
  envPath: "/etc/phoebe/.env",
  gitIdentity: null,
};

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function scriptedChild(now: () => number = () => 0): {
  child: FleetChild;
  kills: string[];
  end: () => void;
  exit: (exit?: EngineExit) => void;
} {
  const kills: string[] = [];
  let settle!: (exit: EngineExit) => void;
  const exited = new Promise<EngineExit>((resolve) => {
    settle = resolve;
  });
  let exitedAt: number | null = null;
  return {
    kills,
    child: {
      kill: (signal) => {
        kills.push(signal);
      },
      exited,
      exitedAt: () => exitedAt,
    },
    end: () => {
      exitedAt = now();
    },
    exit: (exit = { code: 0, signal: null }) => settle(exit),
  };
}

const patientDrainTimer: DrainTimer = () => ({
  expired: new Promise<void>(() => {}),
  cancel: () => {},
});

function soloHarness(
  options: {
    launch?: (attempt: number) => Promise<LaunchedEngine> | LaunchedEngine;
    decide?: (run: FleetRun, backoffMs: number) => PipelineExitAction;
    stderr?: readonly string[];
  } = {},
) {
  const clock = gatedClock();
  const state: WatchState & { sha: string | null; source: typeof DEFAULT_ENGINE_SOURCE } = {
    config: "1:2",
    remoteSha: SHA_A,
    sha: SHA_A,
    source: { ...DEFAULT_ENGINE_SOURCE },
  };
  const children: Array<ReturnType<typeof scriptedChild>> = [];
  const entries: string[] = [];
  const relaunches: string[] = [];
  const runs: FleetRun[] = [];
  const ticks: number[] = [];
  let stopRequested = false;
  let attempt = 0;
  let clockMs = 0;

  const result = superviseFleet({
    intervalMs: 1000,
    crashBackoffMs: 500,
    now: () => clockMs,
    drainTimer: patientDrainTimer,
    discover: () => [{ tenant: SOLO_TENANT, fingerprint: "solo" }],
    launch: async () => {
      const n = attempt++;
      if (options.launch) return await options.launch(n);
      return {
        entry: `/engine/${n}/src/cli.ts`,
        sha: state.sha,
        config: state.config,
        source: { ...state.source },
        quarantinedSha: null,
        guarded: true,
        confirmEngineSource: async () => ({ ...state.source }),
        sample: () => ({ config: state.config, remoteSha: state.remoteSha }),
      };
    },
    spawn: (_tenant, engine) => {
      entries.push(engine.entry);
      const next = scriptedChild(() => clockMs);
      children.push(next);
      const stderr = options.stderr;
      return stderr === undefined ? next.child : { ...next.child, stderr: () => stderr };
    },
    stop: {
      get requested() {
        return stopRequested;
      },
      wait: clock.wait,
    },
    onRunEnd: (run) => runs.push(run),
    onRunTick: (tick) => ticks.push(tick.elapsedMs),
    onEngineChange: (reason) => relaunches.push(reason),
    pipelineExit: {
      decide: (run, backoffMs) => options.decide?.(run, backoffMs) ?? "exit",
      propagateOnStop: true,
    },
  });

  return {
    result,
    state,
    children,
    entries,
    relaunches,
    runs,
    ticks,
    tick: clock.tick,
    advance: (ms: number) => {
      clockMs += ms;
    },
    requestStop: () => {
      stopRequested = true;
      clock.tick();
    },
  };
}

describe("superviseFleet — solo's one pipeline", () => {
  test("runs the engine and stays out of its way while nothing changes", async () => {
    const h = soloHarness();
    await settle();
    expect(h.entries).toEqual(["/engine/0/src/cli.ts"]);

    for (let i = 0; i < 5; i++) {
      h.tick();
      await settle();
    }

    expect(h.entries).toHaveLength(1);
    expect(h.children[0]?.kills).toEqual([]);
    expect(h.relaunches).toEqual([]);

    h.requestStop();
    await settle();
    h.children[0]?.exit();
    expect(await h.result).toEqual({ code: 0, signal: null });
  });

  test("an engine that exits on its own is not relaunched — its exit is the result", async () => {
    const h = soloHarness();
    await settle();

    h.children[0]?.exit({ code: 3, signal: null });

    expect(await h.result).toEqual({ code: 3, signal: null });
    expect(h.entries).toHaveLength(1);
  });

  test("editing the mounted config drains the engine, then relaunches it", async () => {
    const h = soloHarness();
    await settle();

    h.state.config = "9:9";
    h.state.source = { source: "github", ref: "next", repo: "JesusFilm/phoebe" };
    h.tick();
    await settle();

    expect(h.relaunches).toEqual(["config"]);
    expect(h.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(h.entries).toHaveLength(1);

    h.children[0]?.exit();
    await settle();
    expect(h.entries).toEqual(["/engine/0/src/cli.ts", "/engine/1/src/cli.ts"]);

    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;
  });

  test("a config edit that does not move the engine source is rebased without draining (#138)", async () => {
    const h = soloHarness();
    await settle();

    h.state.config = "9:9";
    h.tick();
    await settle();

    expect(h.relaunches).toEqual([]);
    expect(h.children[0]?.kills).toEqual([]);
    expect(h.entries).toHaveLength(1);

    h.state.config = "10:10";
    h.tick();
    await settle();
    expect(h.relaunches).toEqual([]);
    expect(h.entries).toHaveLength(1);

    h.requestStop();
    await settle();
    h.children[0]?.exit();
    await h.result;
  });

  test("the tracked ref advancing relaunches the engine on the new commit", async () => {
    const h = soloHarness();
    await settle();

    h.state.remoteSha = SHA_B;
    h.state.sha = SHA_B;
    h.tick();
    await settle();
    h.children[0]?.exit();
    await settle();

    expect(h.relaunches).toEqual(["ref"]);
    expect(h.entries).toHaveLength(2);

    h.tick();
    await settle();
    expect(h.entries).toHaveLength(2);

    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;
  });

  test("an outside stop drains without relaunching, even mid-poll", async () => {
    const h = soloHarness();
    await settle();

    h.requestStop();
    await settle();
    expect(h.entries).toHaveLength(1);

    h.children[0]?.exit({ code: 0, signal: null });
    expect(await h.result).toEqual({ code: 0, signal: null });
    expect(h.entries).toHaveLength(1);
  });

  test("a stop landing during a relaunch drain does not respawn into a shutdown", async () => {
    const h = soloHarness();
    await settle();

    h.state.config = "9:9";
    h.state.source = { source: "github", ref: "next", repo: "JesusFilm/phoebe" };
    h.tick();
    await settle();
    expect(h.children[0]?.kills).toEqual(["SIGTERM"]);

    h.requestStop();
    h.children[0]?.exit({ code: 0, signal: null });

    expect(await h.result).toEqual({ code: 0, signal: null });
    expect(h.entries).toHaveLength(1);
  });

  async function drainedOntoUnreachableEngine(failing: ReadonlySet<number>) {
    const attempts: number[] = [];
    const h = soloHarness({
      launch: async (attempt) => {
        attempts.push(attempt);
        if (failing.has(attempt)) throw new Error("network is down");
        return {
          entry: `/engine/${attempt}/src/cli.ts`,
          sha: SHA_A,
          config: attempt === 0 ? "1:2" : "9:9",
          source: { ...DEFAULT_ENGINE_SOURCE, ref: attempt === 0 ? "main" : "next" },
          quarantinedSha: null,
          guarded: true,
          confirmEngineSource: async () => ({ ...DEFAULT_ENGINE_SOURCE, ref: "next" }),
          sample: () => ({ config: "9:9", remoteSha: SHA_A }),
        };
      },
    });
    await settle();
    expect(h.entries).toEqual(["/engine/0/src/cli.ts"]);

    h.tick();
    await settle();
    h.children[0]?.exit();
    await settle();
    return { ...h, attempts };
  }

  async function stopAfterRelaunch(h: ReturnType<typeof soloHarness>): Promise<void> {
    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;
  }

  test("a relaunch that cannot resolve the engine retries at once when the drained child's exit wakes the loop", async () => {
    const h = await drainedOntoUnreachableEngine(new Set([1]));

    expect(h.attempts).toEqual([0, 1, 2]);
    expect(h.entries).toEqual(["/engine/0/src/cli.ts", "/engine/2/src/cli.ts"]);

    await stopAfterRelaunch(h);
  });

  test("a relaunch whose immediate retry also fails retries at the poll cadence instead of exiting", async () => {
    const h = await drainedOntoUnreachableEngine(new Set([1, 2]));

    expect(h.attempts).toEqual([0, 1, 2]);
    expect(h.entries).toHaveLength(1);

    h.tick();
    await settle();
    expect(h.attempts).toEqual([0, 1, 2, 3]);
    expect(h.entries).toEqual(["/engine/0/src/cli.ts", "/engine/3/src/cli.ts"]);

    await stopAfterRelaunch(h);
  });

  test("a failure on the very first launch is fatal — a bad config fails loudly", async () => {
    const h = soloHarness({
      launch: () => {
        throw new Error("no engine is mounted at /opt/phoebe-engine");
      },
    });

    await expect(h.result).rejects.toThrow(/no engine is mounted/);
  });

  test("every finished run is reported, with what it exited as and how long it lived", async () => {
    const h = soloHarness();
    await settle();

    h.advance(1_500);
    h.children[0]?.exit({ code: 7, signal: null });
    await h.result;

    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]?.tenantId).toBe(SOLO_TENANT.id);
    expect(h.runs[0]?.exit).toEqual({ code: 7, signal: null });
    expect(h.runs[0]?.elapsedMs).toBe(1_500);
    expect(h.runs[0]?.engine.sha).toBe(SHA_A);
    expect(h.runs[0]?.requestedStop).toBe(false);
    expect(h.runs[0]?.stderr).toEqual([]);
  });

  test("a finished run carries the child's stderr tail", async () => {
    const h = soloHarness({ stderr: ["Error: no config"] });
    await settle();

    h.children[0]?.exit({ code: 1, signal: null });
    await h.result;

    expect(h.runs[0]?.stderr).toEqual(["Error: no config"]);
  });

  test("a run boot ended is flagged as such, however it ended", async () => {
    const h = soloHarness();
    await settle();

    h.state.config = "9:9";
    h.state.source = { source: "github", ref: "next", repo: "JesusFilm/phoebe" };
    h.tick();
    await settle();
    h.children[0]?.exit();
    await settle();
    expect(h.runs[0]?.requestedStop).toBe(true);

    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;
    expect(h.runs[1]?.requestedStop).toBe(true);
  });

  test("a run's uptime stops when the process exits, not when its stderr settles", async () => {
    const h = soloHarness();
    await settle();

    h.advance(59_000);
    h.children[0]?.end();
    h.advance(2_000);
    h.children[0]?.exit({ code: 1, signal: null });
    await h.result;

    expect(h.runs[0]?.elapsedMs).toBe(59_000);
  });

  test("an exited process gets no uptime tick while its stderr settles", async () => {
    const h = soloHarness();
    await settle();

    h.advance(30_000);
    h.tick();
    await settle();
    h.advance(29_000);
    h.children[0]?.end();
    h.advance(2_000);
    h.tick();
    await settle();

    expect(h.ticks).toEqual([30_000]);

    h.children[0]?.exit({ code: 1, signal: null });
    await h.result;
  });

  test("each poll reports how long the engine has been up", async () => {
    const h = soloHarness();
    await settle();
    expect(h.ticks).toEqual([]);

    h.advance(30_000);
    h.tick();
    await settle();
    h.advance(30_000);
    h.tick();
    await settle();

    expect(h.ticks).toEqual([30_000, 60_000]);

    h.requestStop();
    await settle();
    h.children[0]?.exit();
    await h.result;
  });

  test("a run drained for a reconcile is reported too, and the next run times itself", async () => {
    const h = soloHarness();
    await settle();

    h.advance(90_000);
    h.state.config = "9:9";
    h.state.source = { source: "github", ref: "next", repo: "JesusFilm/phoebe" };
    h.tick();
    await settle();
    h.children[0]?.exit();
    await settle();

    expect(h.runs.map((run) => run.elapsedMs)).toEqual([90_000]);

    h.advance(400);
    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;

    expect(h.runs.map((run) => run.elapsedMs)).toEqual([90_000, 400]);
  });

  test("a crash the guard wants to survive relaunches instead of ending the container", async () => {
    const seen: FleetRun[] = [];
    const h = soloHarness({
      decide: (run) => {
        seen.push(run);
        return "relaunch";
      },
    });
    await settle();

    h.advance(300);
    h.children[0]?.exit({ code: 1, signal: null });
    await settle();

    expect(h.entries).toHaveLength(1);
    expect(seen[0]?.elapsedMs).toBe(300);

    h.tick();
    await settle();
    expect(h.entries).toEqual(["/engine/0/src/cli.ts", "/engine/1/src/cli.ts"]);

    h.requestStop();
    await settle();
    h.children[1]?.exit();
    await h.result;
  });

  test("the policy is told the backoff the supervisor was given", async () => {
    const backoffs: number[] = [];
    const h = soloHarness({
      decide: (_run, backoffMs) => {
        backoffs.push(backoffMs);
        return "exit";
      },
    });
    await settle();

    h.children[0]?.exit({ code: 1, signal: null });
    await h.result;

    expect(backoffs).toEqual([500]);
  });

  test("a stop landing during the crash backoff does not respawn into a shutdown", async () => {
    const h = soloHarness({ decide: () => "relaunch" });
    await settle();

    h.children[0]?.exit({ code: 1, signal: null });
    await settle();
    h.requestStop();
    await settle();

    expect(h.entries).toHaveLength(1);
    expect(await h.result).toEqual({ code: 1, signal: null });
  });

  test("a stop and a crash arriving together propagates the crash, not a relaunch", async () => {
    const h = soloHarness({ decide: () => "relaunch" });
    await settle();

    h.requestStop();
    await settle();
    h.children[0]?.exit({ code: 1, signal: null });

    expect(await h.result).toEqual({ code: 1, signal: null });
    expect(h.entries).toHaveLength(1);
  });
});

function declaredPipeline(
  name: string,
  fingerprint: string | null,
  knobs: Partial<
    Pick<Pipeline, "disabled" | "priority" | "concurrency" | "spend" | "tenantSpend">
  > = {},
): Pipeline {
  return {
    name,
    disabled: false,
    priority: 0,
    concurrency: 1,
    needsClone: true,
    env: [],
    kinds: [],
    fingerprint,
    ...knobs,
  };
}

function configOf(slug: string): string {
  return tenant(slug).configPath;
}

function matrixHarness(
  options: {
    samples?: TenantSample[];
    pipelines?: Record<string, Pipeline[] | Error>;
    supported?: boolean;
    decide?: (run: FleetRun) => PipelineExitAction;
    pipelineFingerprint?: (
      pipeline: SupervisedPipeline,
      enumerated: string | null,
    ) => string | null;
    sweep?: "ok" | "fail" | "absent";
    scripted?: boolean;
  } = {},
) {
  const clock = gatedClock();
  const engineState = {
    config: "1:1",
    remoteSha: SHA_A,
    source: { ...DEFAULT_ENGINE_SOURCE },
  };
  let samples: TenantSample[] = options.samples ?? [sample("acme/widget", "fp1")];
  let pipelines: Record<string, Pipeline[] | Error> = options.pipelines ?? {};
  const spawned: Array<{ pipeline: SupervisedPipeline; fake: ReturnType<typeof fakeChild> }> = [];
  const rowErrors: Array<{ tenantId: string; error: unknown }> = [];
  const events: string[] = [];
  const sweeps: Array<{ tenantId: string; trigger: string }> = [];
  const sweepErrors: Array<{ tenantId: string; trigger: string }> = [];
  const runs: FleetRun[] = [];
  const matrices: Array<{ pipelines: SupervisedPipeline[]; reshaped: boolean }> = [];
  let enumerations = 0;
  let stopRequested = false;

  const enumerator = (): PipelineEnumerator => {
    const cache = new Map<string, { fingerprint: string; pipelines: readonly Pipeline[] }>();
    return {
      supported: () => options.supported ?? true,
      supportsContainer: () => true,
      pipelinesFor: ({ configPath, fingerprint }) => {
        const cached = cache.get(configPath);
        if (cached && fingerprint !== null && cached.fingerprint === fingerprint)
          return cached.pipelines;
        enumerations += 1;
        const answer = pipelines[configPath] ?? [declaredPipeline("work", "work-fp")];
        if (answer instanceof Error) throw answer;
        if (fingerprint !== null) cache.set(configPath, { fingerprint, pipelines: answer });
        return answer;
      },
    };
  };

  const result = superviseFleet({
    intervalMs: 1000,
    crashBackoffMs: 500,
    launch: () => ({
      entry: "/data/engine/src/cli.ts",
      sha: engineState.remoteSha,
      config: engineState.config,
      source: { ...engineState.source },
      quarantinedSha: null,
      guarded: true,
      confirmEngineSource: async () => ({ ...engineState.source }),
      sample: () => ({ config: engineState.config, remoteSha: engineState.remoteSha }),
      pipelines: enumerator(),
      ...((options.sweep ?? "ok") === "absent"
        ? {}
        : {
            stateSweep: {
              sweep: ({ configPath }: { configPath: string }) => {
                events.push(`sweep:${configPath}`);
                if (options.sweep === "fail") throw new Error("config will not load");
                return { removed: 1, failed: 0, kept: [] };
              },
            },
          }),
    }),
    discover: () => samples,
    ...(options.scripted ? { drainTimer: patientDrainTimer } : {}),
    spawn: (pipeline) => {
      const fake = options.scripted ? scriptedChild() : fakeChild();
      events.push(`spawn:${pipeline.pipeline.name}`);
      spawned.push({ pipeline, fake });
      return fake.child;
    },
    stop: {
      get requested() {
        return stopRequested;
      },
      wait: clock.wait,
    },
    ...(options.pipelineFingerprint ? { pipelineFingerprint: options.pipelineFingerprint } : {}),
    onPipelinesError: (info) => rowErrors.push(info),
    onPipelines: ({ pipelines: live, reshaped }) =>
      matrices.push({ pipelines: [...live], reshaped }),
    onStateSweep: ({ tenantId, trigger }) => sweeps.push({ tenantId, trigger }),
    onStateSweepError: ({ tenantId, trigger }) => sweepErrors.push({ tenantId, trigger }),
    onRunEnd: (run) => runs.push(run),
    ...(options.decide ? { pipelineExit: { decide: options.decide } } : {}),
  });

  const named = (name: string) => spawned.filter((s) => s.pipeline.pipeline.name === name);
  return {
    result,
    spawned,
    rowErrors,
    events,
    sweeps,
    sweepErrors,
    runs,
    matrices,
    named,
    get enumerations() {
      return enumerations;
    },
    setPipelines: (next: Record<string, Pipeline[] | Error>) => {
      pipelines = next;
    },
    setSamples: (next: TenantSample[]) => {
      samples = next;
    },
    moveEngineRef: (sha: string) => {
      engineState.remoteSha = sha;
    },
    tick: clock.tick,
    requestStop: () => {
      stopRequested = true;
      clock.tick();
    },
  };
}

describe("superviseFleet — the (tenant × pipeline) matrix", () => {
  const WIDGET = configOf("acme/widget");
  const WIDGET_ID = tenant("acme/widget").id;
  const TWO_PIPELINES = {
    [WIDGET]: [declaredPipeline("work", "w1"), declaredPipeline("intake", "i1")],
  };

  test("boots one child per declared pipeline, each under its own pipeline id", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();

    expect(h.spawned.map((s) => s.pipeline.pipeline.name)).toEqual(["work", "intake"]);
    expect(h.spawned.map((s) => s.pipeline.id)).toEqual([
      `${WIDGET_ID}#work`,
      `${WIDGET_ID}#intake`,
    ]);
    expect(h.spawned.every((s) => s.pipeline.enumerated)).toBe(true);
  });

  test("a pipeline-local edit relaunches only that pipeline", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const work = h.named("work")[0]!;

    h.setPipelines({
      [WIDGET]: [declaredPipeline("work", "w1"), declaredPipeline("intake", "i2")],
    });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(work.fake.kills).toEqual([]);
    expect(h.named("intake")).toHaveLength(2);
    expect(h.named("work")).toHaveLength(1);
  });

  test("a tenant-wide edit no pipeline accounts for fans out to every pipeline", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const initial = [...h.spawned];

    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    for (const s of initial) expect(s.fake.kills).toContain("SIGTERM");
    expect(h.named("work")).toHaveLength(2);
    expect(h.named("intake")).toHaveLength(2);
  });

  test("a pipeline that vanishes from the config drains, and its siblings keep running", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const work = h.named("work")[0]!;
    const intake = h.named("intake")[0]!;

    h.setPipelines({ [WIDGET]: [declaredPipeline("work", "w1")] });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(intake.fake.kills).toContain("SIGTERM");
    expect(work.fake.kills).toEqual([]);
    expect(h.spawned).toHaveLength(2);
  });

  test("an enumeration failure holds the tenant, warns each poll, and drains nothing", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const initial = [...h.spawned];

    h.setPipelines({ [WIDGET]: new PipelineEnumerationError("intake claims a kind work owns") });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();
    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.rowErrors.map((e) => e.tenantId)).toEqual([WIDGET_ID]);

    h.tick();
    await settle();
    expect(h.rowErrors).toHaveLength(2);
    for (const s of initial) expect(s.fake.kills).toEqual([]);

    h.setPipelines(TWO_PIPELINES);
    h.tick();
    await settle();
    expect(h.rowErrors).toHaveLength(2);
    expect(h.spawned).toHaveLength(4);
  });

  test("an enumeration failure at boot contributes no pipelines and retries", async () => {
    const h = matrixHarness({
      pipelines: { [WIDGET]: new PipelineEnumerationError("no such kind") },
    });
    await settle();

    expect(h.spawned).toEqual([]);
    expect(h.rowErrors).toHaveLength(1);

    h.setPipelines(TWO_PIPELINES);
    h.tick();
    await settle();
    expect(h.spawned.map((s) => s.pipeline.pipeline.name)).toEqual(["work", "intake"]);
  });

  test("an engine upgrade re-enumerates rather than reusing the old pipeline list", async () => {
    const h = matrixHarness({ pipelines: { [WIDGET]: [declaredPipeline("work", "w1")] } });
    await settle();
    expect(h.enumerations).toBe(1);

    h.setPipelines(TWO_PIPELINES);
    h.moveEngineRef(SHA_B);
    h.tick();
    await settle();

    expect(h.enumerations).toBe(2);
    expect(h.spawned.map((s) => s.pipeline.pipeline.name)).toEqual(["work", "work", "intake"]);
  });

  test("one pipeline crash-looping is that pipeline's problem; the container stays up", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, decide: () => "exit" });
    await settle();

    h.named("work")[0]!.fake.exit({ code: 1, signal: null });
    await settle();
    expect(h.runs.at(-1)?.everyPipelineCrashLooping).toBe(false);
    h.tick();
    await settle();
    expect(h.named("work")).toHaveLength(2);
  });

  test("every pipeline crash-looping at once is the container's problem", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, decide: () => "exit" });
    await settle();

    h.named("work")[0]!.fake.exit({ code: 7, signal: null });
    h.named("intake")[0]!.fake.exit({ code: 1, signal: null });

    expect(await h.result).toEqual({ code: 7, signal: null });
    expect(h.runs.some((run) => run.everyPipelineCrashLooping)).toBe(true);
  });

  test("a pipeline still crash-looping between respawns keeps counting", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, decide: () => "exit" });
    await settle();

    h.named("work")[0]!.fake.exit({ code: 1, signal: null });
    await settle();
    h.tick();
    await settle();
    expect(h.named("work")).toHaveLength(2);

    h.named("intake")[0]!.fake.exit({ code: 4, signal: null });
    expect(await h.result).toEqual({ code: 4, signal: null });
  });

  test("announces the whole matrix before the first child spawns", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();

    expect(h.matrices[0]).toBeDefined();
    expect(h.matrices[0]!.reshaped).toBe(true);
    expect(h.matrices[0]!.pipelines.map((pipeline) => pipeline.id)).toEqual([
      `${WIDGET_ID}#work`,
      `${WIDGET_ID}#intake`,
    ]);
  });

  test("a poll that reshapes nothing announces the matrix as unchanged", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    h.tick();
    await settle();

    const last = h.matrices[h.matrices.length - 1]!;
    expect(last.reshaped).toBe(false);
    expect(last.pipelines).toHaveLength(2);
    for (const s of h.spawned) expect(s.fake.kills).toEqual([]);
  });

  test("a hot `priority` edit lands on the running pipeline without relaunching it", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const initial = [...h.spawned];

    h.setPipelines({
      [WIDGET]: [declaredPipeline("work", "w1"), declaredPipeline("intake", "i1", { priority: 5 })],
    });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.spawned).toHaveLength(2);
    expect(h.matrices.slice(1).some((matrix) => matrix.reshaped)).toBe(false);
    const last = h.matrices[h.matrices.length - 1]!;
    expect(
      last.pipelines.find((pipeline) => pipeline.pipeline.name === "intake")?.pipeline.priority,
    ).toBe(5);
  });

  test("a spend limit edit is hot: no pipeline relaunches, and the matrix carries it (#990)", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const initial = [...h.spawned];

    h.setPipelines({
      [WIDGET]: [
        declaredPipeline("work", "w1", { tenantSpend: { ceiling: { usd24h: 50 } } }),
        declaredPipeline("intake", "i1", {
          spend: { warn: { tokens7d: 1e6 } },
          tenantSpend: { ceiling: { usd24h: 50 } },
        }),
      ],
    });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    for (const s of initial) expect(s.fake.kills).toEqual([]);
    expect(h.spawned).toHaveLength(2);
    const last = h.matrices[h.matrices.length - 1]!;
    const intake = last.pipelines.find((pipeline) => pipeline.pipeline.name === "intake");
    expect(intake?.pipeline.spend).toEqual({ warn: { tokens7d: 1e6 } });
    expect(intake?.pipeline.tenantSpend).toEqual({ ceiling: { usd24h: 50 } });
  });

  test("a pipeline whose cold config also moved still relaunches", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const intake = h.named("intake")[0]!;

    h.setPipelines({
      [WIDGET]: [declaredPipeline("work", "w1"), declaredPipeline("intake", "i2", { priority: 5 })],
    });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(intake.fake.kills).toContain("SIGTERM");
    expect(h.named("intake")).toHaveLength(2);
    expect(h.matrices.slice(1).some((matrix) => matrix.reshaped)).toBe(true);
  });

  test("a held tenant's running pipelines stay in the announced matrix", async () => {
    const h = matrixHarness({
      samples: [sample("acme/widget", "fp1"), sample("acme/gadget", "fp1")],
      pipelines: {
        [WIDGET]: [declaredPipeline("work", "w1")],
        [configOf("acme/gadget")]: [declaredPipeline("work", "g1")],
      },
    });
    await settle();

    h.setPipelines({
      [WIDGET]: [declaredPipeline("work", "w1")],
      [configOf("acme/gadget")]: new PipelineEnumerationError("unreadable"),
    });
    h.setSamples([sample("acme/widget", "fp1"), sample("acme/gadget", "fp2")]);
    h.tick();
    await settle();

    const last = h.matrices[h.matrices.length - 1]!;
    expect(last.pipelines.map((pipeline) => pipeline.id).sort()).toEqual(
      [`${tenant("acme/gadget").id}#work`, `${WIDGET_ID}#work`].sort(),
    );
  });

  test("an engine with no `pipelines` subcommand runs one implicit pipeline per tenant", async () => {
    const h = matrixHarness({ supported: false });
    await settle();

    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]?.pipeline.pipeline.name).toBe("work");
    expect(h.spawned[0]?.pipeline.enumerated).toBe(false);
    expect(h.enumerations).toBe(0);

    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();
    expect(h.spawned[0]?.fake.kills).toContain("SIGTERM");
    expect(h.spawned).toHaveLength(2);
  });
});

describe("declared keys across the matrix (#425)", () => {
  const WIDGET = configOf("acme/widget");
  const declaring = (name: string, fp: string, env: string[]): Pipeline => ({
    ...declaredPipeline(name, fp),
    env,
  });

  test("each pipeline learns what its siblings declared, and nothing it declared itself", async () => {
    const h = matrixHarness({
      pipelines: {
        [WIDGET]: [
          declaring("work", "w1", []),
          declaring("intake", "i1", ["SLACK_BOT_TOKEN"]),
          declaring("triage", "t1", ["LINEAR_KEY"]),
        ],
      },
    });
    await settle();
    expect(h.named("work")[0]?.pipeline.siblingEnv).toEqual(["LINEAR_KEY", "SLACK_BOT_TOKEN"]);
    expect(h.named("intake")[0]?.pipeline.siblingEnv).toEqual(["LINEAR_KEY"]);
    h.requestStop();
    await h.result;
  });

  test("a `.env` rotation only the intake pipeline can see relaunches it alone", async () => {
    let slackToken = "xoxb-1";
    const h = matrixHarness({
      pipelines: {
        [WIDGET]: [declaring("work", "w1", []), declaring("intake", "i1", ["SLACK_BOT_TOKEN"])],
      },
      pipelineFingerprint: (pipeline, enumerated) =>
        enumerated === null
          ? null
          : `${enumerated}:${pipeline.pipeline.env.includes("SLACK_BOT_TOKEN") ? slackToken : ""}`,
    });
    await settle();
    expect(h.spawned).toHaveLength(2);

    slackToken = "xoxb-2";
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();
    expect(h.named("intake")).toHaveLength(2);
    expect(h.named("work")).toHaveLength(1);
    h.requestStop();
    await h.result;
  });
});

describe("superviseFleet — the stale-state sweep's triggers", () => {
  const WIDGET = configOf("acme/widget");
  const WIDGET_ID = tenant("acme/widget").id;
  const TWO_PIPELINES = {
    [WIDGET]: [declaredPipeline("work", "w1"), declaredPipeline("intake", "i1")],
  };

  test("facility boot sweeps once per tenant, before any pipeline spawns", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();

    expect(h.events).toEqual([`sweep:${WIDGET}`, "spawn:work", "spawn:intake"]);
    expect(h.sweeps).toEqual([{ tenantId: WIDGET_ID, trigger: "boot" }]);
  });

  test("a sweep that fails is reported, and every pipeline spawns anyway", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, sweep: "fail" });
    await settle();

    expect(h.sweepErrors).toEqual([{ tenantId: WIDGET_ID, trigger: "boot" }]);
    expect(h.spawned.map((s) => s.pipeline.pipeline.name)).toEqual(["work", "intake"]);
  });

  test("an engine checkout with no sweeper spawns exactly as before", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, sweep: "absent" });
    await settle();

    expect(h.events).toEqual(["spawn:work", "spawn:intake"]);
    expect(h.sweeps).toEqual([]);
    expect(h.sweepErrors).toEqual([]);
  });

  test("a tenant whose pipelines will not enumerate is not swept", async () => {
    const h = matrixHarness({
      pipelines: { [WIDGET]: new PipelineEnumerationError("no such kind") },
    });
    await settle();

    expect(h.sweeps).toEqual([]);
    expect(h.spawned).toEqual([]);
  });

  test("a pipeline that vanished is swept after it drains and before anything respawns", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();
    const intake = h.named("intake")[0]!;

    h.setPipelines({ [WIDGET]: [declaredPipeline("work", "w2")] });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(intake.fake.kills).toContain("SIGTERM");
    expect(h.events).toEqual([
      `sweep:${WIDGET}`,
      "spawn:work",
      "spawn:intake",
      `sweep:${WIDGET}`,
      "spawn:work",
    ]);
    expect(h.sweeps.map((s) => s.trigger)).toEqual(["boot", "pipeline-change"]);
  });

  test("the pipelines a poll takes down drain together, not one grace after another (#459)", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES, scripted: true });
    await settle();
    const work = h.named("work")[0]!;
    const intake = h.named("intake")[0]!;

    h.setPipelines({ [WIDGET]: [declaredPipeline("api", "a1")] });
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(work.fake.kills).toEqual(["SIGTERM"]);
    expect(intake.fake.kills).toEqual(["SIGTERM"]);
    expect(h.sweeps.map((s) => s.trigger)).toEqual(["boot"]);
    expect(h.named("api")).toHaveLength(0);

    work.fake.exit();
    intake.fake.exit();
    await settle();

    expect(h.sweeps.map((s) => s.trigger)).toEqual(["boot", "pipeline-change"]);
    expect(h.named("api")).toHaveLength(1);
  });

  test("a pipeline that only appeared orphans nothing, so nothing is swept for it", async () => {
    const h = matrixHarness({ pipelines: { [WIDGET]: [declaredPipeline("work", "w1")] } });
    await settle();

    h.setPipelines(TWO_PIPELINES);
    h.setSamples([sample("acme/widget", "fp2")]);
    h.tick();
    await settle();

    expect(h.named("intake")).toHaveLength(1);
    expect(h.sweeps.map((s) => s.trigger)).toEqual(["boot"]);
  });

  test("an engine upgrade is not a pipeline-set change and does not sweep", async () => {
    const h = matrixHarness({ pipelines: TWO_PIPELINES });
    await settle();

    h.moveEngineRef(SHA_B);
    h.tick();
    await settle();

    expect(h.spawned).toHaveLength(4);
    expect(h.sweeps.map((s) => s.trigger)).toEqual(["boot"]);
  });
});
