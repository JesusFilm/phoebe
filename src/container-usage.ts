import { cancellable } from "./container-health.ts";
import type { ContainerLimits } from "./container-limits.ts";
import type { DoctorCheck } from "./contracts/doctor.ts";
import {
  COMPOSE_REL_PATH,
  composeFailureError,
  defaultCommandRunner,
  dockerOnPath,
  findPhoebeService,
  parseComposePsJson,
  resolveDeploymentCompose,
  runCompose,
  type CommandRunner,
} from "./deployment-compose.ts";
import { tenantVolumeName } from "./tenant-compose.ts";
import { dockerOn } from "./tenant-containers.ts";

const GIB = 1024 ** 3;
const RENOVATE_NEEDS_GIB = 4;

/** What a deployment's containers use, as far as it can be seen from here. */
export type ContainerUsage = {
  /** The memory limit of the deployment's own container in bytes. Null when it has none or it cannot be seen. */
  readonly engineMemory: number | null;
  /** How large each volume is, by its name in Docker, or why nobody can say. */
  readonly volumes:
    | { readonly project: string; readonly sizes: ReadonlyMap<string, string> }
    | string;
};

/** What a process in the deployment's own container can see. `memory` is what Node says it may use. */
export function usageInside(memory: number = process.constrainedMemory()): ContainerUsage {
  return {
    engineMemory: memory > 0 ? memory : null,
    volumes: "only Docker on the host can tell, so run `phoebe doctor` there",
  };
}

/** Ask Docker on the host. Never rejects. */
export async function usageOnHost(opts: {
  readonly configDir: string;
  readonly runner?: CommandRunner;
  readonly dockerAvailable?: boolean;
  readonly signal?: AbortSignal;
}): Promise<ContainerUsage> {
  const { configDir, signal, dockerAvailable = dockerOnPath() } = opts;
  const host = { runner: cancellable(opts.runner ?? defaultCommandRunner, signal) };
  const unseen = (why: string): ContainerUsage => ({ engineMemory: null, volumes: why });
  if (!dockerAvailable) return unseen("Docker is not on the PATH");
  const deployment = resolveDeploymentCompose(configDir);
  if ("kind" in deployment) return unseen(`there is no ${COMPOSE_REL_PATH}`);
  let engineMemory: number | null = null;
  try {
    const ps = await runCompose({ deployment, args: ["ps", "-a", "--format", "json"], ...host });
    if (ps.code !== 0) throw composeFailureError(ps, "ps");
    const service = findPhoebeService(parseComposePsJson(ps.stdout));
    if (service?.Name === undefined || service.Project === undefined) {
      return unseen("the deployment was not started yet");
    }
    const docker = dockerOn(host);
    const format = "{{.HostConfig.Memory}}";
    const memory = Number(await docker("container", "inspect", "--format", format, service.Name));
    engineMemory = memory > 0 ? memory : null;
    const listed = JSON.parse(
      await docker("system", "df", "--verbose", "--format", "{{json .Volumes}}"),
    ) as { Name: string; Size: string }[] | null;
    const sizes = new Map((listed ?? []).map(({ Name, Size }) => [Name, Size]));
    return { engineMemory, volumes: { project: service.Project, sizes } };
  } catch (error) {
    return { engineMemory, volumes: `Docker did not answer: ${(error as Error).message}` };
  }
}

function diskUse(slug: string | null, { volumes }: ContainerUsage): string {
  if (typeof volumes === "string") return `disk use not known (${volumes})`;
  const size =
    slug === null ? undefined : volumes.sizes.get(tenantVolumeName(volumes.project, slug));
  return size === undefined ? "no volume yet" : `its volume holds ${size}`;
}

/**
 * The `container-limits` check of a tenant with a container of its own: its
 * limits, the most units it can run at once, and its disk use. Warns without a
 * memory limit. `limits` is why the root config's block is refused, when it is.
 * `mostUnits` is null when the fleet's pipelines could not all be read.
 * `setsItsOwn` says that a workspace tenant's own config sets limits.
 */
export function containerLimitsCheck(tenant: {
  readonly slug: string | null;
  readonly limits: ContainerLimits | string;
  readonly mostUnits: number | null;
  readonly usage: ContainerUsage;
  readonly setsItsOwn: boolean;
}): DoctorCheck {
  const { slug, limits, mostUnits, usage, setsItsOwn } = tenant;
  const id = "container-limits";
  if (typeof limits === "string") return { id, state: "fail", detail: limits };
  const { memory, cpus } = limits;
  const facts = [
    memory === undefined ? "no memory limit" : `memory limit ${memory}`,
    cpus === undefined ? "no CPU limit" : `CPU limit ${cpus}`,
    mostUnits === null ? "most units at once not known" : `at most ${mostUnits} unit(s) at once`,
    diskUse(slug, usage),
  ].join(", ");
  const warnings = [
    ...(memory === undefined
      ? [
          "Its units can use up the machine's memory. Set `deployment.containers.memory` in the " +
            "root config, then run `phoebe start`.",
        ]
      : []),
    ...(setsItsOwn
      ? [
          "`deployment.containers` in the tenant's own config has no effect. Only the root " +
            "config's counts.",
        ]
      : []),
  ];
  if (warnings.length === 0) return { id, state: "ok", detail: facts };
  return { id, state: "warn", detail: [`${facts}.`, ...warnings].join(" ") };
}

/**
 * The `renovate-memory` check, for a tenant that schedules the Renovate source.
 * Renovate runs in the deployment's own container, also when the tenant has one,
 * so that container's limit is the one that counts. Null when there is nothing
 * to warn about.
 */
export function renovateMemoryCheck({ engineMemory }: ContainerUsage): DoctorCheck | null {
  if (engineMemory === null || engineMemory >= RENOVATE_NEEDS_GIB * GIB) return null;
  const has = Number((engineMemory / GIB).toFixed(1));
  return {
    id: "renovate-memory",
    state: "warn",
    detail:
      `a dependency kind runs Renovate in the deployment's container, which has a memory limit of ` +
      `${has} GiB. Renovate needs ${RENOVATE_NEEDS_GIB} GiB on a large repository. Raise ` +
      `\`mem_limit\` in ${COMPOSE_REL_PATH}, or take "renovate" out of the kind's \`sources\`. ` +
      `\`deployment.containers\` does not change this limit.`,
  };
}
