import type { ComposePsRow } from "./deployment-compose.ts";
import { tenantLinkName } from "./tenant-compose.ts";
import {
  dockerOn,
  networkHolder,
  networksOf,
  tenantContainers,
  type Docker,
  type Host,
} from "./tenant-containers.ts";
import { tenantServiceName } from "./tenant-keys.ts";

/** What Docker says about a tenant's own container. */
export type DockerState =
  | "running"
  | "missing"
  | "stopped"
  | "frozen"
  | "out of memory"
  | "restarting"
  | "not on its network";

/** A tenant's own container as Docker has it. */
export type SeenContainer =
  | { readonly state: "running" }
  | {
      readonly state: Exclude<DockerState, "running">;
      readonly problem: string;
      readonly fix: string;
    };

const KILLED = 137;
const OFTEN = 3;
const LONGEST_WAIT_TO_RESTART_MS = 60_000;

type Inspected = {
  readonly state: {
    readonly Status: string;
    readonly OOMKilled: boolean;
    readonly ExitCode: number;
    readonly StartedAt: string;
  };
  readonly restarts: number;
  readonly networks: Readonly<Record<string, unknown>> | null;
};

const INSPECT =
  '{"state":{{json .State}},"restarts":{{.RestartCount}},' +
  '"networks":{{json .NetworkSettings.Networks}}}';

function notRunning(name: string, { state }: Inspected): SeenContainer {
  const isRestarting = state.Status === "restarting";
  if (state.OOMKilled && state.ExitCode === KILLED) {
    return {
      state: "out of memory",
      problem:
        `The container ${name} ran out of memory and was killed.` +
        (isRestarting ? " Docker is starting it again." : ""),
      fix:
        "Lower `concurrency` for this tenant's pipelines, or give Docker more memory. Then run " +
        "`phoebe start`.",
    };
  }
  if (isRestarting) return restarting(name);
  return {
    state: "stopped",
    problem: `The container ${name} is stopped, with exit code ${state.ExitCode}.`,
    fix: `Run \`phoebe start\` to start it. \`docker logs ${name}\` shows what it said last.`,
  };
}

function restarting(name: string): SeenContainer {
  return {
    state: "restarting",
    problem: `The container ${name} keeps restarting.`,
    fix:
      `\`docker logs ${name}\` says why it stops. Correct that, then run \`phoebe stop\` and ` +
      "`phoebe start`.",
  };
}

function seen(
  name: string,
  slug: string,
  opts: {
    readonly inspected: Inspected;
    readonly link: string;
    readonly joined: ReadonlySet<string>;
    readonly now: number;
  },
): SeenContainer {
  const { inspected, link, joined, now } = opts;
  const { state, restarts, networks } = inspected;
  if (state.Status === "paused") {
    return {
      state: "frozen",
      problem: `The container ${name} is frozen, because somebody paused it in Docker.`,
      fix: `Run \`docker unpause ${name}\`.`,
    };
  }
  if (state.Status !== "running") return notRunning(name, inspected);
  const upFor = now - Date.parse(state.StartedAt);
  if (restarts >= OFTEN && upFor < LONGEST_WAIT_TO_RESTART_MS) return restarting(name);
  if (networks?.[link] === undefined) {
    return {
      state: "not on its network",
      problem: `The container ${name} runs, but it is not on the network ${link}.`,
      fix: `Run \`docker network connect --alias ${tenantServiceName(slug)} ${link} ${name}\`.`,
    };
  }
  if (!joined.has(link)) {
    return {
      state: "not on its network",
      problem: `The container ${name} runs, but the deployment's container is not on the network ${link}.`,
      fix: "Run `phoebe start`, which connects it.",
    };
  }
  return { state: "running" };
}

async function orchestratorNetworks(docker: Docker, orchestrator: string): Promise<Set<string>> {
  const mode = await docker(
    "container",
    "inspect",
    "--format",
    "{{.HostConfig.NetworkMode}}",
    orchestrator,
  );
  return await networksOf(docker, networkHolder(orchestrator, mode));
}

/**
 * Ask Docker about the own container of each tenant in `slugs`. `service` is
 * the orchestrator's container. "Out of memory" needs both Docker's flag and
 * exit code 137, because Docker also sets the flag when only a process inside
 * the container was killed.
 */
export async function lookAtTenantContainers(
  opts: Host & {
    readonly service: ComposePsRow;
    readonly slugs: readonly string[];
    readonly now?: number;
  },
): Promise<Map<string, SeenContainer>> {
  const { service, slugs, now = Date.now() } = opts;
  const docker = dockerOn(opts);
  const project = service.Project!;
  const containers = await tenantContainers(docker, project);
  const joined = await orchestratorNetworks(docker, service.Name!);
  const found = new Map<string, SeenContainer>();
  for (const slug of slugs) {
    const name = containers.find((container) => container.slug === slug)?.name;
    if (name === undefined) {
      found.set(slug, {
        state: "missing",
        problem: "Docker has no container for this tenant.",
        fix: "Run `phoebe start`, which makes it, or says why it cannot.",
      });
      continue;
    }
    const inspected = JSON.parse(
      await docker("container", "inspect", "--format", INSPECT, name),
    ) as Inspected;
    const link = `${project}_${tenantLinkName(slug)}`;
    found.set(slug, seen(name, slug, { inspected, link, joined, now }));
  }
  return found;
}
