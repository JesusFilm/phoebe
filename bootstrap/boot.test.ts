import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  brokerSlots,
  checkMinBootstrap,
  deploymentName,
  engineRefOf,
  isMovingBranch,
  learnChildSecrets,
  LOCAL_ENGINE_DIR,
  reportPipelineExit,
  reportSpawnFailure,
  resolveEngineEntry,
  discoverSolo,
  resolveSoloTenant,
  setupGitCredentials,
  pipelineArgv,
  tenantFingerprint,
  tenantPatReader,
  liveLeases,
  warnOnce,
  trackFleetPipelines,
  trackPipelines,
  soloPipelineFingerprint,
  workspacePipelineFingerprint,
} from "./boot.ts";
import { IMPLICIT_WORK_PIPELINE, pipelineLabel, type SupervisedPipeline } from "./pipelines.ts";
import { createRedactor, REDACTED } from "./redact-output.ts";
import { diffFleet, discoverWorkspaceTenants, type DiscoveredTenant } from "./tenants.ts";
import { createSlotBroker } from "./slot-broker.ts";
import { attachCredentialHandler } from "./credential-ipc.ts";
import { CREDENTIAL_ANSWER, CREDENTIAL_REQUEST } from "../src/credential-client.ts";
import type { DeploymentState } from "./deployment-state.ts";

describe("resolveEngineEntry", () => {
  test("a local source execs the engine CLI under the mounted dir", () => {
    const entry = resolveEngineEntry(
      { source: "local" },
      { localEngineDir: "/opt/phoebe-engine", exists: () => true },
    );
    expect(entry).toBe(join("/opt/phoebe-engine", "src", "cli.ts"));
  });

  test("local defaults to /opt/phoebe-engine", () => {
    expect(LOCAL_ENGINE_DIR).toBe("/opt/phoebe-engine");
    const entry = resolveEngineEntry({ source: "local" }, { exists: () => true });
    expect(entry).toBe(join(LOCAL_ENGINE_DIR, "src", "cli.ts"));
  });

  test("a local source with no mount fails loudly, naming the dir", () => {
    expect(() =>
      resolveEngineEntry(
        { source: "local" },
        { localEngineDir: "/opt/phoebe-engine", exists: () => false },
      ),
    ).toThrow(/no engine is mounted at \/opt\/phoebe-engine/);
  });

  test("a mounted-but-empty volume (dir present, no src/cli.ts) also fails loudly", () => {
    const entry = join("/opt/phoebe-engine", "src", "cli.ts");
    expect(() =>
      resolveEngineEntry(
        { source: "local" },
        { localEngineDir: "/opt/phoebe-engine", exists: (path) => path !== entry },
      ),
    ).toThrow(/no engine is mounted at \/opt\/phoebe-engine/);
  });
});

describe("isMovingBranch", () => {
  const SHA = "a".repeat(40);
  const repo = "JesusFilm/phoebe";
  const lsRemote = (refName: string) => () => `${SHA}\t${refName}\n`;
  const never = () => {
    throw new Error("ls-remote should not have been called");
  };

  test("a branch is watched, so the guard covers it", () => {
    expect(
      isMovingBranch(
        { source: "github", ref: "main", repo },
        undefined,
        lsRemote("refs/heads/main"),
      ),
    ).toBe(true);
  });

  test("a pinned SHA is inert — and costs no network call to establish", () => {
    expect(isMovingBranch({ source: "github", ref: SHA, repo }, undefined, never)).toBe(false);
  });

  test("a tag is inert too", () => {
    expect(
      isMovingBranch(
        { source: "github", ref: "v1.2.3", repo },
        undefined,
        lsRemote("refs/tags/v1.2.3"),
      ),
    ).toBe(false);
  });

  test("a local mount has no commit to fall back to", () => {
    expect(isMovingBranch({ source: "local" }, undefined, never)).toBe(false);
  });

  test("a remote that will not answer leaves the guard off rather than failing the launch", () => {
    expect(
      isMovingBranch({ source: "github", ref: "main", repo }, undefined, () => {
        throw new Error("could not resolve host github.com");
      }),
    ).toBe(false);
  });
});

