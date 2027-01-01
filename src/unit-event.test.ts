import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vite-plus/test";
import {
  applyUnitEvent,
  createEmitUnitEvent,
  createForgetInherited,
  createNoteContainer,
  deploymentNameFrom,
  emptyStatus,
  forgetInherited,
  formatUnitEventLine,
  readStatus,
  statusPathFor,
  unitTag,
  writeStatus,
  type CurrentUnit,
  type StatusSnapshot,
  type UnitEvent,
} from "./unit-event.ts";

const event = (over: Partial<UnitEvent> = {}): UnitEvent => ({
  ts: "2026-07-31T12:00:00.000Z",
  tenant: "acme/widget",
  pipeline: "work",
  unit: { kind: "issues", id: "42" },
  event: "started",
  ...over,
});

describe("tagging", () => {
  test("every line is [<deployment>:<slug>:<pipeline>], never bare", () => {
    expect(unitTag("fleet", "acme/widget", "work")).toBe("[fleet:acme/widget:work]");
  });
  test("the implicit work pipeline is tagged like any other (#418)", () => {
    expect(unitTag("fleet", "acme/widget", "intake")).toBe("[fleet:acme/widget:intake]");
  });
  test("formats an event line with optional detail", () => {
    expect(formatUnitEventLine("fleet", event())).toBe(
      "[fleet:acme/widget:work] started issues 42",
    );
    expect(
      formatUnitEventLine("fleet", event({ event: "timed-out", detail: "exceeded 45m" })),
    ).toBe("[fleet:acme/widget:work] timed-out issues 42 — exceeded 45m");
  });
});

describe("deploymentNameFrom (#686)", () => {
  test("is the name the bootstrapper handed down", () => {
    expect(deploymentNameFrom({ PHOEBE_DEPLOYMENT_NAME: "fleet" }, "acme/widget")).toBe("fleet");
  });
  test("with no bootstrapper to say, is the engine's own repoSlug — never `phoebe`", () => {
    expect(deploymentNameFrom({}, "acme/widget")).toBe("acme/widget");
    expect(deploymentNameFrom({ PHOEBE_DEPLOYMENT_NAME: "" }, "acme/widget")).toBe("acme/widget");
    expect(unitTag(deploymentNameFrom({}, "acme/widget"), "acme/widget", "work")).toBe(
      "[acme/widget:acme/widget:work]",
    );
  });
});

describe("statusPathFor", () => {
  test("each pipeline owns its own snapshot under state/ (#418)", () => {
    expect(statusPathFor("/data/repos/acme/widget/state", "work")).toBe(
      "/data/repos/acme/widget/state/work/status.json",
    );
    expect(statusPathFor("/data/repos/acme/widget/state", "intake")).toBe(
      "/data/repos/acme/widget/state/intake/status.json",
    );
  });
});

