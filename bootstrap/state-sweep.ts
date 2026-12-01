import { diagnosis, engineCommandFor, lastJsonLine, type EngineCommand } from "./pipelines.ts";

/**
 * Which of the two triggers ran this sweep: facility boot before any pipeline
 * spawns, or a pipeline-set change once the pipelines it took down have drained. There is
 * no third — the sweep is never periodic.
 */
export type StateSweepTrigger = "boot" | "pipeline-change";

/** A worktree the sweep refused to delete, with the hint the engine wrote for it. */
export type ProtectedItem = {
  path: string;
  detail: string;
  reclaim: string;
};

/** What one tenant's sweep did, reduced to what an operator wants read out. */
export type StateSweepOutcome = {
  removed: number;
  failed: number;
  /** The dirty and unpushed trees, which only a human can decide about. */
  kept: ProtectedItem[];
};

/** The sweep failed as a whole — this tenant's disk is untouched. */
export class StateSweepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateSweepError";
  }
}

export type SweepTarget = {
  configPath: string;
  /** Working directory for the engine process — the tenant dir, as its child gets. */
  cwd?: string;
};

export type StateSweeper = {
  sweep: (target: SweepTarget) => StateSweepOutcome;
};

function countOf(payload: Record<string, unknown>, key: string): number {
  const value = payload[key];
  return Array.isArray(value) ? value.length : 0;
}

function parseKept(payload: Record<string, unknown>): ProtectedItem[] {
  const kept = payload["kept"];
  if (!Array.isArray(kept)) return [];
  const items: ProtectedItem[] = [];
  for (const entry of kept) {
    if (entry === null || typeof entry !== "object") continue;
    const { path, detail, reclaim } = entry as Record<string, unknown>;
    if (typeof path !== "string" || typeof reclaim !== "string") continue;
    items.push({ path, detail: typeof detail === "string" ? detail : "", reclaim });
  }
  return items;
}

/**
 * The sweeper for one materialized engine checkout. A non-zero exit, a missing
 * subcommand, an unparseable answer — all one {@link StateSweepError}, because
 * the caller does the same thing with each of them.
 */
export function createStateSweeper(opts: { entry: string; run?: EngineCommand }): StateSweeper {
  const run = opts.run ?? engineCommandFor(opts.entry);
  return {
    sweep(target) {
      const result = run(
        ["sweep-state", "--config", target.configPath, "--json"],
        target.cwd !== undefined ? { cwd: target.cwd } : {},
      );
      if (result.status !== 0) {
        throw new StateSweepError(`${diagnosis(result)}`);
      }
      const payload = lastJsonLine(result.stdout);
      if (payload === null || typeof payload !== "object") {
        throw new StateSweepError(
          `the engine printed no sweep result (got ${result.stdout.trim()})`,
        );
      }
      const record = payload as Record<string, unknown>;
      return {
        removed: countOf(record, "removed"),
        failed: countOf(record, "failed"),
        kept: parseKept(record),
      };
    },
  };
}
