import { describe, expect, test } from "vite-plus/test";
import { createContainerGate, type GatedEngine } from "./container-gate.ts";
import type { HeldTenant } from "./deployment-state.ts";
import { WorkspaceTenantAxisSkip, type FleetDiscoverResult, type TenantSample } from "./tenants.ts";

const ROOT = "/etc/phoebe/phoebe.config.ts";
const CONTAINER = { dockerfile: "Dockerfile" };
const NEW_ENGINE: GatedEngine = { label: "JesusFilm/phoebe@main", supportsContainer: true };
const OLD_ENGINE: GatedEngine = { label: "JesusFilm/phoebe@v0.10.0", supportsContainer: false };

function sampleOf(name: string): TenantSample {
  const dir = `/etc/phoebe/${name}`;
  return {
    tenant: {
      id: dir,
      dir,
      slug: `acme/${name}`,
      configPath: `${dir}/phoebe.config.ts`,
      envPath: `${dir}/.env`,
      gitIdentity: null,
    },
    fingerprint: "1:1",
  };
}

function harness(configs: Record<string, Record<string, unknown> | Error>) {
  const refusals: (readonly HeldTenant[])[] = [];
  const warnings: string[] = [];
  const gate = createContainerGate({
    loadConfig: async (path) => {
      const config = configs[path] ?? {};
      if (config instanceof Error) throw config;
      return config;
    },
    rootConfigPath: ROOT,
    onRefused: (refused) => refusals.push(refused),
    warn: (message) => warnings.push(message),
  });
  gate.useEngine(NEW_ENGINE);
  const poll = async (...names: string[]) => {
    const result = (await gate.gate(() => names.map(sampleOf))()) as FleetDiscoverResult;
    return { ran: result.samples.map(({ tenant }) => tenant.slug), hold: result.hold };
  };
  return { gate, poll, refusals, warnings, configs };
}

const path = (name: string): string => `/etc/phoebe/${name}/phoebe.config.ts`;

describe("the container gate (#1307)", () => {
  test("an engine that supports the block gets the tenant", async () => {
    const h = harness({ [path("own")]: { container: CONTAINER } });
    expect(await h.poll("own", "shared")).toEqual({ ran: ["acme/own", "acme/shared"], hold: [] });
    expect(h.warnings).toEqual([]);
    expect(h.refusals).toEqual([]);
  });

  test("an engine that does not is refused the tenant, and only that tenant", async () => {
    const h = harness({ [path("own")]: { container: CONTAINER } });
    h.gate.useEngine(OLD_ENGINE);
    expect(await h.poll("own", "shared")).toEqual({ ran: ["acme/shared"], hold: [] });
    expect(h.refusals.at(-1)?.map(({ slug }) => slug)).toEqual(["acme/own"]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(
      /acme\/own not started.*JesusFilm\/phoebe@v0\.10\.0 does not support it\. Move `engine`/,
    );
  });

  test("a refusal is said once, and lifts when the engine moves", async () => {
    const h = harness({ [path("own")]: { container: CONTAINER } });
    h.gate.useEngine(OLD_ENGINE);
    await h.poll("own");
    await h.poll("own");
    expect(h.warnings).toHaveLength(1);
    expect(h.refusals).toHaveLength(1);

    h.gate.useEngine(NEW_ENGINE);
    expect((await h.poll("own")).ran).toEqual(["acme/own"]);
    expect(h.refusals.at(-1)).toEqual([]);
  });

  test("the root config's own lifecycle commands refuse a workspace tenant", async () => {
    const h = harness({
      [ROOT]: { workspace: {}, deployment: { startCommand: "./up.sh", stopCommand: "./down.sh" } },
      [path("own")]: { container: CONTAINER },
    });
    expect((await h.poll("own", "shared")).ran).toEqual(["acme/shared"]);
    expect(h.warnings[0]).toContain("in the root config");

    h.configs[ROOT] = { workspace: {}, deployment: { slotCap: 2 } };
    expect((await h.poll("own", "shared")).ran).toEqual(["acme/own", "acme/shared"]);
  });

  test("a block the config check refuses is not left running on the hold", async () => {
    const h = harness({ [path("own")]: { container: CONTAINER, legacyAgentGitHubToken: true } });
    expect(await h.poll("own")).toEqual({ ran: [], hold: [] });
    expect(h.warnings[0]).toContain("remove `legacyAgentGitHubToken`");
  });

  test("a config that will not load holds the tenant beside discovery's own holds", async () => {
    const h = harness({ [path("own")]: new Error("mid-rewrite") });
    const gated = h.gate.gate(() => ({ samples: [sampleOf("own")], hold: ["/etc/phoebe/gone"] }));
    expect(await gated()).toEqual({ samples: [], hold: ["/etc/phoebe/gone", "/etc/phoebe/own"] });
    expect(h.warnings[0]).toContain("mid-rewrite");
  });

  test("a discovery error reaches the supervisor as it was thrown", async () => {
    const h = harness({});
    const gated = h.gate.gate(() => {
      throw new WorkspaceTenantAxisSkip("unreadable root");
    });
    await expect(gated()).rejects.toBeInstanceOf(WorkspaceTenantAxisSkip);
  });
});
