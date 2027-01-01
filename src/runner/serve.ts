import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  createSecureServer,
  type Http2SecureServer,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { STOP_GRACE_MS } from "../execution-backend.ts";
import { cleanUpAs } from "./clean-up-process.ts";
import type { CloneStore } from "./clone-store.ts";
import { createWaitingCalls, serveCall, serveRelay } from "./serve-relay.ts";
import {
  CALL_PATH,
  CLONES_PATH,
  CONNECTION_OPTIONS,
  ENGINE_HEADER,
  HELLO_PATH,
  KEEP_ALIVE_PATH,
  KEPT_CLONE_HEADER,
  LEFTOVER_PATH,
  MEMORY_PATH,
  NEW_CLONE_HEADER,
  OPENED_UNIT_HEADER,
  RELAY_PATH,
  REPOSITORY_PATH,
  RUNNER_VERSION,
  sendFrame,
  sentError,
  SILENCE_MS,
  STOPPING_PATH,
  ToEngine,
  UNIT_PATH,
  type ClonePlace,
  type Hello,
  type Leftover,
  type MemoryKills,
  type OpenedUnit,
} from "./protocol.ts";
import { watchForSilence } from "./silence.ts";
import { REFUSED_EXIT_CODE, startUnitHost, type UnitHost } from "./unit-host-process.ts";
import type { UnitUser, UnitUsers } from "./unit-users.ts";

const HOST_EXIT_MAX_MS = STOP_GRACE_MS + 5_000;

const STOPPING = "stopping";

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
  /** Keeps the runner's copy of the repository and the units' clones. */
  readonly clones: CloneStore;
  readonly silenceMs?: number;
  /** Gives each open unit a user of its own. Without it, units run as the runner's own user. */
  readonly users?: UnitUsers;
  /** The image's own variables, which units' commands get where they bring no value of their own. */
  readonly variables?: Readonly<Record<string, string>>;
  /** What to tell an engine about the files this runner was made from. */
  readonly madeFrom?: string | undefined;
  /** Counts the processes that were killed because memory ran out. Without it, the engine is told nothing. */
  readonly memoryKills?: () => MemoryKills | null;
};

/** A runner that is listening. */
export type Runner = {
  readonly port: number;
  /**
   * Tell the engines that the runner is stopping, let them finish their units,
   * and then {@link close}. Asking again changes nothing.
   */
  finish(): Promise<void>;
  /** Take no more connections, drop those there are, and stop everything they started. */
  close(): Promise<void>;
};

type CarriedUnit = {
  readonly opened: OpenedUnit;
  stop(): void;
  readonly allEnded: Promise<void>;
};

function exitCode({ process: host }: UnitHost): Promise<number | null> {
  return new Promise((resolve) => {
    host.on("error", () => resolve(null));
    host.on("exit", (code) => resolve(code));
  });
}

type UnitClone = ClonePlace & { readonly id: string };

function claimUserAndClone(
  headers: IncomingHttpHeaders,
  { users, clones }: Pick<RunnerOptions, "users" | "clones">,
): { user: UnitUser | null; clone: UnitClone | null } {
  const [kept, made] = [headers[KEPT_CLONE_HEADER], headers[NEW_CLONE_HEADER]].map((id) =>
    id === undefined ? null : String(id),
  );
  if (kept) {
    const { owner, ...place } = clones.reopen(kept);
    try {
      return { user: users?.takeOwner(owner.uid) ?? null, clone: { ...place, id: kept } };
    } catch (error) {
      clones.letGo(kept);
      throw error;
    }
  }
  const user = users?.take(clones.owners()) ?? null;
  if (!made) return { user, clone: null };
  try {
    return { user, clone: { ...clones.make(made, user), id: made } };
  } catch (error) {
    if (user !== null) void users?.release(user, true);
    throw error;
  }
}