describe("setupGitCredentials", () => {
  test("runs unconditionally", () => {
    const calls: string[][] = [];
    setupGitCredentials({
      gh: (args) => {
        calls.push([...args]);
      },
    });
    expect(calls).toEqual([["auth", "setup-git", "--hostname", "github.com"]]);
  });

  test("runs even when supervisor holds no token", () => {
    const calls: string[][] = [];
    setupGitCredentials({
      gh: (args) => {
        calls.push([...args]);
      },
    });
    expect(calls).toEqual([["auth", "setup-git", "--hostname", "github.com"]]);
  });

  test("warns on failure", () => {
    const warnings: string[] = [];
    setupGitCredentials({
      gh: () => {
        throw new Error("gh not found");
      },
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/could not configure git credentials.*gh not found/);
  });
});

describe("tenantFingerprint", () => {
  const setup = (): { dir: string; configPath: string; envPath: string } => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-fp-"));
    const configPath = join(dir, "phoebe.config.ts");
    const envPath = join(dir, ".env");
    writeFileSync(configPath, "export default { repoSlug: 'acme/widget' };\n");
    return { dir, configPath, envPath };
  };

  test("a GH_TOKEN-only rotation does not move the fingerprint (#205)", () => {
    const { configPath, envPath } = setup();
    writeFileSync(envPath, "GH_TOKEN=ghp_old\nCURSOR_API_KEY=sk-1\n");
    const before = tenantFingerprint(configPath, envPath);
    writeFileSync(envPath, "GH_TOKEN=ghp_new\nCURSOR_API_KEY=sk-1\n");
    expect(tenantFingerprint(configPath, envPath)).toBe(before);
    expect(before).not.toBeNull();
  });

  test("any other .env edit still moves the fingerprint (relaunch delivers it)", () => {
    const { configPath, envPath } = setup();
    writeFileSync(envPath, "GH_TOKEN=ghp_x\nCURSOR_API_KEY=sk-1\n");
    const before = tenantFingerprint(configPath, envPath);
    writeFileSync(envPath, "GH_TOKEN=ghp_x\nCURSOR_API_KEY=sk-2\n");
    expect(tenantFingerprint(configPath, envPath)).not.toBe(before);
  });

  test("an unreadable config stays the null 'unknown' sentinel", () => {
    const { dir, envPath } = setup();
    writeFileSync(envPath, "GH_TOKEN=ghp_x\n");
    expect(tenantFingerprint(join(dir, "missing.config.ts"), envPath)).toBeNull();
  });

  test("an absent .env is a stable non-null fingerprint", () => {
    const { configPath, envPath } = setup();
    const a = tenantFingerprint(configPath, envPath);
    const b = tenantFingerprint(configPath, envPath);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  test("an absent .env and one that only carries GH_TOKEN differ", () => {
    const { configPath, envPath } = setup();
    const absent = tenantFingerprint(configPath, envPath);
    writeFileSync(envPath, "GH_TOKEN=ghp_x\n");
    const present = tenantFingerprint(configPath, envPath);
    expect(present).not.toBeNull();
    expect(present).not.toBe(absent);
  });
});

describe("a rotated GH_TOKEN (#205)", () => {
  test("reaches the running child at its next lease and relaunches nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-pat-"));
    const configPath = join(dir, "phoebe.config.ts");
    const envPath = join(dir, ".env");
    writeFileSync(configPath, "export default { repoSlug: 'acme/widget' };\n");
    writeFileSync(envPath, "GH_TOKEN=ghp_one\nCURSOR_API_KEY=sk-1\n");
    const tenant: DiscoveredTenant = {
      id: dir,
      slug: null,
      dir,
      configPath,
      envPath,
      gitIdentity: null,
    };
    const pipeline: SupervisedPipeline = {
      id: `${dir}#work`,
      tenant,
      pipeline: {
        name: "work",
        disabled: false,
        priority: 0,
        concurrency: 1,
        needsClone: true,
        env: [],
        kinds: [],
        fingerprint: "fp",
      },
      enumerated: true,
      siblingEnv: [],
    };
    const fingerprints = () => [
      tenantFingerprint(configPath, envPath),
      workspacePipelineFingerprint(pipeline, "fp"),
    ];

    const listeners: Array<(message: unknown) => void> = [];
    const sent: unknown[] = [];
    attachCredentialHandler({
      tenantId: pipeline.id,
      child: {
        on: (_event, listener) => listeners.push(listener as (message: unknown) => void),
        send: (message) => sent.push(message),
      },
      cache: new Map(),
      mint: null,
      readPatToken: tenantPatReader(tenant),
      warnedOverBudget: new Set(),
    });
    const lease = async () => {
      for (const listener of listeners) listener({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return sent.at(-1);
    };

    expect(await lease()).toEqual({ type: CREDENTIAL_ANSWER, token: "ghp_one" });
    const before = fingerprints();
    writeFileSync(envPath, "GH_TOKEN=ghp_two\nCURSOR_API_KEY=sk-1\n");
    expect(fingerprints()).toEqual(before);
    expect(await lease()).toEqual({ type: CREDENTIAL_ANSWER, token: "ghp_two" });
  });
});

describe("reconcile on a tenant whose root is a pointer (#663)", () => {
  const field = (path: string, name: string): string | undefined =>
    new RegExp(`${name}: "([^"]*)"`).exec(readFileSync(path, "utf8"))?.[1];

  const poll = async (root: string) => {
    const discovery = await discoverWorkspaceTenants(
      root,
      { depth: 1 },
      {
        loadRepoSlug: (path) => {
          const slug = field(path, "repoSlug");
          if (slug === undefined) throw new Error(`missing or empty repoSlug in ${path}`);
          return slug;
        },
        loadConfigDir: (path) => field(path, "configDir") ?? ".",
        readOriginUrl: () => null,
      },
    );
    return discovery.tenants.map((tenant) => ({
      tenant,
      fingerprint: tenantFingerprint(tenant.configPath, tenant.envPath),
    }));
  };

  test("an edit to the governing config is the change, with the pointer untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "phoebe-pointer-fp-"));
    const widget = join(root, "widget");
    mkdirSync(join(widget, ".phoebe"), { recursive: true });
    const pointer = join(widget, "phoebe.config.ts");
    const governing = join(widget, ".phoebe", "phoebe.config.ts");
    writeFileSync(pointer, `export default { configDir: ".phoebe" };\n`);
    writeFileSync(governing, `export default { repoSlug: "acme/widget" };\n`);
    const pointerBefore = readFileSync(pointer, "utf8");

    const first = await poll(root);
    expect(first.map((sample) => sample.tenant.configPath)).toEqual([governing]);
    const previous = new Map(first.map((sample) => [sample.tenant.id, sample.fingerprint]));

    expect(diffFleet(previous, await poll(root)).changed).toEqual([]);

    writeFileSync(governing, `export default { repoSlug: "acme/widget", disabled: true };\n`);

    const diff = diffFleet(previous, await poll(root));
    expect(diff.changed.map((tenant) => tenant.id)).toEqual([widget]);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(readFileSync(pointer, "utf8")).toBe(pointerBefore);
  });
});

