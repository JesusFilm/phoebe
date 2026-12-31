import type { DeploymentHostKnobs } from "../src/config-schema.ts";
import { envNames, readNumber, readNumberFrom, settingAt } from "../src/settings-catalogue.ts";

const SLOT_CAP_SETTING = settingAt("deployment.slotCap");
const FLOOR_BUDGET_SETTING = settingAt("deployment.slotFloorBudget");

/** Default over-cap grants allowed fleet-wide at once (#407). */
export const DEFAULT_SLOT_FLOOR_BUDGET = 1;

/**
 * A live pipeline as the broker orders and sizes for it: who it contends against,
 * how it ranks among its tenant's pipelines, and what it declared it would admit.
 * The supervisor pushes the whole matrix on every poll (`setPipelines`), so a hot
 * `priority` edit takes effect without relaunching anything.
 */
export type BrokerPipeline = {
  /** The owner id — `<tenantId>#<pipeline>`, the same key `acquire` uses. */
  id: string;
  /** The tenant this pipeline belongs to; `priority` compares pipelines within one. */
  tenantId: string;
  /** Tenant-local rank among that tenant's waiting pipelines. Higher wins. */
  priority: number;
  /** What the pipeline declared it may hold in flight — the cap's derivation input. */
  concurrency: number;
  /** How an operator reads the pipeline in a log line (`<slug>:<pipeline>`). */
  label?: string;
};

/** The effective cap, and enough of its derivation to log why it is that. */
export type EffectiveCap = {
  /** What the broker will run concurrently, floor excluded. */
  capacity: number;
  /** `max(declared concurrency)` across the live pipelines — the derived number. */
  declared: number;
  /** Whether an operator's env name or `deployment.slotCap` replaced the derivation. */
  source: "env" | "file" | "derived";
  /** The env name that replaced it, when `source` is `"env"`. */
  via?: string;
  /** Labels of the pipelines the derivation took its max from. */
  from: readonly string[];
  /** Pipelines declaring more than the cap. They queue; nothing is clamped locally. */
  clamped: readonly { label: string; concurrency: number }[];
};

function labelOf(pipeline: BrokerPipeline): string {
  return pipeline.label ?? pipeline.id;
}

/**
 * The effective cap for a live pipeline matrix: `max(declared concurrency)`,
 * replaced by `deployment.slotCap` if the root config names one and by
 * `PHOEBE_DEPLOYMENT_SLOT_CAP` (permanent alias `PHOEBE_MAX_CONCURRENT_AGENTS`)
 * above that — env beats file at the path, as everywhere. The override
 * *replaces* the derivation, winning even when lower: that is what the knob has
 * always meant, and the operator knows the machine where the tenant does not.
 * A missing, non-numeric or < 1 value is no override at all.
 *
 * An empty matrix derives 1: a container with no pipelines has nothing to size for,
 * and the first pipeline reshape recomputes.
 */
export function resolveEffectiveCap(
  pipelines: readonly BrokerPipeline[],
  env: NodeJS.ProcessEnv = process.env,
  knobs: DeploymentHostKnobs = {},
): EffectiveCap {
  const declaredBy = pipelines
    .map((pipeline) => Math.floor(pipeline.concurrency))
    .filter((n) => Number.isInteger(n) && n >= 1);
  const declared = Math.max(1, ...declaredBy);
  const fromEnv = readNumberFrom(env, envNames(SLOT_CAP_SETTING), { integer: true, min: 1 });
  const override = fromEnv?.value ?? knobs.slotCap ?? null;
  const capacity = override ?? declared;
  const source = override === null ? "derived" : fromEnv !== undefined ? "env" : "file";
  return {
    capacity,
    declared,
    source,
    ...(fromEnv !== undefined ? { via: fromEnv.via } : {}),
    from: pipelines
      .filter((pipeline) => Math.floor(pipeline.concurrency) === declared)
      .map(labelOf),
    clamped: pipelines
      .filter((pipeline) => pipeline.concurrency > capacity)
      .map((pipeline) => ({ label: labelOf(pipeline), concurrency: pipeline.concurrency })),
  };
}

/**
 * Read the floor budget: `PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET` (permanent alias
 * `PHOEBE_SLOT_FLOOR_BUDGET`), else `deployment.slotFloorBudget`, else the
 * default. It sits beside the cap in both channels — same kind of knob (host
 * protection, operator-side), read together to state the worst case, which is
 * `capacity + floorBudget`. **0 is a valid value**: an operator who needs a hard
 * ceiling sets it and accepts what it costs a starved pipeline. A negative or
 * non-integer value is no answer, so the next channel wins.
 */
