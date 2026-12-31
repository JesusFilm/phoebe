import { EventEmitter } from "node:events";
import { connect, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { text } from "node:stream/consumers";
import type {
  UnitCommand,
  UnitExecution,
  UnitOutput,
  UnitPlace,
  UnitProcess,
  UnitRelay,
} from "../execution-backend.ts";
import { openRelay } from "./open-relay.ts";
import {
  bodyOf,
  CONNECTION_OPTIONS,
  errorOf,
  HELLO_PATH,
  readFrames,
  RUNNER_VERSION,
  sendFrame,
  SILENCE_MS,
  ToEngine,
  ToRunner,
  UNIT_PATH,
  type Frame,
  type Hello,
  type ProcessEnd,
} from "./protocol.ts";
import { watchForSilence } from "./silence.ts";

/** Why a runner cannot be used: it does not answer, has another key, is too old, or went away. */
export type RunnerProblem = "unreachable" | "key" | "too-old" | "lost";

/** The runner cannot be used, or can no longer be. */
export class RunnerError extends Error {
  readonly problem: RunnerProblem;

  constructor(problem: RunnerProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RunnerError";
    this.problem = problem;
  }
}

/** A unit open on a runner. It has no files yet. */
export type RunnerExecution = Required<Pick<UnitExecution, "start" | "openRelay" | "close">>;

/** One engine's connection to its tenant's runner. */
export type RunnerConnection = {
  openUnit(place: UnitPlace): Promise<RunnerExecution>;
  /** Resolves once the connection is gone, with why. */
  readonly lost: Promise<RunnerError>;
  /** Drop the connection. The runner stops everything that was started over it. */
  close(): Promise<void>;
};

export type RunnerAddress = {
  readonly host: string;
  readonly port: number;
  readonly key: Buffer;
  /** The oldest runner this engine works with. */
  readonly oldestRunner?: number;
  readonly silenceMs?: number;
};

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

function openUnit(session: ClientHttp2Session, place: UnitPlace): Promise<RunnerExecution> {
  const { unit } = place;
  const connectionLost = (): RunnerError =>
    new RunnerError("lost", `The connection to the runner of ${unit.kind} ${unit.id} was lost.`);

  return new Promise((resolve, reject) => {
    if (session.destroyed) return reject(connectionLost());
    const stream = session.request({ ":method": "POST", ":path": UNIT_PATH });
    const processes = new Map<number, RemoteProcess>();
    const relays: Promise<UnitRelay>[] = [];
    let closing = false;
    let sayClosed: () => void = () => {};
    const closed = new Promise<void>((done) => (sayClosed = done));

    const assertOpen = (refused: string): void => {
      if (closing) throw new Error(`${unit.kind} ${unit.id} is over; not ${refused}.`);
    };

    const execution: RunnerExecution = {
      start: (command) => {
        assertOpen(`starting ${command.file}`);
        if (!stream.writable) throw connectionLost();
        const id = processes.size + 1;
        const started = remoteProcess(stream, id, command);
        processes.set(id, started);
        return started.process;
      },
      openRelay: async (targets) => {
        assertOpen("opening a relay");
        const opening = openRelay(session, targets, connectionLost);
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

    stream.on("error", () => {});
    stream.on("close", () => {
      reject(connectionLost());
      for (const started of processes.values()) started.lose();
      sayClosed();
    });
    readFrames(stream, (frame) => {
      if (frame.type === ToEngine.opened) resolve(execution);
      else if (frame.type === ToEngine.closed) sayClosed();
      else if (frame.type === ToEngine.refused) {
        reject(errorOf(frame));
        stream.end();
      } else processes.get(frame.process)?.receive(frame);
    });
    sendFrame(stream, ToRunner.open, 0, JSON.stringify({ unit, workspace: place.workspace }));
  });
}

async function sayHello(session: ClientHttp2Session): Promise<Hello> {
  return JSON.parse(await text(session.request({ ":path": HELLO_PATH }))) as Hello;
}

/**
 * Connect to a runner and check that it has the key and is new enough. Rejects
 * with a {@link RunnerError} when it cannot be used.
 */
export async function connectToRunner(address: RunnerAddress): Promise<RunnerConnection> {
  const { host, port, key, oldestRunner = RUNNER_VERSION, silenceMs = SILENCE_MS } = address;
  const where = `${host}:${port}`;
  let cause: Error | null = null;
  let connected = false;

  const session = connect(`https://${where}`, {
    ...CONNECTION_OPTIONS,
    pskCallback: () => ({ psk: key, identity: "phoebe-engine" }),
    checkServerIdentity: refuseCertificate,
    rejectUnauthorized: true,
  });
  session.on("error", (error: Error) => (cause ??= error));
  watchForSilence(session, silenceMs, () => {
    cause = new Error(`nothing was heard from it for ${silenceMs / 1000} seconds`);
    session.destroy();
  });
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
    hello = await sayHello(session);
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
  connected = true;
  return {
    openUnit: (place) => openUnit(session, place),
    lost,
    close: async () => {
      session.destroy();
      await lost;
    },
  };
}
