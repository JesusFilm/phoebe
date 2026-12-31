import { deploymentReportPath, readDeploymentReport } from "../bootstrap/deployment-report.ts";
import { REASON_NAMES } from "./container-outage.ts";
import { readContainerTenants } from "./container-tenants.ts";
import type { ContainerOutage } from "./contracts/container-outage.ts";
import type { DeploymentReport } from "./contracts/deployment.ts";
import type { DoctorCheck } from "./contracts/doctor.ts";
import {
  dockerOnPath,
  findPhoebeService,
  formatResolveFailure,
  isContainerRunning,
  defaultCommandRunner,
  resolveDeploymentCompose,
  runCompose,
  type CommandRunner,
  type DeploymentCompose,
} from "./deployment-compose.ts";
import { composePs, statusExecArgv } from "./status.ts";
import { lookAtTenantContainers, type SeenContainer } from "./tenant-container-state.ts";

/** What `phoebe doctor` found out about tenants' own containers, by `owner/repo`. */
export type ContainerHealth = {
  /** What the tenants' engines say. Null is a container that can be used. */
  readonly reported: ReadonlyMap<string, ContainerOutage | null>;
  /** What Docker says. Empty inside the deployment's container, which cannot ask it. */
  readonly seen: ReadonlyMap<string, SeenContainer>;
  /** Why nothing is known of the tenants that are in neither, in whole sentences. */
  readonly whyUnknown: string;
};

const NOBODY_SAID =
  "No engine of this tenant has said yet whether it reaches the tenant's container.";

const nothing = (whyUnknown: string): ContainerHealth => ({
  reported: new Map(),
  seen: new Map(),
  whyUnknown,
});

function reportedIn(report: DeploymentReport | null): Map<string, ContainerOutage | null> {
  const reported = new Map<string, ContainerOutage | null>();
  for (const { slug, container } of report?.fleet.tenants ?? []) {
    if (slug !== null && container !== undefined) reported.set(slug, container);
  }
  return reported;
}

/** What the deployment report on this container's data volume says. */
export function containerHealthInside(dataBase: string): ContainerHealth {
  const report = readDeploymentReport(deploymentReportPath(dataBase));
  return { ...nothing(NOBODY_SAID), reported: reportedIn(report) };
}

async function reportFromInside(
  deployment: DeploymentCompose,
  runner: CommandRunner,
): Promise<DeploymentReport | null> {
  const args = statusExecArgv("status", { help: false, json: true, verbose: false, check: false });
  const { code, stdout } = await runCompose({ deployment, args, runner });
  if (code !== 0) return null;
  try {
    return JSON.parse(stdout) as DeploymentReport;
  } catch {
    return null;
  }
}

/** Where {@link containerHealthOnHost} looks. */
export type HostOfContainers = {
  readonly configDir: string;
  readonly runner?: CommandRunner;
  readonly dockerAvailable?: boolean;
  /** Aborting it kills the Docker command that runs, and no further one is started. */
  readonly signal?: AbortSignal;
};

/** `runner`, which `signal` kills and keeps from starting another command. */
export function cancellable(runner: CommandRunner, signal: AbortSignal | undefined): CommandRunner {
  if (signal === undefined) return runner;
  return async (spec) => {
    signal.throwIfAborted();
    return await runner({ ...spec, signal });
  };
}

/** What Docker on this host says, and the deployment report inside the deployment's container. */
export async function containerHealthOnHost(opts: HostOfContainers): Promise<ContainerHealth> {
  const { configDir, signal, dockerAvailable = dockerOnPath() } = opts;
  const runner = cancellable(opts.runner ?? defaultCommandRunner, signal);
  try {
    const { tenants } = await readContainerTenants(configDir);
    if (tenants.length === 0) return nothing(NOBODY_SAID);
    if (!dockerAvailable) return nothing("`docker` is not on PATH, so Docker was not asked.");
    const deployment = resolveDeploymentCompose(configDir);
    if ("kind" in deployment) return nothing(formatResolveFailure(deployment));
    const service = findPhoebeService(await composePs(deployment, runner));
    if (service === undefined || !isContainerRunning(service)) {
      return nothing("The deployment's container is not running. Run `phoebe start`.");
    }
    const seen = await lookAtTenantContainers({
      service,
      slugs: tenants.map(({ slug }) => slug),
      runner,
    });
    const reported = reportedIn(await reportFromInside(deployment, runner));
    return { reported, seen, whyUnknown: NOBODY_SAID };
  } catch (error) {
    return nothing(`Docker could not be asked. ${(error as Error).message}`);
  }
}

/** The `container-state` check: whether a tenant's own container can be used, and if not, why. */
export function containerStateCheck(slug: string | null, health: ContainerHealth): DoctorCheck {
  const id = "container-state";
  const seen = slug === null ? undefined : health.seen.get(slug);
  if (seen !== undefined && seen.state !== "running") {
    const reason = REASON_NAMES[seen.state === "restarting" ? "restarting" : "not-answering"];
    return { id, state: "fail", detail: `${reason}. ${seen.problem} ${seen.fix}` };
  }
  const reported = slug === null ? undefined : health.reported.get(slug);
  if (reported === undefined) return { id, state: "unknown", detail: health.whyUnknown };
  if (reported === null) {
    return { id, state: "ok", detail: "the engine is connected to the tenant's container" };
  }
  const { reason, problem, fix } = reported;
  return { id, state: "fail", detail: `${REASON_NAMES[reason]}. ${problem} ${fix}` };
}
