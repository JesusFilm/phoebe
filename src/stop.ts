import type { DeploymentCommands, ResolvedRemote } from "./config-schema.ts";
import type { StopOutcome } from "./contracts/stop-outcome.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import {
  readHostRemote,
  resolveDeploymentCommands,
  runLifecycleStep,
} from "./deployment-command.ts";
import {
  assertHostLifecycle,
  composeFailureError,
  STOP_GRACE_SEC,
  dockerOnPath,
  findPhoebeService,
  formatResolveFailure,
  isContainerRunning,
  noDockerMessage,
  parseComposePsJson,
  resolveDeploymentCompose,
  runCompose,
  wasKilledAfterGrace,
  type CommandRunner,
  type ComposePsRow,
  type DeploymentCompose,
} from "./deployment-compose.ts";
import { runningTenantContainers, stopTenantContainers } from "./tenant-containers.ts";
import { PROCESS_IO, SILENT_IO } from "./verb-io.ts";

export type { StopOutcome };

/** Short grace for `phoebe stop --now` — abandon the in-flight unit promptly. */
export const STOP_NOW_TIMEOUT_SEC = 1;

export type ParsedStopArgs = {
  help: boolean;
  /** Abandon the in-flight unit with a short grace. */
  now: boolean;
};

export function parseStopArgs(argv: readonly string[]): ParsedStopArgs {
  let help = false;
  let now = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--now") {
      now = true;
      continue;
    }
    throw new Error(`Unknown flag \`${arg}\` for \`phoebe stop\`. See \`phoebe stop --help\`.`);
  }
  return { help, now };
}

const STOP_HELP_TEXT = `phoebe stop — drain and stop the deployment container (host-side)

Usage:
  phoebe stop          Graceful drain (up to 1h — finish the current work unit)
  phoebe stop --now    Abandon the in-flight unit with a 1s grace

Resolves the deployment from the current directory (the one holding
phoebe.config.ts and container/compose.yml). Passes the deployment .env to
Compose only when it exists. Refuses inside the container — run this on the host.

Tenants with a container of their own keep it until the deployment has stopped,
so that their units can finish. Phoebe then stops those containers too.

When phoebe.config.ts carries a "deployment" block, deployment.stopCommand
(or stopNowCommand for --now) runs instead and none of the Compose plumbing
above applies — you own the drain grace. See docs/configuration.md.
`;

type StopDeps = {
  cwd?: string;
  runner?: CommandRunner;
  dockerAvailable?: boolean;
  inContainer?: boolean;
  exists?: (path: string) => boolean;
  deploymentCommands?: DeploymentCommands;
  remote?: ResolvedRemote;
  io?: Partial<VerbIo>;
};

function formatTimeoutSec(seconds: number): string {
  if (seconds === STOP_GRACE_SEC) return "1h";
  if (seconds === STOP_NOW_TIMEOUT_SEC) return "1s";
  return `${seconds}s`;
}

async function composePs(
  deployment: DeploymentCompose,
  runner: CommandRunner | undefined,
  remote: ResolvedRemote | undefined,
): Promise<ReturnType<typeof parseComposePsJson>> {
  const result = await runCompose({
    deployment,
    args: ["ps", "-a", "--format", "json"],
    ...(runner !== undefined ? { runner } : {}),
    ...(remote !== undefined ? { remote } : {}),
  });
  if (result.code !== 0) throw composeFailureError(result, "ps");
  return parseComposePsJson(result.stdout);
}

/**
 * Drain and stop the deployment. Returns the outcome; sets `process.exitCode`
 * only via {@link runStopCli}. Pure enough for unit tests with an injected runner.
 */
