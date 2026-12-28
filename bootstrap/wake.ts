import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentReport, FleetCell, WakeSource } from "../src/contracts/deployment.ts";
import type { FleetStop, WakeResponse, WakeTarget } from "../src/contracts/remote-protocol.ts";
import { WAKE_DEFAULTS, type ResolvedWake } from "../src/config-schema.ts";
import { describeSpendHold } from "../src/spend.ts";
import { WAKE } from "../src/wake.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import { watchDrop, type DropWatcher } from "./file-drop.ts";
import type { SupervisedPipeline } from "./pipelines.ts";

/** Where `phoebe wake` asks, and where the answer lands. */
export function wakeDropDir(dataBase: string): string {
  return join(dataBase, "state", "wake");
}
export function wakeAckDir(dataBase: string): string {
  return join(dataBase, "state", "wake-ack");
}

/** One ask to wake pipelines. A null field matches every tenant, or every pipeline. */
export type WakeAsk = { tenant: string | null; pipeline: string | null; source: WakeSource };

export type WakeRouter = {
  /** A pipeline's child spawned: wakes for it go here now. Call once per spawn. */
  attach: (pipeline: SupervisedPipeline, child: BrokerChild) => void;
  /**
   * Wake the pipelines the ask names, or say why not. A `webhook` wake is
   * paced by the `wake` block; every other source is sent at once. Never throws.
   */
  request: (ask: WakeAsk) => WakeResponse;
  /**
   * The pipelines with a live child, each with the tenant and pipeline names
   * {@link WakeRouter.request} takes, the repository it works, and the kinds
   * it schedules. A GitHub event is routed over this list.
   */
  running: () => RunningPipeline[];
  /** Cancel every paced wake still waiting. */
  stop: () => void;
};

/** One pipeline a wake can reach now. */
export type RunningPipeline = WakeTarget & {
  /** `owner/repo`, once discovery or the engine's status has said; null before. */
  repo: string | null;
  kinds: readonly string[];
  /** The GitHub events that wake it. Unset leaves that to its kinds' names. */
  wakeEvents?: readonly string[];
};

type Entry = { pipeline: SupervisedPipeline; child: BrokerChild | null };

type Candidate = { id: string; target: WakeTarget; cell: FleetCell | undefined };

const DIRECT_SOURCES: ReadonlySet<WakeSource> = new Set(["api", "cli", "answer"]);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function label(target: WakeTarget): string {
  return `${target.tenant}:${target.pipeline}`;
}

function sameNames(names: readonly string[]): string {
  return [...new Set(names)].sort().join(", ");
}

export type WakeRouterDeps = {
  /** The fleet stop in force, or null while the fleet runs. */
  stopped: () => FleetStop | null;
  /** The report as last written: the cells a wake can name, with their holds. */
  report: () => DeploymentReport | null;
  /** Record a wake that was sent, for the deployment report. */
  noteWake?: (pipelineId: string, source: WakeSource) => void;
  /** The root config's `wake` block, defaults filled. */
  settings?: ResolvedWake;
  now?: () => number;
  setTimer?: (ms: number, fn: () => void) => WakeTimer;
  log?: (line: string) => void;
};

/** A paced wake waiting to be sent. */
export type WakeTimer = { cancel: () => void };