describe("applyUnitEvent", () => {
  const base = emptyStatus("acme/widget", "work");

  test("started adds the unit, with its start time, budget, provider, model and effort", () => {
    const s = applyUnitEvent(
      base,
      event({
        event: "started",
        runBudgetMs: 1_800_000,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      }),
    );
    expect(s.currentUnits).toEqual([
      {
        unit: { kind: "issues", id: "42" },
        startedAt: "2026-07-31T12:00:00.000Z",
        runBudgetMs: 1_800_000,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      },
    ]);
    expect(s.updatedAt).toBe("2026-07-31T12:00:00.000Z");
  });

  test("completed drops the unit", () => {
    const started = applyUnitEvent(base, event({ event: "started" }));
    expect(applyUnitEvent(started, event({ event: "completed" })).currentUnits).toEqual([]);
  });

  test("one unit settling leaves its siblings in flight", () => {
    const first = applyUnitEvent(base, event({ event: "started" }));
    const second = applyUnitEvent(
      first,
      event({ event: "started", unit: { kind: "issues", id: "43" } }),
    );
    const s = applyUnitEvent(second, event({ event: "completed" }));
    expect(s.currentUnits.map((current) => current.unit.id)).toEqual(["43"]);
  });

  test("failed drops the unit and records the error as lastError, with its time", () => {
    const started = applyUnitEvent(base, event({ event: "started" }));
    const s = applyUnitEvent(
      started,
      event({ event: "failed", detail: "push rejected", ts: "2026-07-31T12:05:00.000Z" }),
    );
    expect(s.currentUnits).toEqual([]);
    expect(s.lastError).toBe("push rejected");
    expect(s.lastErrorAt).toBe("2026-07-31T12:05:00.000Z");
  });

  test("a unit completed after a failure clears lastError", () => {
    const failed = applyUnitEvent(base, event({ event: "failed", detail: "push rejected" }));
    const s = applyUnitEvent(
      failed,
      event({ event: "completed", unit: { kind: "issues", id: "43" } }),
    );
    expect(s.lastError).toBeNull();
    expect(s.lastErrorAt).toBeNull();
  });

  test("a failure after a completion sets lastError again", () => {
    const completed = applyUnitEvent(base, event({ event: "completed" }));
    const s = applyUnitEvent(
      completed,
      event({ event: "failed", detail: "Could not resolve host", ts: "2026-07-31T14:00:00.000Z" }),
    );
    expect(s.lastError).toBe("Could not resolve host");
    expect(s.lastErrorAt).toBe("2026-07-31T14:00:00.000Z");
  });

  test("timed-out drops the unit and stamps lastTimeoutAt", () => {
    const s = applyUnitEvent(base, event({ event: "timed-out", ts: "2026-07-31T13:00:00.000Z" }));
    expect(s.currentUnits).toEqual([]);
    expect(s.lastTimeoutAt).toBe("2026-07-31T13:00:00.000Z");
  });

  test("quarantined records the reason as lastError, with its time", () => {
    const s = applyUnitEvent(
      base,
      event({ event: "quarantined", detail: "3 timeouts", ts: "2026-07-31T15:00:00.000Z" }),
    );
    expect(s.lastError).toBe("3 timeouts");
    expect(s.lastErrorAt).toBe("2026-07-31T15:00:00.000Z");
  });

  test.each(["skipped", "lost"] as const)("%s drops the unit and leaves the last error", (name) => {
    const failed = applyUnitEvent(base, event({ event: "failed", detail: "push rejected" }));
    const s = applyUnitEvent(failed, event({ event: name, detail: "no error of its own" }));
    expect(s.currentUnits).toEqual([]);
    expect(s.lastError).toBe("push rejected");
  });

  test("waiting-for-slot is set by the wait and cleared only by the start", () => {
    const waiting = applyUnitEvent(base, event({ event: "waiting-for-slot" }));
    expect(waiting.waitingForSlot).toBe(true);
    const sibling = applyUnitEvent(
      waiting,
      event({ event: "completed", unit: { kind: "issues", id: "43" } }),
    );
    expect(sibling.waitingForSlot).toBe(true);
    expect(applyUnitEvent(sibling, event({ event: "started" })).waitingForSlot).toBe(false);
  });
});

