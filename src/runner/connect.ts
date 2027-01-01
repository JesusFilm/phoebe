import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  connect,
  type ClientHttp2Session,
  type ClientHttp2Stream,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from "node:http2";
import type { Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import type {
  PlaceEnv,
  UnitCommand,
  UnitExecution,
  UnitFiles,
  UnitOutput,
  UnitPlace,
  UnitProcess,
  UnitRelay,
} from "../execution-backend.ts";
import type { OpenedFolder } from "../local-files.ts";
import { imageProblem } from "./image-requirements.ts";
import { startKeepAlive } from "./keep-alive.ts";
import { openRelay } from "./open-relay.ts";
import {
  bodyOf,
  clonePath,
  CLONES_PATH,
  CONNECTION_OPTIONS,
  ENGINE_HEADER,
  errorOf,
  HELLO_PATH,
  KEPT_CLONE_HEADER,
  LEFTOVER_PATH,
  MEMORY_PATH,
  NEW_CLONE_HEADER,
  OLDEST_RUNNER,
  OPENED_UNIT_HEADER,
  partsOf,
  readFrames,
  receivedError,
  REPOSITORY_PATH,
  sendFrame,
  SILENCE_MS,
  STOPPING_PATH,
  ToEngine,
  ToRunner,
  UNIT_PATH,
  withBytes,
  type ClonePlace,
  type FileAnswer,
  type FileRequest,
  type Frame,
  type Hello,
  type Leftover,
  type ListedClone,
  type MemoryKills,
  type OpenedUnit,
  type ProcessEnd,
} from "./protocol.ts";
import { watchForSilence } from "./silence.ts";

/**
 * Why a runner cannot be used: it does not answer, has another key, is too old,
 * is in an image that lacks something, is stopping, or went away.
 */
export type RunnerProblem = "unreachable" | "key" | "too-old" | "image" | "stopping" | "lost";

/** The runner cannot be used, or can no longer be. */
export class RunnerError extends Error {
  readonly problem: RunnerProblem;

  constructor(problem: RunnerProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RunnerError";
    this.problem = problem;
  }
}

/** A unit open on a runner. */
export type RunnerExecution = UnitExecution & Required<Pick<UnitExecution, "openRelay" | "env">>;

/** A unit that is open in a clone. */
export type CloneExecution = ClonePlace & { readonly execution: RunnerExecution };

/** One engine's connection to its tenant's runner. */
export type RunnerConnection = {
  /** Tells one start of the runner from the next. Null when the runner is too old to say. */
  readonly start: string | null;
  openUnit(place: UnitPlace): Promise<RunnerExecution>;
  /** Open a unit with a new, empty folder for a clone, which stays when the unit is closed. */
  openNewClone(place: UnitPlace, id: string): Promise<CloneExecution>;
  /** Open a unit in a clone that is there, as the user the clone belongs to. */
  openKeptClone(place: UnitPlace, id: string): Promise<CloneExecution>;
  listClones(): Promise<readonly ListedClone[]>;
  /** Remove a clone no unit is open in. One that is not there is fine. */
  removeClone(id: string): Promise<void>;
  /** A stream to git's `receive-pack` in the runner's copy of the repository. */
  pushToRepository(): Promise<Duplex>;
  /** A stream to git's `upload-pack` in one clone, run as the user the clone belongs to. */
  fetchFromClone(id: string): Promise<Duplex>;
  /** What the runner was told about the files it was made from, or null when it was told nothing. */
  readonly madeFrom: string | null;
  /**
   * Resolves once the runner says that it is stopping. It then waits until the
   * engine has finished its units and closed the connection.
   */
  readonly stopping: Promise<void>;
  /** Resolves once the connection is gone, with why. */
  readonly lost: Promise<RunnerError>;
  /** Ask the runner for a sign of life. False once the connection is gone. */
  isThere(): Promise<boolean>;
  /**
   * Ask for the runner's count of processes that were killed because memory ran
   * out. Null when it cannot tell. Rejects when the runner is too old to be asked,
   * and once the connection is gone.
   */
  memoryKills(): Promise<MemoryKills | null>;
  /** Drop the connection. The runner stops everything that was started over it. */
  close(): Promise<void>;
};

export type RunnerAddress = {
  readonly host: string;
  readonly port: number;
  readonly key: Buffer;
  /** Defaults to {@link OLDEST_RUNNER}. */
  readonly oldestRunner?: number;
  readonly silenceMs?: number;
  /** The longest that connecting may take. Defaults to {@link CONNECT_MS}. */
  readonly connectMs?: number;
};

/** The longest one try to connect may take. */
export const CONNECT_MS = 10_000;

const NO_KEY = "The runner showed a certificate instead of proving it has the key.";

function refuseCertificate(_host: string, certificate: object): Error | undefined {
  return Object.keys(certificate).length === 0 ? undefined : new RunnerError("key", NO_KEY);
}

function whyNotConnected(where: string, cause: Error | null): RunnerError {
  if (cause instanceof RunnerError) return cause;
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (code?.startsWith("ERR_SSL_") === true) {
    return new RunnerError("key", `The runner at ${where} does not have this engine's key.`, {
      cause,
    });
  }
  return new RunnerError(
    "unreachable",
    `The runner at ${where} did not answer${cause === null ? "" : `: ${cause.message}`}.`,
    { cause },
  );
}

const connectionLost = (): RunnerError =>
  new RunnerError("lost", "The connection to the runner was lost.");

function headersOf(stream: ClientHttp2Stream, lost = connectionLost): Promise<IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const refusal = async (status: number | undefined): Promise<Error> => {
      const said = await text(stream);
      return status === 409 ? receivedError(said) : new Error(`The runner answered ${status}.`);
    };
    const onClose = (): void => reject(lost());
    stream.on("error", () => {});
    stream.on("close", onClose);
    stream.on("response", (headers) => {
      if (headers[":status"] === 200) return resolve(headers);
      stream.off("close", onClose);
      if (stream.writable) stream.end();
      refusal(headers[":status"]).then(reject, onClose);
    });
  });
}

