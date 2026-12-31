import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vite-plus/test";
import type { ContainerTenant } from "./container-tenants.ts";
import { defaultCommandRunner } from "./deployment-compose.ts";
import type { RunnerExecution } from "./runner/connect.ts";
import { DEFAULT_RUNNER_PORT } from "./runner/protocol.ts";
import { closed, connected, PLACE, startIn, tempDir } from "./runner/runner-test-kit.ts";
import { buildTenantImages, tenantImageName } from "./tenant-image.ts";
import { PROCESS_IO } from "./verb-io.ts";

const HAS_DOCKER = process.env["PHOEBE_DOCKER_TEST"] === "1";
const SLOW = { timeout: 300_000 };

const ORCHESTRATOR = "phoebe-tenant-image-test";
const ORCHESTRATOR_DOCKERFILE = `
FROM debian:bookworm-slim
RUN mkdir -p /usr/local/lib/node_modules/@anthropic-ai/claude-code/bin \\
 && cd /usr/local/lib/node_modules/@anthropic-ai/claude-code/bin \\
 && printf '#!/bin/sh\\necho stand-in for claude\\n' > claude.exe \\
 && chmod 0755 claude.exe
`;

const TENANT_DOCKERFILE = `
FROM debian:bookworm-slim AS dev
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git
RUN useradd app
COPY tool.txt /tool.txt
ONBUILD COPY . /from-phoebe
HEALTHCHECK CMD false
STOPSIGNAL SIGQUIT
USER app
ENTRYPOINT ["false"]

FROM debian:bookworm-slim
RUN false
`;

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const remove = (kind: "container" | "image", name: string): void => {
  spawnSync("docker", [kind, "rm", "--force", name], { stdio: "ignore" });
};

const imageId = (name: string): string => docker("image", "inspect", "--format", "{{.Id}}", name);

function repository(files: Record<string, string>): string {
  const dir = tempDir();
  const git = (...args: string[]): void => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    execFileSync("git", [...who, ...args], { cwd: dir, stdio: "pipe" });
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "--message", "first");
  return `file://${dir}`;
}

function tenantOf(name: string, files: Record<string, string>, target?: string): ContainerTenant {
  const slug = `phoebe-test/${name}`;
  onTestFinished(() => remove("image", tenantImageName(slug)));
  return {
    slug,
    repoUrl: repository(files),
    defaultBranch: "main",
    container: { dockerfile: "Dockerfile", ...(target === undefined ? {} : { target }) },
  };
}

const build = (...tenants: ContainerTenant[]) =>
  buildTenantImages({
    tenants,
    orchestratorContainer: ORCHESTRATOR,
    rebuild: false,
    runner: defaultCommandRunner,
    io: PROCESS_IO,
  });

function startRunnerIn(image: string, key: string): { log: () => string; port: () => number } {
  const id = docker(
    "run",
    "--detach",
    "--init",
    "--cap-drop",
    "ALL",
    ...["SETUID", "SETGID", "KILL", "CHOWN"].flatMap((name) => ["--cap-add", name]),
    "--security-opt",
    "no-new-privileges",
    "--env",
    `PHOEBE_RUNNER_KEY=${key}`,
    "--publish",
    `127.0.0.1::${DEFAULT_RUNNER_PORT}`,
    image,
  );
  onTestFinished(() => remove("container", id));
  return {
    log: () => docker("logs", id),
    port: () => Number(docker("port", id, `${DEFAULT_RUNNER_PORT}/tcp`).split(":").at(-1)),
  };
}

async function said(execution: RunnerExecution, script: string): Promise<string> {
  const child = startIn(execution, script, { cwd: "/", env: {} });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  await closed(child);
  return output.trim();
}

