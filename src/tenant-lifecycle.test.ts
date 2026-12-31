import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { parseDotenv } from "../bootstrap/engine-child-env.ts";
import type { ContainerTenant, ContainerTenants } from "./container-tenants.ts";
import type { CommandResult, CommandRunner } from "./deployment-compose.ts";
import { imageProblem } from "./runner/image-requirements.ts";
import { runStart, runStartCli } from "./start.ts";
import { runStop } from "./stop.ts";
import { tenantImageName } from "./tenant-image.ts";
import { runnerKeyOf, tenantServiceName } from "./tenant-keys.ts";

const PROJECT = "phoebe";
const ORCHESTRATOR = "phoebe-phoebe-1";
const COMPOSE = join("container", "compose.tenants.yml");

const tenant = (name: string, group?: string): ContainerTenant => ({
  slug: `acme/${name}`,
  repoUrl: `https://github.com/acme/${name}.git`,
  defaultBranch: "main",
  container: { dockerfile: "Dockerfile", ...(group === undefined ? {} : { group }) },
});
const ONE = tenant("one");
const TWO = tenant("two");
const containerOf = ({ slug }: ContainerTenant) => `${PROJECT}-${tenantServiceName(slug)}-1`;
const linkOf = ({ slug }: ContainerTenant) => `${PROJECT}_${tenantServiceName(slug)}-link`;

type ComposeService = Record<string, unknown> & {
  image: string;
  labels: Record<string, string>;
  environment: Record<string, string>;
};
type ComposeFile = Record<"services" | "networks" | "volumes", Record<string, ComposeService>>;

type Container = {
  state: string;
  image: string;
  labels: Record<string, string>;
  key?: string | undefined;
  joined: Set<string>;
};

