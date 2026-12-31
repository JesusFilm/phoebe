import type { DrainSignal } from "./drain.ts";
import {
  connectToRunner,
  RunnerError,
  type RunnerAddress,
  type RunnerConnection,
} from "./runner/connect.ts";
import { DEFAULT_RUNNER_PORT, parseRunnerKey } from "./runner/protocol.ts";
import { RUNNER_HOST_ENV, RUNNER_KEY_ENV } from "./tenant-keys.ts";

const RETRY_MS = 10_000;

type Log = { say(line: string): void; warn(line: string): void };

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

async function connectOnceItAnswers(opts: {
  readonly connect: () => Promise<RunnerConnection>;
  readonly drain: DrainSignal;
  readonly log: Log;
  readonly retryMs: number;
}): Promise<RunnerConnection | null> {
  const { connect, drain, log, retryMs } = opts;
  let said: string | null = null;
  while (!drain.requested) {
    try {
      return await connect();
    } catch (error) {
      if (!(error instanceof RunnerError)) throw error;
      if (error.message !== said) {
        log.warn(
          `This tenant starts no units until its container answers. ${error.message} ` +
            `If it does not come up, run \`phoebe start\` on the host.`,
        );
      }
      said = error.message;
    }
    await drain.wait(retryMs);
  }
  return null;
}

/**
 * Run an engine's loop over a connection to its tenant's runner. It waits until
 * the runner answers. When the connection is lost, the loop is drained and
 * starts again over a new one. Returns when the loop ends by itself or a drain
 * is asked for.
 */
export async function runOverRunner(opts: {
  readonly address: RunnerAddress;
  readonly drain: DrainSignal;
  readonly log: Log;
  readonly runLoop: (runner: RunnerConnection, drain: DrainSignal) => Promise<void>;
  readonly retryMs?: number;
}): Promise<void> {
  const { address, drain, log, runLoop, retryMs = RETRY_MS } = opts;
  const connect = (): Promise<RunnerConnection> => connectToRunner(address);
  while (!drain.requested) {
    const runner = await connectOnceItAnswers({ connect, drain, log, retryMs });
    if (runner === null) return;
    log.say("Connected to this tenant's container.");
    let isLost = false;
    let isOver = false;
    const lost = runner.lost.then((error) => {
      if (isOver) return;
      isLost = true;
      log.warn(`${error.message} Its units stop, and Phoebe connects again.`);
    });
    const untilLost: DrainSignal = {
      get requested() {
        return drain.requested || isLost;
      },
      wait: (ms) => Promise.race([drain.wait(ms), lost]),
      dispose: () => {},
    };
    try {
      await runLoop(runner, untilLost);
    } finally {
      isOver = true;
      await runner.close();
    }
    if (!isLost) return;
  }
}
