import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import type { ContainerOutage } from "../src/contracts/container-outage.ts";
import type { DeploymentReport } from "../src/contracts/deployment.ts";
import type { TenantEffectiveConfig } from "../src/contracts/effective-config.ts";
import type { StatusSnapshot } from "../src/contracts/status-snapshot.ts";
import type { SpendField, SpendHold } from "../src/contracts/spend.ts";
import type { AgentRunRecord, UnitRecord } from "../src/contracts/unit-record.ts";
import type { SupervisedPipeline } from "./pipelines.ts";
import { derivePaths } from "../src/paths.ts";
import type { PausedUnitState } from "../src/paused-unit.ts";
import {
  CONFIG_SECTION_BUDGET_BYTES,
  unknownConfig,
  type ConfigCollector,
} from "./config-report.ts";
import { deploymentReportPath } from "./deployment-report.ts";
import { createDeploymentState, type DeploymentStateDeps } from "./deployment-state.ts";

const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const POLL_MS = 300_000;

function pipelineOf(
  tenantId: string,
  name: string,
  overrides: { slug?: string | null; disabled?: boolean; concurrency?: number } = {},
): SupervisedPipeline {
  return {
    id: `${tenantId}#${name}`,
    tenant: {
      id: tenantId,
      slug: overrides.slug === undefined ? "acme/widget" : overrides.slug,
      dir: tenantId,
      configPath: `${tenantId}/phoebe.config.ts`,
      envPath: `${tenantId}/.env`,
      gitIdentity: null,
    },
    pipeline: {
      name,
      disabled: overrides.disabled ?? false,
      priority: 0,
      concurrency: overrides.concurrency ?? 1,
      needsClone: true,
      env: [],
      kinds: [],
      fingerprint: "fp",
    },
    enumerated: true,
    siblingEnv: [],
  };
}

function snapshotWith(units: StatusSnapshot["currentUnits"], waiting = false): StatusSnapshot {
  return {
    tenant: "acme/widget",
    pipeline: "work",
    currentUnits: units,
    waitingForSlot: waiting,
    lastError: null,
    lastErrorAt: null,
    lastTimeoutAt: null,
    updatedAt: "2026-05-05T00:00:00.000Z",
  };
}

function harness(overrides: Partial<DeploymentStateDeps> = {}) {
  const written: DeploymentReport[] = [];
  let clock = Date.parse("2026-05-05T00:00:00.000Z");
  const snapshots = new Map<string, StatusSnapshot>();
  const dirs = new Map<string, string[]>();
  const units = new Map<string, UnitRecord[]>();
  const unitReads: string[] = [];
  const paused = new Map<string, PausedUnitState[]>();
  const state = createDeploymentState({
    identity: () => ({ name: "acme/widget", arm: "solo" }),
    dataBase: "/data/repos",
    crashLoop: () => ({ lastGoodSha: "good", failingSha: null, failureCount: 0 }),
    slots: () => ({ capacity: 2, inUse: 1, waiting: 0, overGranted: 0, floorBudget: 1 }),
    rootConfig: () => ({ path: "/deployment/phoebe.config.ts", fingerprint: "sha256:root" }),
    armOf: () => "pat",
    now: () => clock,
    write: (report) => written.push(report),
    readSnapshot: (path) => snapshots.get(path) ?? null,
    listStateDirs: (dir) => dirs.get(dir) ?? [],
    readUnits: (dir, pipeline) => {
      unitReads.push(`${dir}/${pipeline}`);
      return units.get(`${dir}/${pipeline}`) ?? [];
    },
    readPaused: (dir, pipeline) => paused.get(`${dir}/${pipeline}`) ?? [],
    exists: () => true,
    ...overrides,
  });
  return {
    state,
    paused,
    written,
    snapshots,
    dirs,
    units,
    unitReads,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    latest: () => written[written.length - 1],
  };
}

describe("the report the model publishes", () => {
  test("carries identity, the running engine, the crash-loop record and the slots", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: "bad" });

    const report = h.latest()!;
    expect(report.identity).toEqual({ name: "acme/widget", arm: "solo" });
    expect(report.bootstrapper.engineRef).toBe("main");
    expect(report.bootstrapper.engineSha).toBe("abc");
    expect(report.bootstrapper.quarantinedSha).toBe("bad");
    expect(report.bootstrapper.crashLoop.lastGoodSha).toBe("good");
    expect(report.bootstrapper.slots).toEqual({
      capacity: 2,
      inUse: 1,
      waiting: 0,
      overGranted: 0,
      floorBudget: 1,
    });
  });

  test("carries the OTLP forwarder's counts, null when forwarding is off (#993)", () => {
    const off = harness({ telemetry: () => null });
    off.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(off.latest()!.bootstrapper.telemetry).toBeNull();

    let counts = {
      sent: 0,
      dropped: 0,
      lastError: null as string | null,
      lastSentAt: null as string | null,
    };
    const on = harness({ telemetry: () => counts });
    on.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    counts = {
      sent: 0,
      dropped: 1,
      lastError: "http://c:4318/v1/traces answered HTTP 503",
      lastSentAt: null,
    };
    on.state.publish();
    expect(on.latest()!.bootstrapper.telemetry).toEqual(counts);

    const unwired = harness();
    unwired.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect("telemetry" in unwired.latest()!.bootstrapper).toBe(false);
  });

  test("a reconcile names its reason, and the next spawn ends it", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    h.state.noteReconcile("ref");
    expect(h.latest()!.bootstrapper.reconcile).toMatchObject({
      phase: "reconciling",
      reason: "ref",
    });

    h.state.noteSpawn(pipelineOf("/t/a", "work"));
    expect(h.latest()!.bootstrapper.reconcile.phase).toBe("idle");
  });

  test("the reconcile section names the last config edit, and outlives it", () => {
    let edit: string | null = null;
    const h = harness({ lastEditId: () => edit });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.bootstrapper.reconcile.lastEditId).toBeUndefined();

    edit = "edit-7";
    h.state.noteReconcile("config");
    expect(h.latest()!.bootstrapper.reconcile).toMatchObject({
      phase: "reconciling",
      reason: "config",
      lastEditId: "edit-7",
    });

    h.state.noteSpawn(pipelineOf("/t/a", "work"));
    expect(h.latest()!.bootstrapper.reconcile).toMatchObject({
      phase: "idle",
      lastEditId: "edit-7",
    });
  });

  test("a write failure is reported, never thrown", () => {
    const errors: unknown[] = [];
    const h = harness({
      write: () => {
        throw new Error("read-only volume");
      },
      onWriteError: (error) => errors.push(error),
    });
    expect(() =>
      h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null }),
    ).not.toThrow();
    expect((errors[0] as Error).message).toContain("read-only volume");
  });
});