describe("checkMinBootstrap", () => {
  const pkg = (minBootstrap: unknown) =>
    JSON.stringify({
      name: "phoebe-agent",
      version: "0.8.0",
      phoebe: { minBootstrap },
    });

  test("no package.json in the engine checkout — no floor", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.3.0",
        engineDir: "/fake/engine",
        readFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).not.toThrow();
  });

  test("package.json present but no phoebe.minBootstrap field — no floor", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.3.0",
        engineDir: "/fake/engine",
        readFile: () => JSON.stringify({ name: "phoebe-agent", version: "0.8.0" }),
      }),
    ).not.toThrow();
  });

  test("phoebe.minBootstrap is an unparseable type — no floor", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.3.0",
        engineDir: "/fake/engine",
        readFile: () => pkg(42),
      }),
    ).not.toThrow();
  });

  test("floor met — launcher exactly at the floor", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.7.0",
        engineDir: "/fake/engine",
        readFile: () => pkg("0.7.0"),
      }),
    ).not.toThrow();
  });

  test("floor met — launcher above the floor", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.8.1",
        engineDir: "/fake/engine",
        readFile: () => pkg("0.7.0"),
      }),
    ).not.toThrow();
  });

  test("floor violated — error names both versions and the two fixes", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.3.0",
        engineDir: "/fake/engine",
        readFile: () => pkg("0.7.0"),
      }),
    ).toThrow(/0\.7\.0.*0\.3\.0|0\.3\.0.*0\.7\.0/);
  });

  test("floor violated — error mentions the Dockerfile pin", () => {
    let message = "";
    try {
      checkMinBootstrap({
        launcherVersion: "0.3.0",
        engineDir: "/fake/engine",
        readFile: () => pkg("0.7.0"),
      });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toMatch(/Dockerfile/);
    expect(message).toMatch(/rebuild/i);
  });

  test("floor violated — minor version comparison is numeric, not lexicographic", () => {
    expect(() =>
      checkMinBootstrap({
        launcherVersion: "0.9.0",
        engineDir: "/fake/engine",
        readFile: () => pkg("0.10.0"),
      }),
    ).toThrow();
  });
});

describe("tenantFingerprint — token removal (retention regression)", () => {
  test("removing the GH_TOKEN line moves the fingerprint — removal must relaunch", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-fp-"));
    const configPath = join(dir, "phoebe.config.ts");
    const envPath = join(dir, ".env");
    writeFileSync(configPath, "export default { repoSlug: 'acme/widget' };\n");
    writeFileSync(envPath, "GH_TOKEN=ghp_x\nCURSOR_API_KEY=sk-1\n");
    const withToken = tenantFingerprint(configPath, envPath);
    writeFileSync(envPath, "CURSOR_API_KEY=sk-1\n");
    expect(tenantFingerprint(configPath, envPath)).not.toBe(withToken);
  });
});

describe("pipelineArgv", () => {
  const pipeline = (name: string, enumerated: boolean): SupervisedPipeline => ({
    id: `/etc/phoebe/repos/acme/widget#${name}`,
    tenant: {
      id: "/etc/phoebe/repos/acme/widget",
      slug: "acme/widget",
      dir: "/etc/phoebe/repos/acme/widget",
      configPath: "/etc/phoebe/repos/acme/widget/phoebe.config.ts",
      envPath: "/etc/phoebe/repos/acme/widget/.env",
      gitIdentity: null,
    },
    pipeline: {
      name,
      disabled: false,
      priority: 0,
      concurrency: 1,
      needsClone: true,
      env: [],
      kinds: [],
      fingerprint: enumerated ? "abc123" : null,
    },
    enumerated,
    siblingEnv: [],
  });

  test("names the pipeline the child is to run", () => {
    expect(
      pipelineArgv(
        pipeline("intake", true),
        "/etc/phoebe/repos/acme/widget/phoebe.config.ts",
        false,
        [],
      ),
    ).toEqual(["--pipeline", "intake"]);
  });

  test("keeps `--config` for a relocated asset dir, ahead of the pipeline", () => {
    const configPath = "/etc/phoebe/repos/acme/widget/phoebe.config.ts";
    expect(pipelineArgv(pipeline("work", true), configPath, true, ["--dry-run"])).toEqual([
      "--config",
      configPath,
      "--pipeline",
      "work",
      "--dry-run",
    ]);
  });

  test("omits `--pipeline` for the implicit pipeline of an engine that cannot enumerate", () => {
    expect(
      pipelineArgv(
        pipeline("work", false),
        "/etc/phoebe/repos/acme/widget/phoebe.config.ts",
        false,
        ["--run-once"],
      ),
    ).toEqual(["--run-once"]);
  });
});