export function resolveFloorBudget(
  env: NodeJS.ProcessEnv = process.env,
  knobs: DeploymentHostKnobs = {},
): number {
  return (
    readNumber(env, envNames(FLOOR_BUDGET_SETTING), { integer: true, min: 0 }) ??
    knobs.slotFloorBudget ??
    DEFAULT_SLOT_FLOOR_BUDGET
  );
}

/**
 * The most units that pipelines with these `concurrency` values can run at once.
 * A floor grant over the cap goes only to a pipeline that holds no slot, so the
 * smallest pipelines are counted as the ones that get them.
 */
export function mostUnitsAtOnce(
  concurrencies: readonly number[],
  limits: { capacity: number; floorBudget: number },
): number {
  const largestFirst = [...concurrencies].sort((a, b) => b - a);
  const starvable = Math.min(limits.floorBudget, largestFirst.length);
  let most = 0;
  for (let starved = 0; starved <= starvable; starved += 1) {
    const others = largestFirst.slice(0, largestFirst.length - starved);
    const slots = others.reduce((sum, concurrency) => sum + concurrency, 0);
    most = Math.max(most, Math.min(limits.capacity, slots) + starved);
  }
  return most;
}

const MAX_NAMED_PIPELINES = 3;

function namePipelines(labels: readonly string[]): string {
  const named = labels.slice(0, MAX_NAMED_PIPELINES).join(", ");
  const rest = labels.length - MAX_NAMED_PIPELINES;
  return rest > 0 ? `${named} (+${rest} more)` : named;
}

/**
 * The cap, its derivation and the clamp warning, on one line — the two numbers
 * of the worst-case formula stated where an operator can read them without
 * reverse-engineering the pipeline set (#407).
 */
export function describeCap(cap: EffectiveCap, floorBudget: number): string {
  const derivation =
    cap.source === "env"
      ? `${cap.via ?? SLOT_CAP_SETTING.env}=${cap.capacity} replaces max(concurrency)=${cap.declared}`
      : cap.source === "file"
        ? `deployment.slotCap=${cap.capacity} replaces max(concurrency)=${cap.declared}`
        : cap.from.length > 0
          ? `max(concurrency)=${cap.declared} from ${namePipelines(cap.from)}`
          : `max(concurrency)=${cap.declared}, no live pipelines yet`;
  const clamp =
    cap.clamped.length > 0
      ? `; declaring more than the cap and queuing for it (not clamped): ` +
        namePipelines(cap.clamped.map((pipeline) => `${pipeline.label}(${pipeline.concurrency})`))
      : "";
  return `slot cap ${cap.capacity} — ${derivation}; floorBudget=${floorBudget}${clamp}`;
}

/** One over-cap grant, or one returning — low-volume by construction. */
export type OverGrantEvent = {
  owner: string;
  /** The owner's label when the supervisor gave one, else the owner id. */
  label: string;
  inUse: number;
  capacity: number;
  /** Over-cap grants outstanding fleet-wide once this event has landed. */
  outstanding: number;
  floorBudget: number;
};

type Waiter = { owner: string; grant: () => void };

export type SlotBroker = {
  /** Request a slot for `owner`. Resolves immediately if one is free, else queues. */
  acquire(owner: string): Promise<void>;
  /** Release one slot held by `owner`, handing it on if the cap allows. */
  release(owner: string): void;
  /** A child died: drop its queued requests and release every slot it held. */
  reclaim(owner: string): void;
  /**
   * The live pipeline matrix, as of this poll. Hot: it refreshes each pipeline's tenant
   * and `priority` for the next grant and never touches the cap.
   */
  setPipelines(pipelines: readonly BrokerPipeline[]): void;
  /**
   * Resize on a pipeline-reshaping reconcile. Slots already granted are never
   * recalled — a shrink lets `inUse` fall back to the new ceiling instead.
   */
  setCapacity(capacity: number): void;
  /** Slots currently held across all owners, over-grants included. */
  readonly inUse: number;
  /** How many acquires are blocked waiting. */
  readonly waiting: number;
  /** Over-cap grants outstanding fleet-wide. */
  readonly overGranted: number;
  readonly capacity: number;
  readonly floorBudget: number;
};

/**
 * Create the broker. Tracks how many slots each owner holds — and which of them
 * are over-cap floor grants — so a dead owner's slots and budget are reclaimed
 * exactly, without double-counting or leaking.
 */
