import { join } from "node:path";
import {
  OutsideUnitError,
  type OpenExecution,
  type UnitEntry,
} from "../../../src/execution-backend.ts";
import { localExecution } from "../../../src/local-backend.ts";

/** The files of the unit a row works in. */
export type UnitDisk = Pick<OpenExecution, "files" | "openFolder">;

/** Reads a checkout through the unit's execution. Paths are relative to the checkout. */
export type CheckoutReader = {
  /** A file's text, or null for one that is not there or that a link takes out of the checkout. */
  read(checkout: string, path: string): Promise<string | null>;
  /** What is directly in a directory, `""` for the root. */
  list(checkout: string, dir: string): Promise<readonly UnitEntry[]>;
};

/** The disk a row was given, or the engine's own container for a row that was given none. */
export function diskOf(deps: { disk?: UnitDisk }): UnitDisk {
  return deps.disk ?? localExecution();
}

function leadsNowhere(error: unknown): boolean {
  return (
    error instanceof OutsideUnitError || (error as NodeJS.ErrnoException | null)?.code === "ELOOP"
  );
}

export function checkoutReader(disk: UnitDisk = diskOf({})): CheckoutReader {
  return {
    async read(checkout, path) {
      await disk.openFolder({ dir: checkout });
      try {
        return (await disk.files.read(join(checkout, path)))?.toString("utf8") ?? null;
      } catch (error) {
        if (leadsNowhere(error)) return null;
        throw error;
      }
    },
    async list(checkout, dir) {
      await disk.openFolder({ dir: checkout });
      return await disk.files.list(join(checkout, dir));
    },
  };
}