function deployment() {
  const cwd = mkdtempSync(join(tmpdir(), "phoebe-tenant-lifecycle-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "container"));
  writeFileSync(join(cwd, "container", "compose.yml"), "services: {}\n");
  writeFileSync(join(cwd, ".env"), "GH_TOKEN=x");

  const containers = new Map<string, Container>();
  const networks = new Map<string, string>();
  const images = new Map<string, string>();
  const madeFrom = new Map<string, string>();
  const calls: string[] = [];
  const machine = {
    engine: "28.0.0",
    compose: "5.6.0",
    networkMode: "phoebe_default",
    unbuildable: new Set<string>(),
    crashing: new Set<string>(),
    busy: new Map<string, Promise<void>>(),
    logs: "",
    unreadableLogs: new Set<string>(),
  };
  let built = 0;

  const composeFile = (): ComposeFile =>
    JSON.parse(readFileSync(join(cwd, COMPOSE), "utf8").replaceAll(/^#.*$/gm, "")) as ComposeFile;

  const compose = (args: readonly string[], env: NodeJS.ProcessEnv | undefined): string => {
    if (args.includes("version")) return machine.compose;
    if (args.includes("ps")) {
      return [...containers]
        .map(([Name, { state, labels }]) => {
          const Labels = Object.entries(labels)
            .map((pair) => pair.join("="))
            .join(",");
          const Service = Name === ORCHESTRATOR ? "phoebe" : Name.slice(PROJECT.length + 1, -2);
          return JSON.stringify({ Service, Name, Project: PROJECT, State: state, Labels });
        })
        .join("\n");
    }
    if (args.includes("stop")) {
      containers.get(ORCHESTRATOR)!.state = "exited";
      return "";
    }
    const withTenants = args.some((arg) => arg.endsWith("compose.tenants.yml"));
    if (!args.includes("--no-deps")) {
      const labels = withTenants ? composeFile().services["phoebe"]!.labels : {};
      const known = withTenants ? Object.keys(composeFile().services) : [];
      const before = containers.get(ORCHESTRATOR);
      const isSame = JSON.stringify(before?.labels) === JSON.stringify(labels);
      const joined = isSame ? before!.joined : new Set(["phoebe_default"]);
      containers.set(ORCHESTRATOR, { state: "running", image: "sha256:runtime", labels, joined });
      for (const name of containers.keys()) {
        const isKnown = known.some((service) => name === `${PROJECT}-${service}-1`);
        if (name !== ORCHESTRATOR && !isKnown) containers.delete(name);
      }
      return "";
    }
    const service = args.at(-1)!;
    const { image, labels, environment } = composeFile().services[service]!;
    const variable = /^\$\{(\w+):-\}$/.exec(environment["PHOEBE_RUNNER_KEY"]!)![1]!;
    const slug = labels["phoebe.tenant"]!;
    containers.set(`${PROJECT}-${service}-1`, {
      state: machine.crashing.has(slug) ? "restarting" : "running",
      image: images.get(image)!,
      labels,
      key: env?.[variable],
      joined: new Set(),
    });
    for (const end of ["link", "out"]) networks.set(`${PROJECT}_${service}-${end}`, slug);
    return "";
  };

  const inspect = (format: string, name: string): string => {
    const { image, labels, joined } = containers.get(name) ?? containers.get(ORCHESTRATOR)!;
    if (format.includes("NetworkMode")) {
      return `${labels["phoebe.container-secret"] ?? ""}|${machine.networkMode}`;
    }
    if (format.includes("Networks")) return [...joined].join("\n\n");
    return format === "{{.Image}}" ? image : "phoebe-runtime:latest";
  };

  const docker = (args: readonly string[], env: NodeJS.ProcessEnv | undefined): string => {
    const [verb, action] = args;
    const name = args.at(-1)!;
    switch (verb === "container" || verb === "network" ? `${verb} ${action}` : verb) {
      case "compose":
        return compose(args, env);
      case "version":
        return machine.engine;
      case "context":
        return "default";
      case "buildx":
        for (const tag of args.filter((arg) => arg.startsWith("phoebe-tenant:"))) {
          images.set(tag, `sha256:${(built += 1)}`);
          madeFrom.set(tag, args[args.indexOf("--label") + 1]!.replace("phoebe.made-from=", ""));
        }
        return "";
      case "image":
        if (action === "rm") return "";
        if (name === "phoebe-runtime:latest") return "sha256:runtime";
        if (!images.has(name)) throw new Error("no such image");
        return args.includes("{{.Id}}") ? images.get(name)! : madeFrom.get(name)!;
      case "container ls":
        return [...containers]
          .filter(([, { labels }]) => labels["phoebe.tenant"] !== undefined)
          .map(([held, { state, labels }]) =>
            [held, state, labels["phoebe.settings"], labels["phoebe.tenant"]].join("|"),
          )
          .join("\n");
      case "container inspect":
        return inspect(args[3]!, name);
      case "container logs":
        if (machine.unreadableLogs.has(name)) throw new Error("cannot read the logs");
        return machine.logs;
      case "container stop":
        containers.get(name)!.state = "exited";
        return "";
      case "container rm":
        containers.delete(name);
        return "";
      case "network ls":
        return [...networks].map((pair) => pair.join("|")).join("\n");
      case "network connect":
        containers.get(ORCHESTRATOR)!.joined.add(args[2]!);
        return "";
      case "network disconnect":
        containers.get(ORCHESTRATOR)!.joined.delete(args[3]!);
        return "";
      case "network rm":
        if ([...containers.values()].some(({ joined }) => joined.has(name))) {
          throw new Error("network has active endpoints");
        }
        networks.delete(name);
        return "";
    }
    throw new Error(`unexpected: docker ${args.join(" ")}`);
  };

  const git = (args: readonly string[]): string => {
    const url = args.find((arg) => arg.startsWith("https://"));
    for (const slug of machine.unbuildable) {
      if (url?.includes(slug) === true) throw new Error("no such repository");
    }
    return args.includes("ls-tree") ? "100644 blob abc123\tDockerfile" : "";
  };

  const runner: CommandRunner = async ({ file, args, env }) => {
    calls.push([file, ...args].join(" "));
    if (args[1] === "stop") await machine.busy.get(args.at(-1)!);
    const result = (code: number, stdout: string, stderr: string): Promise<CommandResult> =>
      Promise.resolve({ code, stdout, stderr });
    try {
      return result(0, file === "git" ? git(args) : docker(args, env), "");
    } catch (error) {
      return result(1, "", (error as Error).message);
    }
  };

  const said: string[] = [];
  const io = {
    stdout: (line: string) => said.push(line),
    stderr: (line: string) => said.push(line),
  };
  const deps = { cwd, runner, io, inContainer: false, dockerAvailable: true };
  const start = (tenants: ContainerTenant[], others: Partial<ContainerTenants> = {}) => {
    calls.length = 0;
    said.length = 0;
    return runStart({
      build: false,
      deps: {
        ...deps,
        waitMs: () => Promise.resolve(),
        containerTenants: () => Promise.resolve({ tenants, refused: [], skipped: [], ...others }),
      },
    });
  };
  const stop = (now = false) => {
    calls.length = 0;
    return runStop({ now, deps });
  };
  const read = (name: string): string => readFileSync(join(cwd, name), "utf8");
  const secret = () => parseDotenv(read(".env"))["PHOEBE_CONTAINER_SECRET"]!;
  const callsWith = (text: string) => calls.filter((call) => call.includes(text));
  return {
    cwd,
    deps,
    machine,
    containers,
    networks,
    images,
    calls,
    callsWith,
    said,
    start,
    stop,
    read,
    secret,
    composeFile,
  };
}

describe("phoebe start with tenants that have a container of their own", () => {
  test("starts each on a network of its own, with its own key, and joins the orchestrator", async () => {
    const d = deployment();
    expect(await d.start([ONE, TWO])).toEqual({ kind: "started" });
    for (const each of [ONE, TWO]) {
      const { state, key } = d.containers.get(containerOf(each))!;
      expect(state).toBe("running");
      expect(key).toBe(runnerKeyOf(d.secret(), each.slug));
      expect(d.containers.get(ORCHESTRATOR)!.joined).toContain(linkOf(each));
    }
    const [firstUp] = d.callsWith(" up -d");
    expect(firstUp).toContain(`-f ${join(d.cwd, COMPOSE)} --env-file ${join(d.cwd, ".env")}`);
  });

  test("writes a Compose file that holds no secret and that git leaves out", async () => {
    const d = deployment();
    await d.start([tenant("one", "node"), TWO]);
    const text = d.read(COMPOSE);
    for (const value of [d.secret(), runnerKeyOf(d.secret(), ONE.slug)]) {
      expect(text).not.toContain(value);
    }
    expect(d.read("container/compose.yml")).toBe("services: {}\n");
    expect(d.read(".env")).toMatch(/^GH_TOKEN=x\n/);
    expect(d.read(".gitignore").split("\n")).toContain("container/compose.tenants.yml");

    const { services, networks, volumes } = d.composeFile();
    const [one, two] = [ONE, TWO].map(({ slug }) => tenantServiceName(slug)) as [string, string];
    expect(services[one]).toMatchObject({
      image: tenantImageName(ONE.slug),
      init: true,
      cap_drop: ["ALL"],
      cap_add: ["SETUID", "SETGID", "KILL", "CHOWN"],
      security_opt: ["no-new-privileges:true"],
      shm_size: "1gb",
      environment: { PHOEBE_RUNNER_GROUP: "node" },
      networks: [`${one}-link`, `${one}-out`],
      volumes: [`${one}-data:/data`],
    });
    expect(services[two]!["environment"]).toMatchObject({ PHOEBE_RUNNER_GROUP: "" });
    expect(networks[`${one}-link`]).toMatchObject({
      internal: true,
      driver_opts: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
    });
    expect(networks[`${one}-out`]).not.toHaveProperty("internal");
    expect(Object.keys(volumes)).toEqual([`${one}-data`, `${two}-data`]);
    expect(services["phoebe"]).not.toHaveProperty("networks");
  });

  test("writes a tenant's limits, with swap off when memory has one", async () => {
    const d = deployment();
    await d.start([{ ...ONE, limits: { memory: "1.5g", cpus: 2.5 } }, TWO]);
    const { services } = d.composeFile();
    const [one, two] = [ONE, TWO].map(({ slug }) => services[tenantServiceName(slug)]!);
    expect(one).toMatchObject({ mem_limit: "1536m", memswap_limit: "1536m", cpus: 2.5 });
    for (const field of ["mem_limit", "memswap_limit", "cpus"]) {
      expect(two).not.toHaveProperty(field);
    }
  });

  test("a running container with other limits is replaced", async () => {
    const d = deployment();
    await d.start([ONE]);
    await d.start([{ ...ONE, limits: { memory: "8g" } }]);
    expect(d.said).toContain("[phoebe] Replaced the container of acme/one.");
  });

  test("names limits that belong to no tenant", async () => {
    const d = deployment();
    expect(await d.start([ONE], { unknownLimits: ["servce-a"] })).toEqual({ kind: "started" });
    expect(d.said.join("\n")).toContain('names "servce-a", and no tenant is in such a directory');
  });

  test("keeps the secret it has, and refuses one that is not valid", async () => {
    const d = deployment();
    await d.start([ONE]);
    const secret = d.secret();
    await d.start([ONE]);
    expect(d.secret()).toBe(secret);
    writeFileSync(join(d.cwd, ".env"), "PHOEBE_CONTAINER_SECRET=short\n");
    await expect(d.start([ONE])).rejects.toThrow("must be 64 hexadecimal digits");
  });

  test("the first opt-in asks for one restart, after which the container starts", async () => {
    const d = deployment();
    await d.start([]);
    expect(existsSync(join(d.cwd, COMPOSE))).toBe(false);
    const orchestrator = d.containers.get(ORCHESTRATOR);

    expect(await d.start([ONE])).toEqual({ kind: "already-running", needsRestart: true });
    expect(d.said.join("\n")).toContain("Run `phoebe stop` and then `phoebe start`");
    expect(d.callsWith(" up -d")).toEqual([]);
    expect(d.containers.get(ORCHESTRATOR)).toBe(orchestrator);

    await d.stop();
    expect(await d.start([ONE])).toEqual({ kind: "started" });
    expect(d.containers.get(containerOf(ONE))!.state).toBe("running");
  });

  test("a later tenant starts without a restart of anything else", async () => {
    const d = deployment();
    await d.start([ONE]);
    const before = [ORCHESTRATOR, containerOf(ONE)].map((name) => d.containers.get(name));
    expect(await d.start([ONE, TWO])).toEqual({ kind: "already-running" });
    expect(d.callsWith(" up -d")).toEqual([
      expect.stringMatching(new RegExp(` up -d --no-deps ${tenantServiceName(TWO.slug)}$`)),
    ]);
    expect([ORCHESTRATOR, containerOf(ONE)].map((name) => d.containers.get(name))).toEqual(before);
    expect(d.containers.get(ORCHESTRATOR)!.joined).toContain(linkOf(TWO));
  });

  test("a changed secret asks for a restart, because the orchestrator holds the old one", async () => {
    const d = deployment();
    await d.start([ONE]);
    writeFileSync(join(d.cwd, ".env"), `PHOEBE_CONTAINER_SECRET=${"d".repeat(64)}\n`);
    expect(await d.start([ONE])).toMatchObject({ needsRestart: true });
  });

  test("attaches the Tailscale sidecar when the orchestrator shares its network", async () => {
    const d = deployment();
    d.machine.networkMode = "container:the-sidecar";
    await d.start([ONE]);
    expect(d.callsWith("network connect")).toEqual([
      `docker network connect ${linkOf(ONE)} the-sidecar`,
    ]);
  });

  const THREE = tenant("three");

  test("a container that is out of date gets an hour for its units, and is then replaced", async () => {
    const d = deployment();
    await d.start([ONE, TWO]);
    expect(await d.start([tenant("one", "node"), TWO])).toEqual({ kind: "already-running" });
    const steps = d.calls.filter((call) => / container stop | up -d /.test(call));
    expect(steps).toEqual([
      `docker container stop -t 3600 ${containerOf(ONE)}`,
      expect.stringContaining(` up -d --no-deps ${tenantServiceName(ONE.slug)}`),
    ]);
    expect(d.containers.get(containerOf(ONE))!.state).toBe("running");
    expect(d.said).toContain("[phoebe] Replaced the container of acme/one.");
    await d.start([tenant("one", "node"), TWO]);
    expect(d.callsWith("container stop")).toEqual([]);
  });

  test("a new image replaces the container too, and is built before the old one stops", async () => {
    const d = deployment();
    await d.start([ONE]);
    d.images.delete(tenantImageName(ONE.slug));
    await d.start([ONE]);
    const at = (text: string) => d.calls.findIndex((call) => call.includes(text));
    expect(at("container stop")).toBeGreaterThan(at(`--tag ${tenantImageName(ONE.slug)}`));
    expect(d.containers.get(containerOf(ONE))!.image).toBe(d.images.get(tenantImageName(ONE.slug)));
  });

  test("units that take long hold up neither a new tenant nor another replacement", async () => {
    const d = deployment();
    await d.start([ONE, TWO]);
    let finishUnits = (): void => {};
    d.machine.busy.set(containerOf(ONE), new Promise((done) => (finishUnits = done)));
    const start = d.start([tenant("one", "node"), tenant("two", "node"), THREE]);
    await expect.poll(() => d.said).toContain("[phoebe] Replaced the container of acme/two.");
    expect(d.said).toContain("[phoebe] Started the container of acme/three.");
    expect(d.said).not.toContain("[phoebe] Replaced the container of acme/one.");
    finishUnits();
    expect(await start).toEqual({ kind: "already-running" });
    expect(d.said).toContain("[phoebe] Replaced the container of acme/one.");
  });

  test("a replacement that does not stay up is reported", async () => {
    const d = deployment();
    await d.start([ONE]);
    d.machine.crashing.add(ONE.slug);
    expect(await d.start([tenant("one", "node")])).toMatchObject({
      failedContainers: [{ tenant: ONE.slug, reason: expect.stringContaining("docker logs") }],
    });
  });

  test("a tenant whose image does not build does not hold up the next", async () => {
    const d = deployment();
    d.machine.unbuildable.add(ONE.slug);
    expect(await d.start([ONE, TWO])).toEqual({
      kind: "started",
      failedImages: [{ tenant: ONE.slug, reason: "no such repository" }],
    });
    expect(d.containers.has(containerOf(ONE))).toBe(false);
    expect(d.containers.get(containerOf(TWO))!.state).toBe("running");
  });

  test("a container that does not stay up is reported with where to look", async () => {
    const d = deployment();
    d.machine.crashing.add(ONE.slug);
    expect(await d.start([ONE, TWO])).toMatchObject({
      failedContainers: [
        { tenant: ONE.slug, reason: expect.stringContaining(`docker logs ${containerOf(ONE)}`) },
      ],
    });
  });

  test("a container whose image lacks something is reported with what to add", async () => {
    const d = deployment();
    d.machine.logs = `[phoebe-runner] ${imageProblem(["git"])}\n[phoebe-runner] Listening on port 1.`;
    expect(await d.start([ONE])).toMatchObject({
      failedContainers: [{ tenant: ONE.slug, reason: imageProblem(["git"]) }],
    });
    expect(d.said.join("\n")).not.toContain("Started the container");
  });

  test("a running container whose image lacks something fails the next start too", async () => {
    const d = deployment();
    d.machine.logs = `[phoebe-runner] ${imageProblem(["git"])}`;
    await d.start([ONE]);
    expect(await d.start([ONE])).toMatchObject({
      failedContainers: [{ tenant: ONE.slug, reason: imageProblem(["git"]) }],
    });
    expect(d.callsWith(" up -d")).toEqual([]);
  });

  test("the logs of an outdated container are not read, only those of the one that replaces it", async () => {
    const d = deployment();
    await d.start([ONE]);
    expect(await d.start([tenant("one", "node")])).toEqual({ kind: "already-running" });
    const steps = d.calls.filter((call) => / container (stop|logs) /.test(call));
    expect(steps).toEqual([
      `docker container stop -t 3600 ${containerOf(ONE)}`,
      `docker container logs --tail 50 ${containerOf(ONE)}`,
    ]);
  });

  test("a replacement whose image lacks something is reported with what to add", async () => {
    const d = deployment();
    await d.start([ONE]);
    d.machine.logs = `[phoebe-runner] ${imageProblem(["git"])}`;
    expect(await d.start([tenant("one", "node")])).toMatchObject({
      failedContainers: [{ tenant: ONE.slug, reason: imageProblem(["git"]) }],
    });
    expect(d.said.join("\n")).not.toContain("Replaced the container");
  });

  test("logs that cannot be read fail their tenant and keep the other failures", async () => {
    const d = deployment();
    d.machine.crashing.add(ONE.slug);
    d.machine.unreadableLogs.add(containerOf(TWO));
    expect(await d.start([ONE, TWO])).toMatchObject({
      failedContainers: [
        { tenant: ONE.slug },
        { tenant: TWO.slug, reason: "cannot read the logs" },
      ],
    });
  });

  test.each([
    ["engine", "27.5.1", "Docker Engine 27.5.1"],
    ["compose", "5.5.4", "Docker Compose 5.5.4"],
    ["compose", "2.38.2-desktop.1", "Docker Compose 2.38.2-desktop.1"],
  ] as const)("refuses an old %s %s before it starts anything", async (part, version, named) => {
    const d = deployment();
    d.machine[part] = version;
    await expect(d.start([ONE])).rejects.toThrow(named);
    expect(d.containers.size).toBe(0);
    expect(existsSync(join(d.cwd, COMPOSE))).toBe(false);
  });

  test("a deployment without such tenants is asked for no Docker version", async () => {
    const d = deployment();
    Object.assign(d.machine, { engine: "20.10.0", compose: "2.20.0" });
    expect(await d.start([])).toEqual({ kind: "started" });
    expect(d.callsWith("version")).toEqual([]);
    expect(d.read(".env")).toBe("GH_TOKEN=x");
  });

  test("a caller that cannot read the tenants keeps the orchestrator's secret and says so", async () => {
    const d = deployment();
    await d.start([ONE]);
    await d.stop();
    d.calls.length = 0;
    d.said.length = 0;
    const waitMs = () => Promise.resolve();
    await runStart({ build: false, deps: { ...d.deps, waitMs } });
    expect(d.callsWith(" up -d")[0]).toContain(COMPOSE);
    expect(d.containers.has(containerOf(ONE))).toBe(true);
    expect(d.said.join("\n")).toContain("Run `phoebe start` in a terminal");
  });
});

describe("phoebe start as a command", () => {
  const exitCodeOf = async (
    d: ReturnType<typeof deployment>,
    found: Partial<ContainerTenants>,
  ): Promise<typeof process.exitCode> => {
    d.said.length = 0;
    try {
      await runStartCli([], {
        ...d.deps,
        waitMs: () => Promise.resolve(),
        containerTenants: () =>
          Promise.resolve({ tenants: [], refused: [], skipped: [], ...found }),
      });
      return process.exitCode;
    } finally {
      process.exitCode = undefined;
    }
  };

  test("names each tenant that is not in order, and fails", async () => {
    const d = deployment();
    d.machine.unbuildable.add(ONE.slug);
    const code = await exitCodeOf(d, {
      tenants: [ONE],
      refused: [{ tenant: "acme/refused", reason: "the block is wrong" }],
      skipped: [{ dir: "/deploy/odd", reason: "directory absent" }],
    });
    expect(code).toBe(1);
    const said = d.said.join("\n");
    expect(said).toContain("[phoebe] Started.");
    expect(said).toContain("Skipped /deploy/odd: directory absent.");
    expect(said).toContain("acme/refused has no up-to-date image of its own: the block is wrong");
    expect(said).toContain("acme/one has no up-to-date image of its own: no such repository");
  });

  test("fails when the deployment has to restart, or a container does not stay up", async () => {
    const d = deployment();
    expect(await exitCodeOf(d, {})).toBeUndefined();
    expect(await exitCodeOf(d, { tenants: [ONE] })).toBe(1);
    await d.stop();
    expect(await exitCodeOf(d, { tenants: [ONE] })).toBeUndefined();
    d.machine.crashing.add(TWO.slug);
    expect(await exitCodeOf(d, { tenants: [ONE, TWO] })).toBe(1);
  });
});

describe("opting out", () => {
  test("removes the container and its networks, and touches no volume", async () => {
    const d = deployment();
    await d.start([ONE, TWO]);
    const two = d.containers.get(containerOf(TWO));
    expect(await d.start([TWO])).toEqual({ kind: "already-running" });
    expect(d.containers.has(containerOf(ONE))).toBe(false);
    expect(d.containers.get(containerOf(TWO))).toBe(two);
    expect([...new Set(d.networks.values())]).toEqual([TWO.slug]);
    expect(d.containers.get(ORCHESTRATOR)!.joined).not.toContain(linkOf(ONE));
    expect(d.callsWith("volume")).toEqual([]);
  });

  test("the last tenant can opt out, and a new one needs no restart", async () => {
    const d = deployment();
    await d.start([ONE]);
    expect(await d.start([])).toEqual({ kind: "already-running" });
    expect([...d.containers.keys()]).toEqual([ORCHESTRATOR]);
    expect(await d.start([TWO])).toEqual({ kind: "already-running" });
    expect(d.containers.has(containerOf(TWO))).toBe(true);
  });

  test.each([
    ["skipped", { skipped: [{ dir: "/deploy/one", reason: "unreadable" }] }],
    ["refused", { refused: [{ tenant: ONE.slug, reason: "the block is wrong" }] }],
  ])("a tenant that is %s has not opted out", async (_how, others) => {
    const d = deployment();
    await d.start([ONE, TWO]);
    await d.start([TWO], others);
    expect(d.containers.get(containerOf(ONE))!.state).toBe("running");
  });
});

describe("phoebe stop with tenants that have a container of their own", () => {
  test("stops the orchestrator first, and then the tenants' containers", async () => {
    const d = deployment();
    await d.start([ONE, TWO]);
    expect(await d.stop()).toEqual({ kind: "stopped" });
    const stops = d.callsWith(" stop");
    expect(stops).toHaveLength(2);
    expect(stops[0]).toMatch(/^docker compose .* stop -t 3600$/);
    expect(stops[1]).toBe(`docker container stop ${containerOf(ONE)} ${containerOf(TWO)}`);
  });

  test("--now gives them a second", async () => {
    const d = deployment();
    await d.start([ONE]);
    await d.stop(true);
    expect(d.callsWith("container stop")).toEqual([
      `docker container stop -t 1 ${containerOf(ONE)}`,
    ]);
  });

  test("stops what an interrupted stop left", async () => {
    const d = deployment();
    await d.start([ONE]);
    d.containers.get(ORCHESTRATOR)!.state = "exited";
    expect(await d.stop()).toEqual({ kind: "already-stopped" });
    expect(d.containers.get(containerOf(ONE))!.state).toBe("exited");
  });
});
