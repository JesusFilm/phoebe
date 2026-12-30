import type { ExecutionBackend, UnitCommand, UnitPlace } from "./execution-backend.ts";
import { createLocalBackend } from "./local-backend.ts";

/** One unit a {@link rewritingBackend} opened, with the commands it was asked to start. */
export type RewrittenUnit = { place: UnitPlace; asked: UnitCommand[]; closed: boolean };

/**
 * The local backend, starting what `rewrite` makes of each command, so a test
 * can put a script where an agent or a gate would run. Notes in `units` what it
 * opened.
 */
export function rewritingBackend(
  rewrite: (command: UnitCommand) => UnitCommand,
  units: RewrittenUnit[] = [],
): ExecutionBackend {
  const local = createLocalBackend();
  return {
    openUnit: async (place) => {
      const execution = await local.openUnit(place);
      const unit: RewrittenUnit = { place, asked: [], closed: false };
      units.push(unit);
      return {
        ...execution,
        start: (command) => {
          unit.asked.push(command);
          return execution.start(rewrite(command));
        },
        close: () => {
          unit.closed = true;
          return execution.close();
        },
      };
    },
  };
}