describe("writeStatus (atomic)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "phoebe-status-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("round-trips a snapshot and leaves no temp file behind", () => {
    const path = join(dir, "state", "status.json");
    const snapshot = applyUnitEvent(
      emptyStatus("acme/widget", "work"),
      event({ event: "failed", detail: "boom" }),
    );
    writeStatus(path, snapshot);

    expect(readStatus(path)).toEqual(snapshot);
    expect(readdirSync(join(dir, "state"))).toEqual(["status.json"]);
  });

  test("an error an older engine wrote reads back with no time", () => {
    const path = join(dir, "status.json");
    const { lastErrorAt: _dropped, ...older } = {
      ...emptyStatus("acme/widget", "work"),
      lastError: "push rejected",
    };
    writeFileSync(path, JSON.stringify(older));
    expect(readStatus(path)).toMatchObject({ lastError: "push rejected", lastErrorAt: null });
  });

  test("a unit an older engine wrote reads back with a null provider, model and effort", () => {
    const path = join(dir, "status.json");
    writeFileSync(
      path,
      JSON.stringify({
        ...emptyStatus("acme/widget", "work"),
        currentUnits: [
          {
            unit: { kind: "issues", id: "9" },
            startedAt: "2026-09-18T18:02:00.000Z",
            runBudgetMs: 1,
          },
        ],
      }),
    );
    expect(readStatus(path)?.currentUnits).toEqual([
      {
        unit: { kind: "issues", id: "9" },
        startedAt: "2026-09-18T18:02:00.000Z",
        runBudgetMs: 1,
        provider: null,
        model: null,
        effort: null,
      },
    ]);
  });
});

describe("createEmitUnitEvent", () => {
  test("logs the tagged line and refreshes the snapshot", () => {
    const lines: string[] = [];
    let written: StatusSnapshot | null = null;
    const emit = createEmitUnitEvent({
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
      statusPath: "/tmp/state/work/status.json",
      now: () => "2026-07-31T12:00:00.000Z",
      log: (line) => lines.push(line),
      read: () => written,
      write: (_path, snapshot) => {
        written = snapshot;
      },
    });

    emit({ unit: { kind: "issues", id: "42" }, event: "started" });
    expect(lines).toEqual(["[fleet:acme/widget:work] started issues 42"]);
    expect(written).not.toBeNull();
    expect(written!.currentUnits.map((current) => current.unit)).toEqual([
      { kind: "issues", id: "42" },
    ]);

    emit({ unit: { kind: "issues", id: "42" }, event: "timed-out", detail: "45m" });
    expect(written!.currentUnits).toEqual([]);
    expect(written!.lastTimeoutAt).toBe("2026-07-31T12:00:00.000Z");
  });

  test("the folded snapshot is handed to the supervisor, once it is on disk", () => {
    const reported: StatusSnapshot[] = [];
    let written: StatusSnapshot | null = null;
    const emit = createEmitUnitEvent({
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
      statusPath: "/tmp/state/work/status.json",
      now: () => "2026-07-31T12:00:00.000Z",
      log: () => {},
      read: () => written,
      write: (_path, snapshot) => {
        written = snapshot;
      },
      onSnapshot: (snapshot) => reported.push(snapshot),
    });

    emit({ unit: { kind: "issues", id: "42" }, event: "started" });
    expect(reported).toEqual([written]);
  });

  test("a write that failed is not reported as a snapshot the supervisor can trust", () => {
    const reported: StatusSnapshot[] = [];
    const emit = createEmitUnitEvent({
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
      statusPath: "/tmp/state/work/status.json",
      log: () => {},
      read: () => null,
      write: () => {
        throw new Error("disk full");
      },
      onSnapshot: (snapshot) => reported.push(snapshot),
    });

    emit({ unit: { kind: "issues", id: "1" }, event: "started" });
    expect(reported).toEqual([]);
  });

  test("a snapshot write failure is swallowed, not thrown", () => {
    const lines: string[] = [];
    const emit = createEmitUnitEvent({
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
      statusPath: "/tmp/state/work/status.json",
      log: (line) => lines.push(line),
      read: () => null,
      write: () => {
        throw new Error("disk full");
      },
    });
    expect(() => emit({ unit: { kind: "issues", id: "1" }, event: "started" })).not.toThrow();
    expect(lines.some((l) => l.includes("could not refresh status.json"))).toBe(true);
  });
});

