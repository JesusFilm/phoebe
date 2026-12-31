import type { ResolvedRemote } from "./config-schema.ts";
import type { ContainerTenant } from "./container-tenants.ts";
import type { FailedTenant } from "./contracts/start-outcome.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import {
  defaultCommandRunner,
  isContainerRunning,
  runCompose,
  STOP_GRACE_SEC,
  type CommandRunner,
  type ComposePsRow,
  type DeploymentCompose,
} from "./deployment-compose.ts";
import {
  SECRET_LABEL,
  SETTINGS_LABEL,
  TENANT_LABEL,
  tenantComposeEnv,
  tenantLinkName,
  tenantSettings,
  type TenantsCompose,
} from "./tenant-compose.ts";
import { imageProblemIn } from "./runner/image-requirements.ts";
import { tenantImageName } from "./tenant-image.ts";
import { containerSecretId, tenantServiceName } from "./tenant-keys.ts";

const OLDEST_ENGINE = "28.0.0";
const OLDEST_COMPOSE = "5.6.0";
const SHARES_NETWORK_OF = /^container:(.+)$/;

/** The container whose networks the orchestrator is on, by the orchestrator's network mode. */
export function networkHolder(orchestrator: string, networkMode: string): string {
  return SHARES_NETWORK_OF.exec(networkMode)?.[1] ?? orchestrator;
}

/** Where Docker is asked. */
export type Host = { readonly runner?: CommandRunner; readonly env?: NodeJS.ProcessEnv };

/** Runs one Docker command and returns what it printed. Rejects when it fails. */
export type Docker = (...args: string[]) => Promise<string>;

/** Docker on `host`. */
export function dockerOn({ runner = defaultCommandRunner, env }: Host): Docker {
  return async (...args) => {
    const { code, stdout, stderr } = await runner({
      file: "docker",
      args,
      ...(env === undefined ? {} : { env }),
    });
    if (code === 0) return stdout.trim();
    throw new Error(stderr.trim() || stdout.trim() || `\`docker ${args[0]}\` exited ${code}.`);
  };
}

const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "");

function isOlder(version: string, oldest: string): boolean {
  const parts = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (parts === null) return false;
  const wanted = oldest.split(".").map(Number);
  for (const [at, least] of wanted.entries()) {
    const has = Number(parts[at + 1] ?? 0);
    if (has !== least) return has < least;
  }
  return false;
}

/**
 * Refuse a Docker that cannot run tenants' own containers. Engine 28.0 brought
 * the `isolated` gateway mode that their networks use.
 */
export async function assertDockerFitsTenants(host: Host): Promise<void> {
  const docker = dockerOn(host);
  const engine = await docker("version", "--format", "{{.Server.Version}}");
  const compose = await docker("compose", "version", "--short");
  const old = [
    ...(isOlder(engine, OLDEST_ENGINE) ? [`Docker Engine ${engine}`] : []),
    ...(isOlder(compose, OLDEST_COMPOSE) ? [`Docker Compose ${compose}`] : []),
  ];
  if (old.length === 0) return;
  throw new Error(
    `This machine has ${old.join(" and ")}. A tenant with a \`container\` block needs Docker ` +
      `Engine 28.0 or newer and Docker Compose ${OLDEST_COMPOSE} or newer. Upgrade Docker and run ` +
      `\`phoebe start\` again, or remove \`container\` from the tenant's config. Nothing was started.`,
  );
}

/** One tenant's own container, as Docker lists it. */
export type TenantContainer = {
  readonly name: string;
  readonly isRunning: boolean;
  readonly settings: string;
  readonly slug: string;
};