describe("the deployment report's wiring", () => {
  const pipeline: SupervisedPipeline = {
    id: "/etc/phoebe/repos/acme/widget#work",
    tenant: {
      id: "/etc/phoebe/repos/acme/widget",
      slug: "acme/widget",
      dir: "/etc/phoebe/repos/acme/widget",
      configPath: "/etc/phoebe/repos/acme/widget/phoebe.config.ts",
      envPath: "/etc/phoebe/repos/acme/widget/.env",
      gitIdentity: null,
    },
    pipeline: {
      name: "work",
      disabled: false,
      priority: 0,
      concurrency: 1,
      needsClone: true,
      env: [],
      kinds: [],
      fingerprint: "abc123",
    },
    enumerated: true,
    siblingEnv: [],
  };

  test("a deployment is named after its solo tenant, or its workspace root", () => {
    expect(deploymentName({ arm: "solo", configDir: "/etc/phoebe", soloSlug: "acme/widget" })).toBe(
      "acme/widget",
    );
    expect(deploymentName({ arm: "solo", configDir: "/etc/phoebe", soloSlug: null })).toBe(
      "phoebe",
    );
    expect(deploymentName({ arm: "workspace", configDir: "/etc/phoebe/", soloSlug: null })).toBe(
      "phoebe",
    );
  });

  test("the slots section is the broker's own numbers", async () => {
    const broker = createSlotBroker({ capacity: 2, floorBudget: 1 });
    await broker.acquire("/etc/phoebe/repos/acme/widget#work");
    expect(brokerSlots(broker)).toEqual({
      capacity: 2,
      inUse: 1,
      waiting: 0,
      overGranted: 0,
      floorBudget: 1,
    });
  });

  test("a report the volume will not take is warned about once, not once a poll", () => {
    const original = console.warn;
    const lines: string[] = [];
    console.warn = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      const warn = warnOnce((error) => `could not write — ${String(error)}`);
      warn(new Error("read-only volume"));
      warn(new Error("read-only volume"));
      warn(new Error("read-only volume"));
      expect(lines).toEqual(["could not write — Error: read-only volume"]);
    } finally {
      console.warn = original;
    }
  });

  test("the engine ref is what the config names, with a mount reading as local", () => {
    expect(engineRefOf({ source: { source: "github", repo: "o/r", ref: "main" } } as never)).toBe(
      "main",
    );
    expect(engineRefOf({ source: { source: "local" } } as never)).toBe("local");
  });

  test("the pipeline hook feeds the broker and the report from one poll", () => {
    const broker = createSlotBroker({ capacity: 1 });
    const seen: number[] = [];
    const original = console.log;
    console.log = () => {};
    const log = { restore: () => (console.log = original) };
    try {
      const track = trackFleetPipelines(
        broker,
        {
          notePipelines: (pipelines: readonly SupervisedPipeline[]) => seen.push(pipelines.length),
        } as unknown as DeploymentState,
        {},
      );
      track({ pipelines: [pipeline], reshaped: true });
      expect(broker.capacity).toBe(1);
      expect(seen).toEqual([1]);
      track({ pipelines: [pipeline], reshaped: false });
      expect(seen).toEqual([1, 1]);
    } finally {
      log.restore();
    }
  });
});