export function createSlotBroker(opts: {
  capacity: number;
  floorBudget?: number;
  onOverGrant?: (event: OverGrantEvent) => void;
  onOverGrantReturned?: (event: OverGrantEvent) => void;
}): SlotBroker {
  const floorBudget = Math.max(0, Math.floor(opts.floorBudget ?? DEFAULT_SLOT_FLOOR_BUDGET));
  let cap = Math.max(1, Math.floor(opts.capacity));
  const held = new Map<string, number>();
  const overGrants = new Map<string, number>();
  const pipelines = new Map<string, BrokerPipeline>();
  const queue: Waiter[] = [];

  const total = (counts: ReadonlyMap<string, number>): number => {
    let sum = 0;
    for (const n of counts.values()) sum += n;
    return sum;
  };
  const inUse = (): number => total(held);
  const overGranted = (): number => total(overGrants);

  const tenantOf = (owner: string): string => pipelines.get(owner)?.tenantId ?? owner;
  const priorityOf = (owner: string): number => pipelines.get(owner)?.priority ?? 0;
  const nameOf = (owner: string): string => pipelines.get(owner)?.label ?? owner;

  const take = (owner: string): void => {
    held.set(owner, (held.get(owner) ?? 0) + 1);
  };

  const drop = (counts: Map<string, number>, owner: string): void => {
    const current = counts.get(owner) ?? 0;
    if (current <= 1) counts.delete(owner);
    else counts.set(owner, current - 1);
  };

  const event = (owner: string): OverGrantEvent => ({
    owner,
    label: nameOf(owner),
    inUse: inUse(),
    capacity: cap,
    outstanding: overGranted(),
    floorBudget,
  });

  const pick = (eligible: (waiter: Waiter) => boolean): number => {
    let chosen = -1;
    let tenant: string | null = null;
    let best = 0;
    for (let i = 0; i < queue.length; i += 1) {
      const waiter = queue[i];
      if (waiter === undefined || !eligible(waiter)) continue;
      if (chosen === -1) {
        chosen = i;
        tenant = tenantOf(waiter.owner);
        best = priorityOf(waiter.owner);
        continue;
      }
      if (tenantOf(waiter.owner) !== tenant) continue;
      const rank = priorityOf(waiter.owner);
      if (rank > best) {
        chosen = i;
        best = rank;
      }
    }
    return chosen;
  };

  const grantAt = (index: number, overCap: boolean): void => {
    const waiter = queue.splice(index, 1)[0];
    if (waiter === undefined) return;
    take(waiter.owner);
    if (overCap) {
      overGrants.set(waiter.owner, (overGrants.get(waiter.owner) ?? 0) + 1);
      opts.onOverGrant?.(event(waiter.owner));
    }
    waiter.grant();
  };

  const pump = (): void => {
    while (inUse() < cap) {
      const next = pick(() => true);
      if (next === -1) return;
      grantAt(next, false);
    }
    while (overGranted() < floorBudget) {
      const starved = pick((waiter) => (held.get(waiter.owner) ?? 0) === 0);
      if (starved === -1) return;
      grantAt(starved, true);
    }
  };

  return {
    acquire(owner: string): Promise<void> {
      return new Promise<void>((resolve) => {
        queue.push({ owner, grant: resolve });
        pump();
      });
    },
    release(owner: string): void {
      if ((held.get(owner) ?? 0) === 0) return;
      drop(held, owner);
      if ((overGrants.get(owner) ?? 0) > 0) {
        drop(overGrants, owner);
        opts.onOverGrantReturned?.(event(owner));
      }
      pump();
    },
    reclaim(owner: string): void {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i]?.owner === owner) queue.splice(i, 1);
      }
      held.delete(owner);
      const returned = overGrants.delete(owner);
      if (returned) opts.onOverGrantReturned?.(event(owner));
      pump();
    },
    setPipelines(next: readonly BrokerPipeline[]): void {
      pipelines.clear();
      for (const pipeline of next) pipelines.set(pipeline.id, pipeline);
    },
    setCapacity(capacity: number): void {
      cap = Math.max(1, Math.floor(capacity));
      pump();
    },
    get inUse() {
      return inUse();
    },
    get waiting() {
      return queue.length;
    },
    get overGranted() {
      return overGranted();
    },
    get capacity() {
      return cap;
    },
    get floorBudget() {
      return floorBudget;
    },
  };
}
