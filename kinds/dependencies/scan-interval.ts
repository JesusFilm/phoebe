import type { PhoebeConfig } from "../../src/config-schema.ts";
import type { WorkKindCtx } from "../../src/work-kinds/definition.ts";
import { everyMs, isRecord } from "./options.ts";
import { kindStatePath, pipelineOf, readStateFile, writeStateFile } from "./state-file.ts";

type SavedScan<T> = { v: 1; scannedAt: string; kept: T };

type ScanCtx = Pick<WorkKindCtx, "clock" | "dryRun" | "log">;

/** When a kind scans next, and what it keeps from its last scan. Both outlive the process. */
export type ScanInterval<T> = {
  /** Whether `every` has passed since the last scan started. */
  isDue(ctx: ScanCtx): boolean;
  /**
   * Count a scan from now, in memory. The file changes only on `save`, so a
   * scan that a relaunch stops partway is due again after it.
   */
  start(ctx: ScanCtx): void;
  /** What the kind last saved. */
  kept(ctx: ScanCtx): T;
  /** Save what the kind keeps, with the time of the last scan. Call it when a scan ends, failed or not. */
  save(kept: T, ctx: ScanCtx): void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createScanInterval<T>(opts: {
  config: PhoebeConfig;
  kind: string;
  every: string;
  nothing: T;
  isKept: (value: unknown) => value is T;
}): ScanInterval<T> {
  const { config, kind, isKept } = opts;
  const window = everyMs(opts.every);
  const path = kindStatePath(config.paths.stateDir, pipelineOf(config, kind), kind);
  let memory: { scannedAt: Date | null; kept: T } | null = null;

  const isSavedScan = (value: unknown): value is SavedScan<T> =>
    isRecord(value) &&
    value["v"] === 1 &&
    typeof value["scannedAt"] === "string" &&
    !Number.isNaN(Date.parse(value["scannedAt"])) &&
    isKept(value["kept"]);

  function readSaved(ctx: ScanCtx): SavedScan<T> | null {
    try {
      return readStateFile(path, kind, isSavedScan);
    } catch (error) {
      ctx.log(`could not read ${path}, so it is ignored and a scan is due. ${message(error)}`);
      return null;
    }
  }

  function last(ctx: ScanCtx): { scannedAt: Date | null; kept: T } {
    if (memory !== null) return memory;
    const saved = readSaved(ctx);
    memory =
      saved === null
        ? { scannedAt: null, kept: opts.nothing }
        : { scannedAt: new Date(saved.scannedAt), kept: saved.kept };
    return memory;
  }

  return {
    isDue(ctx) {
      const { scannedAt } = last(ctx);
      return scannedAt === null || ctx.clock.now().getTime() - scannedAt.getTime() >= window;
    },
    start(ctx) {
      last(ctx).scannedAt = ctx.clock.now();
    },
    kept: (ctx) => last(ctx).kept,
    save(kept, ctx) {
      const scan = last(ctx);
      scan.kept = kept;
      if (ctx.dryRun === true || scan.scannedAt === null) return;
      const saved: SavedScan<T> = { v: 1, scannedAt: scan.scannedAt.toISOString(), kept };
      try {
        writeStateFile(path, saved);
      } catch (error) {
        ctx.log(`could not save ${path}, so a restart may scan early. ${message(error)}`);
      }
    },
  };
}
