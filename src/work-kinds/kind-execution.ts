import type { OpenExecution } from "../execution-backend.ts";
import { runToEnd } from "../run-to-end.ts";
import type { WorkKindCheckout, WorkKindExecution } from "./definition.ts";

/**
 * A unit's execution as its kind gets it. `folders` answers with the unit's
 * worktrees and scratch as they are at that moment, `workspaceDir` creates the
 * workspace when it is not there yet, `checkout` creates the kind's own checkout
 * the same way, and `env` is what every command starts from.
 */
export function kindExecution(opts: {
  execution: OpenExecution;
  folders: () => Iterable<string>;
  workspaceDir: () => string;
  checkout: () => WorkKindCheckout;
  env: () => Readonly<NodeJS.ProcessEnv>;
  signal: AbortSignal;
}): WorkKindExecution {
  const { execution, signal } = opts;
  const openFolders = async (): Promise<void> => {
    for (const dir of [...opts.folders()]) await execution.openFolder({ dir });
  };
  const ready = async (): Promise<void> => {
    signal.throwIfAborted();
    await openFolders();
  };

  return {
    start: (command) => execution.start(command),
    openFolder: (folder) => execution.openFolder(folder),
    openCheckout: async () => {
      signal.throwIfAborted();
      const checkout = opts.checkout();
      return {
        dir: checkout.dir,
        push: async (to) => {
          signal.throwIfAborted();
          await checkout.push(to);
        },
      };
    },
    run: async ({ file, args = [], cwd, env, input, timeoutMs, signal: own }) => {
      signal.throwIfAborted();
      const dir = cwd ?? opts.workspaceDir();
      await ready();
      return await runToEnd(
        execution.start,
        { file, args, cwd: dir, env: { ...opts.env(), ...env } },
        {
          signal: own === undefined ? signal : AbortSignal.any([signal, own]),
          ...(input !== undefined ? { input } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
      );
    },
    files: {
      read: async (path) => {
        await ready();
        return await execution.files.read(path);
      },
      write: async (path, data) => {
        await ready();
        await execution.files.write(path, data);
      },
      list: async (path) => {
        await ready();
        return await execution.files.list(path);
      },
      remove: async (path) => {
        if (!signal.aborted) await openFolders();
        await execution.files.remove(path);
      },
    },
  };
}