describe("forgetInherited", () => {
  const abandoned: StatusSnapshot = {
    tenant: "acme/widget",
    pipeline: "work",
    currentUnits: [
      {
        unit: { kind: "conflicts", id: "pr:565" },
        startedAt: "2026-09-18T18:01:06.007Z",
        runBudgetMs: 2_700_000,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: null,
      },
    ],
    waitingForSlot: false,
    lastError: "push rejected",
    lastErrorAt: "2026-09-01T00:00:00.000Z",
    lastTimeoutAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-10-09T03:12:17.540Z",
  };
  const BOOT = "2026-10-09T19:09:38.000Z";

  test("a unit a dead child never settled is dropped, and named", () => {
    const inherited = forgetInherited(abandoned, BOOT);
    expect(inherited?.next.currentUnits).toEqual([]);
    expect(inherited?.abandoned).toEqual(abandoned.currentUnits);
    expect(inherited?.next.updatedAt).toBe(BOOT);
  });

  test("history is not a claim about now, so it survives", () => {
    const next = forgetInherited(abandoned, BOOT)?.next;
    expect(next?.lastError).toBe("push rejected");
    expect(next?.lastTimeoutAt).toBe("2026-09-01T00:00:00.000Z");
    expect(next?.tenant).toBe("acme/widget");
    expect(next?.pipeline).toBe("work");
  });

  test("a slot wait a dead pass left behind is cleared too", () => {
    const parked = { ...abandoned, currentUnits: [], waitingForSlot: true };
    const inherited = forgetInherited(parked, BOOT);
    expect(inherited?.next.waitingForSlot).toBe(false);
    expect(inherited?.wasWaitingForSlot).toBe(true);
    expect(inherited?.abandoned).toEqual([]);
  });

  test("a snapshot claiming nothing is left alone", () => {
    const clean = { ...abandoned, currentUnits: [] };
    expect(forgetInherited(clean, BOOT)).toBeNull();
    expect(forgetInherited(emptyStatus("acme/widget", "work"), BOOT)).toBeNull();
  });

  test("asked to clear errors, history goes too", () => {
    const inherited = forgetInherited(abandoned, BOOT, { clearErrors: true });
    expect(inherited?.next.lastError).toBeNull();
    expect(inherited?.next.lastErrorAt).toBeNull();
    expect(inherited?.next.lastTimeoutAt).toBeNull();
    expect(inherited?.next.currentUnits).toEqual([]);
    expect(inherited?.clearedErrors).toBe(true);
  });

  test("asked to clear errors, a snapshot with only history is rewritten", () => {
    const idle = { ...abandoned, currentUnits: [] };
    const inherited = forgetInherited(idle, BOOT, { clearErrors: true });
    expect(inherited?.next).toEqual({
      ...idle,
      lastError: null,
      lastErrorAt: null,
      lastTimeoutAt: null,
      updatedAt: BOOT,
    });
    expect(inherited?.abandoned).toEqual([]);
    expect(inherited?.clearedErrors).toBe(true);
  });

  test("asked to clear errors, a clean snapshot is still left alone", () => {
    expect(
      forgetInherited(emptyStatus("acme/widget", "work"), BOOT, { clearErrors: true }),
    ).toBeNull();
  });

  test("not asked, clearedErrors says nothing was cleared", () => {
    expect(forgetInherited(abandoned, BOOT)?.clearedErrors).toBe(false);
  });
});

describe("createNoteContainer", () => {
  test("keeps the reason on disk through unit events, and writes only when it changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-note-container-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const reported: StatusSnapshot[] = [];
    const deps = {
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
      statusPath: statusPathFor(dir, "work"),
      log: () => {},
      onSnapshot: (snapshot: StatusSnapshot) => reported.push(snapshot),
    };
    const note = createNoteContainer(deps);
    const noted = () => readStatus(deps.statusPath)?.containerOutOfDate;
    note(null);
    expect(readStatus(deps.statusPath)).toBeNull();
    note("the Dockerfile changed");
    note("the Dockerfile changed");
    expect(reported).toHaveLength(1);
    createEmitUnitEvent(deps)({ unit: { kind: "issues", id: "issue:1" }, event: "completed" });
    expect(noted()).toBe("the Dockerfile changed");
    note(null);
    expect(noted()).toBeUndefined();
    expect(reported).toHaveLength(3);
  });
});

