import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentCommands, ResolvedRemote } from "./config-schema.ts";
import { describeUnknownNames } from "./container-limits.ts";
import { readContainerTenants, type ContainerTenants } from "./container-tenants.ts";
import type { ServeOutcome, StartOutcome, TenantsOutcome } from "./contracts/start-outcome.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import {
  readHostRemote,
  resolveDeploymentCommands,
  runLifecycleStep,
} from "./deployment-command.ts";
import {
  assertHostLifecycle,
  composeFailureError,
  DEPLOYMENT_ENV_REL_PATH,
  dockerOnPath,
  findPhoebeService,
  formatResolveFailure,
  isContainerRunning,
  noDockerMessage,
  parseComposePsJson,
  resolveDeploymentCompose,
  runCompose,
  type CommandRunner,
  type ComposePsRow,
  type DeploymentCompose,
} from "./deployment-compose.ts";
import { PHOEBE_SERVICE } from "./status.ts";
import { defaultCommandRunner } from "./deployment-compose.ts";
import { reconcileServe, type ServeDeps } from "./tailscale-serve.ts";
import {
  TENANTS_COMPOSE_REL_PATH,
  writeTenantsCompose,
  type TenantsCompose,
} from "./tenant-compose.ts";
import { assertDockerFitsTenants, startTenantContainers } from "./tenant-containers.ts";
import { buildTenantImages } from "./tenant-image.ts";
import { PROCESS_IO, SILENT_IO } from "./verb-io.ts";

export type { ServeOutcome, StartOutcome };

/**
 * How long to wait after `up -d` before checking the container is still up.
 * `up -d` returns once the container is *created*; a rejected config or missing
 * engine ref makes `boot` exit seconds later.
 */
export const START_SETTLE_MS = 3_000;

export type ParsedStartArgs = {
  help: boolean;
  /** Force a rebuild of every image. Default does not rebuild an existing one. */
  build: boolean;
};

export function parseStartArgs(argv: readonly string[]): ParsedStartArgs {
  let help = false;
  let build = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--build") {
      build = true;
      continue;
    }
    throw new Error(`Unknown flag \`${arg}\` for \`phoebe start\`. See \`phoebe start --help\`.`);
  }
  return { help, build };
}

const START_HELP_TEXT = `phoebe start — bring the deployment container up detached (host-side)

Usage:
  phoebe start           Start detached (Compose builds only if the image is absent)
  phoebe start --build   Force a rebuild, then start

Resolves the deployment from the current directory (the one holding
phoebe.config.ts and container/compose.yml). Passes the deployment .env to
Compose only when it exists. Confirms the container stayed up briefly after
start — a boot that exits immediately is reported as a failure. Returns to the
prompt; follow logs with docker compose rather than tailing from this command.
Refuses inside the container — run this on the host.

A tenant whose config has a "container" block gets an image and a container of
its own, once the deployment is up. The image is made from the Dockerfile or
devcontainer.json on the tenant's default branch, which Phoebe downloads for the
build. A later start builds it again when that file, the deployment's image or
the installed Phoebe changed. --build always does. If one tenant fails, Phoebe still goes on
with the others, names the one that failed and exits with 1. This needs Docker
Engine 28.0 and Docker Compose 5.6.0.

Memory and CPU limits for these containers come from "deployment.containers" in
the root config. New limits count as changed settings, so they replace a container
that runs, as described below.

The first time a tenant gets a container, a deployment that is running has to
restart once, and Phoebe says so. To add a later tenant, run phoebe start again
while the deployment runs. When a tenant's image or settings changed, Phoebe
builds first, waits up to an hour for the units in the old container to finish,
and then replaces it. Other tenants keep working. When a tenant drops the block,
the next start removes its container, with any unit still in it, and keeps its
volume.

With a "remote" block in phoebe.config.ts the arm's overlay joins the Compose
argv (container/compose.tailscale-<arm>.yml), and on the host arm Serve is
reconciled afterwards so the deployment answers on the tailnet. See
docs/remote.md.

When phoebe.config.ts carries a "deployment" block, deployment.startCommand
runs instead and none of the Compose plumbing above applies (--build is then a
no-op). See docs/configuration.md.
`;