function requestOn(
  session: ClientHttp2Session,
  headers: OutgoingHttpHeaders,
  lost = connectionLost,
): ClientHttp2Stream {
  if (session.destroyed) throw lost();
  return session.request(headers);
}

async function ask(
  session: ClientHttp2Session,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: Leftover,
): Promise<unknown> {
  const stream = requestOn(session, { ":method": method, ":path": path });
  const headers = headersOf(stream);
  if (body !== undefined) stream.end(JSON.stringify(body));
  await headers;
  return JSON.parse(await text(stream));
}

async function openGitStream(session: ClientHttp2Session, path: string): Promise<Duplex> {
  const stream = requestOn(session, { ":method": "POST", ":path": path });
  await headersOf(stream);
  return stream;
}

type RemoteProcess = {
  readonly process: UnitProcess;
  receive(frame: Frame): void;
  lose(): void;
};

function remoteProcess(stream: ClientHttp2Stream, id: number, command: UnitCommand): RemoteProcess {
  const events = new EventEmitter();
  let settled = false;
  const send = (type: number, body?: string): void => void sendFrame(stream, type, id, body);
  const output = (name: "stdout" | "stderr"): UnitOutput & { deliver(chunk: Buffer): void } => {
    const data = new EventEmitter();
    return {
      on: (event, listener) => data.on(event, listener),
      destroy: () => {
        data.removeAllListeners();
        send(ToRunner.drop, name);
      },
      deliver: (chunk) => void data.emit("data", chunk),
    };
  };
  const stdout = output("stdout");
  const stderr = output("stderr");
  const fail = (error: Error): void => {
    if (settled) return;
    settled = true;
    if (events.listenerCount("error") > 0) events.emit("error", error);
  };

  send(ToRunner.start, JSON.stringify(command));
  return {
    process: {
      stdin: {
        write: (data) => send(ToRunner.input, data),
        end: () => send(ToRunner.inputEnd),
        on: () => {},
      },
      stdout,
      stderr,
      on: (event, listener) => events.on(event, listener),
      kill: (signal = "SIGTERM") => {
        send(ToRunner.kill, signal);
        return stream.writable;
      },
    },
    lose: () => {
      fail(new RunnerError("lost", `The connection to the runner was lost under ${command.file}.`));
    },
    receive: (frame) => {
      if (settled) return;
      switch (frame.type) {
        case ToEngine.stdout:
          stdout.deliver(frame.body);
          break;
        case ToEngine.stderr:
          if (command.stderr === "engine") process.stderr.write(frame.body);
          else stderr.deliver(frame.body);
          break;
        case ToEngine.exit: {
          const { code, signal } = bodyOf<ProcessEnd>(frame);
          events.emit("exit", code, signal);
          break;
        }
        case ToEngine.close: {
          settled = true;
          const { code, signal } = bodyOf<ProcessEnd>(frame);
          events.emit("close", code, signal);
          break;
        }
        case ToEngine.error:
          fail(errorOf(frame));
          break;
      }
    },
  };
}