describe("per-child liveness", () => {
  test("spawn, drain and exit are the three states, each with its own since", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    expect(h.latest()!.bootstrapper.children[0]).toMatchObject({
      id: "/t/a#work",
      state: "running",
      restarts: 0,
      lastExit: null,
    });

    h.advance(1000);
    h.state.noteDraining("/t/a#work");
    expect(h.latest()!.bootstrapper.children[0]!.state).toBe("draining");

    h.advance(1000);
    h.state.noteExit("/t/a#work", { code: 0, signal: null });
    const child = h.latest()!.bootstrapper.children[0]!;
    expect(child.state).toBe("exited");
    expect(child.lastExit).toEqual({
      code: 0,
      signal: null,
      at: "2026-05-05T00:00:02.000Z",
    });
    expect(child.restarts).toBe(0);
    expect(child.crashLooping).toBe(false);
  });

  test("a fast self-death counts as a restart and marks the child crash-looping", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.advance(900);
    h.state.noteExit("/t/a#work", { code: 1, signal: null });

    const child = h.latest()!.bootstrapper.children[0]!;
    expect(child.restarts).toBe(1);
    expect(child.crashLooping).toBe(true);

    h.state.noteSpawn(pipeline);
    expect(h.latest()!.bootstrapper.children[0]!.crashLooping).toBe(true);
    h.advance(120_000);
    h.state.publish();
    expect(h.latest()!.bootstrapper.children[0]!.crashLooping).toBe(false);
  });

  test("a pipeline the matrix no longer names loses its child record", () => {
    const h = harness();
    const work = pipelineOf("/t/a", "work");
    const intake = pipelineOf("/t/a", "intake");
    h.state.notePipelines([work, intake]);
    h.state.noteSpawn(work);
    h.state.noteSpawn(intake);
    expect(h.latest()!.bootstrapper.children).toHaveLength(2);

    h.state.notePipelines([work]);
    expect(h.latest()!.bootstrapper.children.map((child) => child.id)).toEqual(["/t/a#work"]);
  });
});

describe("the pass rail", () => {
  test("a pass moves the clock in memory and publishes nothing", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    const before = h.written.length;

    h.advance(1000);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    expect(h.written).toHaveLength(before);

    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.bootstrapper.children[0]!.lastPassAt).toBe("2026-05-05T00:00:01.000Z");
  });

  test("a snapshot arriving over IPC is news, and beats what is on disk", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.snapshots.set("/data/repos/acme/widget/state/work/status.json", snapshotWith([]));
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    expect(h.latest()!.fleet.cells[0]!.state).toBe("idle");

    h.state.noteEngineReport("/t/a#work", {
      kind: "status",
      snapshot: snapshotWith([
        {
          unit: { kind: "issue", id: "1" },
          startedAt: "2026-05-05T00:00:00.000Z",
          runBudgetMs: 60_000,
          provider: null,
          model: null,
          effort: null,
        },
      ]),
    });
    const cell = h.latest()!.fleet.cells[0]!;
    expect(cell.state).toBe("working");
    expect(cell.snapshot!.currentUnits).toHaveLength(1);
  });
});

describe("the wedged verdict the fleet publishes", () => {
  test("a unit past its budget plus a poll interval reads unit-overdue", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    h.state.noteEngineReport("/t/a#work", {
      kind: "status",
      snapshot: snapshotWith([
        {
          unit: { kind: "issue", id: "1" },
          startedAt: "2026-05-05T00:00:00.000Z",
          runBudgetMs: 60_000,
          provider: null,
          model: null,
          effort: null,
        },
      ]),
    });

    h.advance(60_000 + POLL_MS + 1000);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({ wedged: true, reason: "unit-overdue" });
  });

  test("no pass in three poll intervals reads no-pass, with the silence as a duration", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });

    h.advance(POLL_MS * 3);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({ wedged: false });

    h.advance(60_000);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({
      wedged: true,
      reason: "no-pass",
      noPassForMs: POLL_MS * 3 + 60_000,
    });
  });

  test("a pipeline waiting for a slot is silent by design, not wedged", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    h.state.noteEngineReport("/t/a#work", { kind: "status", snapshot: snapshotWith([], true) });

    h.advance(POLL_MS * 10);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({ wedged: false });
  });

  test("a pass clears the flag, and that flip is what gets written", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    h.advance(POLL_MS * 4);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged.wedged).toBe(true);

    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({ wedged: false });
  });

  test("a child that is not running cannot be wedged on the pass clause", () => {
    const h = harness();
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });
    h.state.noteExit("/t/a#work", { code: 1, signal: null });

    h.advance(POLL_MS * 10);
    h.state.publish();
    expect(h.latest()!.fleet.cells[0]!.wedged).toEqual({ wedged: false });
  });
});

