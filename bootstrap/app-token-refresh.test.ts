import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { createAppMinter } from "./app-minter.ts";
import { createFleetSpawner, workspaceDiscover, workspacePipelineFingerprint } from "./boot.ts";
import { createCredentialProxy } from "./credential-proxy.ts";
import { createOutputTap } from "./output-tap.ts";
import { IMPLICIT_WORK_PIPELINE, type PipelineEnumerator } from "./pipelines.ts";
import { createRedactor, REDACTED } from "./redact-output.ts";
import { createSlotBroker } from "./slot-broker.ts";
import { superviseFleet } from "./supervise-fleet.ts";

const MINUTE = 60_000;
const BUDGET = 55 * MINUTE;
const CLIENT = pathToFileURL(join(import.meta.dirname, "..", "src", "credential-client.ts")).href;

const ENGINE = `
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createCredentialClient } from ${JSON.stringify(CLIENT)};

const pipeline = process.argv[process.argv.indexOf("--pipeline") + 1];
const note = (event, token) =>
  appendFileSync("seen.jsonl", JSON.stringify({ pid: process.pid, pipeline, event, token }) + "\\n");
note("spawned", process.env.GH_TOKEN ?? null);
const client = createCredentialClient(process);
let last;
while (true) {
  const answer = await client.requestLease(${BUDGET}).catch((error) => error.name);
  if (answer !== last) note("leased", answer);
  last = answer;
  await sleep(5);
}
`;

type Seen = { pid: number; pipeline: string; event: "spawned" | "leased"; token: string | null };

const enumerator: PipelineEnumerator = {
  supported: () => true,
  supportsContainer: () => true,
  pipelinesFor: () =>
    ["work", "intake"].map((name) => ({ ...IMPLICIT_WORK_PIPELINE, name, fingerprint: "fp" })),
};

const quiet = { attach: () => {} } as never;