describe("trackPipelines", () => {
  const pipeline = (
    slug: string,
    name: string,
    knobs: { concurrency?: number; priority?: number } = {},
  ): SupervisedPipeline => ({
    id: `/etc/phoebe/repos/${slug}#${name}`,
    tenant: {
      id: `/etc/phoebe/repos/${slug}`,
      slug,
      dir: `/etc/phoebe/repos/${slug}`,
      configPath: `/etc/phoebe/repos/${slug}/phoebe.config.ts`,
      envPath: `/etc/phoebe/repos/${slug}/.env`,
      gitIdentity: null,
    },
    pipeline: {
      name,
      disabled: false,
      priority: knobs.priority ?? 0,
      concurrency: knobs.concurrency ?? 1,
      needsClone: true,
      env: [],
      kinds: [],
      fingerprint: "abc123",
    },
    enumerated: true,
    siblingEnv: [],
  });

  function captureLog(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    return {
      lines,
      restore: () => {
        console.log = original;
      },
    };
  }

  const MATRIX = [
    pipeline("acme/widget", "work"),
    pipeline("acme/widget", "intake"),
    pipeline("acme/gadget", "work", { concurrency: 4 }),
  ];

  test("derives the cap from the live pipelines and logs the derivation once", () => {
    const broker = createSlotBroker({ capacity: 1 });
    const log = captureLog();
    try {
      const track = trackPipelines(broker, {});
      track({ pipelines: MATRIX, reshaped: true });
      expect(broker.capacity).toBe(4);
      expect(log.lines).toEqual([
        "[phoebe] boot: slot cap 4 — max(concurrency)=4 from acme/gadget:work; floorBudget=1",
      ]);
      track({ pipelines: MATRIX, reshaped: true });
      expect(log.lines).toHaveLength(1);
    } finally {
      log.restore();
    }
  });

  test("the env replaces the derivation, and the over-cap pipeline is named as queuing", () => {
    const broker = createSlotBroker({ capacity: 1 });
    const log = captureLog();
    try {
      trackPipelines(broker, { PHOEBE_MAX_CONCURRENT_AGENTS: "2" })({
        pipelines: MATRIX,
        reshaped: true,
      });
      expect(broker.capacity).toBe(2);
      expect(log.lines[0]).toContain("slot cap 2 — PHOEBE_MAX_CONCURRENT_AGENTS=2");
      expect(log.lines[0]).toContain("acme/gadget:work(4)");
    } finally {
      log.restore();
    }
  });

  test("deployment.slotCap sizes the broker when no env name is set (#530)", () => {
    const broker = createSlotBroker({ capacity: 1 });
    const log = captureLog();
    try {
      trackPipelines(broker, {}, { slotCap: 2 })({ pipelines: MATRIX, reshaped: true });
      expect(broker.capacity).toBe(2);
      expect(log.lines[0]).toContain("slot cap 2 — deployment.slotCap=2");
    } finally {
      log.restore();
    }
  });

  test("a poll that reshaped nothing refreshes the ordering but not the cap", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const log = captureLog();
    try {
      const track = trackPipelines(broker, {});
      track({
        pipelines: [pipeline("acme/widget", "work"), pipeline("acme/widget", "intake")],
        reshaped: true,
      });
      expect(broker.capacity).toBe(1);

      await broker.acquire("/etc/phoebe/repos/acme/widget#work");
      let urgent = false;
      const waiting = [
        broker.acquire("/etc/phoebe/repos/acme/widget#intake"),
        broker.acquire("/etc/phoebe/repos/acme/widget#urgent").then(() => {
          urgent = true;
        }),
      ];

      track({
        pipelines: [
          pipeline("acme/widget", "work", { concurrency: 8 }),
          pipeline("acme/widget", "intake"),
          pipeline("acme/widget", "urgent", { priority: 5 }),
        ],
        reshaped: false,
      });
      expect(broker.capacity).toBe(1);
      expect(log.lines).toHaveLength(1);

      broker.release("/etc/phoebe/repos/acme/widget#work");
      await Promise.race(waiting);
      expect(urgent).toBe(true);
    } finally {
      log.restore();
    }
  });
});

describe("learnChildSecrets", () => {
  test("a notice URL is redacted whatever its variable is called, and no other plain value is", () => {
    const redactor = createRedactor();
    const url = "https://hooks.example.test/in/url-path-token";
    const pipeline = {
      pipeline: { ...IMPLICIT_WORK_PIPELINE, noticeEnv: ["DELIVERY_ENDPOINT", "DELIVERY_SIGNER"] },
    } as unknown as SupervisedPipeline;
    learnChildSecrets(
      redactor,
      pipeline,
      { DELIVERY_ENDPOINT: url, GH_TOKEN: "tenant-token-value", REGION: "eu-west-region" },
      { DELIVERY_SIGNER: "stored-signing-value" },
    );
    expect(redactor.redact(`POST ${url} failed in eu-west-region`)).toBe(
      `POST ${REDACTED} failed in eu-west-region`,
    );
    expect(redactor.redact("tenant-token-value stored-signing-value")).toBe(
      `${REDACTED} ${REDACTED}`,
    );
  });
});