describe("the fleet matrix", () => {
  test("one cell per live pipeline, carrying the tenant's facts", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work", { concurrency: 3 })]);
    const cell = h.latest()!.fleet.cells[0]!;
    expect(cell).toMatchObject({
      id: "/t/a#work",
      pipeline: "work",
      source: "enumerated",
      disabled: false,
      concurrency: 3,
      state: "no status",
    });
    expect(cell.tenant).toEqual({
      id: "/t/a",
      slug: "acme/widget",
      path: "/t/a",
      held: false,
      reason: null,
      configValid: true,
      envPresent: true,
      retainedData: true,
      arm: "pat",
    });
  });

  test("a state directory no live pipeline accounts for is stale, snapshot and all", () => {
    const h = harness();
    h.dirs.set("/data/repos/acme/widget/state", ["work", "retired"]);
    h.snapshots.set("/data/repos/acme/widget/state/retired/status.json", snapshotWith([]));
    h.state.notePipelines([pipelineOf("/t/a", "work")]);

    const cells = h.latest()!.fleet.cells;
    expect(cells.map((cell) => [cell.pipeline, cell.source])).toEqual([
      ["retired", "stale"],
      ["work", "enumerated"],
    ]);
  });

  test("a held tenant running nothing reports what is on its disk, with the hold's reason", () => {
    const h = harness();
    h.dirs.set("/data/repos/acme/widget/state", ["work"]);
    h.snapshots.set("/data/repos/acme/widget/state/work/status.json", snapshotWith([]));
    h.state.notePipelines([]);
    h.state.noteHolds([
      {
        id: "/t/held",
        dir: "/t/held",
        envPath: "/t/held/.env",
        slug: "acme/widget",
        reason: "phoebe.config.ts is mid-rewrite",
      },
    ]);

    const cell = h.latest()!.fleet.cells[0]!;
    expect(cell.source).toBe("disk");
    expect(cell.tenant).toMatchObject({
      held: true,
      reason: "phoebe.config.ts is mid-rewrite",
      configValid: true,
    });
  });

  test("a tenant whose slug was never recovered has no disk to read — but is still a row", () => {
    const h = harness();
    h.state.noteHolds([
      {
        id: "/t/held",
        dir: "/t/held",
        envPath: "/t/held/.env",
        slug: null,
        reason: "config will not load",
      },
    ]);
    expect(h.latest()!.fleet.cells).toEqual([]);
    expect(h.latest()!.fleet.tenants).toEqual([
      {
        id: "/t/held",
        slug: null,
        path: "/t/held",
        held: true,
        reason: "config will not load",
        configValid: false,
        envPresent: true,
        retainedData: false,
        arm: "pat",
      },
    ]);
  });
});

describe("the paused units (#1142)", () => {
  function pausedAt(askedAt: string, answered = false): PausedUnitState {
    return {
      v: 1,
      pipeline: "work",
      unit: { kind: "issues", id: `issue:${askedAt}` },
      payload: { ref: `issue:${askedAt}` },
      target: null,
      baseBranch: "main",
      baseSha: null,
      checkpoint: null,
      question: { id: askedAt, question: "?", context: null, choices: [], allowFreeform: true },
      askedAt,
      questionCount: 1,
      provider: "claude",
      model: "m",
      sessionId: null,
      priorUsageTotals: null,
      channel: {},
      answer: answered ? { text: "x", answeredAt: askedAt, by: null } : null,
    };
  }

  test("each cell counts the units still waiting, and dates the oldest and newest question", () => {
    const h = harness();
    const stateDir = derivePaths("acme/widget", "/data/repos").stateDir;
    h.paused.set(`${stateDir}/work`, [
      pausedAt("2026-05-04T22:00:00.000Z"),
      pausedAt("2026-05-04T23:00:00.000Z"),
      pausedAt("2026-05-04T21:00:00.000Z", true),
    ]);
    h.state.notePipelines([pipelineOf("/t/a", "work"), pipelineOf("/t/a", "reviews")]);

    const cells = h.latest()!.fleet.cells;
    expect(cells.find((cell) => cell.pipeline === "work")!.paused).toEqual({
      count: 2,
      oldestAskedAt: "2026-05-04T22:00:00.000Z",
      newestAskedAt: "2026-05-04T23:00:00.000Z",
    });
    expect(cells.find((cell) => cell.pipeline === "reviews")!.paused).toEqual({
      count: 0,
      oldestAskedAt: null,
      newestAskedAt: null,
    });
  });

  test("a unit pausing moves the report on the next publish", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    const before = h.written.length;
    h.paused.set(`${derivePaths("acme/widget", "/data/repos").stateDir}/work`, [
      pausedAt("2026-05-05T00:00:00.000Z"),
    ]);
    h.state.publish();
    expect(h.written.length).toBe(before + 1);
    expect(h.latest()!.fleet.cells[0]!.paused?.count).toBe(1);
  });

  test("a tenant whose slug is unknown has no paused block", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work", { slug: null })]);
    expect(h.latest()!.fleet.cells[0]).not.toHaveProperty("paused");
  });
});

describe("the last wake (#1133)", () => {
  test("a cell carries its latest wake and who sent it; an unwoken cell carries neither", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work"), pipelineOf("/t/a", "reviews")]);
    const before = h.latest()!.fleet.cells;
    expect(before.every((cell) => !("lastWakeAt" in cell) && !("lastWakeSource" in cell))).toBe(
      true,
    );

    h.state.noteWake("/t/a#work", "cli");
    h.advance(60_000);
    h.state.noteWake("/t/a#work", "api");

    const cells = h.latest()!.fleet.cells;
    expect(cells.find((cell) => cell.pipeline === "work")).toMatchObject({
      lastWakeAt: "2026-05-05T00:01:00.000Z",
      lastWakeSource: "api",
    });
    expect(cells.find((cell) => cell.pipeline === "reviews")).not.toHaveProperty("lastWakeAt");
  });
});

