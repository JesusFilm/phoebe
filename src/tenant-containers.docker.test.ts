import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vite-plus/test";
import type { ContainerTenant } from "./container-tenants.ts";
import { usageOnHost } from "./container-usage.ts";
import { DEFAULT_RUNNER_PORT } from "./runner/protocol.ts";
import { tempDir } from "./runner/runner-test-kit.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { tenantVolumeName } from "./tenant-compose.ts";
import { lookAtTenantContainers } from "./tenant-container-state.ts";
import { tenantImageName } from "./tenant-image.ts";
import { tenantServiceName } from "./tenant-keys.ts";
import { PROCESS_IO } from "./verb-io.ts";

const HAS_DOCKER = process.env["PHOEBE_DOCKER_TEST"] === "1";
const SLOW = { timeout: 600_000 };

const ROOT = join(import.meta.dirname, "..");
const TEST_IMAGE = "phoebe-runner-test";
const ORCHESTRATOR = "phoebe-tenants-test-runtime";
const SLUGS = ["phoebe-test/first", "phoebe-test/second"] as const;

const TENANT_DOCKERFILE = `
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git
RUN echo "a tool" > /tool.txt && groupadd shared-tools
`;

const USES_ALL_MEMORY =
  "for i in $(seq 200); do (head -c 20m /dev/zero; sleep 60) | tail -n 1 >/dev/null & done; wait";

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "");

const idsOf = (kind: "container" | "network" | "volume", project: string): string[] => {
  const all = kind === "container" ? ["--all"] : [];
  const filter = `label=com.docker.compose.project=${project}`;
  return linesOf(docker(kind, "ls", ...all, "--quiet", "--filter", filter));
};

function removeProject(project: string): void {
  for (const kind of ["container", "network", "volume"] as const) {
    for (const id of idsOf(kind, project)) {
      const force = kind === "container" ? ["--force"] : [];
      spawnSync("docker", [kind, "rm", ...force, id], { stdio: "ignore" });
    }
  }
}

function repository(): string {
  const dir = tempDir();
  const git = (...args: string[]): void => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    execFileSync("git", [...who, ...args], { cwd: dir, stdio: "pipe" });
  };
  writeFileSync(join(dir, "Dockerfile"), TENANT_DOCKERFILE);
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "--message", "first");
  return `file://${dir}`;
}

function deployment(project: string, services: Record<string, unknown>) {
  const cwd = tempDir();
  mkdirSync(join(cwd, "container"));
  writeFileSync(
    join(cwd, "container", "compose.yml"),
    JSON.stringify({ name: project, services }, null, 2),
  );
  onTestFinished(() => removeProject(project));
  const deps = { cwd, io: PROCESS_IO, inContainer: false, dockerAvailable: true };
  const nameOf = (service: string): string => `${project}-${service}-1`;
  return {
    cwd,
    start: (...tenants: ContainerTenant[]) =>
      runStart({
        build: false,
        deps: {
          ...deps,
          containerTenants: () => Promise.resolve({ tenants, refused: [], skipped: [] }),
        },
      }),
    stop: () => runStop({ now: false, deps }),
    seen: async (...all: ContainerTenant[]) => {
      const service = { Name: nameOf("phoebe"), Project: project };
      const slugs = all.map(({ slug }) => slug);
      return [...(await lookAtTenantContainers({ service, slugs })).values()].map(
        ({ state }) => state,
      );
    },
    orchestrator: nameOf("phoebe"),
    containerOf: ({ slug }: ContainerTenant) => nameOf(tenantServiceName(slug)),
  };
}

function tenants(): [ContainerTenant, ContainerTenant] {
  const repoUrl = repository();
  const container = { dockerfile: "Dockerfile", group: "shared-tools" };
  const [first, second] = SLUGS.map((slug) => ({
    slug,
    repoUrl,
    defaultBranch: "main",
    container,
  }));
  return [{ ...first!, limits: { memory: "2g", cpus: 1 } }, second!];
}

const orchestratorService = { image: ORCHESTRATOR, init: true };

const stateOf = (container: string): { Running: boolean; StartedAt: string; FinishedAt: string } =>
  JSON.parse(docker("container", "inspect", "--format", "{{json .State}}", container));

const addressesOf = (container: string): string[] =>
  linesOf(
    docker(
      "container",
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}",
      container,
    ),
  );

const canReach = (from: string, address: string): boolean => {
  const probe = `timeout 5 bash -c '</dev/tcp/${address}/${DEFAULT_RUNNER_PORT}'`;
  const { status } = spawnSync("docker", ["exec", from, "bash", "-c", probe], { stdio: "ignore" });
  return status === 0;
};

function testInside(orchestrator: string, ...name: string[]): void {
  execFileSync(
    "docker",
    [
      "exec",
      "--env",
      `PHOEBE_TENANTS_TEST_SLUGS=${SLUGS.join(",")}`,
      orchestrator,
      "node_modules/.bin/vp",
      "test",
      "src/tenant-unit.docker.test.ts",
      ...name,
    ],
    { stdio: "inherit" },
  );
}

