import { createSecureServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type {
  ExecutionBackend,
  UnitCommand,
  UnitExecution,
  UnitOutput,
  UnitPlace,
  UnitProcess,
} from "../execution-backend.ts";
import { createLocalBackend } from "../local-backend.ts";
import { createWaitingCalls, serveCall, serveRelay } from "./serve-relay.ts";
import {
  bodyOf,
  CALL_PATH,
  CONNECTION_OPTIONS,
  HELLO_PATH,
  readFrames,
  RELAY_PATH,
  RUNNER_VERSION,
  sendFrame,
  sentError,
  SILENCE_MS,
  ToEngine,
  ToRunner,
  UNIT_PATH,
  type Hello,
  type ProcessEnd,
} from "./protocol.ts";
import { watchForSilence } from "./silence.ts";

const IN_MEMORY_DIR = "/dev/shm";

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
};

/** A runner that is listening. */
export type Runner = {
  readonly port: number;
  /** Take no more connections, drop those there are, and stop everything they started. */
  close(): Promise<void>;
};

type ServedUnit = { stop(): Promise<void> };

function serveUnit(stream: ServerHttp2Stream, backend: ExecutionBackend): ServedUnit {
  const processes = new Map<number, UnitProcess>();
  const running = new Set<number>();
  const paused = new Set<Readable>();
  let execution: UnitExecution | null = null;
  let over = false;
  let closed = false;

  const stop = async (): Promise<void> => {
    over = true;
    await execution?.close();
  };
  const endOnceAllIsSaid = (): void => {
    if (closed && running.size === 0) stream.end();
  };

  const open = async (place: UnitPlace): Promise<void> => {
    const opened = await backend.openUnit(place);
    if (over) return await opened.close();
    execution = opened;
    sendFrame(stream, ToEngine.opened, 0);
  };

  const forward = (type: number, id: number, output: UnitOutput): void => {
    output.on("data", (chunk) => {
      if (sendFrame(stream, type, id, Buffer.from(chunk))) return;
      if (!(output instanceof Readable)) return;
      output.pause();
      paused.add(output);
    });
  };
  stream.on("drain", () => {
    for (const output of paused) output.resume();
    paused.clear();
  });

  const start = (id: number, command: UnitCommand): void => {
    if (execution === null) throw new Error("The unit is not open.");
    const child = execution.start({ ...command, stderr: "pipe" });
    processes.set(id, child);
    running.add(id);
    const ended = (code: number | null, signal: NodeJS.Signals | null): string =>
      JSON.stringify({ code, signal } satisfies ProcessEnd);
    child.stdin.on("error", () => {});
    forward(ToEngine.stdout, id, child.stdout);
    forward(ToEngine.stderr, id, child.stderr);
    child.on("error", (error) => sendFrame(stream, ToEngine.error, id, sentError(error)));
    child.on("exit", (...end) => sendFrame(stream, ToEngine.exit, id, ended(...end)));
    child.on("close", (...end) => {
      sendFrame(stream, ToEngine.close, id, ended(...end));
      running.delete(id);
      endOnceAllIsSaid();
    });
  };

  readFrames(stream, (frame) => {
    const { type, process: id, body } = frame;
    const child = processes.get(id);
    switch (type) {
      case ToRunner.open:
        void (async () => await open(bodyOf<UnitPlace>(frame)))().catch((error: unknown) => {
          sendFrame(stream, ToEngine.refused, 0, sentError(error));
        });
        break;
      case ToRunner.start:
        try {
          start(id, bodyOf<UnitCommand>(frame));
        } catch (error) {
          sendFrame(stream, ToEngine.error, id, sentError(error));
        }
        break;
      case ToRunner.input:
        child?.stdin.write(body.toString("utf8"));
        break;
      case ToRunner.inputEnd:
        child?.stdin.end();
        break;
      case ToRunner.kill:
        child?.kill(body.toString("utf8") === "SIGKILL" ? "SIGKILL" : "SIGTERM");
        break;
      case ToRunner.drop:
        (body.toString("utf8") === "stdout" ? child?.stdout : child?.stderr)?.destroy();
        break;
    }
  });
  stream.on("end", () => {
    void stop().then(() => {
      sendFrame(stream, ToEngine.closed, 0);
      closed = true;
      endOnceAllIsSaid();
    });
  });
  return { stop };
}

function answer(stream: ServerHttp2Stream, status: number, body: object): void {
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(JSON.stringify(body));
}

/**
 * Listen for the engine and carry out unit work for it. A unit belongs to the
 * connection that opened it, and is stopped when that connection is gone.
 * Commands run as the runner's own user. Output that has to be collected before
 * it is sent is kept in memory, so that none of it is written to disk.
 */
export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { key, log, silenceMs = SILENCE_MS } = options;
  const backend = createLocalBackend({ stdoutDir: IN_MEMORY_DIR });
  const sessions = new Set<ServerHttp2Session>();
  const units = new Set<ServedUnit>();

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
      const unit = serveUnit(stream, backend);
      units.add(unit);
      stream.on("close", () => void unit.stop().then(() => units.delete(unit)));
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
      await Promise.all([...units].map((unit) => unit.stop()));
    },
  };
}