describe("workspacePipelineFingerprint", () => {
  function tenantDir(env: string): {
    dir: string;
    pipeline: (name: string, own: string[], siblings: string[]) => SupervisedPipeline;
  } {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-pipeline-fp-"));
    writeFileSync(join(dir, ".env"), env);
    return {
      dir,
      pipeline: (name, own, siblings) => ({
        id: `${dir}#${name}`,
        tenant: {
          id: dir,
          slug: "acme/widget",
          dir,
          configPath: join(dir, "phoebe.config.ts"),
          envPath: join(dir, ".env"),
          gitIdentity: null,
        },
        pipeline: {
          name,
          disabled: false,
          priority: 0,
          concurrency: 1,
          needsClone: true,
          env: own,
          kinds: [],
          fingerprint: "fp",
        },
        enumerated: true,
        siblingEnv: siblings,
      }),
    };
  }

  test("rotating a declared key moves the declaring pipeline and not its sibling", () => {
    const before = tenantDir("SLACK_BOT_TOKEN=xoxb-1\nFOO=public\n");
    const after = tenantDir("SLACK_BOT_TOKEN=xoxb-2\nFOO=public\n");
    const intake = (t: ReturnType<typeof tenantDir>) =>
      t.pipeline("intake", ["SLACK_BOT_TOKEN"], []);
    const work = (t: ReturnType<typeof tenantDir>) => t.pipeline("work", [], ["SLACK_BOT_TOKEN"]);

    expect(workspacePipelineFingerprint(intake(after), "fp")).not.toBe(
      workspacePipelineFingerprint(intake(before), "fp"),
    );
    expect(workspacePipelineFingerprint(work(after), "fp")).toBe(
      workspacePipelineFingerprint(work(before), "fp"),
    );
  });

  test("rotating an undeclared key moves both pipelines", () => {
    const before = tenantDir("SLACK_BOT_TOKEN=xoxb-1\nFOO=public\n");
    const after = tenantDir("SLACK_BOT_TOKEN=xoxb-1\nFOO=changed\n");
    for (const [own, siblings] of [
      [["SLACK_BOT_TOKEN"], []],
      [[], ["SLACK_BOT_TOKEN"]],
    ] as const) {
      expect(
        workspacePipelineFingerprint(after.pipeline("r", [...own], [...siblings]), "fp"),
      ).not.toBe(workspacePipelineFingerprint(before.pipeline("r", [...own], [...siblings]), "fp"));
    }
  });

  test("an unknown enumerated fingerprint stays unknown", () => {
    const t = tenantDir("FOO=public\n");
    expect(workspacePipelineFingerprint(t.pipeline("work", [], []), null)).toBeNull();
  });
});

describe("solo's tenant with a container of its own (#1307)", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-solo-container-"));
  writeFileSync(join(dir, "phoebe.config.ts"), "export default {};\n");
  const tenant = resolveSoloTenant(dir, { repoSlug: "acme/widget" });
  const fingerprintOf = async (config: Record<string, unknown>) =>
    (await discoverSolo(tenant, async () => config)).samples[0]?.fingerprint;

  test("setting or removing the block moves the fingerprint, and no other edit does", async () => {
    const plain = await fingerprintOf({ repoSlug: "acme/widget" });
    expect(await fingerprintOf({ repoSlug: "acme/widget", disabled: true })).toBe(plain);
    expect(await fingerprintOf({ container: { dockerfile: "Dockerfile" } })).not.toBe(plain);
  });

  test("a config that will not load keeps the running pipelines and starts none", async () => {
    const unreadable = discoverSolo(tenant, () => Promise.reject(new Error("mid-rewrite")));
    expect(await unreadable).toEqual({ samples: [], hold: [tenant.id] });
  });
});

describe("solo's labelled pipeline lines", () => {
  function pipelineOf(tenant: DiscoveredTenant, name: string): SupervisedPipeline {
    return {
      id: `${tenant.id}#${name}`,
      tenant,
      pipeline: {
        name,
        disabled: false,
        priority: 0,
        concurrency: 1,
        needsClone: true,
        env: [],
        kinds: [],
        fingerprint: "fp",
      },
      enumerated: true,
      siblingEnv: [],
    };
  }

  function captureError(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    return {
      lines,
      restore: () => {
        console.error = original;
      },
    };
  }

  const soloDir = mkdtempSync(join(tmpdir(), "phoebe-solo-label-"));

  test("the solo tenant takes its slug from the root config's repoSlug", () => {
    const tenant = resolveSoloTenant(soloDir, { repoSlug: "  acme/widget  " });
    expect(tenant.slug).toBe("acme/widget");
    expect(tenant.id).toBe(soloDir);
    expect(pipelineLabel(pipelineOf(tenant, "work"))).toBe("acme/widget:work");
  });

  test("a missing or unusable repoSlug keeps the null, and the path label with it", () => {
    for (const config of [{}, { repoSlug: "" }, { repoSlug: "   " }, { repoSlug: 42 }]) {
      const tenant = resolveSoloTenant(soloDir, config);
      expect(tenant.slug).toBeNull();
      expect(pipelineLabel(pipelineOf(tenant, "work"))).toBe(`${soloDir}:work`);
    }
  });

  test("a spawn failure names the pipeline it could not start", () => {
    const tenant = resolveSoloTenant(soloDir, { repoSlug: "acme/widget" });
    const capture = captureError();
    try {
      reportSpawnFailure(pipelineOf(tenant, "work"), new Error("ENOENT"));
    } finally {
      capture.restore();
    }
    expect(capture.lines).toEqual([
      "[phoebe] boot: pipeline acme/widget:work failed to spawn — ENOENT",
    ]);
  });

  test("a child exit names the pipeline that died and the status it died with", () => {
    const tenant = resolveSoloTenant(soloDir, { repoSlug: "acme/widget" });
    const capture = captureError();
    try {
      reportPipelineExit(pipelineOf(tenant, "work"), { code: 1, signal: null });
      reportPipelineExit(pipelineOf(tenant, "intake"), { code: null, signal: "SIGKILL" });
    } finally {
      capture.restore();
    }
    expect(capture.lines[0]).toContain("pipeline acme/widget:work exited (1)");
    expect(capture.lines[0]).toContain("respawning with backoff");
    expect(capture.lines[1]).toContain("pipeline acme/widget:intake exited (SIGKILL)");
  });
});