type RemoteFiles = {
  readonly files: UnitFiles;
  readonly openFolder: UnitExecution["openFolder"];
  receive(frame: Frame): void;
  lose(error: Error): void;
};

type Waiting = { answer(frame: Frame): void; fail(error: Error): void };

function remoteFiles(opts: {
  readonly stream: ClientHttp2Stream;
  readonly assertOpen: (refused: string) => void;
  readonly isClosed: () => boolean;
  readonly removeLeftover: (path: string, folders: readonly OpenedFolder[]) => Promise<void>;
}): RemoteFiles {
  const { stream, assertOpen, isClosed, removeLeftover } = opts;
  const waiting = new Map<number, Waiting>();
  let used = 0;
  let folders: readonly OpenedFolder[] = [];

  const use = (
    request: FileRequest,
    data?: string | Uint8Array,
  ): Promise<{ json: FileAnswer; bytes: Buffer }> =>
    new Promise((resolve, reject) => {
      const id = ++used;
      waiting.set(id, { answer: (frame) => resolve(partsOf<FileAnswer>(frame)), fail: reject });
      sendFrame(stream, ToRunner.files, id, withBytes(request, data));
    });

  return {
    files: {
      read: async (path) => {
        assertOpen(`reading ${path}`);
        const { json, bytes } = await use({ use: "read", path });
        return json.found === true ? bytes : null;
      },
      write: async (path, data) => {
        assertOpen(`writing ${path}`);
        await use({ use: "write", path }, data);
      },
      list: async (path) => {
        assertOpen(`listing ${path}`);
        return (await use({ use: "list", path })).json.entries ?? [];
      },
      remove: async (path) => {
        if (isClosed()) return await removeLeftover(path, folders);
        assertOpen(`removing ${path}`);
        await use({ use: "remove", path });
      },
    },
    openFolder: async (folder) => {
      assertOpen(
        "temporary" in folder ? `making a folder for ${folder.temporary}` : `opening ${folder.dir}`,
      );
      const { json } = await use({ use: "openFolder", folder });
      folders = json.folders ?? folders;
      return json.path!;
    },
    receive: (frame) => {
      const asked = waiting.get(frame.process);
      waiting.delete(frame.process);
      if (frame.type === ToEngine.filesDone) asked?.answer(frame);
      else asked?.fail(errorOf(frame));
    },
    lose: (error) => {
      for (const asked of waiting.values()) asked.fail(error);
      waiting.clear();
    },
  };
}

type OpenedRemotely = { readonly execution: RunnerExecution; readonly clone: ClonePlace | null };

