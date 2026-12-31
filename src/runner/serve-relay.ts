import type { IncomingHttpHeaders, ServerHttp2Stream } from "node:http2";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { cut, join } from "./join.ts";
import {
  bodyOf,
  CALL_HEADER,
  MAX_CALLS_PER_RUN,
  readFrames,
  sendFrame,
  sentError,
  ToEngine,
  ToRunner,
  type ArrivedCall,
  type Listen,
  type Listening,
} from "./protocol.ts";

/** The calls of one connection that wait for the engine to open a stream for them. */
export type WaitingCalls = {
  add(socket: Socket): string;
  take(id: string): Socket | undefined;
};

export function createWaitingCalls(): WaitingCalls {
  const waiting = new Map<string, Socket>();
  let count = 0;
  return {
    add: (socket) => {
      const id = String((count += 1));
      waiting.set(id, socket);
      socket.on("close", () => waiting.delete(id));
      return id;
    },
    take: (id) => {
      const socket = waiting.get(id);
      waiting.delete(id);
      return socket;
    },
  };
}

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

/** Open the ports one agent run calls the engine on, until the relay's stream is over. */
export function serveRelay(
  stream: ServerHttp2Stream,
  waiting: WaitingCalls,
  log: (line: string) => void,
): void {
  const servers: Server[] = [];
  const calls = new Set<Socket>();
  let over = false;
  let saidFull = false;

  const accept = (portIndex: number, socket: Socket): void => {
    socket.on("error", () => {});
    if (calls.size >= MAX_CALLS_PER_RUN) {
      cut(socket);
      if (!saidFull) log(`An agent run has ${MAX_CALLS_PER_RUN} calls open. Refusing more.`);
      saidFull = true;
      return;
    }
    calls.add(socket);
    socket.on("close", () => calls.delete(socket));
    const arrived: ArrivedCall = { id: waiting.add(socket), portIndex };
    sendFrame(stream, ToEngine.call, 0, JSON.stringify(arrived));
  };

  const close = (): void => {
    over = true;
    for (const server of servers) server.close();
    for (const socket of calls) cut(socket);
  };

  const listen = async ({ count }: Listen): Promise<void> => {
    const ports: number[] = [];
    for (let index = 0; index < count && !over; index += 1) {
      const server = createServer(
        { allowHalfOpen: true, noDelay: true, pauseOnConnect: true },
        (socket) => accept(index, socket),
      );
      ports.push(await listenOnLoopback(server));
      if (over) server.close();
      else servers.push(server);
    }
    sendFrame(stream, ToEngine.listening, 0, JSON.stringify({ ports } satisfies Listening));
  };

  readFrames(stream, (frame) => {
    if (frame.type !== ToRunner.listen) return;
    listen(bodyOf<Listen>(frame)).catch((error: unknown) => {
      close();
      sendFrame(stream, ToEngine.refused, 0, sentError(error));
    });
  });
  stream.on("end", () => {
    close();
    stream.end();
  });
  stream.on("close", close);
}

/** Join the call that a stream names to that stream. A call that is gone gets an empty reply. */
export function serveCall(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  waiting: WaitingCalls,
): void {
  const id = headers[CALL_HEADER];
  const socket = typeof id === "string" ? waiting.take(id) : undefined;
  if (socket === undefined) {
    stream.resume();
    return stream.respond({ ":status": 404 }, { endStream: true });
  }
  stream.respond({ ":status": 200 });
  join(stream, socket);
}
