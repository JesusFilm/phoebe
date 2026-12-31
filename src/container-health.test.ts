import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import {
  containerHealthInside,
  containerHealthOnHost,
  containerStateCheck,
} from "./container-health.ts";
import type { ContainerOutage } from "./contracts/container-outage.ts";
import { defaultCommandRunner, type CommandRunner } from "./deployment-compose.ts";
import { runStatusCli } from "./status.ts";
import { tenantServiceName } from "./tenant-keys.ts";

const SLUG = "acme/widget";
const SERVICE = tenantServiceName(SLUG);
const NAME = `phoebe-${SERVICE}-1`;
const LINK = `phoebe_${SERVICE}-link`;
const LONG_AGO = "2026-01-01T00:00:00Z";
const OUTAGE: ContainerOutage = {
  reason: "too-old",
  problem: "The runner is version 3.",
  fix: "Upgrade it.",
  since: LONG_AGO,
};

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-container-health-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const reportWith = (container: ContainerOutage | null | undefined): string =>
  JSON.stringify({ fleet: { tenants: [{ slug: SLUG, container }] } });

type State = { Status: string; OOMKilled?: boolean; ExitCode?: number };

function machine(
  opts: {
    container?: State | null;
    networks?: string[];
    orchestratorOn?: string[];
    networkMode?: string;
    orchestrator?: string;
    reported?: ContainerOutage | null;
    brokenDocker?: boolean;
    config?: string;
  } = {},
) {
  const cwd = tempDir();
  mkdirSync(join(cwd, "container"));
  writeFileSync(join(cwd, "container", "compose.yml"), "services: {}\n");
  const block = opts.config ?? `container: { dockerfile: "Dockerfile" },`;
  writeFileSync(
    join(cwd, "phoebe.config.ts"),
    `export default { repoSlug: "${SLUG}", repoUrl: "https://github.com/${SLUG}.git", ` +
      `installCommand: "true", checkCommand: "true", testCommand: "true", ${block} };\n`,
  );
  const { container = { Status: "running" }, networkMode = "phoebe_default" } = opts;
  const calls: string[] = [];

  const inspect = (format: string, name: string): string => {
    if (format.includes("NetworkMode")) return networkMode;
    if (format.startsWith("{{range")) {
      const holder = networkMode.startsWith("container:") ? "sidecar" : "phoebe-phoebe-1";
      return name === holder ? (opts.orchestratorOn ?? [LINK]).join("\n") : "";
    }
    const state = { OOMKilled: false, ExitCode: 0, ...container };
    const networks = Object.fromEntries((opts.networks ?? [LINK]).map((link) => [link, {}]));
    return JSON.stringify({ state, networks });
  };
  const answer = (args: readonly string[]): string => {
    if (args.includes("ps")) {
      const State = opts.orchestrator ?? "running";
      const row = { Service: "phoebe", Name: "phoebe-phoebe-1", Project: "phoebe", State };
      return JSON.stringify(row);
    }
    if (args.includes("exec"))
      return reportWith(opts.reported === undefined ? null : opts.reported);
    if (opts.brokenDocker === true) throw new Error("the daemon is gone");
    if (args[1] === "ls") {
      return container === null ? "" : [NAME, container.Status, "", SLUG].join("|");
    }
    return inspect(args[3]!, args.at(-1)!);
  };
  const runner: CommandRunner = ({ args }) => {
    calls.push(args.join(" "));
    try {
      return Promise.resolve({ code: 0, stdout: answer(args), stderr: "" });
    } catch (error) {
      return Promise.resolve({ code: 1, stdout: "", stderr: (error as Error).message });
    }
  };

  const check = async () =>
    containerStateCheck(
      SLUG,
      await containerHealthOnHost({ configDir: cwd, runner, dockerAvailable: true }),
    );
  const status = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    await runStatusCli(argv, "status", {
      inContainer: false,
      cwd,
      dockerAvailable: true,
      runner,
      io: { stdout: (text) => out.push(text), stderr: (line) => err.push(line) },
    });
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    return { out: out.join(""), err: err.join("\n"), code };
  };
  return { check, status, calls, cwd, runner };
}

type Machine = Parameters<typeof machine>[0];

const SEEN: [string, Machine, string, string][] = [
  ["missing", { container: null }, "no container for this tenant", "phoebe start"],
  ["stopped", { container: { Status: "exited", ExitCode: 1 } }, "exit code 1", "phoebe start"],
  ["frozen", { container: { Status: "paused" } }, "is frozen", `docker unpause ${NAME}`],
  [
    "out of memory",
    { container: { Status: "exited", OOMKilled: true, ExitCode: 137 } },
    "ran out of memory",
    "concurrency",
  ],
  [
    "out of memory",
    { container: { Status: "restarting", OOMKilled: true, ExitCode: 137 } },
    "Docker is starting it again",
    "concurrency",
  ],
  ["restarting", { container: { Status: "restarting", ExitCode: 1 } }, "keeps restarting", "logs"],
  [
    "not on its network",
    { networks: [] },
    `it is not on the network ${LINK}`,
    `docker network connect --alias ${SERVICE} ${LINK} ${NAME}`,
  ],
  [
    "not on its network",
    { orchestratorOn: ["phoebe_default"] },
    "the deployment's container is not on the network",
    "phoebe start",
  ],
];