describe("a GitHub App token refresh through boot's fleet", () => {
  let root: string;
  let tenantDir: string;
  let finish: () => Promise<void>;

  const seen = (): Seen[] => {
    const path = join(tenantDir, "seen.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Seen);
  };
  const spawned = () => seen().filter(({ event }) => event === "spawned");
  const held = (pipeline: string) =>
    seen()
      .filter((entry) => entry.pipeline === pipeline && entry.event === "leased")
      .at(-1)?.token;
  const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
  const bothHold = (token: string) =>
    until(() => expect([held("work"), held("intake")]).toEqual([token, token]));

  const startFleet = () => {
    const clock = { now: Date.now() };
    const github = { down: false, minted: 0 };
    const redactor = createRedactor(() => clock.now);
    const appMinter = createAppMinter({
      identity: { login: "phoebe[bot]", gitName: "phoebe[bot]", gitEmail: "1+phoebe@x.test" },
      mintToken: async () => {
        if (github.down) throw new Error("503");
        github.minted += 1;
        return {
          token: `installation-${github.minted}`,
          expiresAt: clock.now + 60 * MINUTE,
        };
      },
      onMint: ({ token, expiresAt }) => redactor.learnUntil(token, expiresAt),
      now: () => clock.now,
    });
    const configPath = join(root, "phoebe.config.ts");
    const discover = workspaceDiscover(root, configPath, { depth: 1 }, appMinter);
    let polls = 0;
    const stop = {
      requested: false,
      wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    };
    const fleet = superviseFleet({
      launch: () => ({
        entry: join(root, "engine.mjs"),
        sha: null,
        config: "config",
        source: { source: "local" },
        sample: () => ({ config: "config", remoteSha: null }),
        quarantinedSha: null,
        guarded: false,
        pipelines: enumerator,
      }),
      discover: async () => {
        const found = await discover();
        polls += 1;
        return found;
      },
      spawn: createFleetSpawner({
        argv: [],
        broker: createSlotBroker({ capacity: 2 }),
        deployment: {
          noteSpawn: () => {},
          noteExit: () => {},
          noteDraining: () => {},
        } as never,
        doctor: { noteFleetUp: () => {} } as never,
        observer: quiet,
        waker: quiet,
        paused: quiet,
        telemetry: null,
        spendHolds: quiet,
        credentialProxy: createCredentialProxy({ held: () => false }),
        appMinter,
        output: createOutputTap(),
        redactor,
        containerSecret: null,
      }),
      stop,
      intervalMs: 10,
      pipelineFingerprint: workspacePipelineFingerprint,
    });
    finish = async () => {
      stop.requested = true;
      await fleet;
    };
    const reconciled = async () => {
      const from = polls;
      await until(() => expect(polls).toBeGreaterThan(from + 2));
    };
    return { clock, github, redactor, appMinter, reconciled };
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    root = mkdtempSync(join(tmpdir(), "phoebe-app-refresh-"));
    vi.stubEnv("PHOEBE_DATA_DIR", join(root, "data"));
    tenantDir = join(root, "widget");
    mkdirSync(tenantDir);
    writeFileSync(join(root, "engine.mjs"), ENGINE);
    writeFileSync(
      join(root, "phoebe.config.ts"),
      "export default { workspace: { depth: 1 }, engine: { source: 'local' } };\n",
    );
    writeFileSync(
      join(tenantDir, "phoebe.config.ts"),
      "export default { repoSlug: 'acme/widget' };\n",
    );
    writeFileSync(join(tenantDir, ".env"), "CURSOR_API_KEY=provider-key\n");
    finish = async () => {};
  });

  afterEach(async () => {
    await finish();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  test("new tokens reach both running pipelines, one mint each time, and relaunch neither", async () => {
    const { clock, github, redactor, appMinter, reconciled } = startFleet();
    await bothHold("installation-1");
    expect(spawned().map(({ token }) => token)).toEqual(["installation-1", "installation-1"]);

    for (const refresh of [2, 3, 4]) {
      clock.now += 51 * MINUTE;
      await bothHold(`installation-${refresh}`);
      await reconciled();
      expect(github.minted).toBe(refresh);
      expect(appMinter.leases()).toEqual({ "acme/widget": `installation-${refresh}` });
      expect(redactor.redact(`push with installation-${refresh}`)).toBe(`push with ${REDACTED}`);
    }
    expect(spawned()).toHaveLength(2);
  });

  test("a failed mint blocks the lease until GitHub answers, and relaunches nothing", async () => {
    const { clock, github, reconciled } = startFleet();
    await bothHold("installation-1");

    github.down = true;
    clock.now += 61 * MINUTE;
    await bothHold("CredentialRefreshBlockedError");
    await reconciled();
    github.down = false;
    await bothHold("installation-2");
    await reconciled();
    expect(spawned()).toHaveLength(2);
  });

  test("a pipeline that respawns while GitHub is down does not start on the expired token", async () => {
    const { clock, github } = startFleet();
    await bothHold("installation-1");

    github.down = true;
    clock.now += 61 * MINUTE;
    await bothHold("CredentialRefreshBlockedError");
    process.kill(spawned().find(({ pipeline }) => pipeline === "work")!.pid, "SIGKILL");
    await until(() => expect(spawned()).toHaveLength(3));
    expect(spawned().at(-1)).toMatchObject({ pipeline: "work", token: null });
    github.down = false;
    await bothHold("installation-2");
  });

  test("adding a GH_TOKEN, removing it and editing another key each relaunch the tenant", async () => {
    const { reconciled } = startFleet();
    const env = join(tenantDir, ".env");
    await bothHold("installation-1");

    writeFileSync(env, "CURSOR_API_KEY=provider-key\nGH_TOKEN=tenant-pat\n");
    await until(() => expect(spawned()).toHaveLength(4));
    await bothHold("tenant-pat");
    expect(
      spawned()
        .slice(2)
        .map(({ token }) => token),
    ).toEqual(["tenant-pat", "tenant-pat"]);

    writeFileSync(env, "CURSOR_API_KEY=provider-key\n");
    await until(() => expect(spawned()).toHaveLength(6));
    await bothHold("installation-1");

    writeFileSync(env, "CURSOR_API_KEY=another-key\n");
    await until(() => expect(spawned()).toHaveLength(8));
    await reconciled();
    expect(spawned()).toHaveLength(8);
  });
});
