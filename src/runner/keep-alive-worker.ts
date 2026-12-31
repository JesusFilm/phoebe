import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { openSession } from "./connect.ts";
import type { KeepAlive } from "./keep-alive.ts";
import { ENGINE_HEADER, KEEP_ALIVE_PATH } from "./protocol.ts";
import { watchForSilence } from "./silence.ts";

const RETRY_MS = 1_000;

async function holdConnection({ engine, silenceMs, ...address }: KeepAlive): Promise<void> {
  const session = openSession({ ...address, key: Buffer.from(address.key) });
  session.on("error", () => {});
  watchForSilence(session, silenceMs, () => session.destroy());
  const stream = session.request({ ":path": KEEP_ALIVE_PATH, [ENGINE_HEADER]: engine });
  stream.on("error", () => {});
  stream.on("response", () => parentPort!.postMessage("held"));
  stream.resume();
  await once(session, "close");
}

for (;;) {
  await holdConnection(workerData as KeepAlive);
  await sleep(RETRY_MS);
}