describe("createForgetInherited", () => {
  const snapshotWith = (over: Partial<StatusSnapshot>): StatusSnapshot => ({
    ...emptyStatus("acme/widget", "work"),
    updatedAt: "2026-10-09T03:12:17.540Z",
    ...over,
  });
  const harness = (
    found: StatusSnapshot | null,
    write?: () => void,
    options: { clearErrors?: boolean } = {},
  ) => {
    const lines: string[] = [];
    const reported: StatusSnapshot[] = [];
    const recorded: { unit: CurrentUnit; writesBefore: number }[] = [];
    let onDisk = found;
    let writes = 0;
    const forget = createForgetInherited(
      {
        deployment: "fleet",
        tenant: "acme/widget",
        pipeline: "work",
        statusPath: "/tmp/state/work/status.json",
        now: () => "2026-10-09T19:09:38.000Z",
        log: (line) => lines.push(line),
        read: () => onDisk,
        write: (_path, next) => {
          write?.();
          writes += 1;
          onDisk = next;
        },
        onSnapshot: (snapshot) => reported.push(snapshot),
      },
      (unit) => recorded.push({ unit, writesBefore: writes }),
      options,
    );
    return { forget, lines, reported, recorded, onDisk: () => onDisk, writes: () => writes };
  };

  test("each abandoned unit is logged once, with when it had started", () => {
    const h = harness(
      snapshotWith({
        currentUnits: [
          {
            unit: { kind: "conflicts", id: "pr:565" },
            startedAt: "2026-09-18T18:01:06.007Z",
            runBudgetMs: 2_700_000,
            provider: "claude",
            model: "claude-opus-5-5",
            effort: null,
          },
          {
            unit: { kind: "issues", id: "issue:9" },
            startedAt: "2026-09-18T18:02:00.000Z",
            runBudgetMs: null,
            provider: "claude",
            model: "claude-opus-5-5",
            effort: null,
          },
        ],
      }),
    );
    h.forget();

    expect(h.onDisk()?.currentUnits).toEqual([]);
    expect(h.lines).toEqual([
      "[fleet:acme/widget:work] dropped conflicts pr:565 from status.json — started " +
        "2026-09-18T18:01:06.007Z by a process that is gone, and never settled.",
      "[fleet:acme/widget:work] dropped issues issue:9 from status.json — started " +
        "2026-09-18T18:02:00.000Z by a process that is gone, and never settled.",
    ]);
  });

  test("each abandoned unit is handed over for its record once the snapshot is written", () => {
    const units = [
      {
        unit: { kind: "conflicts", id: "pr:565" },
        startedAt: "2026-09-18T18:01:06.007Z",
        runBudgetMs: 2_700_000,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      },
      {
        unit: { kind: "issues", id: "issue:9" },
        startedAt: "2026-09-18T18:02:00.000Z",
        runBudgetMs: null,
        provider: "codex",
        model: "gpt-5.5",
        effort: null,
      },
    ];
    const h = harness(snapshotWith({ currentUnits: units }));
    h.forget();
    expect(h.recorded).toEqual([
      { unit: units[0], writesBefore: 1 },
      { unit: units[1], writesBefore: 1 },
    ]);
  });

  test("a slot wait alone records nothing", () => {
    const h = harness(snapshotWith({ waitingForSlot: true }));
    h.forget();
    expect(h.recorded).toEqual([]);
  });

  test("the supervisor hears the cleared snapshot, so the report stops saying wedged", () => {
    const h = harness(
      snapshotWith({
        currentUnits: [
          {
            unit: { kind: "conflicts", id: "pr:565" },
            startedAt: "2026-09-18T18:01:06.007Z",
            runBudgetMs: 1,
            provider: "claude",
            model: "claude-opus-5-5",
            effort: null,
          },
        ],
      }),
    );
    h.forget();
    expect(h.reported).toHaveLength(1);
    expect(h.reported[0]?.currentUnits).toEqual([]);
  });

  test("a cleared slot wait is said in the log", () => {
    const h = harness(snapshotWith({ waitingForSlot: true }));
    h.forget();
    expect(h.onDisk()?.waitingForSlot).toBe(false);
    expect(h.lines).toEqual([
      "[fleet:acme/widget:work] cleared a slot wait in status.json — the pass that was parked is gone.",
    ]);
  });

  test("asked to clear errors, the last error is wiped, said in the log, and reported", () => {
    const h = harness(
      snapshotWith({
        lastError: "push rejected",
        lastErrorAt: "2026-09-01T00:00:00.000Z",
        lastTimeoutAt: "2026-09-01T00:00:00.000Z",
      }),
      undefined,
      { clearErrors: true },
    );
    h.forget();
    expect(h.onDisk()?.lastError).toBeNull();
    expect(h.onDisk()?.lastErrorAt).toBeNull();
    expect(h.onDisk()?.lastTimeoutAt).toBeNull();
    expect(h.lines).toEqual([
      "[fleet:acme/widget:work] cleared the last error and timeout from status.json — " +
        "clearErrorsOnStart is on.",
    ]);
    expect(h.reported).toHaveLength(1);
    expect(h.reported[0]?.lastError).toBeNull();
  });

  test("not asked, the last error stays and nothing is written", () => {
    const h = harness(snapshotWith({ lastError: "push rejected" }));
    h.forget();
    expect(h.onDisk()?.lastError).toBe("push rejected");
    expect(h.writes()).toBe(0);
  });

  test("a clean snapshot, or none at all, is not written and not announced", () => {
    for (const found of [snapshotWith({}), null]) {
      const h = harness(found);
      h.forget();
      expect(h.writes()).toBe(0);
      expect(h.lines).toEqual([]);
      expect(h.reported).toEqual([]);
    }
  });

  test("a write that fails is one log line, never a boot that failed", () => {
    const h = harness(
      snapshotWith({
        currentUnits: [
          {
            unit: { kind: "conflicts", id: "pr:565" },
            startedAt: "2026-09-18T18:01:06.007Z",
            runBudgetMs: 1,
            provider: "claude",
            model: "claude-opus-5-5",
            effort: null,
          },
        ],
      }),
      () => {
        throw new Error("EROFS");
      },
    );
    expect(() => h.forget()).not.toThrow();
    expect(h.lines).toEqual([
      "[fleet:acme/widget:work] could not clear inherited state from status.json — Error: EROFS",
    ]);
    expect(h.reported).toEqual([]);
    expect(h.recorded).toEqual([]);
  });
});

describe("two pipelines on one tenant", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = join(mkdtempSync(join(tmpdir(), "phoebe-pipelines-")), "state");
  });
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("each writes its own snapshot and neither overwrites the other", () => {
    const emitFor = (pipeline: string) =>
      createEmitUnitEvent({
        deployment: "fleet",
        tenant: "acme/widget",
        pipeline,
        statusPath: statusPathFor(stateDir, pipeline),
        log: () => {},
      });

    const work = emitFor("work");
    const intake = emitFor("intake");

    work({ unit: { kind: "issues", id: "7" }, event: "started" });
    intake({ unit: { kind: "triage", id: "88" }, event: "started" });
    intake({ unit: { kind: "triage", id: "88" }, event: "completed" });

    expect(readStatus(statusPathFor(stateDir, "work"))).toMatchObject({
      pipeline: "work",
      currentUnits: [
        {
          unit: { kind: "issues", id: "7" },
          startedAt: expect.any(String),
          runBudgetMs: null,
          provider: null,
          model: null,
          effort: null,
        },
      ],
    });
    expect(readStatus(statusPathFor(stateDir, "intake"))).toMatchObject({
      pipeline: "intake",
      currentUnits: [],
    });
  });
});
