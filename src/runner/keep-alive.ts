import { once } from "node:events";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const KEEP_ALIVE_WORKER = join(import.meta.dirname, "keep-alive-worker.ts");

/** What the thread that keeps an engine heard needs to connect. */
export type KeepAlive = {
  readonly host: string;
  readonly port: number;
  readonly key: Uint8Array;
  readonly engine: string;
  readonly silenceMs: number;
};

/**
 * Hold a second connection to the runner on a thread of its own. The engine
 * runs git in the origin hub synchronously, and a fetch there can hold its main
 * thread up for longer than the runner waits to hear from it. `held` resolves
 * once the runner has answered.
 */
export function startKeepAlive(keepAlive: KeepAlive): {
  readonly held: Promise<unknown>;
  stop(): Promise<void>;
} {
  const worker = new Worker(KEEP_ALIVE_WORKER, { workerData: keepAlive, env: {}, execArgv: [] });
  const held = once(worker, "message");
  worker.on("error", () => {});
  worker.unref();
  return { held, stop: async () => void (await worker.terminate()) };
}
