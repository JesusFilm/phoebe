import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { usageInside, usageOnHost } from "./container-usage.ts";
import type { DoctorCheck } from "./contracts/doctor.ts";
import type { CommandRunner } from "./deployment-compose.ts";
import { runDoctor } from "./doctor.ts";
import { tenantVolumeName } from "./tenant-compose.ts";

const GIB = 1024 ** 3;
const container = { dockerfile: "Dockerfile" };
const UPDATES = "phoebe-agent/kinds/dependency-updates";
const SECURITY = "phoebe-agent/kinds/dependency-security";

type Machine = { memory?: number; volumes?: string; dockerAvailable?: boolean };

function tenant(name: string, own: object = {}): object {
  return {
    repoSlug: `acme/${name}`,
    repoUrl: `https://github.com/acme/${name}.git`,
    installCommand: "true",
    checkCommand: "true",
    testCommand: "true",
    ...own,
  };
}

const kinds = (block: object) => ({ pipelines: { work: { kinds: block } } });

function doctorOver(files: Record<string, object | string>) {
  const root = mkdtempSync(join(tmpdir(), "phoebe-container-usage-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ "container/compose.yml": "{}", ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(
      join(root, name),
      typeof content === "string" ? content : `export default ${JSON.stringify(content)};`,
    );
  }
  return async ({ memory = 0, volumes = "[]", dockerAvailable = true }: Machine = {}) => {
    const asked: string[] = [];
    const runner: CommandRunner = ({ args }) => {
      asked.push(args.join(" "));
      const service = { Service: "phoebe", Name: "phoebe-phoebe-1", Project: "phoebe" };
      const stdout = args.includes("ps")
        ? JSON.stringify(service)
        : args.includes("df")
          ? volumes
          : String(memory);
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    };
    const { checks, tenants } = await runDoctor(
      { configDir: root },
      {
        env: { PHOEBE_DATA_DIR: join(root, "data") },
        git: () => "",
        npm: () => "",
        fetchFn: () => Promise.reject(new Error("offline")),
        inContainer: false,
        docker: { runner, dockerAvailable },
      },
    );
    const find = (list: readonly DoctorCheck[] | undefined, id: string) =>
      list?.find((check) => check.id === id);
    return {
      asked,
      deployment: find(checks, "container-limits"),
      of: (slug: string, id = "container-limits") =>
        find(tenants.find((row) => row.slug === slug)?.checks, id),
    };
  };
}

