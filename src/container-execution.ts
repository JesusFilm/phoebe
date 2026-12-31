import { isGitHubCredentialKey } from "./agent-env.ts";
import type { AgentExecution, OpenExecution, PlaceEnv } from "./execution-backend.ts";

const TIED_TO_THE_ENGINE = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "LOGNAME",
  "COREPACK_HOME",
] as const;

/**
 * `env` as a command in a tenant's own container gets it: without a GitHub
 * credential, and with that container's search path, home and temporary folder
 * in place of the ones `env` copied from the engine. A value the command set
 * for itself stays.
 */
export function envInContainer(
  env: Readonly<NodeJS.ProcessEnv>,
  opts: { engine: Readonly<NodeJS.ProcessEnv>; place: PlaceEnv },
): Record<string, string> {
  const fitted: Record<string, string> = { ...opts.place };
  const copied = new Set<string>(
    TIED_TO_THE_ENGINE.filter((name) => env[name] === opts.engine[name]),
  );
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || copied.has(name) || isGitHubCredentialKey(name)) continue;
    fitted[name] = value;
  }
  return fitted;
}

/** `execution` in a tenant's own container, where every command gets {@link envInContainer}. */
export function inTenantContainer<E extends AgentExecution>(
  execution: E,
  engine: Readonly<NodeJS.ProcessEnv>,
): E {
  const place = execution.env ?? {};
  return {
    ...execution,
    start: (command) =>
      execution.start({ ...command, env: envInContainer(command.env, { engine, place }) }),
  };
}

/**
 * One view of a unit that works in several places. A command goes by its working
 * folder and a file by its path to the one of `checkouts` that holds it, and
 * everything else to `own`.
 */
export function acrossCheckouts(
  own: OpenExecution,
  checkouts: ReadonlyMap<string, OpenExecution>,
): OpenExecution {
  const at = (path: string): OpenExecution => {
    for (const [dir, execution] of checkouts) {
      if (path === dir || path.startsWith(`${dir}/`)) return execution;
    }
    return own;
  };
  return {
    ...(own.env !== undefined ? { env: own.env } : {}),
    start: (command) => at(command.cwd).start(command),
    files: {
      read: (path) => at(path).files.read(path),
      write: (path, data) => at(path).files.write(path, data),
      list: (path) => at(path).files.list(path),
      remove: (path) => at(path).files.remove(path),
    },
    openFolder: (folder) => ("dir" in folder ? at(folder.dir) : own).openFolder(folder),
  };
}