describe("the remote section (map #690)", () => {
  test("a deployment with no `remote` block says so rather than staying silent", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.remote).toMatchObject({
      configured: false,
      arm: null,
      url: null,
      sessions: { active: 0, expired: 0 },
      tampered: false,
    });
  });

  test("the listener's word goes straight into the report", () => {
    const h = harness();
    h.state.noteRemote({
      configured: true,
      arm: "sidecar",
      url: "https://phoebe.tail1234.ts.net",
      sessions: { active: 2, expired: 1 },
      tampered: false,
    });
    expect(h.latest()!.remote).toMatchObject({
      configured: true,
      arm: "sidecar",
      url: "https://phoebe.tail1234.ts.net",
      sessions: { active: 2, expired: 1 },
    });
  });

  test("the same status twice is one publish, not two", () => {
    const h = harness();
    const status = {
      configured: true,
      arm: "host" as const,
      url: null,
      sessions: { active: 0, expired: 0 },
      tampered: false,
    };
    h.state.noteRemote(status);
    const after = h.written.length;
    h.state.noteRemote({ ...status });
    expect(h.written.length).toBe(after);
  });

  test("the identity the model publishes is re-read, so a fact that lands mid-run shows up", () => {
    let deploymentId: string | undefined;
    const h = harness({
      identity: () => ({
        name: "acme/widget",
        arm: "solo",
        ...(deploymentId !== undefined ? { deploymentId } : {}),
      }),
    });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.identity.deploymentId).toBeUndefined();

    deploymentId = "dep_0123456789ABCDEFGHJKMNPQRS";
    h.state.noteRemote({
      configured: true,
      arm: "host",
      url: null,
      sessions: { active: 0, expired: 0 },
      tampered: false,
    });
    expect(h.latest()!.identity).toMatchObject({ deploymentId: "dep_0123456789ABCDEFGHJKMNPQRS" });
  });
});

describe("the report the event stream reads", () => {
  test("`latest` is the report as last written, and null before the first", () => {
    const h = harness();
    expect(h.state.latest()).toBeNull();

    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });

    expect(h.state.latest()).toEqual(h.latest());
  });

  test("a written report signals once; a publish that wrote nothing signals not at all", () => {
    let signals = 0;
    const h = harness({
      onReport: () => {
        signals += 1;
      },
    });

    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(signals).toBe(1);

    h.state.publish();
    h.state.publish();

    expect(signals).toBe(1);
    expect(h.written).toHaveLength(1);
  });

  test("a report that could not be written is not a report to push", () => {
    let signals = 0;
    const h = harness({
      write: () => {
        throw new Error("read-only volume");
      },
      onReport: () => {
        signals += 1;
      },
      onWriteError: () => {},
    });

    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });

    expect(signals).toBe(0);
  });

  test("a spend-hold receiver that throws does not cost the report its write", () => {
    const errors: unknown[] = [];
    const h = harness({
      onSpendHolds: () => {
        throw new Error("hold receiver broke");
      },
      onWriteError: (error) => errors.push(error),
    });

    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });

    expect(h.written).toHaveLength(1);
    expect(h.state.latest()).toBe(h.written[0]);
    expect(errors).toEqual([]);
  });

  test("an onReport that throws is the listener's failure, not a failure to write the report", () => {
    const errors: unknown[] = [];
    const h = harness({
      onReport: () => {
        throw new Error("socket closed");
      },
      onWriteError: (error) => errors.push(error),
    });

    expect(() => h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null })).toThrow(
      "socket closed",
    );

    expect(errors).toEqual([]);
    expect(h.written).toHaveLength(1);
    expect(h.state.latest()).toBe(h.written[0]);
  });

  test("a pass moves lastPassAt and tells no listener: the next poll re-derives the verdict", () => {
    let signals = 0;
    let holdCalls = 0;
    const h = harness({
      onReport: () => {
        signals += 1;
      },
      onSpendHolds: () => {
        holdCalls += 1;
      },
    });
    const pipeline = pipelineOf("/t/a", "work");
    h.state.notePipelines([pipeline]);
    h.state.noteSpawn(pipeline);
    const before = { written: h.written.length, signals, holdCalls };

    h.advance(1000);
    h.state.noteEngineReport("/t/a#work", { kind: "pass", pollIntervalMs: POLL_MS });

    expect({ written: h.written.length, signals, holdCalls }).toEqual(before);
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.bootstrapper.children[0]!.lastPassAt).toBe("2026-05-05T00:00:01.000Z");
  });

  test("each written report is its own object, which is what `changed` means to the link", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    const first = h.state.latest();

    h.state.noteReconcile("ref");

    expect(h.state.latest()).not.toBe(first);
  });
});

describe("the doctor section (#507 §7, #534)", () => {
  const healthy = { checks: [], tenants: [], ok: true };

  test("a deployment that has never run doctor says so", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.doctor).toEqual({
      report: null,
      at: null,
      trigger: null,
      updatedAt: "2026-05-05T00:00:00.000Z",
    });
  });

  test("a run starting is published before it finishes", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    h.state.noteDoctor({
      report: null,
      at: null,
      trigger: null,
      running: { since: "2026-05-05T00:00:00.000Z", trigger: "boot" },
    });
    expect(h.latest()!.doctor.running).toEqual({
      since: "2026-05-05T00:00:00.000Z",
      trigger: "boot",
    });
  });

  test("the section moves on its own stamp, and the fleet's does not move with it", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    const fleetStamp = h.latest()!.fleet.updatedAt;

    h.advance(60_000);
    h.state.noteDoctor({ report: healthy, at: "2026-05-05T00:01:00.000Z", trigger: "boot" });
    const report = h.latest()!;
    expect(report.doctor.report).toEqual(healthy);
    expect(report.doctor.updatedAt).toBe("2026-05-05T00:01:00.000Z");
    expect(report.fleet.updatedAt).toBe(fleetStamp);
    expect(report.updatedAt).toBe("2026-05-05T00:01:00.000Z");
  });

  test("the same section twice writes nothing — an unmoved doctor is not news", () => {
    const h = harness();
    h.state.noteDoctor({ report: healthy, at: "2026-05-05T00:00:00.000Z", trigger: "boot" });
    const writes = h.written.length;

    h.advance(60_000);
    h.state.noteDoctor({ report: healthy, at: "2026-05-05T00:00:00.000Z", trigger: "boot" });
    expect(h.written.length).toBe(writes);
  });
});