function carryUnit(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  options: Pick<RunnerOptions, "users" | "clones" | "log" | "variables">,
): CarriedUnit {
  const { users, clones, log, variables } = options;
  const { user, clone } = claimUserAndClone(headers, options);
  const giveBack = async (reusable: boolean): Promise<void> => {
    if (user !== null) await users?.release(user, reusable);
    if (clone !== null) clones.letGo(clone.id);
  };
  let host: UnitHost;
  try {
    host = startUnitHost(user, variables);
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
  const place = clone === null ? null : { dir: clone.dir, borrowFrom: clone.borrowFrom };
  return { opened: { user: user?.uid ?? null, clone: place }, stop, allEnded: finish() };
}

function answerWith(stream: ServerHttp2Stream, status: number, json: string): void {
  if (stream.destroyed) return;
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(json);
}

const answer = (stream: ServerHttp2Stream, status: number, body: object): void =>
  answerWith(stream, status, JSON.stringify(body));

const refuse = (stream: ServerHttp2Stream, error: unknown): void =>
  answerWith(stream, 409, sentError(error));

async function removeLeftover(
  stream: ServerHttp2Stream,
  users: UnitUsers | undefined,
): Promise<void> {
  const { user, path, folders } = JSON.parse(await text(stream)) as Leftover;
  const owner = user === null ? null : (users?.known(user) ?? null);
  if ((owner === null) !== (users === undefined)) throw new Error("No unit had that user.");
  await cleanUpAs(owner, { remove: path, folders });
}

function answerOnceDone(stream: ServerHttp2Stream, work: Promise<void>): void {
  void work.then(
    () => answer(stream, 200, {}),
    (error: unknown) => refuse(stream, error),
  );
}

function serverWithKey({ key, log }: Pick<RunnerOptions, "key" | "log">): Http2SecureServer {
  const server = createSecureServer({
    ...CONNECTION_OPTIONS,
    ...NO_LIMIT_ON_CUT_CALLS,
    pskCallback: () => key,
  });
  server.on("tlsClientError", (error: NodeJS.ErrnoException) => {
    log(`Refused a connection that did not prove it has the key (${error.code ?? error.name}).`);
  });
  return server;
}

async function listenOn(
  server: Http2SecureServer,
  options: Pick<RunnerOptions, "port" | "log">,
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  options.log(`Listening on port ${port}.`);
  return port;
}

/**
 * Listen only to tell the engine what the image is missing. A runner that
 * stopped instead would start over and over, and the engine could not say why.
 */
export async function startRunnerWithoutUnits(
  options: Pick<RunnerOptions, "key" | "port" | "log"> & { readonly missing: readonly string[] },
): Promise<Runner> {
  const server = serverWithKey(options);
  const sessions = new Set<ServerHttp2Session>();
  const start = randomUUID();
  server.on("session", (session) => {
    sessions.add(session);
    watchForSilence(session, SILENCE_MS, () => session.destroy());
    session.on("error", () => {});
    session.on("close", () => sessions.delete(session));
    session.on("stream", (stream, { ":path": path }) => {
      stream.on("error", () => {});
      if (path !== HELLO_PATH) return answer(stream, 404, {});
      const { missing } = options;
      return answer(stream, 200, { version: RUNNER_VERSION, start, missing } satisfies Hello);
    });
  });
  const port = await listenOn(server, options);
  const close = async (): Promise<void> => {
    server.close();
    for (const session of sessions) session.destroy();
  };
  return { port, finish: close, close };
}

/**
 * Listen for the engine and carry out unit work for it. A unit belongs to the
 * connection that opened it, and is stopped when that connection is gone.
 * The runner only passes a unit's stream on. A process per unit, which has the
 * unit's user, reads it and starts the commands.
 */
export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { key, log, clones, users, madeFrom, silenceMs = SILENCE_MS } = options;
  const sessions = new Set<ServerHttp2Session>();
  const units = new Set<CarriedUnit>();
  const keepAlives = new Map<string, ServerHttp2Session>();
  const toldWhenStopping = new Set<ServerHttp2Stream>();
  const work = new EventEmitter();
  let finishing: Promise<void> | null = null;
  const start = randomUUID();

  const openUnit = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void => {
    let unit: CarriedUnit;
    try {
      unit = carryUnit(stream, headers, options);
    } catch (error) {
      return refuse(stream, error);
    }
    stream.respond({
      ":status": 200,
      [OPENED_UNIT_HEADER]: encodeURIComponent(JSON.stringify(unit.opened)),
    });
    units.add(unit);
    void unit.allEnded.then(() => {
      units.delete(unit);
      work.emit("less");
    });
  };

  const server = serverWithKey({ key, log });
  server.on("session", (session) => {
    sessions.add(session);
    let engine: string | null = null;
    let onlyKeepsAlive = false;
    const keepAlive = (): ServerHttp2Session | undefined =>
      engine === null || onlyKeepsAlive ? undefined : keepAlives.get(engine);
    watchForSilence(
      session,
      silenceMs,
      () => {
        if (!onlyKeepsAlive) {
          log(`Heard nothing from the engine for ${silenceMs / 1000} seconds.`);
        }
        session.destroy();
      },
      () => keepAlive()?.socket?.bytesRead ?? 0,
    );
    session.on("error", () => {});
    session.on("close", () => {
      sessions.delete(session);
      if (engine === null) return;
      if (onlyKeepsAlive) {
        if (keepAlives.get(engine) === session) keepAlives.delete(engine);
        return;
      }
      keepAlive()?.destroy();
      log("The engine's connection is gone. Stopping what it started.");
    });
    const waiting = createWaitingCalls();
    session.on("stream", (stream, headers) => {
      stream.on("error", () => {});
      const { ":path": path = "", ":method": method } = headers;
      switch (path) {
        case HELLO_PATH:
          engine = String(headers[ENGINE_HEADER]);
          log("The engine connected.");
          return answer(stream, 200, {
            version: RUNNER_VERSION,
            start,
            stopping: finishing !== null,
            ...(madeFrom === undefined ? {} : { madeFrom }),
          } satisfies Hello);
        case STOPPING_PATH:
          toldWhenStopping.add(stream);
          stream.on("close", () => {
            toldWhenStopping.delete(stream);
            work.emit("less");
          });
          stream.respond({ ":status": 200 });
          if (finishing !== null) stream.write(STOPPING);
          return;
        case KEEP_ALIVE_PATH:
          engine = String(headers[ENGINE_HEADER]);
          onlyKeepsAlive = true;
          keepAlives.set(engine, session);
          return answer(stream, 200, {});
        case UNIT_PATH:
          return openUnit(stream, headers);
        case RELAY_PATH:
          stream.respond({ ":status": 200 });
          return serveRelay(stream, waiting, log);
        case CALL_PATH:
          return serveCall(stream, headers, waiting);
        case CLONES_PATH:
          return answer(stream, 200, clones.list());
        case MEMORY_PATH:
          return answerWith(stream, 200, JSON.stringify(options.memoryKills?.() ?? null));
        case LEFTOVER_PATH:
          return answerOnceDone(stream, removeLeftover(stream, users));
        case REPOSITORY_PATH:
          stream.respond({ ":status": 200 });
          return void clones.receive(stream);
      }
      if (!path.startsWith(`${CLONES_PATH}/`)) return answer(stream, 404, {});
      const id = path.slice(CLONES_PATH.length + 1);
      if (method === "DELETE") return answerOnceDone(stream, clones.remove(id));
      let send: ReturnType<CloneStore["sender"]>;
      try {
        send = clones.sender(id);
      } catch (error) {
        return refuse(stream, error);
      }
      stream.respond({ ":status": 200 });
      void send(stream);
    });
  });

  const port = await listenOn(server, options);

  const close = async (): Promise<void> => {
    server.close();
    for (const session of sessions) session.destroy();
    for (const unit of units) unit.stop();
    await Promise.all([...units].map((unit) => unit.allEnded));
  };
  const finishUnits = async (): Promise<void> => {
    log("Stopping once the engine's units are done.");
    for (const stream of toldWhenStopping) stream.write(STOPPING);
    while (toldWhenStopping.size > 0 || units.size > 0) await once(work, "less");
    await close();
  };

  return { port, finish: () => (finishing ??= finishUnits()), close };
}