describe("the container-limits check", () => {
  test("shows the limit beside the most units at once and the disk use", async () => {
    const doctor = doctorOver({
      "phoebe.config.ts": {
        workspace: { tenants: ["one", "two", "shared"] },
        deployment: {
          slotCap: 3,
          containers: { memory: "8g", tenants: { one: { memory: "12g", cpus: 4 } } },
        },
      },
      "one/phoebe.config.ts": tenant("one", {
        container,
        pipelines: { work: { concurrency: 5 }, off: { concurrency: 9, disabled: true } },
      }),
      "two/phoebe.config.ts": tenant("two", { container }),
      "shared/phoebe.config.ts": tenant("shared"),
    });
    const volumes = JSON.stringify([
      { Name: "phoebe_tenant-of-someone-else-data", Size: "9GB" },
      { Name: tenantVolumeName("phoebe", "acme/one"), Size: "1.2GB" },
    ]);
    const report = await doctor({ volumes });
    expect(report.of("acme/one")).toEqual({
      id: "container-limits",
      state: "ok",
      detail: "memory limit 12g, CPU limit 4, at most 3 unit(s) at once, its volume holds 1.2GB",
    });
    expect(report.of("acme/two")).toMatchObject({
      state: "ok",
      detail: "memory limit 8g, no CPU limit, at most 1 unit(s) at once, no volume yet",
    });
    expect(report.of("acme/shared")).toBeUndefined();
    expect(report.deployment).toBeUndefined();
  });

  test("warns without a memory limit, and about limits that count for nothing", async () => {
    const doctor = doctorOver({
      "phoebe.config.ts": {
        workspace: { tenants: ["one"] },
        deployment: { containers: { tenants: { onee: { memory: "8g" } } } },
      },
      "one/phoebe.config.ts": tenant("one", {
        container,
        deployment: { containers: { memory: "64g" } },
      }),
    });
    const report = await doctor();
    expect(report.of("acme/one")?.state).toBe("warn");
    expect(report.of("acme/one")?.detail).toMatch(
      /^no memory limit,.*Set `deployment\.containers\.memory`.*tenant's own config has no effect/,
    );
    expect(report.deployment).toMatchObject({
      state: "warn",
      detail: expect.stringContaining('names "onee"'),
    });
  });

  test("a tenant that runs alone sets its own, and a refused block fails", async () => {
    const solo = (memory: string) =>
      doctorOver({
        "phoebe.config.ts": tenant("solo", { container, deployment: { containers: { memory } } }),
      });
    expect((await solo("2g")()).of("acme/solo")).toMatchObject({ state: "ok" });
    const refused = doctorOver({
      "phoebe.config.ts": {
        workspace: { tenants: ["one"] },
        deployment: { containers: { memory: "8" } },
      },
      "one/phoebe.config.ts": tenant("one", { container }),
    });
    const failure = {
      state: "fail",
      detail: expect.stringContaining("must be a number with `m` or `g`"),
    };
    const report = await refused();
    expect(report.of("acme/one")).toMatchObject(failure);
    expect(report.deployment).toMatchObject(failure);
    expect((await solo("8")()).deployment).toMatchObject(failure);
  });

  test("the slot cap in the deployment's .env counts", async () => {
    const doctor = doctorOver({
      "phoebe.config.ts": tenant("solo", { container, pipelines: { work: { concurrency: 5 } } }),
      ".env": "PHOEBE_DEPLOYMENT_SLOT_CAP=2\n",
    });
    expect((await doctor()).of("acme/solo")?.detail).toContain("at most 2 unit(s) at once");
  });

  test("says why the disk use is not known", async () => {
    const doctor = doctorOver({ "phoebe.config.ts": tenant("solo", { container }) });
    const report = await doctor({ dockerAvailable: false });
    expect(report.of("acme/solo")?.detail).toContain(
      "disk use not known (Docker is not on the PATH)",
    );
    expect(usageInside(0)).toMatchObject({ volumes: expect.stringContaining("on the host") });
  });

  test("an aborted question starts no Docker command", async () => {
    const asked: string[] = [];
    const root = mkdtempSync(join(tmpdir(), "phoebe-container-usage-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "container"));
    writeFileSync(join(root, "container/compose.yml"), "{}");
    const usage = await usageOnHost({
      configDir: root,
      dockerAvailable: true,
      signal: AbortSignal.abort(),
      runner: ({ args }) => {
        asked.push(args.join(" "));
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    });
    expect(asked).toEqual([]);
    expect(usage.volumes).toContain("Docker did not answer");
  });

  test("Docker is not asked when no tenant has a container or runs Renovate", async () => {
    const report = await doctorOver({ "phoebe.config.ts": tenant("solo") })();
    expect(report.asked).toEqual([]);
  });
});

describe("the renovate-memory check", () => {
  const checkFor = async (own: object, memory: number) =>
    (await doctorOver({ "phoebe.config.ts": tenant("solo", own) })({ memory })).of(
      "acme/solo",
      "renovate-memory",
    );
  const updates = (options: object = {}) =>
    kinds({ "dependency-updates": { path: UPDATES, ...options } });

  test("warns when the container that runs Renovate has less than 4 GiB", async () => {
    for (const own of [updates(), { container, ...updates() }]) {
      expect(await checkFor(own, 2 * GIB)).toMatchObject({
        state: "warn",
        detail: expect.stringContaining("has a memory limit of 2 GiB"),
      });
    }
    const security = kinds({
      "dependency-security": { path: SECURITY, sources: ["native", "renovate"] },
    });
    expect(await checkFor(security, 2 * GIB)).toMatchObject({ state: "warn" });
  });

  test("knows the kind by any path that loads it", async () => {
    for (const path of [`${UPDATES}/`, `${UPDATES}/index.ts`]) {
      expect(await checkFor(updates({ path }), 2 * GIB)).toMatchObject({ state: "warn" });
    }
  });

  test("is absent for a tenant or a pipeline that is switched off", async () => {
    const block = { "dependency-updates": { path: UPDATES } };
    const off = { pipelines: { work: { kinds: block, disabled: true } } };
    expect(await checkFor(off, 2 * GIB)).toBeUndefined();
    expect(await checkFor({ disabled: true, ...updates() }, 2 * GIB)).toBeUndefined();
  });

  test("is absent with 4 GiB, with no limit, and without the source", async () => {
    expect(await checkFor(updates(), 4 * GIB)).toBeUndefined();
    expect(await checkFor(updates(), 0)).toBeUndefined();
    expect(await checkFor(updates({ sources: ["native"] }), 2 * GIB)).toBeUndefined();
    expect(await checkFor(updates({ disabled: true }), 2 * GIB)).toBeUndefined();
    const security = kinds({ "dependency-security": SECURITY });
    expect(await checkFor(security, 2 * GIB)).toBeUndefined();
  });

  test("in the container, the limit is the one Node sees", () => {
    expect(usageInside(2 * GIB).engineMemory).toBe(2 * GIB);
    expect(usageInside(0).engineMemory).toBeNull();
  });
});