describe("the config section", () => {
  function collectorOf(rows: (id: string) => TenantEffectiveConfig, version = 1): ConfigCollector {
    return { version: () => version, read: (target) => rows(target.id) };
  }

  function rowFor(id: string): TenantEffectiveConfig {
    return {
      tenant: `acme${id}`,
      error: null,
      fields: { repoSlug: { value: `acme${id}`, source: "file", reader: "engine" } },
      env: { GH_TOKEN: { present: true, from: "tenantEnv" } },
      warnings: [],
    };
  }

  test("every tenant's effective config rides in the report, with the engine's version", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf(rowFor, 3),
    });
    h.state.notePipelines([pipelineOf("/t/b", "work"), pipelineOf("/t/a", "work")]);

    const config = h.latest()!.config!;
    expect(config.version).toBe(3);
    expect(config.omitted).toBe(0);
    expect(config.tenants.map((tenant) => tenant.tenant)).toEqual(["acme/t/a", "acme/t/b"]);
    expect(config.tenants[0]!.fields).not.toBeNull();
  });

  test("the root config's source fingerprint is what a later edit checks against", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.config!.root).toEqual({
      path: "/deployment/phoebe.config.ts",
      fingerprint: "sha256:root",
    });
  });

  test("one tenant per row however many pipelines it runs", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf(rowFor),
    });
    h.state.notePipelines([pipelineOf("/t/a", "work"), pipelineOf("/t/a", "intake")]);
    expect(h.latest()!.config!.tenants).toHaveLength(1);
  });

  test("a held tenant carries its discovery error, never the resolution it had before", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf(rowFor),
    });
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.config!.tenants[0]!.fields).not.toBeNull();

    h.state.noteHolds([
      { id: "/t/a", dir: "/t/a", envPath: "/t/a/.env", slug: "acme/widget", reason: "mint failed" },
    ]);
    expect(h.latest()!.config!.tenants).toEqual([
      {
        tenant: "acme/widget",
        error: "held — mint failed",
        fields: null,
        env: null,
        warnings: [],
      },
    ]);
  });

  test("a tenant held before it ever ran is a row of its own", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf(rowFor),
    });
    h.state.noteHolds([
      { id: "/t/held", dir: "/t/held", envPath: "/t/held/.env", slug: null, reason: "no config" },
    ]);
    expect(h.latest()!.config!.tenants).toEqual([
      { tenant: "/t/held", error: "held — no config", fields: null, env: null, warnings: [] },
    ]);
  });

  test("a relaunch re-asks the new checkout — the answer belongs to the engine running", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "old",
      quarantinedSha: null,
      config: collectorOf(() => rowFor("/t/a")),
    });
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.config!.tenants[0]!.tenant).toBe("acme/t/a");

    h.state.noteEngine({
      ref: "main",
      sha: "new",
      quarantinedSha: null,
      config: collectorOf(() => ({ ...rowFor("/t/a"), tenant: "renamed" })),
    });
    expect(h.latest()!.config!.tenants[0]!.tenant).toBe("renamed");
  });

  test("a section that did not move keeps its stamp, and writes nothing on its own", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf(rowFor),
    });
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    const stamp = h.latest()!.config!.updatedAt;

    h.advance(60_000);
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.written).toHaveLength(2);
    expect(h.latest()!.config!.updatedAt).toBe(stamp);
  });

  test("a config the engine could not compute is the error arm, and supervision goes on", () => {
    const h = harness();
    h.state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: collectorOf((id) => unknownConfig(id, "could not read the effective config — boom")),
    });
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.config!.tenants[0]!.error).toContain("could not read");
    expect(h.latest()!.fleet.cells).toHaveLength(1);
  });

  test("before the first engine is materialized the section is empty, not invented", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.config!.tenants).toEqual([]);
  });
});

describe("the edit ledger the report ships (#503, #547)", () => {
  const entry = {
    id: "edit-1",
    file: "/etc/phoebe/phoebe.config.ts",
    path: "pipelines.work.concurrency",
    value: 4,
    at: "2026-05-05T00:00:00.000Z",
    by: "ada@example.test",
  };

  test("a deployment with no pen has no section — absent, never an empty list", () => {
    const h = harness();
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.edits).toBeUndefined();
  });

  test("a pen's live entries ride in every report, read at publish time", () => {
    let live = [entry];
    const h = harness({ edits: () => live });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.edits).toEqual([entry]);

    live = [];
    h.state.publish();
    expect(h.latest()!.edits).toEqual([]);
  });

  test("the ledger moving is news on its own, even when nothing else moved", () => {
    let live: (typeof entry)[] = [];
    const h = harness({ edits: () => live });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    const writes = h.written.length;

    live = [entry];
    h.state.publish();

    expect(h.written.length).toBe(writes + 1);
  });

  test("an unmoved ledger writes nothing, like every other section", () => {
    const h = harness({ edits: () => [entry] });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    const writes = h.written.length;

    h.advance(60_000);
    h.state.publish();

    expect(h.written.length).toBe(writes);
  });

  test("the last applied edit's id rides on the reconcile section, for a console to follow", () => {
    const h = harness({ lastEditId: () => "edit-1" });
    h.state.noteEngine({ ref: "main", sha: "abc", quarantinedSha: null });
    expect(h.latest()!.bootstrapper.reconcile).toMatchObject({
      phase: "idle",
      lastEditId: "edit-1",
    });
  });
});

