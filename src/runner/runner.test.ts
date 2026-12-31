import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { connect as connectTcp, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect as connectTls } from "node:tls";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { describeUnitProcesses } from "../execution-backend-suite.ts";
import { inShell, type UnitCommand, type UnitProcess } from "../execution-backend.ts";
import {
  connectToRunner,
  type RunnerAddress,
  type RunnerConnection,
  type RunnerExecution,
} from "./connect.ts";
import { parseRunnerKey, RUNNER_VERSION } from "./protocol.ts";
import { startRunner, type Runner, type RunnerOptions } from "./serve.ts";

const HOST = "127.0.0.1";
const PLACE = { unit: { kind: "issues", id: "issue:7" }, workspace: "scratch" } as const;
const PATH = "/usr/local/bin:/usr/bin:/bin";
const LEAVES_A_CHILD = "sleep 60 >/dev/null 2>&1 & echo $!; wait";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "phoebe-runner-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runnerFor(
  key: Buffer,
  opts: Partial<RunnerOptions> = {},
): Promise<Runner & { readonly log: string[] }> {
  const log: string[] = [];
  const runner = await startRunner({ key, port: 0, log: (line) => log.push(line), ...opts });
  onTestFinished(() => runner.close());
  return { ...runner, log };
}

async function connected(address: Omit<RunnerAddress, "host">): Promise<RunnerConnection> {
  const connection = await connectToRunner({ host: HOST, ...address });
  onTestFinished(() => connection.close());
  return connection;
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

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

const expectGone = (pid: number): Promise<void> =>
  expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);

function startIn(
  execution: RunnerExecution,
  script: string,
  opts: Partial<UnitCommand> = {},
): UnitProcess {
  return execution.start({ ...inShell(script), cwd: tmpdir(), env: { PATH }, ...opts });
}

async function firstOutput(child: UnitProcess): Promise<string> {
  return await new Promise((done) => child.stdout.on("data", (chunk) => done(chunk.toString())));
}

const failure = (child: UnitProcess): Promise<Error> =>
  new Promise((done) => child.on("error", done));

const closed = (child: UnitProcess): Promise<number | null> =>
  new Promise((done) => child.on("close", done));

describe.skipIf(process.platform !== "linux")("on Linux, where a runner runs", () => {
  describeUnitProcesses("runner", { childInOwnSession: "escapes" }, async () => {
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

  test("every unit uses the one connection", async () => {
    const key = randomBytes(32);
    const runner = await runnerFor(key);
    const relay = await relayTo(runner.port);
    const connection = await connected({ port: relay.port, key });
    const units = await Promise.all([connection.openUnit(PLACE), connection.openUnit(PLACE)]);
    const codes = units.map((unit) => closed(startIn(unit, "exit 0")));
    expect(await Promise.all(codes)).toEqual([0, 0]);
    expect(relay.connections()).toBe(1);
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
    relay.goSilent();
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

const MAIN = join(import.meta.dirname, "main.ts");

describe("the runner process", () => {
  function runMain(env: Record<string, string>) {
    const child = spawn(process.execPath, [MAIN], {
      cwd: env["TMPDIR"],
      env: { PATH, PHOEBE_RUNNER_PORT: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    onTestFinished(() => void child.kill("SIGKILL"));
    let log = "";
    const port = new Promise<number>((done) => {
      const read = (chunk: Buffer): void => {
        log += chunk.toString();
        const listening = /Listening on port (\d+)/.exec(log);
        if (listening) done(Number(listening[1]));
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
    });
    const exit = new Promise<number | null>((done) => child.on("close", done));
    return { child, port, exit, log: () => log };
  }

  test.skipIf(process.platform !== "linux")(
    "writes nothing a unit runs, reads or prints to its log or to disk",
    async () => {
      const dir = tempDir();
      const key = randomBytes(32);
      const runner = runMain({ PHOEBE_RUNNER_KEY: key.toString("hex"), TMPDIR: dir, HOME: dir });
      const connection = await connected({ port: await runner.port, key });
      const execution = await connection.openUnit(PLACE);
      const script =
        'read line; echo "out $line $SECRET $1"; echo "err $line $SECRET" >&2; read hold; exit 1';
      const run = async (opts: Partial<UnitCommand>): Promise<string> => {
        const child = startIn(execution, script, {
          args: ["-c", script, "sh", "private-argument"],
          env: { PATH, SECRET: "private-variable" },
          ...opts,
        });
        let output = "";
        child.stdout.on("data", (chunk) => (output += chunk.toString()));
        const said = new Promise((done) => child.stderr.on("data", done));
        const end = closed(child);
        child.stdin.write("private-input\n");
        await said;
        expect(readdirSync(dir)).toEqual([]);
        child.stdin.end();
        expect(await end).toBe(1);
        return output;
      };
      const expected = "out private-input private-variable private-argument\n";
      expect(await run({})).toBe(expected);
      expect(await run({ stdout: "file" })).toBe(expected);
      const missing = startIn(execution, "", { file: "private-command" });
      expect((await failure(missing)).message).toContain("ENOENT");
      const invalid = startIn(execution, "", { args: ["private-\0argument"] });
      expect((await failure(invalid)).message).toContain("null bytes");
      await execution.close();
      expect(readdirSync(dir)).toEqual([]);

      runner.child.kill("SIGTERM");
      expect(await runner.exit).toBe(0);
      expect(runner.log()).toContain("The engine connected.");
      expect(runner.log()).not.toContain("private");
      expect(runner.log()).not.toContain(key.toString("hex"));
    },
  );

  test("stops what it started when it is asked to stop", async () => {
    const key = randomBytes(32);
    const runner = runMain({ PHOEBE_RUNNER_KEY: key.toString("hex"), TMPDIR: tempDir() });
    const connection = await connected({ port: await runner.port, key });
    const child = startIn(await connection.openUnit(PLACE), LEAVES_A_CHILD);
    child.on("error", () => {});
    const left = Number.parseInt(await firstOutput(child), 10);
    runner.child.kill("SIGTERM");
    expect(await runner.exit).toBe(0);
    await expectGone(left);
    expect(await connection.lost).toMatchObject({ problem: "lost" });
  });

  test("does not start with a malformed key, and does not repeat it", async () => {
    const runner = runMain({ PHOEBE_RUNNER_KEY: "not-a-real-key", TMPDIR: tempDir() });
    expect(await runner.exit).toBe(1);
    expect(runner.log()).toContain("must be 64 hexadecimal digits");
    expect(runner.log()).not.toContain("not-a-real-key");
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
    expect([...packages]).toEqual([]);
    expect(seen.size).toBeGreaterThan(3);
  });
});