async function openUnit(
  session: ClientHttp2Session,
  place: UnitPlace,
  headers: OutgoingHttpHeaders = {},
): Promise<OpenedRemotely> {
  const { unit } = place;
  const lost = (): RunnerError =>
    new RunnerError("lost", `The connection to the runner of ${unit.kind} ${unit.id} was lost.`);
  const stream = requestOn(session, { ":method": "POST", ":path": UNIT_PATH, ...headers }, lost);
  const answered = await headersOf(stream, lost);
  const { user, clone } = JSON.parse(
    decodeURIComponent(String(answered[OPENED_UNIT_HEADER])),
  ) as OpenedUnit;

  return await new Promise((resolve, reject) => {
    const processes = new Map<number, RemoteProcess>();
    const relays: Promise<UnitRelay>[] = [];
    let closing = false;
    let sayClosed: () => void = () => {};
    const closed = new Promise<void>((done) => (sayClosed = done));
    const assertOpen = (refused: string): void => {
      if (closing) throw new Error(`${unit.kind} ${unit.id} is over; not ${refused}.`);
      if (!stream.writable) throw lost();
    };
    const { receive, lose, files, openFolder } = remoteFiles({
      stream,
      assertOpen,
      isClosed: () => closing,
      removeLeftover: async (path, folders) => {
        await closed;
        await ask(session, "POST", LEFTOVER_PATH, { user, path, folders });
      },
    });

    const execution: Omit<RunnerExecution, "env"> = {
      start: (command) => {
        assertOpen(`starting ${command.file}`);
        const id = processes.size + 1;
        const started = remoteProcess(stream, id, command);
        processes.set(id, started);
        return started.process;
      },
      files,
      openFolder,
      openRelay: async (targets) => {
        assertOpen("opening a relay");
        const opening = openRelay(session, targets, lost);
        relays.push(opening);
        const relay = await opening;
        if (closing) await relay.close();
        assertOpen("opening a relay");
        return relay;
      },
      close: async () => {
        closing = true;
        stream.end();
        const relaysClosed = relays.map((opening) =>
          opening.then(
            (relay) => relay.close(),
            () => {},
          ),
        );
        await Promise.all([closed, ...relaysClosed]);
      },
    };

    stream.on("close", () => {
      reject(lost());
      for (const started of processes.values()) started.lose();
      lose(lost());
      sayClosed();
    });
    readFrames(stream, (frame) => {
      switch (frame.type) {
        case ToEngine.opened:
          return resolve({ execution: { ...execution, env: bodyOf<PlaceEnv>(frame) }, clone });
        case ToEngine.closed:
          return sayClosed();
        case ToEngine.refused:
          reject(errorOf(frame));
          return void stream.end();
        case ToEngine.filesDone:
        case ToEngine.filesFailed:
          return receive(frame);
        default:
          processes.get(frame.process)?.receive(frame);
      }
    });
    sendFrame(stream, ToRunner.open, 0, JSON.stringify({ unit, workspace: place.workspace }));
  });
}

async function openClone(
  session: ClientHttp2Session,
  place: UnitPlace,
  headers: OutgoingHttpHeaders,
): Promise<CloneExecution> {
  const { execution, clone } = await openUnit(session, place, headers);
  return { execution, ...clone! };
}

async function sayHello(session: ClientHttp2Session, engine: string): Promise<Hello> {
  const stream = session.request({ ":path": HELLO_PATH, [ENGINE_HEADER]: engine });
  return JSON.parse(await text(stream)) as Hello;
}

const MAX_NAMES = 10;
const NOT_IN_A_NAME = /[^\w .-]/g;

function namesIn(missing: unknown): string[] {
  if (!Array.isArray(missing)) return [];
  return missing
    .slice(0, MAX_NAMES)
    .map((name) => String(name).replaceAll(NOT_IN_A_NAME, "").slice(0, 60));
}

function memoryKillsIn(said: unknown): MemoryKills | null {
  const { kills, limitBytes } = (said ?? {}) as Partial<Record<keyof MemoryKills, unknown>>;
  if (!Number.isSafeInteger(kills)) return null;
  return {
    kills: kills as number,
    limitBytes: Number.isSafeInteger(limitBytes) ? (limitBytes as number) : null,
  };
}

/** Start a connection to a runner, which proves on both sides that they have the key. */
export function openSession({
  host,
  port,
  key,
}: Pick<RunnerAddress, "host" | "port" | "key">): ClientHttp2Session {
  return connect(`https://${host}:${port}`, {
    ...CONNECTION_OPTIONS,
    pskCallback: () => ({ psk: key, identity: "phoebe-engine" }),
    checkServerIdentity: refuseCertificate,
    rejectUnauthorized: true,
  });
}