describe("the unit history summary (#929)", () => {
  const STATE = "/data/repos/acme/widget/state";
  const HOUR = 60 * 60 * 1000;

  function costedRun(costUsd: number, costBasis: AgentRunRecord["costBasis"]): AgentRunRecord {
    return {
      startedAt: "2026-05-04T23:00:00.000Z",
      durationMs: 1000,
      exitCode: 0,
      promptSha: "sha",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: null,
      costUsd,
      turns: 1,
      providerDurationMs: null,
      stopReason: null,
      reportedModels: [],
      usageComplete: true,
      toolCalls: {},
      costBasis,
    };
  }

  function unitAt(startedAt: number, overrides: Partial<UnitRecord> = {}): UnitRecord {
    return {
      v: 1,
      tenant: "acme/widget",
      pipeline: "work",
      unit: { kind: "issue", id: String(startedAt) },
      outcome: "completed",
      quarantined: false,
      detail: null,
      startedAt: new Date(startedAt).toISOString(),
      settledAt: new Date(startedAt).toISOString(),
      durationMs: 0,
      runBudgetMs: null,
      provider: "claude",
      model: null,
      effort: null,
      branch: null,
      headSha: null,
      prNumber: null,
      engineCommit: null,
      agentRuns: [],
      ...overrides,
    };
  }

  test("every cell and the fleet carry a summary, stamped asOf, from the first report", () => {
    const h = harness();
    h.units.set(`${STATE}/work`, [
      unitAt(h.now() - HOUR, { agentRuns: [costedRun(0.5, "api")] }),
      unitAt(h.now() - 2 * HOUR, {
        outcome: "failed",
        agentRuns: [costedRun(2, "subscription-estimate")],
      }),
    ]);
    h.units.set(`${STATE}/triage`, [unitAt(h.now() - 3 * 24 * HOUR)]);
    h.state.notePipelines([pipelineOf("/t/a", "work"), pipelineOf("/t/a", "triage")]);

    const { fleet } = h.latest()!;
    const work = fleet.cells.find((cell) => cell.pipeline === "work")!;
    const triage = fleet.cells.find((cell) => cell.pipeline === "triage")!;
    expect(work.history?.asOf).toBe("2026-05-05T00:00:00.000Z");
    expect(work.history?.last24h.units).toBe(2);
    expect(work.history?.last24h.outcomes.failed).toBe(1);
    expect(work.history?.last24h.costUsd).toEqual({ api: 0.5, subscriptionEstimate: 2 });
    expect(triage.history?.last24h.units).toBe(0);
    expect(triage.history?.last7d.units).toBe(1);
    expect(fleet.history?.asOf).toBe("2026-05-05T00:00:00.000Z");
    expect(fleet.history?.last7d.units).toBe(3);
    expect(fleet.history?.last7d.costUsd).toEqual({ api: 0.5, subscriptionEstimate: 2 });
  });

  test("a stale cell's history is summed too", () => {
    const h = harness();
    h.dirs.set(STATE, ["work", "retired"]);
    h.units.set(`${STATE}/retired`, [unitAt(h.now() - HOUR)]);
    h.state.notePipelines([pipelineOf("/t/a", "work")]);

    const retired = h.latest()!.fleet.cells.find((cell) => cell.pipeline === "retired")!;
    expect(retired.source).toBe("stale");
    expect(retired.history?.last24h.units).toBe(1);
  });

  test("an ordinary publish neither re-reads the history nor moves its stamp", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    const reads = h.unitReads.length;

    h.advance(60_000);
    h.state.noteSpawn(pipelineOf("/t/a", "work"));
    h.state.noteEngineReport("/t/a#work", { kind: "status", snapshot: snapshotWith([]) });

    expect(h.unitReads.length).toBe(reads);
    expect(h.latest()!.fleet.cells[0]!.history?.asOf).toBe("2026-05-05T00:00:00.000Z");
  });

  test("a record reported over IPC shows up without waiting for the hourly recompute", () => {
    const h = harness();
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.fleet.history?.last24h.units).toBe(0);

    h.advance(60_000);
    h.units.set(`${STATE}/work`, [unitAt(h.now() - 1000)]);
    h.state.noteEngineReport("/t/a#work", { kind: "record" });

    const { fleet } = h.latest()!;
    expect(fleet.cells[0]!.history?.last24h.units).toBe(1);
    expect(fleet.history?.last24h.units).toBe(1);
    expect(fleet.history?.asOf).toBe("2026-05-05T00:01:00.000Z");
  });

  test("the hourly refresh slides a quiet pipeline's windows", () => {
    const h = harness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR)]);
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(h.latest()!.fleet.history?.last24h.units).toBe(1);

    h.advance(24 * HOUR);
    h.state.refreshHistory();

    const { fleet } = h.latest()!;
    expect(fleet.history?.last24h.units).toBe(0);
    expect(fleet.history?.last7d.units).toBe(1);
    expect(fleet.history?.asOf).toBe("2026-05-06T00:00:00.000Z");
  });
});

describe("the file a workspace with many tenants writes", () => {
  function fatRow(id: string): TenantEffectiveConfig {
    const fields: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      fields[`setting${i}`] = {
        value: `value-${i}-${"x".repeat(20)}`,
        source: "file",
        via: `${id}/phoebe.config.ts`,
        reader: "engine",
      };
    }
    return {
      tenant: id,
      error: null,
      fields: fields as TenantEffectiveConfig["fields"],
      env: { GH_TOKEN: { present: true, from: "tenantEnv" } },
      warnings: [],
    };
  }

  function fleetOf(tenants: number) {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-report-"));
    temps.push(dir);
    const state = createDeploymentState({
      identity: () => ({ name: "acme", arm: "workspace" }),
      dataBase: dir,
      crashLoop: () => ({ lastGoodSha: null, failingSha: null, failureCount: 0 }),
      slots: () => ({ capacity: 4, inUse: 0, waiting: 0, overGranted: 0, floorBudget: 1 }),
      rootConfig: () => ({ path: join(dir, "phoebe.config.ts"), fingerprint: "sha256:root" }),
      armOf: () => "pat",
      exists: () => false,
      listStateDirs: () => [],
      readSnapshot: () => null,
    });
    state.noteEngine({
      ref: "main",
      sha: "abc",
      quarantinedSha: null,
      config: { version: () => 1, read: (target) => fatRow(target.id) },
    });
    state.notePipelines(
      Array.from({ length: tenants }, (_, i) =>
        pipelineOf(`/tenants/t${String(i).padStart(4, "0")}`, "work"),
      ),
    );
    return statSync(deploymentReportPath(dir)).size;
  }

  test("the config section stops growing at its budget, so the file stays bounded", () => {
    const fifty = fleetOf(50);
    const fiveHundred = fleetOf(500);

    expect(fifty).toBeLessThan(CONFIG_SECTION_BUDGET_BYTES + 256 * 1024);
    expect(fiveHundred).toBeLessThan(CONFIG_SECTION_BUDGET_BYTES + 1280 * 1024);
    expect(fiveHundred).toBeLessThan(fifty * 2);
  });
});

