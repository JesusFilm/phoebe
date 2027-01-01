import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { connect as connectTcp, createServer, type AddressInfo, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { connect as connectTls } from "node:tls";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { describeExecutionBackend } from "../execution-backend-suite.ts";
import { openCloneStore } from "./clone-store.ts";
import { connectToRunner } from "./connect.ts";
import { parseRunnerKey, RUNNER_VERSION } from "./protocol.ts";
import {
  closed,
  connected,
  expectGone,
  failure,
  firstOutput,
  HOST,
  isRunning,
  LEAVES_A_CHILD,
  MAIN,
  PLACE,
  runMain,
  runnerDir,
  startIn,
  tempDir,
} from "./runner-test-kit.ts";
import { startRunner, startRunnerWithoutUnits, type Runner, type RunnerOptions } from "./serve.ts";

async function runnerFor(
  key: Buffer,
  opts: Partial<RunnerOptions> = {},
): Promise<Runner & { readonly log: string[] }> {
  const log: string[] = [];
  const runner = await startRunner({
    key,
    port: 0,
    log: (line) => log.push(line),
    clones: openCloneStore(runnerDir()),
    ...opts,
  });
  onTestFinished(() => runner.close());
  return { ...runner, log };
}

async function runnerInOwnProcess(key: Buffer, silenceMs: number): Promise<number> {
  const script = `
    const { startRunner } = await import(${JSON.stringify(join(dirname(MAIN), "serve.ts"))});
    const { openCloneStore } = await import(${JSON.stringify(join(dirname(MAIN), "clone-store.ts"))});
    const runner = await startRunner({
      key: Buffer.from("${key.toString("hex")}", "hex"),
      port: 0,
      log: () => {},
      clones: openCloneStore(${JSON.stringify(runnerDir())}),
      silenceMs: ${silenceMs},
    });
    console.log(runner.port);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  return Number((await once(child.stdout, "data"))[0]);
}

type Relay = { readonly port: number; readonly connections: () => number; goSilent(): void };

async function relayTo(port: number): Promise<Relay> {
  const sockets: Socket[] = [];
  let connections = 0;
  const server = createServer((near) => {
    connections += 1;
    const far = connectTcp(port, HOST);
    for (const [from, to] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.push(from);
      from.on("error", () => {});
      from.on("close", () => to.destroy());
      from.pipe(to);
    }
  });
  await new Promise<void>((done) => server.listen(0, HOST, done));
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    goSilent: () => {
      for (const socket of sockets) {
        socket.unpipe();
        socket.pause();
      }
    },
  };
}

describe.skipIf(process.platform !== "linux")("on Linux, where a runner runs", () => {
  describeExecutionBackend("runner", { childInOwnSession: "escapes" }, async () => {
    const key = randomBytes(32);
    const { port } = await runnerFor(key);
    return { backend: await connected({ port, key }), cwd: tempDir() };
  });
});

describe("connecting to a runner", () => {
  test("a wrong key is refused, and the runner goes on for the right one", async () => {
    const key = randomBytes(32);
    const { port, log } = await runnerFor(key);
    await expect(connectToRunner({ host: HOST, port, key: randomBytes(32) })).rejects.toMatchObject(
      { name: "RunnerError", problem: "key" },
    );
    expect(log.join("\n")).toContain("did not prove it has the key");
    expect(log.join("\n")).not.toContain("The engine connected");
    await connected({ port, key });
  });

  test("a client with no key is refused", async () => {
    const { port, log } = await runnerFor(randomBytes(32));
    const socket = connectTls({
      host: HOST,
      port,
      ALPNProtocols: ["h2"],
      rejectUnauthorized: false,
    });
    await new Promise((done) => socket.on("error", done));
    expect(log.join("\n")).not.toContain("The engine connected");
  });

  test.each(["1", "0"])(
    "a server that shows a certificate is refused with NODE_TLS_REJECT_UNAUTHORIZED=%s",
    async (rejectUnauthorized) => {
      vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", rejectUnauthorized);
      onTestFinished(() => void vi.unstubAllEnvs());
      const dir = tempDir();
      const [keyFile, certFile] = [join(dir, "key.pem"), join(dir, "cert.pem")];
      const request = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1";
      execFileSync(
        "openssl",
        [...request.split(" "), "-subj", "/CN=runner", "-keyout", keyFile, "-out", certFile],
        { stdio: "ignore" },
      );
      let asked = false;
      const certificate = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
      const server = createSecureServer(certificate, (_request, response) => {
        asked = true;
        response.end(JSON.stringify({ version: RUNNER_VERSION }));
      });
      await new Promise<void>((done) => server.listen(0, HOST, done));
      onTestFinished(() => void server.close());
      const { port } = server.address() as AddressInfo;
      await expect(connectToRunner({ host: HOST, port, key: randomBytes(32) })).rejects.toThrow(
        "certificate",
      );
      expect(asked).toBe(false);
    },
  );

  test("a runner older than the engine names is refused", async () => {
    const key = randomBytes(32);
    const { port } = await runnerFor(key);
    await expect(
      connectToRunner({ host: HOST, port, key, oldestRunner: RUNNER_VERSION + 1 }),
    ).rejects.toMatchObject({
      problem: "too-old",
      message: expect.stringContaining(
        `is version ${RUNNER_VERSION}, and this engine needs version ${RUNNER_VERSION + 1} or newer`,
      ),
    });
  });

  test("a runner newer than the engine names is accepted", async () => {
    const key = randomBytes(32);
    const { port } = await runnerFor(key);
    const connection = await connected({ port, key, oldestRunner: RUNNER_VERSION - 1 });
    const execution = await connection.openUnit(PLACE);
    expect(await closed(startIn(execution, "exit 3"))).toBe(3);
  });

  test("a runner names its start, which is another one each time it starts", async () => {
    const key = randomBytes(32);
    const [first, second] = [await runnerFor(key), await runnerFor(key)];
    const starts: (string | null)[] = [];
    for (const { port } of [first, first, second]) {
      starts.push((await connected({ port, key })).start);
    }
    expect(starts[0]).toEqual(expect.any(String));
    expect(starts[1]).toBe(starts[0]);
    expect(starts[2]).not.toBe(starts[0]);
  });

  test("a runner says how many processes were killed for memory, if it can tell", async () => {
    const key = randomBytes(32);
    let kills = 1;
    const memoryKills = () => ({ kills: kills++, limitBytes: 1024 });
    const { port } = await runnerFor(key, { memoryKills });
    const connection = await connected({ port, key });
    expect(await connection.memoryKills()).toEqual({ kills: 1, limitBytes: 1024 });
    expect(await connection.memoryKills()).toEqual({ kills: 2, limitBytes: 1024 });
    const silent = await runnerFor(key);
    expect(await (await connected({ port: silent.port, key })).memoryKills()).toBeNull();
  });

  test("a runner in an image that lacks something stays up to say so", async () => {
    const key = randomBytes(32);
    const missing = ["git", "the group node", "\u001b[31m`x`\n"];
    const runner = await startRunnerWithoutUnits({ key, port: 0, log: () => {}, missing });
    onTestFinished(() => runner.close());
    for (let tries = 0; tries < 2; tries += 1) {
      await expect(connectToRunner({ host: HOST, port: runner.port, key })).rejects.toMatchObject({
        problem: "image",
        message: "The image of this tenant's container lacks git, the group node, 31mx.",
      });
    }
  });

  test("a port nobody listens on is told apart from a wrong key", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key);
    await runner.close();
    await expect(connectToRunner({ host: HOST, port: runner.port, key })).rejects.toMatchObject({
      problem: "unreachable",
    });
  });

  test("a runner that accepts and never answers is given up on", async () => {
    const server = createServer((socket) => void socket.on("error", () => {}));
    await new Promise<void>((done) => server.listen(0, HOST, done));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    await expect(
      connectToRunner({ host: HOST, port, key: randomBytes(32), silenceMs: 300 }),
    ).rejects.toMatchObject({ problem: "unreachable" });
  });

  test("a try to connect ends in time, however long silence is allowed to last", async () => {
    const server = createServer((socket) => void socket.on("error", () => {}));
    await new Promise<void>((done) => server.listen(0, HOST, done));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    await expect(
      connectToRunner({ host: HOST, port, key: randomBytes(32), connectMs: 100 }),
    ).rejects.toMatchObject({
      problem: "unreachable",
      message: expect.stringContaining("longer than 0.1 seconds"),
    });
  });

  test("units share one connection, beside the one that keeps the engine heard", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key);
    const relay = await relayTo(runner.port);
    const connection = await connected({ port: relay.port, key });
    const units = await Promise.all([connection.openUnit(PLACE), connection.openUnit(PLACE)]);
    expect(relay.connections()).toBe(2);
    const codes = units.map((unit) => closed(startIn(unit, "exit 0")));
    expect(await Promise.all(codes)).toEqual([0, 0]);
    expect(relay.connections()).toBe(2);
  });

  test.each(["", "abc", "g".repeat(64)])("%j is not a key", (text) => {
    expect(() => parseRunnerKey(text)).toThrow("must be 64 hexadecimal digits");
  });
});

describe("losing the connection", () => {
  test("the engine treats a runner it hears nothing from as lost", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key);
    const relay = await relayTo(runner.port);
    const connection = await connected({ port: relay.port, key, silenceMs: 400 });
    const execution = await connection.openUnit(PLACE);
    const child = startIn(execution, "echo up; sleep 60");
    const failed = failure(child);
    await firstOutput(child);
    expect(await connection.isThere()).toBe(true);
    relay.goSilent();
    expect(await connection.isThere()).toBe(false);
    expect(await failed).toMatchObject({ problem: "lost" });
    expect(await connection.lost).toMatchObject({ problem: "lost" });
    await execution.close();
    expect(() => startIn(execution, "exit 0")).toThrow("is over");
    await expect(connection.openUnit(PLACE)).rejects.toMatchObject({ problem: "lost" });
  });

  test("the runner stops what an engine it hears nothing from had started, and nothing else", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key, { silenceMs: 400 });
    const relay = await relayTo(runner.port);
    const silent = await (await connected({ port: relay.port, key })).openUnit(PLACE);
    const heard = await (await connected({ port: runner.port, key })).openUnit(PLACE);
    const lost = startIn(silent, LEAVES_A_CHILD);
    lost.on("error", () => {});
    const cutOff = Number.parseInt(await firstOutput(lost), 10);
    const kept = Number.parseInt(await firstOutput(startIn(heard, LEAVES_A_CHILD)), 10);
    expect(isRunning(cutOff)).toBe(true);
    relay.goSilent();
    await expectGone(cutOff);
    expect(isRunning(kept)).toBe(true);
    expect(runner.log.join("\n")).toContain("Heard nothing from the engine");
    await heard.close();
    await expectGone(kept);
  });

  test("a connection with nothing to say is kept", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key, { silenceMs: 300 });
    const connection = await connected({ port: runner.port, key, silenceMs: 300 });
    const execution = await connection.openUnit(PLACE);
    expect(await closed(startIn(execution, "sleep 1.2; exit 4"))).toBe(4);
  });

  test("a runner goes on for an engine whose main thread is held up", async () => {
    const key = randomBytes(32);
    const port = await runnerInOwnProcess(key, 300);
    const connection = await connected({ port, key, silenceMs: 300 });
    const execution = await connection.openUnit(PLACE);
    const child = startIn(execution, "echo up; read _; exit 4");
    await firstOutput(child);
    execFileSync("sleep", ["1.5"]);
    child.stdin.end();
    expect(await closed(child)).toBe(4);
  });

  test("a unit's commands get the runner's PATH, home and temporary folder", async () => {
    const key = randomBytes(32);
    const { port } = await runnerFor(key);
    const execution = await (await connected({ port, key })).openUnit(PLACE);
    const ask = async (env: Record<string, string>): Promise<string> =>
      await firstOutput(startIn(execution, 'echo "$PATH|$HOME|$TMPDIR"', { env }));
    const { PATH = "", HOME = "", TMPDIR = "" } = process.env;
    expect(await ask({})).toBe(`${PATH}|${HOME}|${TMPDIR}\n`);
    expect(await ask({ HOME: "/its/own" })).toBe(`${PATH}|/its/own|${TMPDIR}\n`);
  });

  test("a unit's commands get the image's variables, where they bring no value of their own", async () => {
    const key = randomBytes(32);
    const variables = { JAVA_HOME: "/opt/java", HOME: "/root", NODE_OPTIONS: "--no-such-option" };
    const { port } = await runnerFor(key, { variables });
    const execution = await (await connected({ port, key })).openUnit(PLACE);
    const ask = async (env: Record<string, string>): Promise<string> =>
      await firstOutput(
        startIn(execution, 'echo "$JAVA_HOME|$HOME|$NODE_OPTIONS|$PHOEBE_IMAGE_VARIABLES"', {
          env,
        }),
      );
    const { HOME = "" } = process.env;
    expect(await ask({})).toBe(`/opt/java|${HOME}|--no-such-option|\n`);
    expect(await ask({ JAVA_HOME: "/its/own" })).toBe(`/its/own|${HOME}|--no-such-option|\n`);
  });

  test("an engine that disconnects leaves nothing running", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key);
    const connection = await connected({ port: runner.port, key });
    const child = startIn(await connection.openUnit(PLACE), LEAVES_A_CHILD);
    child.on("error", () => {});
    const left = Number.parseInt(await firstOutput(child), 10);
    await connection.close();
    await expectGone(left);
  });
});

test("a process asked to stop just before its unit closes gets to finish", async () => {
  const key = randomBytes(32);
  const runner = await runnerFor(key);
  const connection = await connected({ port: runner.port, key });
  const execution = await connection.openUnit(PLACE);
  const child = startIn(
    execution,
    "trap 'sleep 0.2; echo saved; exit 6' TERM; echo up; while :; do sleep 0.05; done",
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  const code = closed(child);
  await firstOutput(child);
  child.kill("SIGTERM");
  await execution.close();
  expect(await code).toBe(6);
  expect(output).toBe("up\nsaved\n");
});

describe("a runner that is stopping", () => {
  const inUse = async (opts: Partial<RunnerOptions> = {}) => {
    const key = randomBytes(32);
    const runner = await runnerFor(key, opts);
    const join = () => connected({ port: runner.port, key });
    let isDone = false;
    const finish = (): Promise<void> => runner.finish().then(() => void (isDone = true));
    return { runner, join, finish, isDone: () => isDone };
  };

  test("tells every engine, and waits until the last one has left", async () => {
    const { join, finish, isDone } = await inUse();
    const [busy, idle] = [await join(), await join()];
    const unit = await busy.openUnit(PLACE);
    const finished = finish();
    await Promise.all([busy.stopping, idle.stopping]);
    await idle.close();
    await unit.close();
    const next = await busy.openUnit(PLACE);
    expect(await closed(startIn(next, "exit 3"))).toBe(3);
    await next.close();
    expect(isDone()).toBe(false);
    await busy.close();
    await finished;
  });

  test("takes no engine that was not connected", async () => {
    const { join, finish } = await inUse();
    const first = await join();
    const finished = finish();
    await first.stopping;
    await expect(join()).rejects.toMatchObject({ problem: "stopping" });
    await first.close();
    await finished;
  });

  test("does not wait when nobody is connected, and can be asked twice", async () => {
    const { runner } = await inUse();
    await Promise.all([runner.finish(), runner.finish()]);
  });

  test("an engine that is lost does not hold it up", async () => {
    const { join, finish } = await inUse({ silenceMs: 60_000 });
    const connection = await join();
    await connection.openUnit(PLACE);
    const finished = finish();
    await connection.close();
    await finished;
  });

  test("says what it was made from, when it was told", async () => {
    expect((await (await inUse({ madeFrom: "a record" })).join()).madeFrom).toBe("a record");
    expect((await (await inUse()).join()).madeFrom).toBeNull();
  });
});

describe("the runner process", () => {
  test("does not start with a malformed key, and does not repeat it", async () => {
    const runner = runMain({ PHOEBE_RUNNER_KEY: "not-a-real-key", TMPDIR: tempDir() });
    expect(await runner.exit).toBe(1);
    expect(runner.log()).toContain("must be 64 hexadecimal digits");
    expect(runner.log()).not.toContain("not-a-real-key");
  });

  test.skipIf(process.getuid?.() === 0)("does not start without root", async () => {
    const key = randomBytes(32).toString("hex");
    const runner = runMain({ PHOEBE_RUNNER_KEY: key, TMPDIR: tempDir() });
    expect(await runner.exit).toBe(1);
    expect(runner.log()).toContain("has to start as root");
  });

  test("needs nothing but Node and Phoebe's own files", () => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      expect(existsSync(file)).toBe(true);
      const source = readFileSync(file, "utf8");
      const loaded = /^(?:import|export)\s+(?!type\b)(?:[^;"]*?from\s+)?"([^"]+)"/gm;
      for (const [, name = ""] of source.matchAll(loaded)) {
        if (name.startsWith(".")) visit(resolve(dirname(file), name));
        else if (!name.startsWith("node:")) packages.add(name);
      }
    };
    visit(MAIN);
    visit(join(dirname(MAIN), "unit-host.ts"));
    visit(join(dirname(MAIN), "clean-up.ts"));
    expect([...packages]).toEqual([]);
    expect(seen.size).toBeGreaterThan(3);
  });
});
