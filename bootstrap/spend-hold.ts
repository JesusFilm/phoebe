import type { SpendHold } from "../src/contracts/spend.ts";
import { describeSpendHold } from "../src/spend.ts";
import { SPEND_HOLD, SPEND_RELEASE } from "../src/spend-hold.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import { pipelineLabel, type SupervisedPipeline } from "./pipelines.ts";

/** How long past `releaseAt` the refresh waits, so the unit has aged out when it runs. */
export const RELEASE_SLACK_MS = 1_000;

/**
 * The shortest wait between two refreshes this asks for. A hold whose estimate
 * turned out early is weighed again after this long rather than in a tight loop.
 */
export const MIN_REFRESH_MS = 60_000;

export type SpendHoldRelay = {
  /** A pipeline's child spawned: tell it about any hold in force. Call once per spawn. */
  attach: (pipeline: SupervisedPipeline, child: BrokerChild) => void;
  /** The holds as of this publish, keyed by pipeline id. */
  update: (holds: ReadonlyMap<string, SpendHold>) => void;
  /** Whether a hold covers this pipeline as of the last publish. */
  holding: (pipelineId: string) => boolean;
  /** Cancel the pending refresh. */
  stop: () => void;
};

type Timer = { cancel: () => void };

export function createSpendHoldRelay(deps: {
  refresh: () => void;
  log?: (line: string) => void;
  now?: () => number;
  setTimer?: (ms: number, fn: () => void) => Timer;
}): SpendHoldRelay {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ??
    ((ms: number, fn: () => void): Timer => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return { cancel: () => clearTimeout(handle) };
    });

  const children = new Map<string, { pipeline: SupervisedPipeline; child: BrokerChild }>();
  let told = new Map<string, SpendHold>();
  let timer: { at: number; handle: Timer } | null = null;

  const send = (id: string, message: unknown): void => {
    const entry = children.get(id);
    if (entry === undefined || entry.child.send === undefined) return;
    try {
      entry.child.send(message, () => {});
    } catch {}
  };

  const schedule = (): void => {
    let earliest: number | null = null;
    for (const hold of told.values()) {
      const at = Date.parse(hold.releaseAt);
      if (Number.isFinite(at) && (earliest === null || at < earliest)) earliest = at;
    }
    if (timer !== null && timer.at === earliest) return;
    timer?.handle.cancel();
    timer = null;
    if (earliest === null) return;
    const at = earliest;
    timer = {
      at,
      handle: setTimer(Math.max(MIN_REFRESH_MS, at - now() + RELEASE_SLACK_MS), () => {
        timer = null;
        deps.refresh();
      }),
    };
  };

  return {
    attach(pipeline, child) {
      const entry = { pipeline, child };
      children.set(pipeline.id, entry);
      child.on("exit", () => {
        if (children.get(pipeline.id) === entry) children.delete(pipeline.id);
      });
      const hold = told.get(pipeline.id);
      if (hold !== undefined) send(pipeline.id, { type: SPEND_HOLD, hold });
    },

    update(holds) {
      const next = new Map(holds);
      for (const [id, hold] of next) {
        const before = told.get(id);
        if (before !== undefined && JSON.stringify(before) === JSON.stringify(hold)) continue;
        send(id, { type: SPEND_HOLD, hold });
        if (before === undefined) {
          const entry = children.get(id);
          const name = entry?.pipeline.pipeline.name ?? id;
          const label = entry === undefined ? id : pipelineLabel(entry.pipeline);
          log(`[phoebe] boot: holding ${label} — ${describeSpendHold(hold, name)}.`);
        }
      }
      for (const id of told.keys()) {
        if (next.has(id)) continue;
        send(id, { type: SPEND_RELEASE });
        const entry = children.get(id);
        log(
          `[phoebe] boot: spend hold on ${entry === undefined ? id : pipelineLabel(entry.pipeline)} ` +
            "released.",
        );
      }
      told = next;
      schedule();
    },

    holding: (pipelineId) => told.has(pipelineId),

    stop() {
      timer?.handle.cancel();
      timer = null;
    },
  };
}