describe("crash reporting hooks (#474)", () => {
  async function loadHooks() {
    return await import("./boot.ts");
  }

  function fakeReporter() {
    const events: Array<Record<string, unknown>> = [];
    return {
      events,
      reporter: {
        enabled: true,
        report: async (event: Record<string, unknown>) => {
          events.push(event);
        },
        flush: async () => {},
        redact: (text: string) => text.replaceAll("s3cretvalue", "[redacted]"),
      },
    };
  }

  test("a quarantine and a fallback crash are reported fatal; the rest of the guard's events are not", async () => {
    const { reportCrashGuardEvent } = await loadHooks();
    const { events, reporter } = fakeReporter();
    reportCrashGuardEvent(reporter, {
      kind: "crash",
      sha: "a",
      exitCode: 1,
      elapsedMs: 5,
      failureCount: 1,
      threshold: 3,
    });
    reportCrashGuardEvent(reporter, { kind: "last-good", sha: "a" });
    reportCrashGuardEvent(reporter, {
      kind: "fallback",
      quarantinedSha: "bad",
      lastGoodSha: "good",
      failureCount: 3,
    });
    reportCrashGuardEvent(reporter, {
      kind: "fallback-crashed",
      sha: "good",
      quarantinedSha: "bad",
      exitCode: 1,
      elapsedMs: 2,
    });
    expect(
      events.map((e) => [e["level"], (e["tags"] as Record<string, unknown>)["stage"]]),
    ).toEqual([
      ["fatal", "crash-loop"],
      ["fatal", "crash-loop"],
    ]);
    expect((events[0]!["error"] as Error).message).toContain("bad crash-looped 3×");
  });

  test("a fast non-zero exit is reported per pipeline, naming the tenant for includeRef to gate", async () => {
    const { recordRunEnd } = await loadHooks();
    const { events, reporter } = fakeReporter();
    const recorded: unknown[] = [];
    const guard = {
      fallbackFor: () => null,
      record: (run: unknown) => recorded.push(run),
      noteAlive: () => {},
      state: () => ({ lastGoodSha: null, failingSha: null, failureCount: 0 }),
      shouldRetry: () => false,
    };
    const onRunEnd = recordRunEnd(guard, reporter);
    const engine = { sha: "abc", guarded: true } as never;
    const pipeline = { tenant: { slug: "acme/widget" }, pipeline: { name: "work" } } as never;
    onRunEnd({
      engine,
      exit: { code: 1, signal: null },
      elapsedMs: 800,
      requestedStop: false,
      pipelineId: "t#work",
      tenantId: "t",
      pipeline,
      everyPipelineCrashLooping: false,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase: "boot", level: "error", tenant: "acme/widget" });
    expect(events[0]!["tags"] as Record<string, unknown>).toMatchObject({
      stage: "fast-exit",
      exitCode: 1,
      pipeline: "work",
    });
    expect(recorded).toEqual([]);

    onRunEnd({
      engine,
      exit: { code: 0, signal: null },
      elapsedMs: 120_000,
      requestedStop: false,
      pipelineId: "t#work",
      tenantId: "t",
      pipeline,
      everyPipelineCrashLooping: false,
    });
    expect(events).toHaveLength(1);
    expect(recorded).toHaveLength(1);
  });

  function fastExitRun(stderr: readonly string[], sha = "abc", elapsedMs = 800) {
    return {
      engine: { sha, guarded: true } as never,
      exit: { code: 1, signal: null },
      elapsedMs,
      requestedStop: false,
      pipelineId: "t#work",
      tenantId: "t",
      pipeline: { tenant: { slug: "acme/widget" }, pipeline: { name: "work" } } as never,
      everyPipelineCrashLooping: false,
      stderr,
    };
  }

  const guard = {
    fallbackFor: () => null,
    record: () => {},
    noteAlive: () => {},
    state: () => ({ lastGoodSha: null, failingSha: null, failureCount: 0 }),
    shouldRetry: () => false,
  };

  test("a fast exit names its redacted stderr cause and groups by it", async () => {
    const { recordRunEnd } = await loadHooks();
    const { events, reporter } = fakeReporter();
    const onRunEnd = recordRunEnd(guard, reporter);
    onRunEnd(
      fastExitRun([
        "Error: token s3cretvalue rejected 401",
        "    at login (/app/src/cli.ts:3:9)",
        "",
        "Node.js v26.14.0",
      ]),
    );
    expect(events).toHaveLength(1);
    expect((events[0]!["error"] as Error).message).toBe(
      "engine abc exited 1 after 1s: Error: token [redacted] rejected 401",
    );
    expect(events[0]!["extra"]).toEqual({
      stderr: [
        "Error: token [redacted] rejected 401",
        "    at login (/app/src/cli.ts:3:9)",
        "",
        "Node.js v26.14.0",
      ].join("\n"),
    });
    expect(events[0]!["fingerprint"]).toEqual([
      "fast-exit",
      "Error: token [redacted] rejected <n>",
    ]);
  });

  test("the same cause on another SHA and duration shares a fingerprint; another cause does not", async () => {
    const { recordRunEnd } = await loadHooks();
    const { events, reporter } = fakeReporter();
    const onRunEnd = recordRunEnd(guard, reporter);
    onRunEnd(fastExitRun(["[phoebe] engine 1a2b3c4d failed after 2s"], "1a2b3c4d", 2_000));
    onRunEnd(fastExitRun(["[phoebe] engine 9f8e7d6c failed after 40s"], "9f8e7d6c", 40_000));
    onRunEnd(fastExitRun(["[phoebe] no config found"]));
    const fingerprints = events.map((event) => event["fingerprint"]);
    expect(fingerprints[0]).toEqual(fingerprints[1]);
    expect(fingerprints[0]).not.toEqual(fingerprints[2]);
  });

  test("the tail names no tenant slug, so includeRef still gates it", async () => {
    const { recordRunEnd } = await loadHooks();
    const { events, reporter } = fakeReporter();
    recordRunEnd(
      guard,
      reporter,
    )(fastExitRun(["[fleet:acme/widget:work] could not append to the unit log"]));
    expect(JSON.stringify(events[0]!["extra"])).not.toContain("acme/widget");
    expect((events[0]!["error"] as Error).message).toContain(
      "[fleet:<tenant>:work] could not append",
    );
    expect(events[0]!["fingerprint"]).toEqual([
      "fast-exit",
      "[fleet:<tenant>:work] could not append to the unit log",
    ]);
  });

  test("a fast exit with nothing on stderr keeps the bare message and says so in the fingerprint", async () => {
    const { recordRunEnd } = await loadHooks();
    const { events, reporter } = fakeReporter();
    recordRunEnd(guard, reporter)(fastExitRun([]));
    expect((events[0]!["error"] as Error).message).toBe("engine abc exited 1 after 1s");
    expect(events[0]).not.toHaveProperty("extra");
    expect(events[0]!["fingerprint"]).toEqual(["fast-exit", "no-stderr"]);
  });
});

