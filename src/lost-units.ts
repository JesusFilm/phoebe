import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryLosses } from "./container-memory.ts";
import type { UnitRef } from "./unit-event.ts";
import type { WorkUnitGitHubTarget } from "./work-kinds/definition.ts";

/** The loss in a row that quarantines a unit. The ones before it do not count against it. */
export const LOSSES_BEFORE_QUARANTINE = 3;

/** A unit whose last run was cut off, with the connection to its runner or because memory ran out. */
export type LostUnit = {
  readonly unit: UnitRef;
  readonly target: WorkUnitGitHubTarget | null;
  /** How many of its runs in a row were lost. */
  readonly count: number;
  /** Those of them whose agent was killed because memory ran out. Absent when there were none. */
  readonly outOfMemory?: MemoryLosses;
  /** False until its claim is released and a quarantine that is due is in place. */
  readonly settled: boolean;
};

/** One pipeline's lost units, in a file that outlives the engine's process. */
export type LostUnits = {
  /** Count one more lost run of a unit. `memory` has the limit when its agent was killed for memory. */
  add(
    unit: UnitRef,
    target: WorkUnitGitHubTarget | null,
    memory?: Pick<MemoryLosses, "limitBytes"> | null,
  ): LostUnit;
  /** Say that nothing is left to do about a unit's last loss. */
  settle(unit: UnitRef): void;
  /** Start a unit's count over. */
  forget(unit: UnitRef): void;
  unsettled(): readonly LostUnit[];
};

/** Where one pipeline's lost units are: `state/<pipeline>/lost-units.json`. */
export function lostUnitsPathFor(stateDir: string, pipeline: string): string {
  return join(stateDir, pipeline, "lost-units.json");
}

const keyOf = ({ kind, id }: UnitRef): string => `${kind} ${id}`;

function readLostUnits(path: string): LostUnit[] {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LostUnit[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The lost units in the file at `path`. `report` is told when the file cannot be
 * read or written, and the counts are then only as good as this process's memory.
 */
export function openLostUnits(path: string, report: (line: string) => void): LostUnits {
  const attempt = <T>(what: string, use: () => T, otherwise: T): T => {
    try {
      return use();
    } catch (error) {
      report(`Could not ${what} the lost units in ${path} — ${(error as Error).message}`);
      return otherwise;
    }
  };
  const units = new Map(
    attempt("read", () => readLostUnits(path).map((lost) => [keyOf(lost.unit), lost]), []),
  );
  const save = (): void =>
    attempt(
      "save",
      () => {
        mkdirSync(dirname(path), { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify([...units.values()], null, 2)}\n`);
        renameSync(temporary, path);
      },
      undefined,
    );

  return {
    add: (unit, target, memory = null) => {
      const before = units.get(keyOf(unit));
      const outOfMemory =
        memory === null
          ? before?.outOfMemory
          : { count: (before?.outOfMemory?.count ?? 0) + 1, limitBytes: memory.limitBytes };
      const lost: LostUnit = {
        unit,
        target,
        count: (before?.count ?? 0) + 1,
        ...(outOfMemory === undefined ? {} : { outOfMemory }),
        settled: false,
      };
      units.set(keyOf(unit), lost);
      save();
      return lost;
    },
    settle: (unit) => {
      const lost = units.get(keyOf(unit));
      if (lost === undefined) return;
      units.set(keyOf(unit), { ...lost, settled: true });
      save();
    },
    forget: (unit) => {
      if (units.delete(keyOf(unit))) save();
    },
    unsettled: () => [...units.values()].filter(({ settled }) => !settled),
  };
}
