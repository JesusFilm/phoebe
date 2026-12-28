import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { DeploymentReport, FleetCell, WakeSource } from "../src/contracts/deployment.ts";
import type { FleetStop } from "../src/contracts/remote-protocol.ts";
import type { SpendHold } from "../src/contracts/spend.ts";
import { WAKE } from "../src/wake.ts";
import { askDrop, watchDrop, type DropWatcherDeps } from "./file-drop.ts";
import type { SupervisedPipeline } from "./pipelines.ts";
import {
  createWakeRouter,
  parseWakeBody,
  wakeAckDir,
  wakeDropDir,
  watchWakeDrop,
  type WakeRouter,
} from "./wake.ts";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function pipelineOf(slug: string | null, name: string): SupervisedPipeline {
  const tenantId = `/workspace/${slug ?? "solo"}`;
  return {
    id: `${tenantId}#${name}`,
    tenant: {
      id: tenantId,
      slug,
      dir: tenantId,
      configPath: `${tenantId}/phoebe.config.ts`,
      envPath: `${tenantId}/.env`,
      gitIdentity: null,
    },
    pipeline: {
      name,
      disabled: false,
      priority: 0,
      concurrency: 1,
      needsClone: true,
      env: [],
      kinds: ["issues"],
      fingerprint: "fp",
    },
    enumerated: true,
    siblingEnv: [],
  };
}

class FakeChild extends EventEmitter {
  sent: unknown[] = [];
  closed = false;
  send(message: unknown, callback?: (error: Error | null) => void): void {
    if (this.closed) throw new Error("channel closed");
    this.sent.push(message);
    callback?.(null);
  }
}

type Cell = {
  pipeline: SupervisedPipeline;
  disabled?: boolean;
  hold?: SpendHold;
  source?: FleetCell["source"];
};

function reportOf(cells: readonly Cell[]): DeploymentReport {
  return {
    fleet: {
      cells: cells.map(({ pipeline, disabled, hold, source }) => ({
        id: pipeline.id,
        tenant: { id: pipeline.tenant.id, slug: pipeline.tenant.slug, path: pipeline.tenant.dir },
        pipeline: pipeline.pipeline.name,
        source: source ?? "enumerated",
        disabled: disabled ?? false,
        ...(hold !== undefined ? { spend: { hold, warnings: [], limits: [] } } : {}),
        snapshot: null,
      })),
    },
  } as unknown as DeploymentReport;
}

const HOLD: SpendHold = {
  scope: "pipeline",
  measure: "usd",
  window: "24h",
  limit: 5,
  spent: 6,
  since: "2026-12-17T10:00:00.000Z",
  releaseAt: "2026-12-18T08:00:00.000Z",
};

type Pending = { at: number; fn: () => void; cancelled: boolean };