export function createWakeRouter(deps: WakeRouterDeps): WakeRouter {
  const settings = deps.settings ?? WAKE_DEFAULTS;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const setTimer =
    deps.setTimer ??
    ((ms: number, fn: () => void): WakeTimer => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return { cancel: () => clearTimeout(handle) };
    });
  const entries = new Map<string, Entry>();
  const lastSent = new Map<string, number>();
  const paced = new Map<string, WakeTimer>();

  const tenantOf = (cell: FleetCell | undefined, entry: Entry | undefined): string =>
    cell?.tenant.slug ??
    entry?.pipeline.tenant.slug ??
    cell?.snapshot?.tenant ??
    entry?.pipeline.tenant.dir ??
    cell?.tenant.path ??
    "";

  const candidates = (): Candidate[] => {
    const out: Candidate[] = [];
    const seen = new Set<string>();
    for (const cell of deps.report()?.fleet.cells ?? []) {
      seen.add(cell.id);
      out.push({
        id: cell.id,
        target: { tenant: tenantOf(cell, entries.get(cell.id)), pipeline: cell.pipeline },
        cell,
      });
    }
    for (const [id, entry] of entries) {
      if (seen.has(id)) continue;
      out.push({
        id,
        target: { tenant: tenantOf(undefined, entry), pipeline: entry.pipeline.pipeline.name },
        cell: undefined,
      });
    }
    return out;
  };

  const stoppedAnswer = (stop: FleetStop, targets: WakeTarget[]): WakeResponse => ({
    outcome: "noop",
    targets,
    detail:
      `the fleet is stopped (by ${stop.by} at ${stop.at}), so no pipeline is running to ` +
      "wake. `phoebe start` brings it back.",
  });

  const send = (id: string, target: WakeTarget, source: WakeSource): boolean => {
    const child = entries.get(id)?.child ?? null;
    if (child === null || child.send === undefined) return false;
    try {
      child.send({ type: WAKE }, (error) => {
        if (error) {
          log(`[phoebe] boot: a wake for ${label(target)} did not reach it — ${describe(error)}.`);
        }
      });
    } catch (error) {
      log(`[phoebe] boot: a wake for ${label(target)} could not be sent — ${describe(error)}.`);
      return false;
    }
    lastSent.set(id, now());
    try {
      deps.noteWake?.(id, source);
    } catch {}
    return true;
  };

  const pace = (id: string, target: WakeTarget): void => {
    if (paced.has(id)) return;
    const previous = lastSent.get(id);
    const floor = previous === undefined ? 0 : previous + settings.minIntervalMs - now();
    const delay = Math.max(settings.debounceMs, floor);
    paced.set(
      id,
      setTimer(delay, () => {
        paced.delete(id);
        send(id, target, "webhook");
      }),
    );
  };

  const why = (candidate: Candidate): string | null => {
    const { cell, target } = candidate;
    if (cell?.disabled === true) return `${label(target)} is disabled`;
    const hold = cell?.spend?.hold ?? null;
    if (hold !== null)
      return `${label(target)} is held: ${describeSpendHold(hold, target.pipeline)}`;
    const child = entries.get(candidate.id)?.child ?? null;
    if (
      child === null ||
      child.send === undefined ||
      (cell !== undefined && cell.source !== "enumerated")
    ) {
      return `${label(target)} is not running`;
    }
    return null;
  };

  return {
    attach(pipeline, child) {
      const entry: Entry = { pipeline, child };
      entries.set(pipeline.id, entry);
      child.on("exit", () => {
        if (entries.get(pipeline.id) === entry) entry.child = null;
      });
    },

    request(ask) {
      const all = candidates();
      const stop = deps.stopped();
      const tenants = sameNames(all.map((candidate) => candidate.target.tenant));
      if (ask.tenant !== null && !all.some((candidate) => candidate.target.tenant === ask.tenant)) {
        if (stop !== null) return stoppedAnswer(stop, []);
        return {
          outcome: "refused",
          targets: [],
          detail:
            all.length === 0
              ? `${ask.tenant} is not a tenant here — this deployment has none yet.`
              : `${ask.tenant} is not a tenant here. The tenants are ${tenants}.`,
        };
      }
      const ofTenant = all.filter(
        (candidate) => ask.tenant === null || candidate.target.tenant === ask.tenant,
      );
      const matched = ofTenant.filter(
        (candidate) => ask.pipeline === null || candidate.target.pipeline === ask.pipeline,
      );
      if (ask.pipeline !== null && matched.length === 0) {
        if (stop !== null) return stoppedAnswer(stop, []);
        const pipelines = sameNames(ofTenant.map((candidate) => candidate.target.pipeline));
        return {
          outcome: "refused",
          targets: [],
          detail:
            `no pipeline named ${ask.pipeline}${ask.tenant === null ? "" : ` on ${ask.tenant}`}. ` +
            (pipelines.length === 0
              ? "There are no pipelines."
              : `The pipelines are ${pipelines}.`),
        };
      }
      const targets = matched.map((candidate) => candidate.target);
      if (stop !== null) return stoppedAnswer(stop, targets);
      if (matched.length === 0) {
        return { outcome: "noop", targets: [], detail: "this deployment has no pipelines yet." };
      }

      const awake: Candidate[] = [];
      const idle: string[] = [];
      for (const candidate of matched) {
        const reason = why(candidate);
        if (reason === null) awake.push(candidate);
        else idle.push(reason);
      }
      const direct = DIRECT_SOURCES.has(ask.source);
      const woken: WakeTarget[] = [];
      for (const candidate of awake) {
        if (direct) {
          paced.get(candidate.id)?.cancel();
          paced.delete(candidate.id);
          if (send(candidate.id, candidate.target, ask.source)) woken.push(candidate.target);
          else idle.push(`${label(candidate.target)} could not be reached`);
        } else {
          pace(candidate.id, candidate.target);
          woken.push(candidate.target);
        }
      }
      const idleNote = idle.length === 0 ? "" : ` Not woken: ${idle.join("; ")}.`;
      if (woken.length === 0) {
        return {
          outcome: "noop",
          targets,
          detail: `nothing was woken: ${idle.join("; ")}.`,
        };
      }
      const names = woken.map(label).join(", ");
      log(`[phoebe] boot: ${ask.source} wake for ${names}${direct ? "" : " (paced)"}.`);
      return {
        outcome: "woken",
        targets: woken,
        detail:
          (direct
            ? `woke ${names}; each starts its next pass now.`
            : `${names} will wake within ${settings.debounceMs} ms.`) + idleNote,
      };
    },

    running() {
      const cells = new Map((deps.report()?.fleet.cells ?? []).map((cell) => [cell.id, cell]));
      const out: RunningPipeline[] = [];
      for (const [id, entry] of entries) {
        if (entry.child === null) continue;
        const cell = cells.get(id);
        const { wakeEvents } = entry.pipeline.pipeline;
        out.push({
          tenant: tenantOf(cell, entry),
          pipeline: entry.pipeline.pipeline.name,
          repo: entry.pipeline.tenant.slug ?? cell?.tenant.slug ?? cell?.snapshot?.tenant ?? null,
          kinds: entry.pipeline.pipeline.kinds,
          ...(wakeEvents !== undefined ? { wakeEvents } : {}),
        });
      }
      return out;
    },

    stop() {
      for (const timer of paced.values()) timer.cancel();
      paced.clear();
    },
  };
}

