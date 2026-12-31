import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, get, type IncomingMessage, type RequestListener } from "node:http";
import { createSecureServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { buffer, text } from "node:stream/consumers";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { openAgentRelay } from "../agent-relay.ts";
import type { RelayPorts } from "../execution-backend.ts";
import { openCloneStore } from "./clone-store.ts";
import { connectToRunner, type RunnerConnection, type RunnerExecution } from "./connect.ts";
import {
  bodyOf,
  CALL_HEADER,
  CALL_PATH,
  CONNECTION_OPTIONS,
  MAX_CALLS_PER_RUN,
  OPENED_UNIT_HEADER,
  readFrames,
  RELAY_PATH,
  RUNNER_VERSION,
  sendFrame,
  ToEngine,
  ToRunner,
  type Listen,
  type OpenedUnit,
} from "./protocol.ts";
import { runnerDir } from "./runner-test-kit.ts";
import { startRunner, type Runner } from "./serve.ts";

const HOST = "127.0.0.1";
const PLACE = { unit: { kind: "issues", id: "issue:7" }, workspace: "scratch" } as const;

type Unit = {
  readonly execution: RunnerExecution;
  readonly connection: RunnerConnection;
  readonly runner: Runner;
  readonly log: string[];
};

async function openUnit(): Promise<Unit> {
  const key = randomBytes(32);
  const log: string[] = [];
  const runner = await startRunner({
    key,
    port: 0,
    log: (line) => log.push(line),
    clones: openCloneStore(runnerDir()),
  });
  onTestFinished(() => runner.close());
  const connection = await connectToRunner({ host: HOST, port: runner.port, key });
  onTestFinished(() => connection.close());
  return { execution: await connection.openUnit(PLACE), connection, runner, log };
}

async function listener(answer: RequestListener): Promise<number> {
  const server = createServer(answer);
  server.listen(0, HOST);
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
}

const saying = (said: string): Promise<number> => listener((_request, reply) => reply.end(said));

async function call(port: number | undefined, path = "/"): Promise<IncomingMessage> {
  const request = get({ host: HOST, port, path, agent: false });
  request.on("error", () => {});
  const [reply] = (await once(request, "response")) as [IncomingMessage];
  return reply;
}

const said = async (port: number | undefined, path?: string): Promise<string> =>
  await text(await call(port, path));

const expectClosed = (port: number | undefined): Promise<void> =>
  expect(call(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });

async function socketTo(port: number | undefined): Promise<Socket> {
  const socket = connect({ host: HOST, port: port!, allowHalfOpen: true });
  onTestFinished(() => void socket.destroy());
  socket.on("error", () => {});
  await once(socket, "connect");
  return socket;
}

function signal(): { readonly given: Promise<void>; readonly give: () => void } {
  let give = (): void => {};
  const given = new Promise<void>((done) => (give = done));
  return { given, give };
}

describe("an agent's relay", () => {
  test("a process in the unit reaches each target, until it exits", async () => {
    const { execution } = await openUnit();
    const urls = {
      model: `http://${HOST}:${await saying("from the model")}`,
      mcp: `http://${HOST}:${await listener((request, reply) => reply.end(request.url))}/mcp`,
    };
    const relay = await openAgentRelay(execution, urls);
    const [model, mcp] = [relay.urlFor("model"), relay.urlFor("mcp")];
    expect(model).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(mcp).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(new Set([model, mcp, urls.model, urls.mcp]).size).toBe(4);

    const script = `for (const url of process.argv.slice(1)) {
      console.log(await (await fetch(url)).text());
    }`;
    const agent = relay.start({
      file: process.execPath,
      args: ["--input-type=module", "-e", script, model, mcp],
      cwd: tmpdir(),
      env: {},
    });
    let output = "";
    agent.stdout.on("data", (chunk) => (output += chunk.toString()));
    await new Promise((done) => void agent.on("close", done));
    expect(output).toBe("from the model\n/mcp\n");
    await expect
      .poll(async () => await call(Number(new URL(model).port)).catch(({ code }) => code as string))
      .toBe("ECONNREFUSED");
    await expectClosed(Number(new URL(mcp).port));
  });

  test("two runs of one unit have their own ports, and closing one cuts its calls alone", async () => {
    const { execution } = await openUnit();
    const cut: string[] = [];
    const model = await listener((request, reply) => {
      reply.on("close", () => cut.push(request.url!));
      reply.write("started");
    });
    const over = await execution.openRelay({ model });
    const going = await execution.openRelay({ model });
    expect(over.ports.model).not.toBe(going.ports.model);
    const replies = [
      await call(over.ports.model, "/over"),
      await call(going.ports.model, "/going"),
    ];
    for (const reply of replies) await once(reply, "data");

    const failure = once(replies[0]!, "error");
    await over.close();
    expect(await failure).toMatchObject([{ code: "ECONNRESET" }]);
    await expect.poll(() => cut).toEqual(["/over"]);
    await expectClosed(over.ports.model);
    expect((await call(going.ports.model)).statusCode).toBe(200);
  });

  test.each<[string, (unit: Unit) => Promise<void>]>([
    ["the unit closes", ({ execution }) => execution.close()],
    ["the connection is lost", ({ connection }) => connection.close()],
  ])("ends when %s", async (_when, end) => {
    const unit = await openUnit();
    const cut = signal();
    const model = await listener((_request, reply) => {
      reply.on("close", cut.give);
      reply.write("started");
    });
    const relay = await unit.execution.openRelay({ model });
    const reply = await call(relay.ports.model);
    reply.on("error", () => {});
    await end(unit);
    await cut.given;
    await expect
      .poll(async () => await call(relay.ports.model).catch(({ code }) => code as string))
      .toBe("ECONNREFUSED");
    await expect(unit.execution.openRelay({ model })).rejects.toThrow();
  });

  test("that is still opening when the unit closes is over before the close is", async () => {
    const { execution } = await openUnit();
    let refused: unknown;
    execution.openRelay({ model: await saying("never asked") }).catch((error) => (refused = error));
    await execution.close();
    expect(refused).toBeInstanceOf(Error);
  });

  test("a runner cannot name a target, only one of the ports it was asked for", async () => {
    const key = randomBytes(32);
    const reached: string[] = [];
    const targetNamed = (name: string): Promise<number> =>
      listener((_request, reply) => {
        reached.push(name);
        reply.end();
      });
    const [mcp, secret] = [await targetNamed("mcp"), await targetNamed("secret")];
    const asked: unknown[] = [];
    const callsOpened: unknown[] = [];
    const openedUnit: OpenedUnit = { user: null, clone: null };
    const server = createSecureServer({ ...CONNECTION_OPTIONS, pskCallback: () => key });
    const sessions: ServerHttp2Session[] = [];
    server.on("session", (session) => sessions.push(session));
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      stream.on("error", () => {});
      stream.respond({
        ":status": 200,
        [OPENED_UNIT_HEADER]: encodeURIComponent(JSON.stringify(openedUnit)),
      });
      const path = headers[":path"];
      if (path === CALL_PATH) {
        callsOpened.push(headers[CALL_HEADER]);
        stream.end("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        stream.resume();
      } else if (path === RELAY_PATH) {
        readFrames(stream, (frame) => {
          expect(frame.type).toBe(ToRunner.listen);
          asked.push(bodyOf<Listen>(frame));
          sendFrame(stream, ToEngine.listening, 0, JSON.stringify({ ports: [1] }));
          for (const [id, portIndex] of Object.entries([secret, 1, -1, "model", "mcp", null, 0])) {
            const named = {
              id,
              portIndex,
              port: secret,
              target: "model",
              host: HOST,
              url: `http://${HOST}:${secret}`,
            };
            sendFrame(stream, ToEngine.call, secret, JSON.stringify(named));
          }
        });
      } else if (path === "/hello") stream.end(JSON.stringify({ version: RUNNER_VERSION }));
      else sendFrame(stream, ToEngine.opened, 0, "{}");
    });
    server.listen(0, HOST);
    await once(server, "listening");
    onTestFinished(() => {
      for (const session of sessions) session.destroy();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const connection = await connectToRunner({ host: HOST, port, key });
    onTestFinished(() => connection.close());

    await (await connection.openUnit(PLACE)).openRelay({ mcp });
    await expect.poll(() => reached).toEqual(["mcp"]);
    expect(callsOpened).toEqual(["6"]);
    expect(asked).toEqual([{ count: 1 }]);
  });
});

describe("a call through the relay", () => {
  async function relayTo(targets: RelayPorts): Promise<RelayPorts> {
    return (await (await openUnit()).execution.openRelay(targets)).ports;
  }

  test("gets each part of a streamed reply as it is sent", async () => {
    let sendMore = (): void => {};
    const model = await listener((_request, reply) => {
      reply.write("one");
      sendMore = () => reply.end("two");
    });
    const reply = await call((await relayTo({ model })).model);
    expect(String((await once(reply, "data"))[0])).toBe("one");
    sendMore();
    expect(await text(reply)).toBe("two");
  });

  test("does not wait for callers that stopped reading, who still get all of their reply", async () => {
    const large = randomBytes(8 * 1024 * 1024);
    const model = await listener((request, reply) => {
      reply.end(request.url === "/large" ? large : "small");
    });
    const mcp = await saying("a tool's answer");
    const ports = await relayTo({ model, mcp });
    const stalled = await Promise.all(
      Array.from({ length: 20 }, () => call(ports.model, "/large")),
    );
    await new Promise((done) => setTimeout(done, 200));
    expect(await said(ports.model)).toBe("small");
    expect(await said(ports.mcp)).toBe("a tool's answer");
    for (const reply of stalled) expect((await buffer(reply)).equals(large)).toBe(true);
  });

  test("carries a large request, and the reply to a caller that has ended its side", async () => {
    const model = await listener((request, reply) => {
      void buffer(request).then((body) => reply.end(`got ${body.length}`));
    });
    const socket = await socketTo((await relayTo({ model })).model);
    const body = Buffer.alloc(5_000_000, "x");
    socket.write(
      `POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    socket.write(body);
    expect(await text(socket)).toContain("got 5000000");
    socket.end();
  });

  test("a reply that its target breaks off does not look whole", async () => {
    const model = await listener((_request, reply) => {
      reply.write("half");
      setTimeout(() => reply.destroy(), 20);
    });
    const reply = await call((await relayTo({ model })).model);
    await expect(text(reply)).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("a caller that reads until the end is told when its reply was cut short", async () => {
    const model = await listener((request) => {
      request.socket.write("half");
      setTimeout(() => request.socket.resetAndDestroy(), 20);
    });
    const socket = await socketTo((await relayTo({ model })).model);
    socket.write("GET / HTTP/1.0\r\n\r\n");
    await expect(text(socket)).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("a caller that leaves ends the call at its target", async () => {
    const left = signal();
    const model = await listener((_request, reply) => {
      reply.on("close", left.give);
      reply.write("started");
    });
    const reply = await call((await relayTo({ model })).model);
    reply.on("error", () => {});
    reply.destroy();
    await left.given;
  });

  test("a target that is not there fails the call and not the connection", async () => {
    const gone = createServer();
    gone.listen(0, HOST);
    await once(gone, "listening");
    const { port: model } = gone.address() as AddressInfo;
    gone.close();
    const ports = await relayTo({ model, mcp: await saying("still here") });
    await expect(call(ports.model)).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(await said(ports.mcp)).toBe("still here");
  });

  test("thousands of failed calls do not cost the engine its connection", async () => {
    const model = await listener((request) => request.socket.resetAndDestroy());
    const ports = await relayTo({ model, mcp: await saying("still here") });
    for (let round = 0; round < 60; round += 1) {
      await Promise.allSettled(Array.from({ length: 50 }, () => call(ports.model)));
    }
    expect(await said(ports.mcp)).toBe("still here");
  });

  test("is refused while its run has too many open, and other runs are not affected", async () => {
    const { execution, log } = await openUnit();
    let open = 0;
    const model = await listener((request, reply) => {
      if (request.url === "/quick") return void reply.end("quick");
      open += 1;
      reply.write("held");
    });
    const [busy, other] = [
      await execution.openRelay({ model, mcp: model }),
      await execution.openRelay({ model }),
    ];
    const held = await Promise.all(
      Array.from({ length: MAX_CALLS_PER_RUN }, (_, n) =>
        call(n % 2 === 0 ? busy.ports.model : busy.ports.mcp, "/held"),
      ),
    );
    for (const reply of held) reply.on("error", () => {});
    expect(open).toBe(MAX_CALLS_PER_RUN);
    await expect(call(busy.ports.model, "/quick")).rejects.toMatchObject({ code: "ECONNRESET" });
    await expect(call(busy.ports.mcp, "/quick")).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(await said(other.ports.model, "/quick")).toBe("quick");
    expect(log.filter((line) => line.includes("Refusing more"))).toHaveLength(1);

    held[0]!.destroy();
    await expect
      .poll(async () => await said(busy.ports.model, "/quick").catch(() => "refused"))
      .toBe("quick");
  });
});