function harness(cells: Cell[], opts: { stopped?: FleetStop; debounceMs?: number } = {}) {
  const clock = { now: NOW };
  const timers: Pending[] = [];
  const noted: Array<{ id: string; source: WakeSource }> = [];
  const state = { cells, stopped: opts.stopped ?? null, report: true };
  const router = createWakeRouter({
    stopped: () => state.stopped,
    report: () => (state.report ? reportOf(state.cells) : null),
    noteWake: (id, source) => noted.push({ id, source }),
    settings: { debounceMs: opts.debounceMs ?? 3_000, minIntervalMs: 5_000 },
    now: () => clock.now,
    setTimer: (ms, fn) => {
      const timer: Pending = { at: clock.now + ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
  });
  const advance = (ms: number): void => {
    const until = clock.now + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      clock.now = due.at;
      due.cancelled = true;
      due.fn();
    }
    clock.now = until;
  };
  const children = new Map<string, FakeChild>();
  for (const cell of cells) {
    const child = new FakeChild();
    router.attach(cell.pipeline, child);
    children.set(cell.pipeline.id, child);
  }
  const wakesTo = (pipeline: SupervisedPipeline): number => children.get(pipeline.id)!.sent.length;
  return { router, state, noted, advance, children, wakesTo };
}

const widgetWork = pipelineOf("acme/widget", "work");
const widgetReviews = pipelineOf("acme/widget", "reviews");
const gadgetWork = pipelineOf("acme/gadget", "work");

describe("a direct wake", () => {
  test("with no names wakes every running pipeline, at once, with a payload-free message", () => {
    const { router, children, noted } = harness([
      { pipeline: widgetWork },
      { pipeline: widgetReviews },
      { pipeline: gadgetWork },
    ]);
    const answer = router.request({ tenant: null, pipeline: null, source: "cli" });
    expect(answer.outcome).toBe("woken");
    expect(answer.targets).toEqual([
      { tenant: "acme/widget", pipeline: "work" },
      { tenant: "acme/widget", pipeline: "reviews" },
      { tenant: "acme/gadget", pipeline: "work" },
    ]);
    for (const child of children.values()) expect(child.sent).toEqual([{ type: WAKE }]);
    expect(noted.map((note) => note.source)).toEqual(["cli", "cli", "cli"]);
  });

  test("--tenant and --pipeline narrow the targets", () => {
    const { router, wakesTo } = harness([
      { pipeline: widgetWork },
      { pipeline: widgetReviews },
      { pipeline: gadgetWork },
    ]);
    expect(
      router.request({ tenant: "acme/widget", pipeline: null, source: "api" }).targets,
    ).toEqual([
      { tenant: "acme/widget", pipeline: "work" },
      { tenant: "acme/widget", pipeline: "reviews" },
    ]);
    expect(router.request({ tenant: null, pipeline: "work", source: "api" }).targets).toEqual([
      { tenant: "acme/widget", pipeline: "work" },
      { tenant: "acme/gadget", pipeline: "work" },
    ]);
    expect(
      router.request({ tenant: "acme/gadget", pipeline: "work", source: "api" }).targets,
    ).toEqual([{ tenant: "acme/gadget", pipeline: "work" }]);
    expect(wakesTo(widgetWork)).toBe(2);
    expect(wakesTo(widgetReviews)).toBe(1);
    expect(wakesTo(gadgetWork)).toBe(2);
  });

  test("a tenant or pipeline the deployment does not have is refused, and nothing is sent", () => {
    const { router, children } = harness([{ pipeline: widgetWork }, { pipeline: gadgetWork }]);
    expect(router.request({ tenant: "acme/nope", pipeline: null, source: "cli" })).toEqual({
      outcome: "refused",
      targets: [],
      detail: "acme/nope is not a tenant here. The tenants are acme/gadget, acme/widget.",
    });
    expect(router.request({ tenant: "acme/widget", pipeline: "nope", source: "cli" })).toEqual({
      outcome: "refused",
      targets: [],
      detail: "no pipeline named nope on acme/widget. The pipelines are work.",
    });
    for (const child of children.values()) expect(child.sent).toEqual([]);
  });

  test("a stopped fleet is a noop that names the stop, and the stop stands", () => {
    const { router, children } = harness([{ pipeline: widgetWork }], {
      stopped: { by: "device:laptop", at: "2026-12-17T11:00:00.000Z" },
    });
    const answer = router.request({ tenant: null, pipeline: null, source: "api" });
    expect(answer.outcome).toBe("noop");
    expect(answer.targets).toEqual([{ tenant: "acme/widget", pipeline: "work" }]);
    expect(answer.detail).toContain("the fleet is stopped (by device:laptop");
    expect(children.get(widgetWork.id)!.sent).toEqual([]);
  });

  test("under a stop the report has no cells, so an unchecked name is a noop, not a refusal", () => {
    const { router, state } = harness([], {
      stopped: { by: "shell", at: "2026-12-17T11:00:00.000Z" },
    });
    state.report = false;
    expect(router.request({ tenant: "acme/widget", pipeline: null, source: "cli" }).outcome).toBe(
      "noop",
    );
  });

  test("a spend-held pipeline is a noop that names the ceiling", () => {
    const { router, wakesTo } = harness([{ pipeline: widgetWork, hold: HOLD }]);
    const answer = router.request({ tenant: null, pipeline: null, source: "cli" });
    expect(answer.outcome).toBe("noop");
    expect(answer.detail).toContain("acme/widget:work is held:");
    expect(answer.detail).toContain("ceiling.usd24h");
    expect(wakesTo(widgetWork)).toBe(0);
  });

  test("disabled pipelines are a noop when every target is disabled", () => {
    const { router, wakesTo } = harness([
      { pipeline: widgetWork, disabled: true },
      { pipeline: widgetReviews, disabled: true },
    ]);
    const answer = router.request({ tenant: "acme/widget", pipeline: null, source: "cli" });
    expect(answer).toEqual({
      outcome: "noop",
      targets: [
        { tenant: "acme/widget", pipeline: "work" },
        { tenant: "acme/widget", pipeline: "reviews" },
      ],
      detail: "nothing was woken: acme/widget:work is disabled; acme/widget:reviews is disabled.",
    });
    expect(wakesTo(widgetWork) + wakesTo(widgetReviews)).toBe(0);
  });

  test("with some targets idle, the running ones are woken and the rest are named", () => {
    const { router, wakesTo } = harness([
      { pipeline: widgetWork },
      { pipeline: widgetReviews, disabled: true },
    ]);
    const answer = router.request({ tenant: null, pipeline: null, source: "cli" });
    expect(answer.outcome).toBe("woken");
    expect(answer.targets).toEqual([{ tenant: "acme/widget", pipeline: "work" }]);
    expect(answer.detail).toContain("Not woken: acme/widget:reviews is disabled.");
    expect(wakesTo(widgetWork)).toBe(1);
  });

  test("a pipeline whose child exited is not running, and is not sent to", () => {
    const { router, children } = harness([{ pipeline: widgetWork }]);
    children.get(widgetWork.id)!.emit("exit", 1, null);
    const answer = router.request({ tenant: null, pipeline: null, source: "cli" });
    expect(answer.outcome).toBe("noop");
    expect(answer.detail).toBe("nothing was woken: acme/widget:work is not running.");
  });

  test("a closed channel is reported, never thrown", () => {
    const { router, children } = harness([{ pipeline: widgetWork }]);
    children.get(widgetWork.id)!.closed = true;
    const answer = router.request({ tenant: null, pipeline: null, source: "cli" });
    expect(answer.outcome).toBe("noop");
    expect(answer.detail).toContain("could not be reached");
  });
});

describe("a webhook wake", () => {
  test("waits debounceMs, and a burst in that window is one wake", () => {
    const { router, advance, wakesTo, noted } = harness([{ pipeline: widgetWork }]);
    for (let i = 0; i < 5; i++) {
      expect(router.request({ tenant: null, pipeline: null, source: "webhook" }).outcome).toBe(
        "woken",
      );
      advance(500);
    }
    expect(wakesTo(widgetWork)).toBe(0);
    advance(500);
    expect(wakesTo(widgetWork)).toBe(1);
    expect(noted).toEqual([{ id: widgetWork.id, source: "webhook" }]);
  });

  test("keeps minIntervalMs between two wakes of one pipeline", () => {
    const { router, advance, wakesTo } = harness([{ pipeline: widgetWork }], { debounceMs: 1_000 });
    router.request({ tenant: null, pipeline: null, source: "webhook" });
    advance(1_000);
    expect(wakesTo(widgetWork)).toBe(1);
    router.request({ tenant: null, pipeline: null, source: "webhook" });
    advance(4_999);
    expect(wakesTo(widgetWork)).toBe(1);
    advance(1);
    expect(wakesTo(widgetWork)).toBe(2);
  });

  test("paces each pipeline on its own", () => {
    const { router, advance, wakesTo } = harness([
      { pipeline: widgetWork },
      { pipeline: gadgetWork },
    ]);
    router.request({ tenant: "acme/widget", pipeline: null, source: "webhook" });
    advance(2_000);
    router.request({ tenant: "acme/gadget", pipeline: null, source: "webhook" });
    advance(1_000);
    expect(wakesTo(widgetWork)).toBe(1);
    expect(wakesTo(gadgetWork)).toBe(0);
    advance(2_000);
    expect(wakesTo(gadgetWork)).toBe(1);
  });

  test("an operator's wake skips the pacing and takes the paced wake's place", () => {
    const { router, advance, wakesTo } = harness([{ pipeline: widgetWork }]);
    router.request({ tenant: null, pipeline: null, source: "webhook" });
    router.request({ tenant: null, pipeline: null, source: "answer" });
    expect(wakesTo(widgetWork)).toBe(1);
    router.request({ tenant: null, pipeline: null, source: "api" });
    expect(wakesTo(widgetWork)).toBe(2);
    advance(10_000);
    expect(wakesTo(widgetWork)).toBe(2);
  });

  test("stop cancels the wakes still waiting", () => {
    const { router, advance, wakesTo } = harness([{ pipeline: widgetWork }]);
    router.request({ tenant: null, pipeline: null, source: "webhook" });
    router.stop();
    advance(10_000);
    expect(wakesTo(widgetWork)).toBe(0);
  });
});

describe("running", () => {
  test("lists the pipelines with a live child, with the repo each works and its kinds", () => {
    const { router, children, state } = harness([
      { pipeline: widgetWork },
      { pipeline: gadgetWork },
    ]);
    expect(router.running()).toEqual([
      { tenant: "acme/widget", pipeline: "work", repo: "acme/widget", kinds: ["issues"] },
      { tenant: "acme/gadget", pipeline: "work", repo: "acme/gadget", kinds: ["issues"] },
    ]);
    children.get(gadgetWork.id)!.emit("exit");
    state.report = false;
    expect(router.running().map((target) => target.tenant)).toEqual(["acme/widget"]);
  });

  test("carries the events a pipeline says wake it", () => {
    const { router } = harness([
      { pipeline: { ...widgetWork, pipeline: { ...widgetWork.pipeline, wakeEvents: [] } } },
    ]);
    expect(router.running()[0]!.wakeEvents).toEqual([]);
  });

  test("a solo pipeline takes its repo from the engine's status once it has one", () => {
    const solo = pipelineOf(null, "work");
    const report = reportOf([{ pipeline: solo }]);
    let snapshot = false;
    const router = createWakeRouter({
      stopped: () => null,
      report: () => {
        report.fleet.cells[0]!.snapshot = snapshot ? ({ tenant: "acme/solo" } as never) : null;
        return report;
      },
    });
    router.attach(solo, new FakeChild());
    expect(router.running()[0]!.repo).toBeNull();
    snapshot = true;
    expect(router.running()).toEqual([
      { tenant: "acme/solo", pipeline: "work", repo: "acme/solo", kinds: ["issues"] },
    ]);
  });
});

describe("parseWakeBody", () => {
  test("takes an object with optional string tenant and pipeline, and nothing else", () => {
    expect(parseWakeBody({})).toEqual({ tenant: null, pipeline: null });
    expect(parseWakeBody({ tenant: "acme/widget", pipeline: "work" })).toEqual({
      tenant: "acme/widget",
      pipeline: "work",
    });
    expect(parseWakeBody(null)).toBeNull();
    expect(parseWakeBody([])).toBeNull();
    expect(parseWakeBody({ tenant: 3 })).toBeNull();
    expect(parseWakeBody({ tenant: "" })).toBeNull();
    expect(parseWakeBody({ kind: "issues" })).toBeNull();
  });
});

describe("the wake drop", () => {
  function realDrop(router: WakeRouter): { dataBase: string; stop: () => void; scan: () => void } {
    const dataBase = mkdtempSync(join(tmpdir(), "phoebe-wake-drop-"));
    dirs.push(dataBase);
    const watcher = watchWakeDrop({
      dataBase,
      router,
      watch: (deps: DropWatcherDeps) =>
        watchDrop({
          ...deps,
          fs: { watch: () => null },
          setInterval: () => ({ clear: () => {} }),
        }),
    });
    return { dataBase, stop: watcher.stop, scan: watcher.scan };
  }

  test("answers `phoebe wake` with the router's answer as JSON", async () => {
    const { router, wakesTo } = harness([{ pipeline: widgetWork }]);
    const drop = realDrop(router);
    const answer = await askDrop("n1", JSON.stringify({ tenant: "acme/widget", pipeline: null }), {
      dir: wakeDropDir(drop.dataBase),
      ackDir: wakeAckDir(drop.dataBase),
      waitMs: 1_000,
      pollMs: 1,
      sleep: async () => drop.scan(),
    });
    drop.stop();
    expect(answer.kind).toBe("ok");
    expect(JSON.parse((answer as { detail: string }).detail)).toEqual({
      outcome: "woken",
      targets: [{ tenant: "acme/widget", pipeline: "work" }],
      detail: "woke acme/widget:work; each starts its next pass now.",
    });
    expect(wakesTo(widgetWork)).toBe(1);
  });

  test("a refusal still rides an ok ack, so the shell prints the same answer", async () => {
    const { router } = harness([{ pipeline: widgetWork }]);
    const drop = realDrop(router);
    const answer = await askDrop("n2", JSON.stringify({ tenant: "acme/nope" }), {
      dir: wakeDropDir(drop.dataBase),
      ackDir: wakeAckDir(drop.dataBase),
      waitMs: 1_000,
      pollMs: 1,
      sleep: async () => drop.scan(),
    });
    drop.stop();
    expect(answer.kind).toBe("ok");
    expect(JSON.parse((answer as { detail: string }).detail).outcome).toBe("refused");
  });

  test("a file that is not a wake ask is refused", async () => {
    const { router } = harness([{ pipeline: widgetWork }]);
    const drop = realDrop(router);
    const answer = await askDrop("n3", "not json", {
      dir: wakeDropDir(drop.dataBase),
      ackDir: wakeAckDir(drop.dataBase),
      waitMs: 1_000,
      pollMs: 1,
      sleep: async () => drop.scan(),
    });
    drop.stop();
    expect(answer).toEqual({ kind: "refused", detail: "the drop file is not a wake request" });
  });
});