/** `{ tenant?, pipeline? }` as `phoebe wake` writes it, or null. */
export function parseWakeFile(raw: string): Omit<WakeAsk, "source"> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseWakeBody(parsed);
}

/** The body of either door: an object whose `tenant` and `pipeline` are strings or absent. */
export function parseWakeBody(body: unknown): Omit<WakeAsk, "source"> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "tenant" && key !== "pipeline") return null;
  }
  const field = (key: string): string | null | undefined => {
    const value = record[key];
    if (value === undefined || value === null) return null;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const tenant = field("tenant");
  const pipeline = field("pipeline");
  if (tenant === undefined || pipeline === undefined) return null;
  return { tenant, pipeline };
}

/**
 * Watch the wake drop. The ack is `ok` and the answer as JSON whatever the
 * outcome, so `phoebe wake` prints the same answer `POST /api/wake` returns.
 */
export function watchWakeDrop(opts: {
  dataBase: string;
  router: WakeRouter;
  log?: (line: string) => void;
  watch?: typeof watchDrop;
  mkdir?: (dir: string) => void;
}): DropWatcher {
  const dir = wakeDropDir(opts.dataBase);
  try {
    (opts.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true })))(dir);
  } catch (error) {
    opts.log?.(
      `[phoebe] boot: could not make ${dir} — ${describe(error)}. phoebe wake will go unanswered.`,
    );
  }
  return (opts.watch ?? watchDrop)({
    dir,
    ackDir: wakeAckDir(opts.dataBase),
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    onFile: ({ content }) => {
      const ask = parseWakeFile(content);
      if (ask === null) throw new Error("the drop file is not a wake request");
      return `ok ${JSON.stringify(opts.router.request({ ...ask, source: "cli" }))}`;
    },
  });
}