/** The containers of the tenants of `project`, whatever state they are in. */
export async function tenantContainers(
  docker: Docker,
  project: string,
): Promise<TenantContainer[]> {
  const listed = await docker(
    "container",
    "ls",
    "--all",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=${TENANT_LABEL}`,
    "--format",
    `{{.Names}}|{{.State}}|{{.Label "${SETTINGS_LABEL}"}}|{{.Label "${TENANT_LABEL}"}}`,
  );
  return linesOf(listed).map((line) => {
    const [name = "", state, settings = "", slug = ""] = line.split("|");
    return { name, isRunning: state === "running", settings, slug };
  });
}

/** The names of the networks that `container` is on. */
export async function networksOf(docker: Docker, container: string): Promise<Set<string>> {
  const format = "{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}";
  return new Set(linesOf(await docker("container", "inspect", "--format", format, container)));
}

async function removeOptedOut(
  docker: Docker,
  opts: {
    readonly project: string;
    readonly orchestrator: string;
    readonly kept: ReadonlySet<string>;
    readonly io: VerbIo;
  },
): Promise<FailedTenant[]> {
  const { project, orchestrator, kept, io } = opts;
  const failed: FailedTenant[] = [];
  const attempt = async (tenant: string, remove: () => Promise<void>): Promise<void> => {
    try {
      await remove();
    } catch (error) {
      failed.push({ tenant, reason: `It opted out. ${(error as Error).message}` });
    }
  };
  for (const { name, slug } of await tenantContainers(docker, project)) {
    if (kept.has(slug)) continue;
    await attempt(slug, async () => {
      await docker("container", "stop", name);
      await docker("container", "rm", name);
      io.stdout(`[phoebe] Removed the container of ${slug}, which opted out. Its volume is kept.`);
    });
  }
  const networks = await docker(
    "network",
    "ls",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=${TENANT_LABEL}`,
    "--format",
    `{{.Name}}|{{.Label "${TENANT_LABEL}"}}`,
  );
  const joined = await networksOf(docker, orchestrator);
  for (const line of linesOf(networks)) {
    const [network = "", slug = ""] = line.split("|");
    if (kept.has(slug)) continue;
    await attempt(slug, async () => {
      if (joined.has(network)) {
        await docker("network", "disconnect", "--force", network, orchestrator);
      }
      await docker("network", "rm", network);
    });
  }
  return failed;
}

type Deployment = Host & {
  readonly deployment: DeploymentCompose;
  readonly remote: ResolvedRemote | undefined;
  readonly io: VerbIo;
};

async function imageIdOf(docker: Docker, slug: string): Promise<string | null> {
  try {
    return await docker("image", "inspect", "--format", "{{.Id}}", tenantImageName(slug));
  } catch {
    return null;
  }
}

async function startContainer(
  { deployment, remote, runner, env }: Deployment,
  { file, secret }: TenantsCompose,
  slug: string,
): Promise<void> {
  const { code } = await runCompose({
    deployment,
    args: ["up", "-d", "--no-deps", tenantServiceName(slug)],
    overlays: [file],
    inheritStdio: true,
    env: { ...(env ?? process.env), ...tenantComposeEnv(slug, secret) },
    ...(runner === undefined ? {} : { runner }),
    ...(remote === undefined ? {} : { remote }),
  });
  if (code !== 0) throw new Error("Docker did not start it. Docker's output above says why.");
}

export type TenantsStart = Deployment & {
  /** The orchestrator's container, which is up. */
  readonly service: ComposePsRow;
  readonly compose: TenantsCompose;
  readonly tenants: readonly ContainerTenant[];
  /** Whether `tenants` are all there are. If not, no container is taken for one that opted out. */
  readonly knowsAll: boolean;
  /** Wait until a container that cannot run has had time to stop. */
  readonly settle: () => Promise<void>;
};

export type TenantsStarted = {
  /** The orchestrator runs without the deployment secret, so no container was started. */
  readonly needsRestart: boolean;
  readonly failed: readonly FailedTenant[];
};

/**
 * Start the container of each tenant that has an image, and put the
 * orchestrator on its network. When the orchestrator shares the network of
 * another container, as it does with the Tailscale sidecar, Docker attaches only
 * that one. A container that is out of date gets an hour to finish its units and
 * is then replaced, after all others are up. The containers and networks of
 * tenants that opted out go, and their volumes stay.
 */
