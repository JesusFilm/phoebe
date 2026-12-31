import { createSecureServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import { STOP_GRACE_MS } from "../execution-backend.ts";
import { createWaitingCalls, serveCall, serveRelay } from "./serve-relay.ts";
import {
  CALL_PATH,
  CONNECTION_OPTIONS,
  HELLO_PATH,
  RELAY_PATH,
  RUNNER_VERSION,
  sendFrame,
  sentError,
  SILENCE_MS,
  ToEngine,
  UNIT_PATH,
  type Hello,
} from "./protocol.ts";
import { watchForSilence } from "./silence.ts";
import { REFUSED_EXIT_CODE, startUnitHost, type UnitHost } from "./unit-host-process.ts";
import type { UnitUser, UnitUsers } from "./unit-users.ts";

const HOST_EXIT_MAX_MS = STOP_GRACE_MS + 5_000;

const RESETS_NEVER_REACHED = 1_000_000_000;

/**
 * Node drops a client that cuts many streams in a short time. The only client
 * here is the engine, and an agent whose calls keep failing must not cost it
 * the connection: https://nodejs.org/api/http2.html#http2createsecureserveroptions-onrequesthandler
 */
const NO_LIMIT_ON_CUT_CALLS = {
  streamResetBurst: RESETS_NEVER_REACHED,
  streamResetRate: RESETS_NEVER_REACHED,
};

export type RunnerOptions = {
  readonly key: Buffer;
  /** 0 takes any free port. */
  readonly port: number;
  /** Told what happened to connections, and nothing of what units run or print. */
  readonly log: (line: string) => void;
  readonly silenceMs?: number;
  /** Gives each open unit a user of its own. Without it, units run as the runner's own user. */
  readonly users?: UnitUsers;
};

/** A runner that is listening. */
export type Runner = {
  readonly port: number;
  /** Take no more connections, drop those there are, and stop everything they started. */
  close(): Promise<void>;
};

type CarriedUnit = {
  stop(): void;
  readonly allEnded: Promise<void>;
};

function exitCode({ process: host }: UnitHost): Promise<number | null> {
  return new Promise((resolve) => {
    host.on("error", () => resolve(null));
    host.on("exit", (code) => resolve(code));
  });
}

function carryUnit(
  stream: ServerHttp2Stream,
  { users, log }: Pick<RunnerOptions, "users" | "log">,
): CarriedUnit {
  const user: UnitUser | null = users?.take() ?? null;
  const giveBack = async (reusable: boolean): Promise<void> => {
    if (user !== null) await users?.release(user, reusable);
  };
  let host: UnitHost;
  try {
    host = startUnitHost(user);
  } catch (error) {
    void giveBack(true);
    throw error;
  }
  const exit = exitCode(host);
  const allCarried = new Promise((resolve) => host.stream.on("close", resolve));
  let deadline: NodeJS.Timeout | undefined;

  const stop = (): void => {
    host.stream.end();
    deadline ??= setTimeout(() => host.process.kill("SIGKILL"), HOST_EXIT_MAX_MS);
  };
  host.stream.on("error", () => {});
  stream.pipe(host.stream);
  host.stream.pipe(stream, { end: false });
  stream.on("end", stop);
  stream.on("close", () => {
    stop();
    host.stream.resume();
  });

  const finish = async (): Promise<void> => {
    const code = await exit;
    clearTimeout(deadline);
    await giveBack(code !== REFUSED_EXIT_CODE);
    if (code !== 0 && code !== REFUSED_EXIT_CODE) {
      log("A unit was cut off, because the process that carries it out was killed.");
      stream.destroy();
      return;
    }
    void allCarried.then(() => {
      sendFrame(stream, ToEngine.closed, 0);
      stream.end();
    });
  };
  return { stop, allEnded: finish() };
}

function answer(stream: ServerHttp2Stream, status: number, body: object): void {
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(JSON.stringify(body));
}

/**
 * Listen for the engine and carry out unit work for it. A unit belongs to the
 * connection that opened it, and is stopped when that connection is gone.
 * The runner only passes a unit's stream on. A process per unit, which has the
 * unit's user, reads it and starts the commands.
 */
export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { key, log, silenceMs = SILENCE_MS } = options;
  const sessions = new Set<ServerHttp2Session>();
  const units = new Set<CarriedUnit>();

  const server = createSecureServer({
    ...CONNECTION_OPTIONS,
    ...NO_LIMIT_ON_CUT_CALLS,
    pskCallback: () => key,
  });
  server.on("tlsClientError", (error: NodeJS.ErrnoException) => {
    log(`Refused a connection that did not prove it has the key (${error.code ?? error.name}).`);
  });
  server.on("session", (session) => {
    log("The engine connected.");
    sessions.add(session);
    watchForSilence(session, silenceMs, () => {
      log(`Heard nothing from the engine for ${silenceMs / 1000} seconds.`);
      session.destroy();
    });
    session.on("error", () => {});
    session.on("close", () => {
      sessions.delete(session);
      log("The engine's connection is gone. Stopping what it started.");
    });
    const waiting = createWaitingCalls();
    session.on("stream", (stream, headers) => {
      stream.on("error", () => {});
      if (headers[":path"] === HELLO_PATH) {
        return answer(stream, 200, { version: RUNNER_VERSION } satisfies Hello);
      }
      if (headers[":path"] === CALL_PATH) return serveCall(stream, headers, waiting);
      if (headers[":path"] === RELAY_PATH) {
        stream.respond({ ":status": 200 });
        return serveRelay(stream, waiting, log);
      }
      if (headers[":path"] !== UNIT_PATH) return answer(stream, 404, {});
      stream.respond({ ":status": 200 });
      let unit: CarriedUnit;
      try {
        unit = carryUnit(stream, options);
      } catch (error) {
        sendFrame(stream, ToEngine.refused, 0, sentError(error));
        return stream.end();
      }
      units.add(unit);
      void unit.allEnded.then(() => units.delete(unit));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  log(`Listening on port ${port}.`);

  return {
    port,
    close: async () => {
      server.close();
      for (const session of sessions) session.destroy();
      for (const unit of units) unit.stop();
      await Promise.all([...units].map((unit) => unit.allEnded));
    },
  };
}