/**
 * Connect to a runner and check that it has the key and is new enough. Rejects
 * with a {@link RunnerError} when it cannot be used.
 */
export async function connectToRunner(address: RunnerAddress): Promise<RunnerConnection> {
  const { host, port, key, oldestRunner = OLDEST_RUNNER } = address;
  const { silenceMs = SILENCE_MS, connectMs = CONNECT_MS } = address;
  const where = `${host}:${port}`;
  let cause: Error | null = null;
  let connected = false;

  const engine = randomUUID();
  const session = openSession({ host, port, key });
  session.on("error", (error: Error) => (cause ??= error));
  watchForSilence(session, silenceMs, () => {
    cause = new Error(`nothing was heard from it for ${silenceMs / 1000} seconds`);
    session.destroy();
  });
  const tooSlow = setTimeout(() => {
    cause ??= new Error(`it took longer than ${connectMs / 1000} seconds`);
    session.destroy();
  }, connectMs);
  session.on("close", () => clearTimeout(tooSlow));
  const lost = new Promise<RunnerError>((resolve) => {
    session.on("close", () => {
      if (!connected) return resolve(whyNotConnected(where, cause));
      const why = cause === null ? "" : `: ${cause.message}`;
      resolve(
        new RunnerError("lost", `The connection to the runner at ${where} was lost${why}.`, {
          cause,
        }),
      );
    });
  });

  let hello: Hello;
  try {
    hello = await sayHello(session, engine);
  } catch {
    session.destroy();
    throw await lost;
  }
  if (!(hello.version >= oldestRunner)) {
    session.destroy();
    throw new RunnerError(
      "too-old",
      `The runner at ${where} is version ${hello.version}, and this engine needs version ` +
        `${oldestRunner} or newer.`,
    );
  }
  const missing = namesIn(hello.missing);
  if (missing.length > 0) {
    session.destroy();
    throw new RunnerError("image", imageProblem(missing));
  }
  if (hello.stopping === true) {
    session.destroy();
    throw new RunnerError("stopping", `The runner at ${where} is stopping.`);
  }
  let notice: ClientHttp2Stream;
  try {
    notice = requestOn(session, { ":path": STOPPING_PATH });
    await headersOf(notice);
  } catch {
    session.destroy();
    throw await lost;
  }
  connected = true;
  const keepAlive = startKeepAlive({ host, port, key, engine, silenceMs });
  const keepAliveStopped = lost.then(() => keepAlive.stop());
  try {
    await Promise.race([keepAlive.held, lost]);
  } catch (error) {
    session.destroy();
    throw error;
  }
  clearTimeout(tooSlow);
  return {
    start: typeof hello.start === "string" ? hello.start : null,
    openUnit: async (place) => (await openUnit(session, place)).execution,
    openNewClone: (place, id) => openClone(session, place, { [NEW_CLONE_HEADER]: id }),
    openKeptClone: (place, id) => openClone(session, place, { [KEPT_CLONE_HEADER]: id }),
    listClones: async () => (await ask(session, "GET", CLONES_PATH)) as ListedClone[],
    removeClone: async (id) => void (await ask(session, "DELETE", clonePath(id))),
    pushToRepository: () => openGitStream(session, REPOSITORY_PATH),
    fetchFromClone: (id) => openGitStream(session, clonePath(id)),
    madeFrom: hello.madeFrom ?? null,
    stopping: new Promise((resolve) => notice.once("data", () => resolve())),
    lost,
    isThere: () =>
      new Promise((resolve) => {
        if (session.closed || session.destroyed) return resolve(false);
        void lost.then(() => resolve(false));
        session.ping((error) => resolve(error === null));
      }),
    memoryKills: async () => memoryKillsIn(await ask(session, "GET", MEMORY_PATH)),
    close: async () => {
      session.destroy();
      await keepAliveStopped;
    },
  };
}
