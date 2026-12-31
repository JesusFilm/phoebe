import type { RunnerAddress } from "./runner/connect.ts";
import { DEFAULT_RUNNER_PORT, parseRunnerKey } from "./runner/protocol.ts";
import { RUNNER_HOST_ENV, RUNNER_KEY_ENV } from "./tenant-keys.ts";

/**
 * Where this engine's tenant has its runner, or null when the bootstrapper named
 * none. Takes the key out of `env`, so that no command the engine starts inherits it.
 */
export function takeRunnerAddress(env: NodeJS.ProcessEnv): RunnerAddress | null {
  const { [RUNNER_HOST_ENV]: host, [RUNNER_KEY_ENV]: key } = env;
  delete env[RUNNER_HOST_ENV];
  delete env[RUNNER_KEY_ENV];
  if (!host || !key) return null;
  return { host, port: DEFAULT_RUNNER_PORT, key: parseRunnerKey(key) };
}