describe("on the host, where Docker can be asked (#1318)", () => {
  test.each(SEEN)("phoebe status says %s: %j", async (state, opts, problem, fix) => {
    const { out, code } = await machine(opts).status();
    expect(out).toContain(`${SLUG}: ${state}. `);
    expect(out).toContain(problem);
    expect(out.slice(out.indexOf("fix:"))).toContain(fix);
    expect(code).toBe(0);
  });

  test.each(SEEN)("phoebe doctor fails on %s: %j", async (state, opts, problem, fix) => {
    const { state: verdict, detail } = await machine(opts).check();
    expect(verdict).toBe("fail");
    expect(detail).toMatch(state === "restarting" ? /^keeps restarting\./ : /^not answering\./);
    expect(detail).toContain(problem);
    expect(detail).toContain(fix);
  });

  test.each([
    ["the flag without the exit code", { OOMKilled: true, ExitCode: 1 }],
    ["the exit code without the flag", { OOMKilled: false, ExitCode: 137 }],
  ])("%s is not out of memory", async (_what, state) => {
    const { out } = await machine({ container: { Status: "exited", ...state } }).status();
    expect(out).toContain(`${SLUG}: stopped. `);
    expect(out).not.toContain("memory");
  });

  test("a container that runs is fine, also when a process in it was killed for memory", async () => {
    const m = machine({ container: { Status: "running", OOMKilled: true } });
    expect((await m.status("--check")).out).toContain(`${SLUG}: running\n`);
    expect((await m.status("--check")).code).toBe(0);
    expect(await m.check()).toMatchObject({ state: "ok" });
  });

  test("the orchestrator's networks are the sidecar's when it shares them", async () => {
    const m = machine({ networkMode: "container:sidecar" });
    expect((await m.status()).out).toContain(`${SLUG}: running\n`);
  });

  test("doctor gives the engine's reason for a container that runs", async () => {
    const { state, detail } = await machine({ reported: OUTAGE }).check();
    expect(state).toBe("fail");
    expect(detail).toBe("runner is too old. The runner is version 3. Upgrade it.");
  });

  test("--check exits 1 on a container that is down, and names it", async () => {
    const { err, code } = await machine({ container: { Status: "paused" } }).status("--check");
    expect(code).toBe(1);
    expect(err).toContain(`container of ${SLUG}: frozen`);
  });

  test("--json prints the report alone", async () => {
    const m = machine({ container: { Status: "paused" } });
    expect((await m.status("--json")).out).toBe("");
    expect(m.calls).toHaveLength(2);
  });

  test("--json --check exits 1 on a container that is down, and keeps stdout the report", async () => {
    const m = machine({ container: { Status: "paused" } });
    const { out, err, code } = await m.status("--json", "--check");
    expect(out).toBe("");
    expect(err).toContain(`container of ${SLUG}: frozen`);
    expect(code).toBe(1);
  });

  test("no further Docker command starts once the look is cancelled", async () => {
    const m = machine();
    const cancel = new AbortController();
    const calls: string[] = [];
    const health = await containerHealthOnHost({
      configDir: m.cwd,
      dockerAvailable: true,
      signal: cancel.signal,
      runner: (spec) => {
        calls.push(spec.args.join(" "));
        cancel.abort();
        return m.runner(spec);
      },
    });
    expect(calls).toHaveLength(1);
    expect(health.seen.size).toBe(0);
  });

  test("Docker is asked nothing for a deployment where no tenant has a container", async () => {
    const m = machine({ config: "" });
    expect((await m.status()).out).toBe("");
    expect(m.calls).toHaveLength(2);
  });

  test("when Docker cannot be asked, status goes on and doctor does not guess", async () => {
    const m = machine({ brokenDocker: true });
    expect(await m.status()).toMatchObject({
      code: 0,
      err: expect.stringContaining("the daemon is gone"),
    });
    expect(await m.check()).toMatchObject({
      state: "unknown",
      detail: expect.stringContaining("the daemon is gone"),
    });
  });

  test("doctor blames no tenant while the deployment itself is stopped", async () => {
    const m = machine({ orchestrator: "exited", container: { Status: "exited" } });
    expect(await m.check()).toMatchObject({
      state: "unknown",
      detail: expect.stringContaining("The deployment's container is not running"),
    });
  });
});

test("a command that hangs is killed when its signal aborts", async () => {
  const cancel = new AbortController();
  const ran = defaultCommandRunner({
    file: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    signal: cancel.signal,
  });
  cancel.abort();
  await expect(ran).rejects.toThrow("aborted");
});

describe("in the deployment's container, where only the report can be read (#1318)", () => {
  const checkWith = (container: ContainerOutage | null | undefined) => {
    const dataBase = tempDir();
    mkdirSync(join(dataBase, "state"));
    writeFileSync(join(dataBase, "state", "deployment.json"), reportWith(container));
    return containerStateCheck(SLUG, containerHealthInside(dataBase));
  };

  test("doctor gives the reason and the fix that the report has", () => {
    const { state, detail } = checkWith(OUTAGE);
    expect(state).toBe("fail");
    expect(detail).toBe("runner is too old. The runner is version 3. Upgrade it.");
    expect(checkWith(null)).toMatchObject({ state: "ok" });
  });

  test("doctor does not know before an engine has said, or without a report", () => {
    expect(checkWith(undefined)).toMatchObject({ state: "unknown" });
    const nowhere = containerHealthInside(tempDir());
    expect(containerStateCheck(SLUG, nowhere)).toMatchObject({ state: "unknown" });
  });
});