describe("spend limits (#990)", () => {
  const STATE = "/data/repos/acme/widget/state";
  const HOUR = 60 * 60 * 1000;

  function run(opts: {
    costUsd?: number | null;
    costBasis?: AgentRunRecord["costBasis"];
    inputTokens?: number;
    outputTokens?: number;
  }): AgentRunRecord {
    return {
      startedAt: "2026-05-04T23:00:00.000Z",
      durationMs: 1000,
      exitCode: 0,
      promptSha: "sha",
      inputTokens: opts.inputTokens ?? 0,
      outputTokens: opts.outputTokens ?? 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      reasoningTokens: null,
      costUsd: opts.costUsd ?? null,
      turns: 1,
      providerDurationMs: null,
      stopReason: null,
      reportedModels: [],
      usageComplete: true,
      toolCalls: {},
      costBasis: opts.costBasis ?? null,
    };
  }

  function unitAt(startedAt: number, runs: AgentRunRecord[], pipeline = "work"): UnitRecord {
    return {
      v: 1,
      tenant: "acme/widget",
      pipeline,
      unit: { kind: "issue", id: String(startedAt) },
      outcome: "completed",
      quarantined: false,
      detail: null,
      startedAt: new Date(startedAt).toISOString(),
      settledAt: new Date(startedAt).toISOString(),
      durationMs: 0,
      runBudgetMs: null,
      provider: "claude",
      model: null,
      effort: null,
      branch: null,
      headSha: null,
      prNumber: null,
      engineCommit: null,
      agentRuns: runs,
    };
  }

  function limited(
    name: string,
    spend: { spend?: SpendField; tenantSpend?: SpendField },
  ): SupervisedPipeline {
    const base = pipelineOf("/t/a", name);
    return { ...base, pipeline: { ...base.pipeline, ...spend } };
  }

  function holdsHarness() {
    const told: ReadonlyMap<string, SpendHold>[] = [];
    const h = harness({ onSpendHolds: (holds) => told.push(new Map(holds)) });
    return { ...h, told, lastHolds: () => told[told.length - 1] ?? new Map() };
  }

  const cellOf = (report: DeploymentReport, pipeline: string) =>
    report.fleet.cells.find((cell) => cell.pipeline === pipeline)!;

  test("a cell no spend block covers carries no spend field", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 9, costBasis: "api" })])]);
    h.state.notePipelines([pipelineOf("/t/a", "work")]);

    expect(cellOf(h.latest()!, "work").spend).toBeUndefined();
    expect(h.lastHolds().size).toBe(0);
  });

  test("a pipeline ceiling reached holds that pipeline, and says until when", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [
      unitAt(h.now() - 3 * HOUR, [run({ costUsd: 4, costBasis: "api" })]),
      unitAt(h.now() - HOUR, [run({ costUsd: 2, costBasis: "api" })]),
    ]);
    h.state.notePipelines([
      limited("work", { spend: { warn: { usd24h: 3 }, ceiling: { usd24h: 5 } } }),
      pipelineOf("/t/a", "triage"),
    ]);

    const work = cellOf(h.latest()!, "work");
    expect(work.spend?.hold).toEqual({
      scope: "pipeline",
      measure: "usd",
      window: "24h",
      limit: 5,
      spent: 6,
      since: "2026-05-05T00:00:00.000Z",
      releaseAt: "2026-05-05T21:00:00.000Z",
    });
    expect(work.spend?.warnings).toEqual([
      { scope: "pipeline", measure: "usd", window: "24h", limit: 3, spent: 6 },
    ]);
    expect(cellOf(h.latest()!, "triage").spend).toBeUndefined();
    expect([...h.lastHolds().keys()]).toEqual(["/t/a#work"]);
  });

  test("the report lists every configured limit beside its figure, reached or not", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 2, costBasis: "api" })])]);
    h.units.set(`${STATE}/triage`, [
      unitAt(h.now() - HOUR, [run({ costUsd: 1, costBasis: "api" })], "triage"),
    ]);
    const tenantSpend: SpendField = { warn: { usd7d: 20 } };
    h.state.notePipelines([
      limited("work", { tenantSpend, spend: { warn: { usd24h: 5 }, ceiling: { usd24h: 8 } } }),
      limited("triage", { tenantSpend }),
    ]);

    expect(cellOf(h.latest()!, "work").spend?.limits).toEqual([
      { scope: "tenant", level: "warn", measure: "usd", window: "7d", limit: 20, spent: 3 },
      { scope: "pipeline", level: "warn", measure: "usd", window: "24h", limit: 5, spent: 2 },
      { scope: "pipeline", level: "ceiling", measure: "usd", window: "24h", limit: 8, spent: 2 },
    ]);
    expect(cellOf(h.latest()!, "triage").spend?.limits).toEqual([
      { scope: "tenant", level: "warn", measure: "usd", window: "7d", limit: 20, spent: 3 },
    ]);
  });

  test("a subscription estimate never trips a usd limit", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [
      unitAt(h.now() - HOUR, [run({ costUsd: 500, costBasis: "subscription-estimate" })]),
    ]);
    h.state.notePipelines([
      limited("work", {
        spend: { warn: { usd24h: 1, usd7d: 1 }, ceiling: { usd24h: 1, usd7d: 1 } },
      }),
    ]);

    expect(cellOf(h.latest()!, "work").spend).toMatchObject({ hold: null, warnings: [] });
    expect(h.lastHolds().size).toBe(0);
  });

  test("tokens count input plus output from every provider, never the cache", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [
      unitAt(h.now() - HOUR, [run({ inputTokens: 600, outputTokens: 300 })]),
      unitAt(h.now() - HOUR, [{ ...run({ inputTokens: 100 }), costBasis: null }]),
    ]);
    h.state.notePipelines([limited("work", { spend: { ceiling: { tokens24h: 1000 } } })]);

    expect(cellOf(h.latest()!, "work").spend?.hold?.spent).toBe(1000);
  });

  test("a tenant ceiling weighs the sum of its cells and holds every pipeline", () => {
    const h = holdsHarness();
    h.dirs.set(STATE, ["work", "triage", "retired"]);
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 3, costBasis: "api" })])]);
    h.units.set(`${STATE}/triage`, [
      unitAt(h.now() - HOUR, [run({ costUsd: 3, costBasis: "api" })], "triage"),
    ]);
    h.units.set(`${STATE}/retired`, [
      unitAt(h.now() - HOUR, [run({ costUsd: 1, costBasis: "api" })], "retired"),
    ]);
    const tenantSpend: SpendField = { ceiling: { usd7d: 7 } };
    h.state.notePipelines([limited("work", { tenantSpend }), limited("triage", { tenantSpend })]);

    const report = h.latest()!;
    for (const name of ["work", "triage"]) {
      expect(cellOf(report, name).spend?.hold).toMatchObject({
        scope: "tenant",
        measure: "usd",
        window: "7d",
        limit: 7,
        spent: 7,
      });
    }
    expect(cellOf(report, "retired").spend).toBeUndefined();
    expect([...h.lastHolds().keys()].sort()).toEqual(["/t/a#triage", "/t/a#work"]);
  });

  test("tenant and pipeline limits apply independently", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 3, costBasis: "api" })])]);
    h.units.set(`${STATE}/triage`, [
      unitAt(h.now() - HOUR, [run({ costUsd: 3, costBasis: "api" })], "triage"),
    ]);
    const tenantSpend: SpendField = { ceiling: { usd24h: 10 } };
    h.state.notePipelines([
      limited("work", { tenantSpend, spend: { ceiling: { usd24h: 3 } } }),
      limited("triage", { tenantSpend }),
    ]);

    expect(cellOf(h.latest()!, "work").spend?.hold?.scope).toBe("pipeline");
    expect(cellOf(h.latest()!, "triage").spend?.hold).toBeNull();
  });

  test("a hold lets go as its spend ages out of the window", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 6, costBasis: "api" })])]);
    h.state.notePipelines([limited("work", { spend: { ceiling: { usd24h: 5 } } })]);
    expect(cellOf(h.latest()!, "work").spend?.hold?.releaseAt).toBe("2026-05-05T23:00:00.000Z");

    h.advance(12 * HOUR);
    h.state.refreshHistory();
    expect(cellOf(h.latest()!, "work").spend?.hold?.since).toBe("2026-05-05T00:00:00.000Z");
    expect(h.lastHolds().size).toBe(1);

    h.advance(12 * HOUR);
    h.state.refreshHistory();
    expect(cellOf(h.latest()!, "work").spend?.hold).toBeNull();
    expect(h.lastHolds().size).toBe(0);
  });

  test("a config edit that raises or removes the ceiling lets go at once", () => {
    const h = holdsHarness();
    h.units.set(`${STATE}/work`, [unitAt(h.now() - HOUR, [run({ costUsd: 6, costBasis: "api" })])]);
    h.state.notePipelines([limited("work", { spend: { ceiling: { usd24h: 5 } } })]);
    expect(h.lastHolds().size).toBe(1);

    h.state.notePipelines([limited("work", { spend: { ceiling: { usd24h: 50 } } })]);
    expect(cellOf(h.latest()!, "work").spend?.hold).toBeNull();
    expect(h.lastHolds().size).toBe(0);

    h.state.notePipelines([limited("work", { spend: { ceiling: { usd24h: 5 } } })]);
    expect(h.lastHolds().size).toBe(1);
    h.state.notePipelines([pipelineOf("/t/a", "work")]);
    expect(cellOf(h.latest()!, "work").spend).toBeUndefined();
    expect(h.lastHolds().size).toBe(0);
  });

  test("a new unit record that reaches the ceiling holds without waiting for the tick", () => {
    const h = holdsHarness();
    h.state.notePipelines([limited("work", { spend: { ceiling: { usd24h: 5 } } })]);
    expect(h.lastHolds().size).toBe(0);

    h.advance(60_000);
    h.units.set(`${STATE}/work`, [unitAt(h.now() - 1000, [run({ costUsd: 5, costBasis: "api" })])]);
    h.state.noteEngineReport("/t/a#work", { kind: "record" });

    expect(h.lastHolds().get("/t/a#work")?.since).toBe("2026-05-05T00:01:00.000Z");
  });
});

