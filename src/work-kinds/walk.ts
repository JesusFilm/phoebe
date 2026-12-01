import type {
  AnyWorkKindDefinition,
  WorkKindCtx,
  WorkKindSelection,
  WorkUnitShape,
} from "./definition.ts";
import type { RegisteredWorkKind, WorkKindRegistry } from "./registry.ts";

/** The one engine-synthesized skip reason: units existed, none were picked. */
export const NONE_WORKABLE = "none-workable";

/**
 * The idle-report reason for a pick the engine refused because the unit is
 * quarantined in memory (#424). Rendered like any kind-owned reason —
 * `"<count> <noun> skipped (quarantined in memory)"` — because to an operator
 * it reads as one more rule that turned a unit away.
 */
export const QUARANTINED_IN_MEMORY = "quarantined in memory";

export type PickedWorkUnit = {
  kind: string;
  definition: AnyWorkKindDefinition;
  unit: WorkUnitShape;
};

/** One idle-report entry: a kind's own skip reason, or `none-workable`. */
export type WorkUnitSkip = {
  kind: string;
  reason: string;
  count: number;
};

export type WorkSelection = {
  /** The picks, in walk order — at most `limit` of them. */
  units: PickedWorkUnit[];
  /** What each kind walked passed over, in walk order. */
  skipped: WorkUnitSkip[];
};

/** The kinds of `order` eligible under `--run-once`. */
export function oneShotWorkKinds(
  order: readonly string[],
  registry: WorkKindRegistry,
): readonly string[] {
  return order.filter((kind) => registeredKind(registry, kind).definition.oneShotEligible);
}

/**
 * The registry lookup every walk-adjacent consumer shares. Unreachable after
 * boot validation; a loud throw beats a silent no-op walk.
 */
export function registeredKind(registry: WorkKindRegistry, kind: string): RegisteredWorkKind {
  const registered = registry.get(kind);
  if (!registered) {
    throw new Error(`Work kind "${kind}" is not registered.`);
  }
  return registered;
}

function assertRefShape(kind: string, ref: unknown): asserts ref is string {
  if (typeof ref !== "string" || ref.length === 0 || ref.includes("\n")) {
    throw new Error(
      `Work kind "${kind}" selected a unit with an invalid ref ` +
        `(${JSON.stringify(ref)}): refs must be non-empty single-line strings.`,
    );
  }
}

export function selectWorkUnits(opts: {
  registry: WorkKindRegistry;
  kinds: readonly string[];
  gathered: ReadonlyMap<string, unknown>;
  ctxFor(kind: string): WorkKindCtx;
  limit: number;
  inFlight(kind: string): ReadonlySet<string>;
  onDropped?(kind: string, ref: string): void;
  refuseQuarantined?(kind: string, unit: WorkUnitShape): boolean;
  onQuarantineDropped?(kind: string, ref: string): void;
}): WorkSelection {
  const units: PickedWorkUnit[] = [];
  const skipped: WorkUnitSkip[] = [];
  for (const kind of opts.kinds) {
    if (units.length >= opts.limit) break;
    const { definition } = registeredKind(opts.registry, kind);
    const running = new Set(opts.inFlight(kind));
    let asked = false;
    while (units.length < opts.limit) {
      const ctx: WorkKindCtx = { ...opts.ctxFor(kind), inFlight: running };
      const selection = definition.select(
        opts.gathered.get(kind),
        ctx,
      ) as WorkKindSelection<WorkUnitShape>;
      const first = !asked;
      asked = true;
      if (first) {
        for (const skip of selection.skipped) {
          skipped.push({ kind, ...skip });
        }
      }
      if (!selection.unit) {
        if (first && selection.total > 0) {
          skipped.push({ kind, reason: NONE_WORKABLE, count: selection.total });
        }
        break;
      }
      const ref = selection.unit.ref;
      assertRefShape(kind, ref);
      if (opts.refuseQuarantined?.(kind, selection.unit) === true) {
        opts.onQuarantineDropped?.(kind, ref);
        skipped.push({ kind, reason: QUARANTINED_IN_MEMORY, count: 1 });
        break;
      }
      if (running.has(ref)) {
        opts.onDropped?.(kind, ref);
        break;
      }
      running.add(ref);
      units.push({ kind, definition, unit: selection.unit });
    }
  }
  return { units, skipped };
}