export async function runStop(opts: { now: boolean; deps?: StopDeps }): Promise<StopOutcome> {
  const cwd = opts.deps?.cwd ?? process.cwd();
  const io: VerbIo = { ...SILENT_IO, ...opts.deps?.io };

  assertHostLifecycle("stop", opts.deps?.inContainer);

  const deploymentCommands = opts.deps?.deploymentCommands;
  if (deploymentCommands !== undefined) {
    const nowCommand = opts.now ? deploymentCommands.stopNowCommand : undefined;
    await runLifecycleStep({
      field: nowCommand !== undefined ? "stopNowCommand" : "stopCommand",
      command: nowCommand ?? deploymentCommands.stopCommand,
      cwd,
      announce: io.stdout,
      ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    });
    if (opts.now) {
      io.stdout("[phoebe] Stopped (--now).");
      return { kind: "stopped-now" };
    }
    io.stdout("[phoebe] Stopped.");
    return { kind: "stopped" };
  }

  const dockerOk = opts.deps?.dockerAvailable ?? dockerOnPath();
  if (!dockerOk) {
    throw new Error(noDockerMessage("stop"));
  }

  const resolved = resolveDeploymentCompose(cwd, opts.deps?.exists);
  if ("kind" in resolved) {
    throw new Error(formatResolveFailure(resolved));
  }
  const deployment = resolved;
  const remote = opts.deps?.remote;

  const rows = await composePs(deployment, opts.deps?.runner, remote);
  const outcome = await stopOrchestrator({ ...opts, deployment, rows, io });
  const names = runningTenantContainers(rows);
  if (names.length > 0) {
    io.stdout(`[phoebe] Stopping ${names.length} container(s) of tenants that have their own.`);
    await stopTenantContainers({
      names,
      ...(opts.now ? { timeoutSec: STOP_NOW_TIMEOUT_SEC } : {}),
      ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    });
    io.stdout("[phoebe] Stopped the tenants' containers.");
  }
  return outcome;
}

async function stopOrchestrator(opts: {
  now: boolean;
  deployment: DeploymentCompose;
  rows: readonly ComposePsRow[];
  io: VerbIo;
  deps?: StopDeps;
}): Promise<StopOutcome> {
  const { deployment, rows, io } = opts;
  const remote = opts.deps?.remote;
  const service = findPhoebeService(rows);

  if (service === undefined) {
    io.stdout(
      "[phoebe] No container here — nothing to stop. Is this the right deployment directory?",
    );
    return { kind: "no-container" };
  }

  if (!isContainerRunning(service)) {
    io.stdout("[phoebe] Already stopped.");
    return { kind: "already-stopped" };
  }

  const timeoutSec = opts.now ? STOP_NOW_TIMEOUT_SEC : STOP_GRACE_SEC;
  if (opts.now) {
    io.stdout(
      `[phoebe] --now: abandoning any in-flight work unit with a ${formatTimeoutSec(timeoutSec)} grace ` +
        `(the worktree may be dirty).`,
    );
  } else {
    io.stdout(
      `[phoebe] Stopping — waiting up to ${formatTimeoutSec(timeoutSec)} for the engine to drain ` +
        `(finish the current work unit, start no new one). Compose progress follows:`,
    );
  }

  const stopResult = await runCompose({
    deployment,
    args: ["stop", "-t", String(timeoutSec)],
    inheritStdio: true,
    ...(opts.deps?.runner !== undefined ? { runner: opts.deps.runner } : {}),
    ...(remote !== undefined ? { remote } : {}),
  });
  if (stopResult.code !== 0) throw composeFailureError(stopResult, "stop");

  const afterPipelines = await composePs(deployment, opts.deps?.runner, remote);
  const after = findPhoebeService(afterPipelines);
  if (after !== undefined && wasKilledAfterGrace(after)) {
    if (opts.now) {
      io.stderr(
        "[phoebe] Container was force-killed after the short --now grace. Any in-flight " +
          "work unit was abandoned; a worktree may be dirty.",
      );
      return { kind: "abandoned-now" };
    }
    io.stderr(
      "[phoebe] WARNING: the container was SIGKILLed after the drain grace expired — " +
        "a work unit did not finish cleanly and a worktree may be dirty. " +
        "This was not a clean stop.",
    );
    return { kind: "killed-mid-run" };
  }

  if (opts.now) {
    io.stdout("[phoebe] Stopped (--now).");
    return { kind: "stopped-now" };
  }
  io.stdout("[phoebe] Stopped.");
  return { kind: "stopped" };
}

/** `phoebe stop` entry. */
export async function runStopCli(argv: readonly string[], deps?: StopDeps): Promise<void> {
  const parsed = parseStopArgs(argv);
  if (parsed.help) {
    process.stdout.write(STOP_HELP_TEXT);
    return;
  }
  const cwd = deps?.cwd ?? process.cwd();
  const deploymentCommands = await resolveDeploymentCommands({
    command: "stop",
    cwd,
    inContainer: deps?.inContainer,
    provided: deps?.deploymentCommands,
  });
  const remote = deps?.remote ?? (await readHostRemote(cwd));
  const outcome = await runStop({
    now: parsed.now,
    deps: {
      ...deps,
      io: { ...PROCESS_IO, ...deps?.io },
      ...(deploymentCommands !== undefined ? { deploymentCommands } : {}),
      ...(remote !== undefined ? { remote } : {}),
    },
  });
  if (outcome.kind === "killed-mid-run") {
    process.exitCode = 1;
  }
}