describe("a tenant's own container (#1318)", () => {
  const work = pipelineOf("/t", "work");
  const intake = pipelineOf("/t", "intake");
  const outage = (reason: ContainerOutage["reason"], since: string): ContainerOutage => ({
    reason,
    problem: "p",
    fix: "f",
    since,
  });
  const EARLY = outage("key", "2026-05-05T00:00:00.000Z");
  const LATE = outage("not-answering", "2026-05-05T00:00:05.000Z");

  function running() {
    const h = harness();
    h.state.notePipelines([work, intake]);
    h.state.noteSpawn(work);
    h.state.noteSpawn(intake);
    const say = (id: string, container: ContainerOutage | null): void =>
      h.state.noteEngineReport(id, { kind: "container", outage: container });
    return { ...h, say, container: () => h.latest()!.fleet.tenants[0]!.container };
  }

  test("the report carries the reason until every engine can use the container again", () => {
    const { say, container } = running();
    expect(container()).toBeUndefined();
    say(work.id, LATE);
    say(intake.id, EARLY);
    expect(container()).toEqual(EARLY);
    say(intake.id, null);
    expect(container()).toEqual(LATE);
    say(work.id, null);
    expect(container()).toBeNull();
  });

  test("what an engine said goes with that engine", () => {
    const { state, say, container } = running();
    say(work.id, EARLY);
    state.noteExit(work.id, { code: 1, signal: null });
    expect(container()).toBeUndefined();
    state.noteSpawn(work);
    expect(container()).toBeUndefined();
  });
});