export async function startTenantContainers(opts: TenantsStart): Promise<TenantsStarted> {
  const { service, compose, tenants, io } = opts;
  const docker = dockerOn(opts);
  const orchestrator = service.Name!;
  const project = service.Project!;

  const [secretId, networkMode = ""] = (
    await docker(
      "container",
      "inspect",
      "--format",
      `{{index .Config.Labels "${SECRET_LABEL}"}}|{{.HostConfig.NetworkMode}}`,
      orchestrator,
    )
  ).split("|");
  const onNetworks = networkHolder(orchestrator, networkMode);

  const failed: FailedTenant[] = [];
  if (opts.knowsAll) {
    const kept = new Set(tenants.map(({ slug }) => slug));
    failed.push(...(await removeOptedOut(docker, { project, orchestrator: onNetworks, kept, io })));
  }
  if (tenants.length === 0) return { needsRestart: false, failed };
  if (secretId !== containerSecretId(compose.secret)) return { needsRestart: true, failed };

  const started: string[] = [];
  const outdated: TenantContainer[] = [];
  const alreadyRunning: { readonly slug: string; readonly name: string }[] = [];
  const containers = await tenantContainers(docker, project);
  const joined = await networksOf(docker, onNetworks);
  for (const tenant of tenants) {
    const { slug } = tenant;
    try {
      const image = await imageIdOf(docker, slug);
      if (image === null) continue;
      const running = containers.find((held) => held.slug === slug && held.isRunning);
      if (running === undefined) {
        await startContainer(opts, compose, slug);
        started.push(slug);
      } else {
        const itsImage = await docker(
          "container",
          "inspect",
          "--format",
          "{{.Image}}",
          running.name,
        );
        const isOutdated = itsImage !== image || running.settings !== tenantSettings(tenant);
        (isOutdated ? outdated : alreadyRunning).push(running);
      }
      const link = `${project}_${tenantLinkName(slug)}`;
      if (!joined.has(link)) await docker("network", "connect", link, onNetworks);
    } catch (error) {
      failed.push({ tenant: slug, reason: (error as Error).message });
    }
  }
  const hasFailed = (slug: string): boolean => failed.some(({ tenant }) => tenant === slug);
  const reportImageProblem = async (slug: string, name: string): Promise<boolean> => {
    try {
      const problem = imageProblemIn(await docker("container", "logs", "--tail", "50", name));
      if (problem === null) return false;
      failed.push({ tenant: slug, reason: problem });
    } catch (error) {
      failed.push({ tenant: slug, reason: (error as Error).message });
    }
    return true;
  };

  for (const { slug, name } of alreadyRunning) {
    if (!hasFailed(slug)) await reportImageProblem(slug, name);
  }

  const confirm = async (slugs: readonly string[], verb: string): Promise<void> => {
    if (slugs.length === 0) return;
    await opts.settle();
    const after = await tenantContainers(docker, project);
    for (const slug of slugs) {
      if (hasFailed(slug)) continue;
      const container = after.find((held) => held.slug === slug);
      if (container?.isRunning === true) {
        if (!(await reportImageProblem(slug, container.name))) {
          io.stdout(`[phoebe] ${verb} the container of ${slug}.`);
        }
        continue;
      }
      const seeLogs = container === undefined ? "" : ` \`docker logs ${container.name}\` says why.`;
      failed.push({ tenant: slug, reason: `It stopped right after it started.${seeLogs}` });
    }
  };
  const replace = async ({ name, slug }: TenantContainer): Promise<void> => {
    io.stdout(
      `[phoebe] The container of ${slug} is out of date. Waiting up to 1h for its units to ` +
        `finish, and then replacing it. Other tenants keep working. If you interrupt this, run ` +
        `\`phoebe start\` again.`,
    );
    try {
      await stopTenantContainers({ ...opts, names: [name], timeoutSec: STOP_GRACE_SEC });
      await startContainer(opts, compose, slug);
      await confirm([slug], "Replaced");
    } catch (error) {
      failed.push({ tenant: slug, reason: (error as Error).message });
    }
  };

  await confirm(started, "Started");
  await Promise.all(outdated.map(replace));
  return { needsRestart: false, failed };
}

/** The tenants' containers among the rows of `docker compose ps -a` that are up. */
export function runningTenantContainers(rows: readonly ComposePsRow[]): string[] {
  const isTenants = ({ Labels = "" }: ComposePsRow): boolean =>
    Labels.split(",").some((label) => label.startsWith(`${TENANT_LABEL}=`));
  return rows.filter((row) => isTenants(row) && isContainerRunning(row)).map(({ Name }) => Name!);
}

/** Stop tenants' containers. `timeoutSec` replaces the time each has to stop by itself. */
export async function stopTenantContainers(
  opts: Host & { readonly names: readonly string[]; readonly timeoutSec?: number },
): Promise<void> {
  const { names, timeoutSec } = opts;
  const within = timeoutSec === undefined ? [] : ["-t", String(timeoutSec)];
  await dockerOn(opts)("container", "stop", ...within, ...names);
}