describe.runIf(HAS_DOCKER)("a tenant's image, built by Docker", () => {
  beforeAll(() => {
    execFileSync(
      "docker",
      ["buildx", "build", "--builder", docker("context", "show"), "--tag", ORCHESTRATOR, "-"],
      { input: ORCHESTRATOR_DOCKERFILE, stdio: ["pipe", "inherit", "inherit"] },
    );
    docker("container", "create", "--name", ORCHESTRATOR, ORCHESTRATOR);
  }, SLOW.timeout);
  afterAll(() => {
    remove("container", ORCHESTRATOR);
    remove("image", ORCHESTRATOR);
  });

  test("runs a unit's command with the repository's tools and Phoebe's CLIs", SLOW, async () => {
    const files = { Dockerfile: TENANT_DOCKERFILE, "tool.txt": "from the repository" };
    const tenant = tenantOf("small", files, "dev");
    const orchestrator = imageId(ORCHESTRATOR);
    expect(await build(tenant)).toEqual([]);
    const image = tenantImageName(tenant.slug);

    const key = randomBytes(32);
    const runner = startRunnerIn(image, key.toString("hex"));
    await expect.poll(runner.log, { timeout: 30_000 }).toContain("Listening on port");
    const unit = await (await connected({ port: runner.port(), key })).openUnit(PLACE);
    expect(await said(unit, "cat /tool.txt")).toBe("from the repository");
    expect(await said(unit, "git --version")).toContain("git version");
    expect(await said(unit, "claude")).toBe("stand-in for claude");
    expect(await said(unit, "command -v node || echo no node on PATH")).toBe("no node on PATH");
    expect(Number(await said(unit, "id -u"))).toBeGreaterThanOrEqual(20_000);
    expect(await said(unit, "ls -A /from-phoebe")).toBe("package.json\nsrc");

    const config = JSON.parse(docker("image", "inspect", "--format", "{{json .Config}}", image));
    expect(config).toMatchObject({ StopSignal: "SIGTERM", Healthcheck: { Test: ["NONE"] } });

    const built = imageId(image);
    expect(await build(tenant)).toEqual([]);
    expect(imageId(image)).toBe(built);
    expect(imageId(ORCHESTRATOR)).toBe(orchestrator);
  });

  test("a devcontainer.json's features and containerEnv reach a unit's command", SLOW, async () => {
    const feature = { id: "hello", version: "1.0.0", name: "Hello" };
    const tenant = tenantOf("devcontainer", {
      Dockerfile: TENANT_DOCKERFILE,
      "tool.txt": "from the repository",
      ".devcontainer/hello/devcontainer-feature.json": JSON.stringify({
        ...feature,
        containerEnv: { FROM_FEATURE: "set by a feature" },
      }),
      ".devcontainer/hello/install.sh": "echo installed > /from-feature",
      ".devcontainer/devcontainer.json": JSON.stringify({
        build: { dockerfile: "../Dockerfile", context: "..", target: "dev" },
        features: { "./hello": {} },
        containerEnv: { NODE_OPTIONS: "--max-old-space-size=512", ODD: 'a "b" $HOME\nc' },
        postCreateCommand: "false",
      }),
    });
    const devcontainer = ".devcontainer/devcontainer.json";
    expect(await build({ ...tenant, container: { devcontainer } })).toEqual([]);

    const key = randomBytes(32);
    const runner = startRunnerIn(tenantImageName(tenant.slug), key.toString("hex"));
    await expect.poll(runner.log, { timeout: 30_000 }).toContain("Listening on port");
    const unit = await (await connected({ port: runner.port(), key })).openUnit(PLACE);
    expect(await said(unit, "cat /tool.txt /from-feature")).toBe("from the repositoryinstalled");
    expect(await said(unit, 'echo "$FROM_FEATURE|$NODE_OPTIONS"')).toBe(
      "set by a feature|--max-old-space-size=512",
    );
    expect(await said(unit, 'echo "$ODD"')).toBe('a "b" $HOME\nc');
    expect(await said(unit, "claude")).toBe("stand-in for claude");
  });

  test(
    "a Dockerfile that does not build leaves the next tenant's image to be built",
    SLOW,
    async () => {
      const broken = tenantOf("broken", { Dockerfile: TENANT_DOCKERFILE, "tool.txt": "x" });
      const plain = tenantOf("plain", { Dockerfile: "FROM debian:bookworm-slim" });
      expect(await build(broken, plain)).toMatchObject([{ tenant: broken.slug }]);
      const runner = startRunnerIn(tenantImageName(plain.slug), "a".repeat(64));
      await expect
        .poll(runner.log, { timeout: 30_000 })
        .toContain("Install git, ca-certificates in the Dockerfile");
    },
  );

  test("the runner says that Alpine is not supported", SLOW, async () => {
    const alpine = tenantOf("alpine", { Dockerfile: "FROM alpine:3.25" });
    expect(await build(alpine)).toEqual([]);
    const runner = startRunnerIn(tenantImageName(alpine.slug), "a".repeat(64));
    await expect.poll(runner.log, { timeout: 30_000 }).toContain("Alpine and distroless images");
  });
});