type StartDeps = {
  cwd?: string;
  runner?: CommandRunner;
  dockerAvailable?: boolean;
  inContainer?: boolean;
  exists?: (path: string) => boolean;
  waitMs?: (ms: number) => Promise<void>;
  deploymentCommands?: DeploymentCommands;
  remote?: ResolvedRemote;
  serve?: (opts: { port: number; httpsPort: number }) => Promise<ServeOutcome>;
  containerTenants?: () => Promise<ContainerTenants>;
  env?: NodeJS.ProcessEnv;
  io?: Partial<VerbIo>;
};

function defaultWaitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function composePs(
  deployment: DeploymentCompose,
  runner: CommandRunner | undefined,
  remote: ResolvedRemote | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<ReturnType<typeof parseComposePsJson>> {
  const result = await runCompose({
    deployment,
    args: ["ps", "-a", "--format", "json"],
    ...(runner !== undefined ? { runner } : {}),
    ...(remote !== undefined ? { remote } : {}),
    ...(env !== undefined ? { env } : {}),
  });
  if (result.code !== 0) throw composeFailureError(result, "ps");
  return parseComposePsJson(result.stdout);
}

/**
 * The host arm's second half (map #690): reconcile Serve, say what came of it,
 * and hand the URL to the container, which has no Tailscale of its own to ask.
 * Nothing on the sidecar arm — containerboot owns Serve there — and nothing
 * without a `remote` block.
 */
export async function serveAfterStart(opts: {
  deployment: DeploymentCompose;
  remote: ResolvedRemote | undefined;
  io: VerbIo;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  serve?: StartDeps["serve"];
}): Promise<ServeOutcome | undefined> {
  const { remote, io } = opts;
  if (remote === undefined || remote.arm !== "host") return undefined;
  const serve =
    opts.serve ??
    ((ports) =>
      reconcileServe(ports, {
        run: defaultCommandRunner,
        fetchFn: fetch,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        log: io.stdout,
      } satisfies ServeDeps));
  const outcome = await serve({ port: remote.port, httpsPort: remote.httpsPort });
  if (outcome.state === "refused") {
    io.stderr(
      `[phoebe] Serve not reconciled: ${outcome.detail} The container is up, but nothing on ` +
        `the tailnet reaches it until this is fixed and \`phoebe start\` runs again.`,
    );
    return outcome;
  }
  io.stdout(
    outcome.state === "ready"
      ? `[phoebe] Reachable on the tailnet at ${outcome.url}`
      : `[phoebe] Mapped on the tailnet at ${outcome.url} (certificate still being issued)`,
  );
  const handed = await runCompose({
    deployment: opts.deployment,
    args: ["exec", "-T", PHOEBE_SERVICE, "phoebe", "remote-url", outcome.url],
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    remote,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
  if (handed.code !== 0) {
    io.stderr(
      `[phoebe] could not record ${outcome.url} in the container ` +
        `(${handed.stderr.trim() || handed.stdout.trim() || `exit ${handed.code}`}); ` +
        `\`phoebe status\` will not show the URL until the next \`phoebe start\`.`,
    );
  }
  return outcome;
}

const COMPOSE_HINT = "container/compose.yml";
const DEPLOYMENT_ENV_HINT = ".env";

function logsHint(deployment: DeploymentCompose): string {
  const envPart = deployment.envFile !== null ? ` --env-file ${DEPLOYMENT_ENV_HINT}` : "";
  return `docker compose -f ${COMPOSE_HINT}${envPart} logs -f`;
}

type PreparedTenants = { found: ContainerTenants; compose: TenantsCompose | null };

async function prepareTenants(
  deployment: DeploymentCompose,
  io: VerbIo,
  deps: StartDeps | undefined,
): Promise<PreparedTenants | null> {
  const found = await deps?.containerTenants?.();
  if (found === undefined) return null;
  const { tenants } = found;
  if (tenants.length > 0) {
    await assertDockerFitsTenants({
      ...(deps?.runner !== undefined ? { runner: deps.runner } : {}),
      ...(deps?.env !== undefined ? { env: deps.env } : {}),
    });
  }
  const { deploymentDir } = deployment;
  return { found, compose: writeTenantsCompose({ deploymentDir, tenants, io }) };
}

async function bringTenantsUp(opts: {
  prepared: PreparedTenants | null;
  deployment: DeploymentCompose;
  service: ComposePsRow;
  build: boolean;
  io: VerbIo;
  settle: () => Promise<void>;
  deps?: StartDeps;
}): Promise<TenantsOutcome> {
  const { prepared, deployment, service, build, io, deps } = opts;
  if (prepared === null) {
    if (existsSync(join(deployment.deploymentDir, TENANTS_COMPOSE_REL_PATH))) {
      io.stderr(
        "[phoebe] Tenants with a container of their own were not started. Run `phoebe start` in a " +
          "terminal to start their containers.",
      );
    }
    return {};
  }
  const { compose } = prepared;
  const { tenants, refused, skipped, unknownLimits } = prepared.found;
  if (unknownLimits !== undefined) io.stderr(`[phoebe] ${describeUnknownNames(unknownLimits)}`);
  for (const { dir, reason } of skipped) {
    io.stderr(
      `[phoebe] Skipped ${dir}: ${reason}. If this tenant sets \`container\`, its image was not checked.`,
    );
  }
  const failed = await buildTenantImages({
    tenants,
    orchestratorContainer: service.Name ?? PHOEBE_SERVICE,
    rebuild: build,
    runner: deps?.runner ?? defaultCommandRunner,
    io,
    ...(deps?.env !== undefined ? { env: deps.env } : {}),
  });
  const failedImages = [...refused, ...failed];
  for (const { tenant, reason } of failedImages) {
    io.stderr(`[phoebe] ${tenant} has no up-to-date image of its own: ${reason}`);
  }
  const outcome: TenantsOutcome = failedImages.length > 0 ? { failedImages } : {};
  if (compose === null) return outcome;

  const { needsRestart, failed: failedContainers } = await startTenantContainers({
    deployment,
    remote: deps?.remote,
    io,
    service,
    compose,
    tenants,
    knowsAll: refused.length === 0 && skipped.length === 0,
    settle: opts.settle,
    ...(deps?.runner !== undefined ? { runner: deps.runner } : {}),
    ...(deps?.env !== undefined ? { env: deps.env } : {}),
  });
  for (const { tenant, reason } of failedContainers) {
    io.stderr(`[phoebe] The container of ${tenant} is not in order: ${reason}`);
  }
  if (needsRestart) {
    io.stderr(
      "[phoebe] The deployment has to restart once before tenants can have containers of their " +
        "own. Run `phoebe stop` and then `phoebe start`. Units that are running finish first.",
    );
  }
  return {
    ...outcome,
    ...(failedContainers.length > 0 ? { failedContainers: [...failedContainers] } : {}),
    ...(needsRestart ? { needsRestart } : {}),
  };
}

/**
 * Bring the deployment up detached. Returns the outcome; sets `process.exitCode`
 * only via {@link runStartCli}. Pure enough for unit tests with an injected runner.
 */
export async function runStart(opts: { build: boolean; deps?: StartDeps }): Promise<StartOutcome> {
  const cwd = opts.deps?.cwd ?? process.cwd();
  const io: VerbIo = { ...SILENT_IO, ...opts.deps?.io };
  const waitMs = opts.deps?.waitMs ?? defaultWaitMs;

  assertHostLifecycle("start", opts.deps?.inContainer);

  const deploymentCommands = opts.deps?.deploymentCommands;
  if (deploymentCommands !== undefined) {
    if (opts.build) {
      io.stderr(
        "[phoebe] --build is a no-op with a `deployment` block — there is no image to " +
          "rebuild here. Encode the rebuild in `deployment.startCommand` or run it separately.",
      );
    }
    await runLifecycleStep({
      field: "startCommand",
      command: deploymentCommands.startCommand,
      cwd,
      announce: io.stdout,
      ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    });
    io.stdout("[phoebe] Started.");
    return { kind: "started" };
  }

  const dockerOk = opts.deps?.dockerAvailable ?? dockerOnPath();
  if (!dockerOk) {
    throw new Error(noDockerMessage("start"));
  }

  const resolved = resolveDeploymentCompose(cwd, opts.deps?.exists);
  if ("kind" in resolved) {
    throw new Error(formatResolveFailure(resolved));
  }
  const remote = opts.deps?.remote;
  const prepared = await prepareTenants(resolved, io, opts.deps);
  const tenantsFile = join(resolved.deploymentDir, TENANTS_COMPOSE_REL_PATH);
  const overlays = existsSync(tenantsFile) ? [tenantsFile] : [];
  const deployment: DeploymentCompose =
    prepared === null || prepared.compose === null
      ? resolved
      : { ...resolved, envFile: join(resolved.deploymentDir, DEPLOYMENT_ENV_REL_PATH) };
  const tenantsUp = (service: ComposePsRow): Promise<TenantsOutcome> =>
    bringTenantsUp({
      ...opts,
      prepared,
      deployment,
      service,
      io,
      settle: () => waitMs(START_SETTLE_MS),
    });
  const serveDeps = {
    deployment,
    remote,
    io,
    ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    ...(opts.deps?.env !== undefined ? { env: opts.deps.env } : {}),
    ...(opts.deps?.serve !== undefined ? { serve: opts.deps.serve } : {}),
  };

  const beforePipelines = await composePs(deployment, opts.deps?.runner, remote, opts.deps?.env);
  const before = findPhoebeService(beforePipelines);
  if (before !== undefined && isContainerRunning(before)) {
    io.stdout("[phoebe] Already running.");
    const serve = await serveAfterStart(serveDeps);
    const tenants = await tenantsUp(before);
    return { kind: "already-running", ...(serve !== undefined ? { serve } : {}), ...tenants };
  }

  const upArgs = opts.build
    ? (["up", "-d", "--build", "--remove-orphans"] as const)
    : (["up", "-d", "--remove-orphans"] as const);
  if (opts.build) {
    io.stdout(
      "[phoebe] Starting with --build (forcing an image rebuild). Compose progress follows:",
    );
  } else {
    io.stdout(
      "[phoebe] Starting detached (no rebuild unless the image is absent). Compose progress follows:",
    );
  }

  const upResult = await runCompose({
    deployment,
    args: upArgs,
    overlays,
    inheritStdio: true,
    ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    ...(remote !== undefined ? { remote } : {}),
    ...(opts.deps?.env !== undefined ? { env: opts.deps.env } : {}),
  });
  if (upResult.code !== 0) throw composeFailureError(upResult, "up");

  await waitMs(START_SETTLE_MS);

  const afterPipelines = await composePs(deployment, opts.deps?.runner, remote, opts.deps?.env);
  const after = findPhoebeService(afterPipelines);
  if (after === undefined || !isContainerRunning(after)) {
    const exitCode =
      after?.ExitCode !== undefined && after.ExitCode !== "" ? Number(after.ExitCode) : null;
    const codeLabel = exitCode !== null && !Number.isNaN(exitCode) ? String(exitCode) : "unknown";
    io.stderr(
      `[phoebe] Container exited immediately after start (exit code ${codeLabel}). ` +
        `This is not a successful start — check boot output with: ${logsHint(deployment)}`,
    );
    return { kind: "exited-immediately", exitCode };
  }

  io.stdout(`[phoebe] Started. Follow logs with: ${logsHint(deployment)}`);
  const serve = await serveAfterStart(serveDeps);
  const tenants = await tenantsUp(after);
  return { kind: "started", ...(serve !== undefined ? { serve } : {}), ...tenants };
}

/** `phoebe start` entry. */
export async function runStartCli(argv: readonly string[], deps?: StartDeps): Promise<void> {
  const parsed = parseStartArgs(argv);
  if (parsed.help) {
    process.stdout.write(START_HELP_TEXT);
    return;
  }
  const cwd = deps?.cwd ?? process.cwd();
  const deploymentCommands = await resolveDeploymentCommands({
    command: "start",
    cwd,
    inContainer: deps?.inContainer,
    provided: deps?.deploymentCommands,
  });
  const remote = deps?.remote ?? (await readHostRemote(cwd));
  const outcome = await runStart({
    build: parsed.build,
    deps: {
      containerTenants: () => readContainerTenants(cwd),
      ...deps,
      io: { ...PROCESS_IO, ...deps?.io },
      ...(deploymentCommands !== undefined ? { deploymentCommands } : {}),
      ...(remote !== undefined ? { remote } : {}),
    },
  });
  if (
    outcome.kind === "exited-immediately" ||
    outcome.serve?.state === "refused" ||
    outcome.failedImages !== undefined ||
    outcome.failedContainers !== undefined ||
    outcome.needsRestart === true
  ) {
    process.exitCode = 1;
  }
}