describe("the leases a doctor run is handed (#507 §5)", () => {
  const now = Date.parse("2026-05-05T00:00:00.000Z");

  test("every live mint, keyed by the slug it was minted for", () => {
    const cache = new Map([
      ["acme/widget", { token: "ghs_one", expiresAt: now + 60_000 }],
      ["acme/gadget", { token: "ghs_two", expiresAt: now + 60_000 }],
    ]);
    expect(liveLeases(cache, now)).toEqual({
      "acme/widget": "ghs_one",
      "acme/gadget": "ghs_two",
    });
  });

  test("a lapsed lease is left out rather than re-minted on doctor's account", () => {
    const cache = new Map([
      ["acme/widget", { token: "ghs_live", expiresAt: now + 60_000 }],
      ["acme/stale", { token: "ghs_expired", expiresAt: now - 1 }],
    ]);
    expect(liveLeases(cache, now)).toEqual({ "acme/widget": "ghs_live" });
  });

  test("a PAT-only fleet leases nothing, so the doctor child's env is untouched", () => {
    expect(liveLeases(new Map(), now)).toEqual({});
  });
});

describe("soloPipelineFingerprint (#504)", () => {
  const pipeline = (own: string[], siblings: string[]): SupervisedPipeline =>
    ({
      id: "acme/widget#work",
      tenant: {
        id: "/etc/phoebe",
        slug: "acme/widget",
        dir: "/etc/phoebe",
        configPath: "/etc/phoebe/phoebe.config.ts",
        envPath: "/etc/phoebe/.env",
        gitIdentity: null,
      },
      pipeline: {
        name: "work",
        disabled: false,
        priority: 0,
        concurrency: 1,
        needsClone: true,
        env: own,
        fingerprint: "fp",
      },
      enumerated: true,
      siblingEnv: siblings,
    }) as unknown as SupervisedPipeline;

  test("an empty store leaves solo's pipelines where they were", () => {
    expect(soloPipelineFingerprint(pipeline([], []), "fp", {})).toBe(
      soloPipelineFingerprint(pipeline([], []), "fp", {}),
    );
  });

  test("setting a provider key relaunches the child — solo has no other channel", () => {
    expect(soloPipelineFingerprint(pipeline([], []), "fp", { CURSOR_API_KEY: "sk" })).not.toBe(
      soloPipelineFingerprint(pipeline([], []), "fp", {}),
    );
  });

  test("a GH_TOKEN rotation through the store spends no drain", () => {
    expect(soloPipelineFingerprint(pipeline([], []), "fp", { GH_TOKEN: "ghp_one" })).toBe(
      soloPipelineFingerprint(pipeline([], []), "fp", { GH_TOKEN: "ghp_two" }),
    );
  });

  test("a sibling pipeline's declared key is invisible to this one", () => {
    const work = pipeline([], ["SLACK_BOT_TOKEN"]);
    expect(soloPipelineFingerprint(work, "fp", { SLACK_BOT_TOKEN: "xoxb-1" })).toBe(
      soloPipelineFingerprint(work, "fp", {}),
    );
  });

  test("an engine that cannot enumerate keeps its null", () => {
    expect(soloPipelineFingerprint(pipeline([], []), null, { CURSOR_API_KEY: "sk" })).toBeNull();
  });
});