describe.runIf(HAS_DOCKER)("tenants' containers, run by Docker", () => {
  beforeAll(() => {
    const build = (tag: string, dockerfile: string, context: string): void => {
      execFileSync("docker", ["build", "--file", dockerfile, "--tag", tag, context], {
        cwd: ROOT,
        stdio: "inherit",
      });
    };
    build(TEST_IMAGE, "scripts/runner-container/Dockerfile", ".");
    const standIn = join("scripts", "tenant-containers");
    build(ORCHESTRATOR, join(standIn, "Dockerfile"), standIn);
  }, SLOW.timeout);
  afterAll(() => {
    for (const image of [...SLUGS.map(tenantImageName), ORCHESTRATOR]) {
      spawnSync("docker", ["image", "rm", "--force", image], { stdio: "ignore" });
    }
  });

  test(
    "two tenants start apart from each other, one is replaced, one works a unit, and one opts out",
    SLOW,
    async () => {
      const project = "phoebe-tenants-test";
      const d = deployment(project, { phoebe: orchestratorService });
      const [first, second] = tenants();
      const running = (): string[] =>
        [d.orchestrator, d.containerOf(first)].map((name) => stateOf(name).StartedAt);

      expect(await d.start()).toEqual({ kind: "started" });
      expect(await d.start(first)).toEqual({ kind: "already-running", needsRestart: true });
      expect(await d.stop()).toEqual({ kind: "stopped" });
      expect(await d.start(first)).toEqual({ kind: "started" });

      const before = running();
      expect(await d.start(first, second)).toEqual({ kind: "already-running" });
      expect(running()).toEqual(before);

      const startOf = (tenant: ContainerTenant) => stateOf(d.containerOf(tenant)).StartedAt;
      const [firstStart, secondStart] = [startOf(first), startOf(second)];
      const changed = { ...second, container: { dockerfile: "Dockerfile" } };
      expect(await d.start(first, changed)).toEqual({ kind: "already-running" });
      expect(running()).toEqual(before);
      expect(startOf(first)).toBe(firstStart);
      expect(startOf(second)).not.toBe(secondStart);
      expect(await d.start(first, second)).toEqual({ kind: "already-running" });

      testInside(d.orchestrator);

      for (const [from, to] of [
        [first, second],
        [second, first],
      ] as const) {
        const addresses = addressesOf(d.containerOf(to));
        expect(addresses).toHaveLength(2);
        expect(addresses.some((address) => canReach(d.orchestrator, address))).toBe(true);
        expect(addresses.filter((address) => canReach(d.containerOf(from), address))).toEqual([]);
      }

      const sharedMemory = docker("exec", d.containerOf(first), "stat", "-fc", "%b %S", "/dev/shm");
      const [blocks, size] = sharedMemory.split(" ").map(Number) as [number, number];
      expect(blocks * size).toBe(1024 ** 3);

      const limitsOf = (tenant: ContainerTenant): string => {
        const { Memory, MemorySwap, NanoCpus } = JSON.parse(
          docker("container", "inspect", "--format", "{{json .HostConfig}}", d.containerOf(tenant)),
        ) as Record<string, number>;
        return [Memory, MemorySwap, NanoCpus].join(" ");
      };
      expect(limitsOf(first)).toBe(`${2 * 1024 ** 3} ${2 * 1024 ** 3} ${1e9}`);
      expect(limitsOf(second)).toBe("0 0 0");

      const usage = await usageOnHost({ configDir: d.cwd });
      expect(usage).toMatchObject({ engineMemory: null, volumes: { project } });
      const { sizes } = usage.volumes as { sizes: ReadonlyMap<string, string> };
      const sizeOf = ({ slug }: ContainerTenant) => sizes.get(tenantVolumeName(project, slug));
      expect([sizeOf(first), sizeOf(second)]).toEqual([
        expect.stringMatching(/^[\d.]+ ?[kMG]?B$/),
        expect.stringMatching(/^[\d.]+ ?[kMG]?B$/),
      ]);

      const seen = () => d.seen(first, second);
      expect(await seen()).toEqual(["running", "running"]);
      docker("container", "pause", d.containerOf(first));
      expect(await seen()).toEqual(["frozen", "running"]);
      docker("container", "unpause", d.containerOf(first));
      const link = `${project}_${tenantServiceName(first.slug)}-link`;
      docker("network", "disconnect", link, d.orchestrator);
      expect(await seen()).toEqual(["not on its network", "running"]);
      expect(await d.start(first, second)).toEqual({ kind: "already-running" });
      docker("container", "stop", d.containerOf(second));
      expect(await seen()).toEqual(["running", "stopped"]);
      expect(await d.start(first, second)).toEqual({ kind: "already-running" });
      expect(await seen()).toEqual(["running", "running"]);

      docker("container", "update", "--restart", "no", d.containerOf(first));
      docker("exec", "--detach", d.containerOf(first), "sh", "-c", USES_ALL_MEMORY);
      await expect.poll(seen, { timeout: 60_000 }).toEqual(["out of memory", "running"]);
      expect(await d.start(first, second)).toEqual({ kind: "already-running" });
      expect(await seen()).toEqual(["running", "running"]);

      expect(await d.stop()).toEqual({ kind: "stopped" });
      const finished = [d.orchestrator, d.containerOf(first), d.containerOf(second)].map((name) => {
        const { Running, FinishedAt } = stateOf(name);
        expect(Running).toBe(false);
        return Date.parse(FinishedAt);
      });
      expect(Math.min(finished[1]!, finished[2]!)).toBeGreaterThan(finished[0]!);

      expect(await d.start(first, second)).toEqual({ kind: "started" });
      const volumes = idsOf("volume", project);
      expect(volumes).toHaveLength(2);
      expect(await d.start(first)).toEqual({ kind: "already-running" });
      expect(idsOf("container", project)).toHaveLength(2);
      expect(idsOf("volume", project)).toEqual(volumes);
      expect(idsOf("network", project)).toHaveLength(3);
    },
  );

  test("the orchestrator reaches them when it shares a sidecar's network", SLOW, async () => {
    const d = deployment("phoebe-tenants-sidecar-test", {
      tailscale: orchestratorService,
      phoebe: { ...orchestratorService, network_mode: "service:tailscale" },
    });
    expect(await d.start(...tenants())).toEqual({ kind: "started" });
    testInside(d.orchestrator, "--testNamePattern", "in reach by name");
  });
});
