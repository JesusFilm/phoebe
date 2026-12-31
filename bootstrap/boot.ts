import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { installDrainSignal } from "../src/drain.ts";
import { defaultGit, type GitRunner } from "../src/git-model.ts";
import { loadUserConfig, resolveConfigPath } from "../src/load-config.ts";
import {
  readDeploymentHostKnobs,
  readReportingField,
  readWakeLeniently,
  type DeploymentHostKnobs,
} from "../src/config-schema.ts";
import { envNames, readNumber, settingAt } from "../src/settings-catalogue.ts";
import {
  createCrashReporter,
  NO_CRASH_REPORTER,
  type CrashReporter,
} from "../src/crash-reporter.ts";
import {
  crashLoopStatePath,
  createCrashGuard,
  judgeRun,
  type CrashGuard,
  type CrashGuardEvent,
  type RunOutcome,
} from "./crash-loop.ts";
import { engineBaseDir } from "./engine-base-dir.mjs";
import { readEngineSource, type ResolvedEngineSource } from "./engine-source.ts";
import {
  createPipelineEnumerator,
  pipelineLabel,
  siblingOnlyEnvKeys,
  type PipelineEnumerator,
  type SupervisedPipeline,
} from "./pipelines.ts";
import {
  createStateSweeper,
  type StateSweepOutcome,
  type StateSweepTrigger,
} from "./state-sweep.ts";
import { lsRemoteBranchSha, materializeGithubEngine } from "./github-engine.ts";
import { buildEngineChildEnv, envReconcileDigest, parseDotenv } from "./engine-child-env.ts";
import { attachCredentialHandler, type CredentialCache } from "./credential-ipc.ts";
import { createCredentialProxy, type CredentialProxy } from "./credential-proxy.ts";
import { attachCredentialProxy } from "./credential-proxy-ipc.ts";
import {
  fetchAppBotIdentity,
  mintInstallationToken,
  readAppCredentials,
  type AppBotIdentity,
  type AppCredentials,
  type MintedToken,
} from "./github-app.ts";
import { attachBroker } from "./broker-ipc.ts";
import { attachEngineReports } from "./engine-report-ipc.ts";
import { displayUrl, otelEnvKeys, resolveOtlpTarget } from "./otlp.ts";
import { createTelemetryForwarder, type TelemetryForwarder } from "./telemetry-forwarder.ts";
import { createConfigCollector, createRootConfigSource } from "./config-report.ts";
import { createConfigEditor, type ConfigEditor } from "./config-editor.ts";
import {
  createDoctorRunner,
  spawnDoctor,
  DOCTOR_KILL_GRACE_MS,
  type DoctorRunner,
} from "./doctor-runner.ts";
import { DOCTOR_DEADLINE_MS } from "../src/doctor-deadline.ts";
import type { DoctorLeases } from "../src/doctor-lease.ts";
import {
  createDeploymentState,
  HISTORY_REFRESH_MS,
  type DeploymentState,
  type HeldTenant,
} from "./deployment-state.ts";
import {
  createSlotBroker,
  describeCap,
  resolveEffectiveCap,
  resolveFloorBudget,
  type BrokerPipeline,
  type SlotBroker,
} from "./slot-broker.ts";
import {
  TENANT_CONFIG_FILE,
  TENANT_ENV_FILE,
  discoverTenants,
  discoverWorkspaceTenants,
  WorkspaceStructuralChangeError,
  WorkspaceTenantAxisSkip,
  type DiscoveredTenant,
  type MintedCredentials,
  type WorkspaceDiscoveryResult,
  type WorkspaceHold,
  type FleetDiscoverResult,
  type TenantSample,
} from "./tenants.ts";
import { readConfigDir } from "./config-dir.ts";
import { readHostPlatform } from "./host-platform.ts";
import { prepareRemote } from "./remote-boot.ts";
import { createContainerGate, type ContainerGate, type GatedEngine } from "./container-gate.ts";
import { createFleetHold, type FleetHold } from "./fleet-hold.ts";
import { createObserveDispatcher, watchObserveDrop, type ObserveDispatcher } from "./observe.ts";
import { createWakeRouter, watchWakeDrop, type WakeRouter } from "./wake.ts";
import { createPausedRouter, watchPausedDrop, type PausedRouter } from "./paused.ts";
import { relayEnvKeys, startConfiguredRelay } from "./github-relay.ts";
import { createSpendHoldRelay, type SpendHoldRelay } from "./spend-hold.ts";
import { createOutputTap, type OutputTap } from "./output-tap.ts";
import { createRedactor, redactSecretShapes, type Redactor } from "./redact-output.ts";
import { createStderrTail, fastExitCause } from "./stderr-tail.ts";
import { deliverSecret } from "./secret-delivery.ts";
import { resolveDataBase } from "../src/paths.ts";
import { tenantSecrets, tenantStateDir, type SecretValues } from "../src/secret-store.ts";
import type { InventoryTenant } from "../src/secret-inventory.ts";
import { declaresContainer } from "../src/tenant-container.ts";
import { takeContainerSecret, withRunnerEnv } from "../src/tenant-keys.ts";
import { createSecretInventory, type SecretInventoryRunner } from "./secret-inventory-runner.ts";
import type { DeploymentArm, SlotReport } from "../src/contracts/deployment.ts";
import { readGitIdentity, soloIdentityEnv, type GitIdentity } from "./git-identity.ts";
import {
  superviseFleet,
  type FleetChild,
  type FleetDiscoverInput,
  type FleetRun,
  type PipelineExitPolicy,
  type SuperviseFleetDeps,
} from "./supervise-fleet.ts";
import {
  isExplicitWorkspace,
  resolveWorkspace,
  workspaceArm,
  type ResolvedWorkspace,
} from "./workspace-source.ts";
import { readFileSync } from "node:fs";
import { resolveCredentialArm, type CredentialArm } from "./credential-arm.ts";
import {
  configFingerprint,
  CRASH_BACKOFF_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  type EngineExit,
  type EngineRun,
  type LaunchedEngine,
} from "./reconcile.ts";
import { propagateExit, spawnEngineChild, spawnSoloChild } from "./spawn-engine.mjs";

/** Where the local-engine compose overlay mounts the engine for `source: "local"`. */
export const LOCAL_ENGINE_DIR = "/opt/phoebe-engine";

const SOLO_TENANT_FINGERPRINT = "solo";

/**
 * Solo's one tenant, named after the `repoSlug` its own config declares (#457).
 *
 * Discovery leaves a solo tenant's slug null: there is no child config for the
 * supervisor to read one out of, and the tenant id is the deployment directory.
 * But boot has already loaded the root config for the mode decision, and in solo
 * that config *is* the tenant's — the slug every labelled line wants is sitting
 * right there. Without it a boot line reads `/etc/phoebe:work` instead of the
 * `<owner>/<repo>:work` #420 asked for. A missing or malformed `repoSlug` keeps
 * the null and the path label with it: the engine child is what validates that
 * field, and a log line is not the place to die over it.
 */
export function resolveSoloTenant(
  configDir: string,
  config: Record<string, unknown>,
): DiscoveredTenant {
  return { ...discoverTenants(configDir).tenants[0], slug: soloSlug(config) };
}

/**
 * The `repoSlug` a root config declares, trimmed — or null when it declares
 * none worth using. Split out of {@link resolveSoloTenant} because the
 * deployment report wants the slug as a *name* before there is a tenant to
 * discover, and walking the deployment directory twice to get it would be two
 * chances to fail where one will do.
 */
export function soloSlug(config: Record<string, unknown>): string | null {
  const declared = config["repoSlug"];
  return typeof declared === "string" && declared.trim().length > 0 ? declared.trim() : null;
}

/**
 * Solo's one tenant at one poll. Its fingerprint never moves, because an edit to
 * the root config is the engine axis's business (#138), with one exception: the
 * engine axis leaves the engine running unless `engine` itself changed. While
 * the config sets `container` the fingerprint follows the file, so setting the
 * block relaunches the engine that was running units without it, and removing it
 * relaunches the one that was holding.
 */
export async function discoverSolo(
  tenant: DiscoveredTenant,
  loadConfig: () => Promise<Record<string, unknown>>,
): Promise<FleetDiscoverResult> {
  let config: Record<string, unknown>;
  try {
    config = await loadConfig();
  } catch {
    return { samples: [], hold: [tenant.id] };
  }
  const fingerprint = declaresContainer(config)
    ? `${SOLO_TENANT_FINGERPRINT}:${configFingerprint(tenant.configPath) ?? "unread"}`
    : SOLO_TENANT_FINGERPRINT;
  return { samples: [{ tenant, fingerprint }] };
}

const LAUNCHER_VERSION: string = (() => {
  try {
    return readFileSync(join(import.meta.dirname, "..", ".materialized"), "utf8").trim();
  } catch {
    try {
      const pkg = JSON.parse(
        readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
      ) as Record<string, unknown>;
      return typeof pkg["version"] === "string" ? pkg["version"] : "0.0.0";
    } catch {
      return "0.0.0";
    }
  }
})();

/**
 * Read `phoebe.minBootstrap` from the materialized engine checkout's
 * `package.json` and refuse when the running launcher is below that floor.
 *
 * Absence of the file, absence of the field, or an unparseable value all
 * mean "no floor" — engines that predate the field keep working with any
 * launcher version. The check is pure given two version strings and a
 * `readFile`, so it tests without processes.
 */
export function checkMinBootstrap(opts: {
  launcherVersion: string;
  engineDir: string;
  readFile?: (path: string) => string;
}): void {
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  let raw: string;
  try {
    raw = readFile(join(opts.engineDir, "package.json"));
  } catch {
    return;
  }
  let minBootstrap: unknown;
  try {
    const pkg = JSON.parse(raw) as unknown;
    if (typeof pkg !== "object" || pkg === null) return;
    const phoebe = (pkg as Record<string, unknown>)["phoebe"];
    if (typeof phoebe !== "object" || phoebe === null) return;
    minBootstrap = (phoebe as Record<string, unknown>)["minBootstrap"];
  } catch {
    return;
  }
  if (typeof minBootstrap !== "string" || !/^\d+\.\d+\.\d+/.test(minBootstrap)) return;
  if (semverLt(opts.launcherVersion, minBootstrap)) {
    throw new Error(
      `engine requires launcher >= ${minBootstrap}, but this launcher is ` +
        `${opts.launcherVersion}. ` +
        `Pin the bootstrapper in your Dockerfile (\`npm install -g phoebe-agent@${minBootstrap}\` ` +
        `or higher), then rebuild the image.`,
    );
  }
}

function semverLt(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na < nb) return true;
    if (na > nb) return false;
  }
  return false;
}

/**
 * Runs `gh` with the given argv. Injectable so boot's credential-helper setup is
 * unit-tested without a real `gh` binary or a writable `~/.gitconfig`.
 */
export type GhRunner = (args: readonly string[]) => void;

export const defaultGh: GhRunner = (args) => {
  execFileSync("gh", args, { stdio: "inherit" });
};

/**
 * Configure a global git credential helper so every later git call against
 * github.com that runs with `GH_TOKEN` authenticates. The engine also hands its
 * own `fetch` / `push` the token per command (`withGitHubAuth`), and the agent
 * child holds no `GH_TOKEN` unless `legacyAgentGitHubToken` gives it one, so for
 * the agent the helper answers nothing.
 *
 * Uses `gh auth setup-git --hostname github.com`, which writes a
 * `!gh auth git-credential` helper into `~/.gitconfig`. That helper reads
 * `GH_TOKEN` live per call, so no secret is written to disk and token rotation
 * keeps working. Only `github.com` is configured (Phoebe is github-only).
 *
 * Runs unconditionally: when the supervisor holds no token a GitHub App child
 * can still mint its own `GH_TOKEN` and have the helper ready. A failed setup
 * warns and continues — a missing helper is better diagnosed at the first
 * private-repo clone than by aborting the container here.
 */
export function setupGitCredentials(deps: {
  gh?: GhRunner;
  warn?: (message: string) => void;
}): void {
  const gh = deps.gh ?? defaultGh;
  const warn = deps.warn ?? ((message) => console.warn(message));
  try {
    gh(["auth", "setup-git", "--hostname", "github.com"]);
  } catch (error) {
    warn(
      `[phoebe] boot: could not configure git credentials — ${describe(error)}. ` +
        `Continuing without a credential helper.`,
    );
  }
}

/**
 * Resolve a `local` engine source to the mounted engine's `src/cli.ts`, failing
 * loudly if it is absent — a missing/empty mount means a misconfigured
 * container, not a fallback. Checking the entry file (not just the directory)
 * catches a mounted-but-empty volume too. `github` is handled separately
 * (materializeGithubEngine), so this only ever sees `local`.
 *
 * `exists`/`localEngineDir` are injectable so the decision is unit-tested
 * without a real filesystem.
 */
export function resolveEngineEntry(
  _source: { source: "local" },
  deps: { localEngineDir?: string; exists?: (path: string) => boolean } = {},
): string {
  const exists = deps.exists ?? existsSync;
  const dir = deps.localEngineDir ?? LOCAL_ENGINE_DIR;
  const entry = join(dir, "src", "cli.ts");
  if (!exists(entry)) {
    throw new Error(
      `engine.source is "local" but no engine is mounted at ${dir} (missing ${entry}). ` +
        `Mount the engine there (container/compose.local.yml) before \`phoebe boot\`.`,
    );
  }
  return entry;
}

function reconcileIntervalMs(knobs: DeploymentHostKnobs): number {
  return (
    readNumber(process.env, envNames(settingAt("deployment.reconcileIntervalMs"))) ??
    knobs.reconcileIntervalMs ??
    DEFAULT_RECONCILE_INTERVAL_MS
  );
}

async function loadHostKnobs(configPath: string): Promise<DeploymentHostKnobs> {
  try {
    return readDeploymentHostKnobs(
      await loadMountedConfig(configPath, configFingerprint(configPath)),
    );
  } catch {
    return {};
  }
}

async function loadMountedConfig(
  configPath: string,
  fingerprint: string | null,
): Promise<Record<string, unknown>> {
  const userConfig = await loadUserConfig(configPath, { reloadKey: fingerprint ?? undefined });
  return userConfig as unknown as Record<string, unknown>;
}

function probePipelineEnumeration(entry: string): PipelineEnumerator {
  const pipelines = createPipelineEnumerator({ entry });
  console.log(
    pipelines.supported()
      ? "[phoebe] boot: engine supports pipeline enumeration — pipelines are read per tenant."
      : "[phoebe] boot: engine has no `pipelines` subcommand — every tenant runs one implicit " +
          "`work` pipeline.",
  );
  return pipelines;
}

function reportStateSweep(info: {
  tenantId: string;
  trigger: StateSweepTrigger;
  outcome: StateSweepOutcome;
}): void {
  const { outcome } = info;
  if (outcome.removed === 0 && outcome.failed === 0 && outcome.kept.length === 0) return;
  const failed = outcome.failed > 0 ? `, ${outcome.failed} it could not remove` : "";
  console.log(
    `[phoebe] boot: stale-state sweep (${info.trigger}) for ${info.tenantId} — ` +
      `reclaimed ${outcome.removed} orphan(s)${failed}.`,
  );
  for (const item of outcome.kept) {
    console.warn(
      `[phoebe] boot: left ${item.path} in place — ${item.detail}. ` +
        `To reclaim it, ${item.reclaim}.`,
    );
  }
}

async function launchTarget(configPath: string, guard: CrashGuard): Promise<LaunchedEngine> {
  const fingerprint = configFingerprint(configPath);
  const source = readEngineSource(await loadMountedConfig(configPath, fingerprint));
  const token = process.env["GH_TOKEN"];
  const sample = () => ({
    config: configFingerprint(configPath),
    remoteSha: watchedRefSha(source, token),
  });
  const confirmEngineSource = async () =>
    readEngineSource(await loadMountedConfig(configPath, configFingerprint(configPath)));

  if (source.source === "local") {
    const entry = resolveEngineEntry(source);
    console.log(`[phoebe] boot: engine source "local" — exec ${entry} (long-running).`);
    return {
      entry,
      sha: null,
      config: fingerprint,
      source,
      confirmEngineSource,
      guarded: false,
      quarantinedSha: null,
      sample,
      pipelines: probePipelineEnumeration(entry),
      stateSweep: createStateSweeper({ entry }),
      configs: createConfigCollector({ entry, fingerprint: tenantFingerprint }),
    };
  }

  const guarded = isMovingBranch(source, token);
  const baseDir = engineBaseDir();
  let { entry, sha } = materializeGithubEngine(source, { baseDir, token });

  let quarantinedSha: string | null = null;
  const pin = guarded && sha !== null ? guard.fallbackFor(sha) : null;
  if (pin !== null) {
    quarantinedSha = sha;
    ({ entry, sha } = materializeGithubEngine({ ...source, ref: pin }, { baseDir, token }));
  }

  checkMinBootstrap({ launcherVersion: LAUNCHER_VERSION, engineDir: dirname(dirname(entry)) });

  const provenance =
    quarantinedSha !== null
      ? `${source.repo}@${source.ref} → last-good ${sha} (crash-loop fallback from ${quarantinedSha})`
      : `${source.repo}@${source.ref}${sha ? ` (${sha})` : ""}`;
  console.log(
    `[phoebe] boot: engine source "github" ${provenance} — exec ${entry} (long-running).`,
  );

  return {
    entry,
    sha,
    config: fingerprint,
    source,
    confirmEngineSource,
    guarded,
    quarantinedSha,
    sample,
    pipelines: probePipelineEnumeration(entry),
    stateSweep: createStateSweeper({ entry }),
    configs: createConfigCollector({ entry, fingerprint: tenantFingerprint }),
  };
}

/**
 * Does the crash-loop guard apply to this source? Only a moving branch is
 * guarded: a local mount has no commit to pin, and a pinned SHA or tag means the
 * operator chose that exact commit — quietly serving a different one would be
 * worse than crash-looping visibly. `lsRemoteBranchSha` answers precisely that
 * question (it yields a tip only for a branch) and short-circuits a pinned SHA
 * without touching the network.
 *
 * A remote that will not answer leaves the guard off for this launch rather than
 * failing it: materializing is about to make the same call, and its error is the
 * one worth surfacing.
 */
export function isMovingBranch(
  source: ResolvedEngineSource,
  token: string | undefined,
  git: GitRunner = defaultGit,
): boolean {
  if (source.source === "local") return false;
  try {
    return lsRemoteBranchSha(source, { token, git }) !== null;
  } catch (error) {
    console.warn(
      `[phoebe] boot: could not check whether ${source.repo}@${source.ref} is a moving branch — ` +
        `${describe(error)}. Crash-loop fallback is off for this launch.`,
    );
    return false;
  }
}

function watchedRefSha(source: ResolvedEngineSource, token: string | undefined): string | null {
  if (source.source === "local") return null;
  return lsRemoteBranchSha(source, { token });
}

function createBootCrashGuard(reporter: CrashReporter): CrashGuard {
  return createCrashGuard({
    statePath: crashLoopStatePath(engineBaseDir()),
    onEvent: (event) => {
      logCrashGuardEvent(event);
      reportCrashGuardEvent(reporter, event);
    },
  });
}

function createBootReporter(
  rootConfig: Record<string, unknown>,
  deploymentArm: "solo" | "workspace",
  scrub: { redactor: Redactor; configDir: string },
): CrashReporter {
  let reporting;
  try {
    reporting = readReportingField(rootConfig);
  } catch (error) {
    console.error(`[phoebe] boot: ${describe(error)} — crash reporting is off.`);
    return NO_CRASH_REPORTER;
  }
  if (reporting === undefined) return NO_CRASH_REPORTER;
  let engineRef: string | null = null;
  try {
    const source = readEngineSource(rootConfig);
    engineRef = source.source === "github" ? source.ref : "local";
  } catch {}
  return createCrashReporter({
    reporting,
    context: {
      bootstrapVersion: LAUNCHER_VERSION,
      engineRef,
      engineSha: null,
      deploymentArm,
      credentialArm: resolveCredentialArm(process.env as Record<string, string | undefined>),
    },
    debug: (line) => console.log(`[phoebe] boot: ${line}`),
    redactor: scrub.redactor,
    configDir: scrub.configDir,
  });
}

/**
 * Which guard verdicts leave the box (#474): a quarantine is `fatal` — the
 * container is now silently running older code than its config asks for —
 * and the fallback itself dying is the same story one step worse. A plain
 * fast crash is not reported here: `recordRunEnd` already reported the exit
 * that produced it, per pipeline, and the count is the guard's own business.
 */
export function reportCrashGuardEvent(reporter: CrashReporter, event: CrashGuardEvent): void {
  switch (event.kind) {
    case "fallback":
      void reporter.report({
        phase: "boot",
        level: "fatal",
        error: new Error(
          `engine ${event.quarantinedSha} crash-looped ${event.failureCount}× — pinned to ${event.lastGoodSha}`,
        ),
        tags: {
          stage: "crash-loop",
          engineSha: event.quarantinedSha,
          lastGoodSha: event.lastGoodSha,
          failureCount: event.failureCount,
        },
      });
      return;
    case "fallback-crashed":
      void reporter.report({
        phase: "boot",
        level: "fatal",
        error: new Error(
          `last-good engine ${event.sha} crashed too (exit ${event.exitCode}); ${event.quarantinedSha} stays quarantined`,
        ),
        tags: {
          stage: "crash-loop",
          engineSha: event.sha,
          quarantinedSha: event.quarantinedSha,
          exitCode: event.exitCode,
          elapsedMs: event.elapsedMs,
        },
      });
      return;
    default:
      return;
  }
}

function logCrashGuardEvent(event: CrashGuardEvent): void {
  switch (event.kind) {
    case "crash":
      console.error(
        `[phoebe] boot: engine ${event.sha} exited ${event.exitCode} after ` +
          `${Math.round(event.elapsedMs / 1000)}s — fast crash ${event.failureCount}/${event.threshold}.`,
      );
      return;
    case "last-good":
      console.log(
        `[phoebe] boot: engine ${event.sha} ran healthily — recorded as the crash-loop fallback target.`,
      );
      return;
    case "fallback":
      console.error(
        `[phoebe] boot: engine ${event.quarantinedSha} crash-looped ${event.failureCount}× — ` +
          `falling back to last-good ${event.lastGoodSha}, and staying there until the tracked ` +
          `ref moves past the bad commit.`,
      );
      return;
    case "fallback-crashed":
      console.error(
        `[phoebe] boot: the last-good engine ${event.sha} crashed too ` +
          `(exit ${event.exitCode} after ${Math.round(event.elapsedMs / 1000)}s) — ` +
          `${event.quarantinedSha} stays quarantined and the container will exit.`,
      );
      return;
    case "recovered":
      console.log(
        `[phoebe] boot: tracked ref advanced to ${event.sha}, past quarantined ` +
          `${event.quarantinedSha} — crash-loop fallback lifted.`,
      );
      return;
    case "persist-failed":
      console.warn(
        `[phoebe] boot: could not write crash-loop state to ${event.path} — ` +
          `${describe(event.error)}. The fallback will not survive a container restart.`,
      );
      return;
  }
}

function runOutcome(run: EngineRun): RunOutcome | null {
  if (run.engine.sha === null) return null;
  return {
    sha: run.engine.sha,
    exitCode: run.exit.code,
    elapsedMs: run.elapsedMs,
    requestedStop: run.requestedStop,
  };
}

function readTenantEnv(envPath: string): Record<string, string> {
  try {
    return parseDotenv(readFileSync(envPath, "utf8"));
  } catch {
    return {};
  }
}

function tenantSecretStore(tenant: { slug: string | null }): SecretValues {
  return tenantSecrets(tenantStateDir(tenant.slug, resolveDataBase(process.env)));
}

/**
 * A workspace tenant's PAT, read fresh on every lease: the secret store first,
 * the tenant's `.env` under it. The fingerprints ignore `GH_TOKEN`'s value only
 * because this read is live, so a rotated token reaches the running child at its
 * next lease without a relaunch.
 */
export function tenantPatReader(tenant: {
  slug: string | null;
  envPath: string;
}): () => string | null {
  return () =>
    tenantSecretStore(tenant)["GH_TOKEN"] ?? readTenantEnv(tenant.envPath)["GH_TOKEN"] ?? null;
}

/**
 * The spawn-failure line, named `<slug>:<pipeline>` (#420) — both arms report
 * through it (#457). A pipeline that never got a process is the one death no exit
 * hook can name, so if the name does not come from here it comes from nowhere.
 */
export function reportSpawnFailure(pipeline: SupervisedPipeline, error: Error): void {
  console.error(
    `[phoebe] boot: pipeline ${pipelineLabel(pipeline)} failed to spawn — ${error.message}`,
  );
}

/**
 * The child-exit line, named `<slug>:<pipeline>` (#420) — both arms report
 * through it (#457).
 *
 * What normally follows an unexpected death is per-pipeline supervision: this
 * pipeline comes back after the backoff and nothing around it is touched. The
 * universality rule is the exception, and when it hands a death to the exit
 * policy that policy logs its own line — a relaunch onto the last-good engine, or
 * the status the container goes down with. So this line stops at the rule rather
 * than predicting the verdict.
 */
export function reportPipelineExit(pipeline: SupervisedPipeline, exit: EngineExit): void {
  console.error(
    `[phoebe] boot: pipeline ${pipelineLabel(pipeline)} exited (${exit.code ?? exit.signal}) — ` +
      `respawning with backoff, the shared engine and every sibling pipeline untouched. ` +
      `Only a fleet where every pipeline is crash-looping reaches the exit policy.`,
  );
}

function brokerPipeline(pipeline: SupervisedPipeline): BrokerPipeline {
  return {
    id: pipeline.id,
    tenantId: pipeline.tenant.id,
    priority: pipeline.pipeline.priority,
    concurrency: pipeline.pipeline.concurrency,
    label: pipelineLabel(pipeline),
  };
}

/**
 * Keep the broker in step with the live pipeline matrix (#407), in either arm.
 *
 * Two different things ride on the same hook. Every poll refreshes the ordering
 * data — a pipeline's tenant and its hot `priority` — which is what lets a `priority`
 * edit reorder the queue with no relaunch. Only a poll that *reshaped* the
 * matrix re-derives the effective cap: shrinking a semaphore below its own
 * `inUse` has no safe answer, so the number moves only when the supervisor is
 * already mid-reshape, never on a hot flip.
 *
 * The cap line is logged when it says something new, so an operator sees the
 * two numbers of the worst case (`cap + floorBudget`) at boot and again whenever
 * a reconcile moves them, without a line per poll.
 */
export function trackPipelines(
  broker: SlotBroker,
  env: NodeJS.ProcessEnv = process.env,
  knobs: DeploymentHostKnobs = {},
): NonNullable<SuperviseFleetDeps["onPipelines"]> {
  let reported: string | null = null;
  return ({ pipelines, reshaped }) => {
    const live = pipelines.map(brokerPipeline);
    broker.setPipelines(live);
    if (!reshaped) return;
    const cap = resolveEffectiveCap(live, env, knobs);
    broker.setCapacity(cap.capacity);
    const line = describeCap(cap, broker.floorBudget);
    if (line === reported) return;
    console.log(`[phoebe] boot: ${line}`);
    reported = line;
  };
}

/**
 * The pipeline hook both arms wire: the broker's bookkeeping, then the
 * deployment report's.
 *
 * It is also the report's only timer. Nothing else fires when a pipeline goes
 * quiet — that is what "wedged" means — so re-deriving the fleet on every poll
 * is what makes the flag flip at all. The write still only happens when
 * something moved (bootstrap/deployment-report.ts), so a fleet sitting still
 * rewrites nothing however often this runs.
 */
export function trackFleetPipelines(
  broker: SlotBroker,
  deployment: DeploymentState,
  env: NodeJS.ProcessEnv = process.env,
  knobs: DeploymentHostKnobs = {},
): NonNullable<SuperviseFleetDeps["onPipelines"]> {
  const track = trackPipelines(broker, env, knobs);
  return (matrix) => {
    track(matrix);
    deployment.notePipelines(matrix.pipelines);
  };
}

/**
 * The pipeline hook, plus the secrets inventory when the tenant set has moved
 * (#550). One wrapper for both arms, so neither can grow a tenant a console
 * would never hear about.
 */
export function withSecretInventory(
  track: NonNullable<SuperviseFleetDeps["onPipelines"]>,
  secrets: SecretInventoryRunner,
  heldTenants: () => readonly HeldTenant[],
): NonNullable<SuperviseFleetDeps["onPipelines"]> {
  return (matrix) => {
    track(matrix);
    secrets.refreshIfTenantsMoved(inventoryTenants(matrix.pipelines, heldTenants()));
  };
}

/**
 * Which tenants an inventory covers: every tenant with a pipeline, plus every
 * tenant discovery is holding. A hold is in the list rather than left out of it
 * because "this tenant's keys are unknown, and here is why" is the answer an
 * operator needs — an absent row reads as a tenant that has no secrets.
 */
export function inventoryTenants(
  pipelines: readonly SupervisedPipeline[],
  held: readonly HeldTenant[],
): InventoryTenant[] {
  const tenants = new Map<string, InventoryTenant>();
  for (const pipeline of pipelines) {
    const { tenant } = pipeline;
    tenants.set(tenant.configPath, {
      configPath: tenant.configPath,
      path: tenant.dir,
      slug: tenant.slug,
    });
  }
  for (const hold of held) {
    tenants.set(hold.id, {
      configPath: join(hold.dir, TENANT_CONFIG_FILE),
      path: hold.dir,
      slug: hold.slug,
      heldReason: hold.reason,
    });
  }
  return [...tenants.values()];
}

/**
 * Wrap a warning so it is printed for the first fault only. For a fault that
 * recurs on a timer — a data volume that will not take the deployment report —
 * the second line says nothing the first did not.
 */
export function warnOnce(describeFault: (error: unknown) => string): (error: unknown) => void {
  let warned = false;
  return (error) => {
    if (warned) return;
    warned = true;
    console.warn(describeFault(error));
  };
}

/** The engine ref as the mounted config names it; `local` for a host mount. */
export function engineRefOf(engine: LaunchedEngine): string | null {
  return engine.source.source === "github" ? engine.source.ref : "local";
}

/** What the container gate asks of a launched engine, and how a refusal names it. */
export function gatedEngineOf(engine: LaunchedEngine): GatedEngine {
  const { source, sha } = engine;
  const commit = sha === null ? "" : ` (${sha.slice(0, 12)})`;
  return {
    label: source.source === "github" ? `${source.repo}@${source.ref}${commit}` : "local mount",
    supportsContainer: engine.pipelines?.supportsContainer() === true,
  };
}

/** The broker's numbers as the deployment report publishes them (#532). */
export function brokerSlots(broker: SlotBroker): SlotReport {
  return {
    capacity: broker.capacity,
    inUse: broker.inUse,
    waiting: broker.waiting,
    overGranted: broker.overGranted,
    floorBudget: broker.floorBudget,
  };
}

/**
 * What this deployment is called in a console (#505 §3). `relay.name` will win
 * here once the relay block exists; until then it is the default that block
 * defaults to — the solo tenant's `repoSlug`, or the workspace root's directory
 * name. A solo tenant whose config declares no usable `repoSlug` falls back to
 * the same directory name rather than to nothing.
 */
export function deploymentName(opts: {
  arm: DeploymentArm;
  configDir: string;
  soloSlug?: string | null;
}): string {
  if (opts.arm === "solo" && typeof opts.soloSlug === "string" && opts.soloSlug.length > 0) {
    return opts.soloSlug;
  }
  const trimmed = opts.configDir.replace(/[/\\]+$/, "");
  return basename(trimmed) || trimmed;
}

/**
 * Teach the redactor what one engine child holds before it can print any of it:
 * every value whose key names a secret, the whole tenant store, and the notice
 * URL and signing secret, whose variables the tenant may have named anything.
 */
export function learnChildSecrets(
  redactor: Redactor,
  pipeline: SupervisedPipeline,
  env: Readonly<Record<string, string | undefined>>,
  store: SecretValues,
): void {
  redactor.learnEnv(env);
  redactor.learn(Object.values(store));
  redactor.learn((pipeline.pipeline.noticeEnv ?? []).map((key) => env[key]));
}

function runFleet(opts: {
  configPath: string;
  guard: CrashGuard;
  reporter: CrashReporter;
  stop: ReturnType<typeof installDrainSignal>;
  intervalMs: number;
  argv: readonly string[];
  discover: () => FleetDiscoverInput;
  broker: SlotBroker;
  deployment: DeploymentState;
  doctor: DoctorRunner;
  secrets: SecretInventoryRunner;
  heldTenants: () => readonly HeldTenant[];
  editor: ConfigEditor;
  hostKnobs: DeploymentHostKnobs;
  hold: FleetHold;
  containerGate: ContainerGate;
  observer: ObserveDispatcher;
  waker: WakeRouter;
  paused: PausedRouter;
  telemetry: TelemetryForwarder | null;
  spendHolds: SpendHoldRelay;
  credentialProxy: CredentialProxy;
  output: OutputTap;
  redactor: Redactor;
  containerSecret: string | null;
}): Promise<EngineExit> {
  const { broker, deployment, doctor } = opts;
  const credentialCache: CredentialCache = new Map();
  const warnedOverBudget = new Set<string>();

  const spawnFleetChild = (pipeline: SupervisedPipeline, engine: LaunchedEngine): FleetChild => {
    const tenant = pipeline.tenant;
    const env = buildEngineChildEnv({
      base: process.env,
      mintedEnv: tenant.mintedEnv,
      configIdentity: tenant.gitIdentity,
      tenantEnv: readTenantEnv(tenant.envPath),
      secretStore: tenantSecretStore(tenant),
      scrubKeys: siblingOnlyEnvKeys(pipeline),
      runner: { secret: opts.containerSecret, slug: tenant.slug },
    });
    learnChildSecrets(opts.redactor, pipeline, env, tenantSecretStore(tenant));
    let settle!: (exit: EngineExit) => void;
    const exited = new Promise<EngineExit>((resolve) => {
      settle = resolve;
    });
    const assetsDir = dirname(tenant.envPath);
    const relocated = assetsDir !== tenant.dir;
    const stderr = createStderrTail();
    let exitedAt: number | null = null;
    const child = spawnEngineChild(
      engine.entry,
      pipelineArgv(pipeline, tenant.configPath, relocated, opts.argv),
      {
        env,
        cwd: assetsDir,
        output: opts.output.source(stderr.observer),
        onExit: (code: number | null, signal: NodeJS.Signals | null) => {
          exitedAt = Date.now();
          deployment.noteExit(pipeline.id, { code, signal });
          void stderr.settled().then(() => settle({ code, signal }));
        },
        onSpawnError: (error: Error) => {
          reportSpawnFailure(pipeline, error);
          deployment.noteExit(pipeline.id, { code: 1, signal: null });
          settle({ code: 1, signal: null });
        },
      },
    );
    attachBroker({ owner: pipeline.id, broker, child });
    attachEngineReports({
      pipelineId: pipeline.id,
      child,
      state: deployment,
      ...(opts.telemetry === null ? {} : { onRecord: opts.telemetry.forward }),
    });
    opts.observer.attach(pipeline, child);
    opts.waker.attach(pipeline, child);
    opts.paused.attach(pipeline, child);
    opts.spendHolds.attach(pipeline, child);
    deployment.noteSpawn(pipeline);
    doctor.noteFleetUp();
    attachCredentialProxy({
      owner: pipeline.id,
      child,
      proxy: opts.credentialProxy,
      log: (message) => console.warn(message),
    });
    attachCredentialHandler({
      tenantId: pipeline.id,
      child,
      cache: credentialCache,
      mint: null,
      readPatToken: tenantPatReader(tenant),
      warnedOverBudget,
    });
    return {
      kill: (signal) => {
        deployment.noteDraining(pipeline.id);
        child.kill(signal);
      },
      exited,
      stderr: stderr.lines,
      exitedAt: () => exitedAt,
    };
  };

  return superviseFleet({
    onNudge: (wake) => {
      opts.editor.useNudge(wake);
      opts.hold.useNudge(wake);
    },
    launch: async () => {
      const engine = await launchTarget(opts.configPath, opts.guard);
      opts.editor.useEngine(engine.entry);
      opts.telemetry?.useEngine(engine.entry);
      opts.containerGate.useEngine(gatedEngineOf(engine));
      deployment.noteEngine({
        ref: engineRefOf(engine),
        sha: engine.sha,
        quarantinedSha: engine.quarantinedSha,
        ...(engine.configs !== undefined ? { config: engine.configs } : {}),
      });
      return engine;
    },
    discover: opts.hold.gate(opts.containerGate.gate(opts.discover)),
    spawn: spawnFleetChild,
    stop: opts.stop,
    intervalMs: opts.intervalMs,
    onEngineChange: (reason) => {
      console.log(
        reason === "config"
          ? "[phoebe] boot: shared config changed — draining the fleet and relaunching every pipeline."
          : "[phoebe] boot: tracked engine ref advanced — draining the fleet and relaunching every pipeline.",
      );
      deployment.noteReconcile(reason);
      doctor.noteReconcile();
    },
    onPipelineChange: ({ added, removed, changed }) =>
      console.log(
        `[phoebe] boot: pipeline reconcile — +${added.length} added, -${removed.length} removed, ` +
          `~${changed.length} relaunched (no container restart).`,
      ),
    onPipelines: withSecretInventory(
      trackFleetPipelines(broker, deployment, process.env, opts.hostKnobs),
      opts.secrets,
      opts.heldTenants,
    ),
    onChildExit: ({ pipeline, exit }) => reportPipelineExit(pipeline, exit),
    onLaunchError: (error) => {
      console.error(`[phoebe] boot: fleet (re)launch failed — ${describe(error)}. Retrying.`);
      reportLaunchError(opts.reporter, error);
    },
    onSampleError: (error) =>
      console.warn(`[phoebe] boot: reconcile poll failed — ${describe(error)}. Ignoring.`),
    onDiscoverError: (error) =>
      console.warn(
        `[phoebe] boot: tenant discovery failed — ${describe(error)}. ` +
          `Skipping the pipeline axis this poll (the running fleet is left intact).`,
      ),
    pipelineFingerprint: workspacePipelineFingerprint,
    onPipelinesError: ({ tenantId, error }) =>
      console.warn(
        `[phoebe] boot: could not enumerate pipelines for ${tenantId} — ${describe(error)}. ` +
          `Holding the tenant (its running pipelines keep running); retrying next poll.`,
      ),
    onStateSweep: reportStateSweep,
    onStateSweepError: ({ tenantId, trigger, error }) =>
      console.warn(
        `[phoebe] boot: could not sweep stale state for ${tenantId} (${trigger}) — ` +
          `${describe(error)}. Pipelines spawn as if the sweep had not run.`,
      ),
    onRunEnd: recordRunEnd(opts.guard, opts.reporter),
    onRunTick: ({ engine, elapsedMs }) => {
      if (engine.sha !== null) opts.guard.noteAlive(engine.sha, elapsedMs);
    },
    pipelineExit: pipelineExitPolicy(opts.guard),
  });
}

/**
 * A pipeline's reconcile fingerprint: what the engine said about the pipeline's config,
 * narrowed by the tenant's `.env` *as this pipeline would hold it* (#425).
 *
 * The tenant fingerprint still counts every `.env` key, so an edit there is
 * always noticed. What this decides is *who relaunches*: a rotated key that
 * only the intake pipeline can see moves only the intake pipeline's digest, and because
 * the supervisor never fans a tenant-wide change out to pipelines that already
 * accounted for it, the work pipeline keeps running. A rotated undeclared key is
 * visible to every pipeline and moves all of them, which is the behaviour a
 * single-pipeline tenant has always had.
 *
 * A null enumerated fingerprint stays null — the implicit pipeline of a checkout
 * that cannot enumerate declares nothing and relaunches on the tenant axis.
 */
export function workspacePipelineFingerprint(
  pipeline: SupervisedPipeline,
  enumerated: string | null,
): string | null {
  if (enumerated === null) return null;
  const hidden = siblingOnlyEnvKeys(pipeline);
  const store = tenantSecretStore(pipeline.tenant);
  let digest: string;
  try {
    digest = envReconcileDigest(readFileSync(pipeline.tenant.envPath, "utf8"), hidden, store);
  } catch {
    digest = Object.keys(store).length === 0 ? "" : envReconcileDigest("", hidden, store);
  }
  return `${enumerated}:${digest}`;
}

/**
 * Solo's pipeline fingerprint: what the engine said, narrowed by the tenant's
 * secret store (#504) and by nothing else.
 *
 * Solo's tenant axis is deliberately inert — the root *is* the tenant, so an
 * edit to its config or its `.env` is already the engine axis's business (#138),
 * and a fingerprint that tracked either would relaunch twice for one edit. The
 * store is the one input with no other axis: it is not Compose's create-time
 * input, it is not the mounted config, and nothing re-materializes the engine
 * when it moves. So it joins here, under the same rule the workspace arm uses —
 * `GH_TOKEN` by presence only, since the lease delivers its value in place.
 */
export function soloPipelineFingerprint(
  pipeline: SupervisedPipeline,
  enumerated: string | null,
  store: SecretValues,
): string | null {
  if (enumerated === null) return null;
  return `${enumerated}:${envReconcileDigest("", siblingOnlyEnvKeys(pipeline), store)}`;
}

/**
 * A pipeline's child argv: the pipeline it runs, plus the config path when the tenant's
 * assets were relocated away from it (#98). `--pipeline` is omitted for the
 * implicit pipeline of an engine that cannot enumerate — that checkout has no such
 * flag and would exit on it before reading a config (#417).
 */
export function pipelineArgv(
  pipeline: SupervisedPipeline,
  configPath: string,
  relocated: boolean,
  forwarded: readonly string[],
): string[] {
  return [
    ...(relocated ? ["--config", configPath] : []),
    ...(pipeline.enumerated ? ["--pipeline", pipeline.pipeline.name] : []),
    ...forwarded,
  ];
}

/**
 * Feed the crash-loop guard one finished pipeline run, under the universality rule
 * (#401/#420): a fast crash is evidence against the *engine commit* only once
 * every pipeline that ran it has fast-crashed. Until then it is one pipeline's problem,
 * and counting it would let a single broken tenant quarantine a commit the rest
 * of the fleet is running happily. Healthy runs are never gated — any pipeline
 * proving the commit boots is worth banking as the fallback target.
 */
export function recordRunEnd(guard: CrashGuard, reporter: CrashReporter): (run: FleetRun) => void {
  return (run) => {
    const outcome = runOutcome(run);
    if (outcome === null) return;
    const verdict = judgeRun(outcome);
    if (verdict === "crash") {
      const slug = run.pipeline.tenant.slug;
      const cause = fastExitCause(run.stderr ?? [], (line) => {
        const redacted = reporter.redact(line);
        return slug === null || slug === "" ? redacted : redacted.replaceAll(slug, "<tenant>");
      });
      const exited = `engine ${outcome.sha} exited ${outcome.exitCode} after ${Math.round(outcome.elapsedMs / 1000)}s`;
      void reporter.report({
        phase: "boot",
        level: "error",
        error: new Error(cause.summary === null ? exited : `${exited}: ${cause.summary}`),
        ...(cause.stderr !== null ? { extra: { stderr: cause.stderr } } : {}),
        fingerprint: cause.fingerprint,
        ...(run.pipeline.tenant.slug !== null ? { tenant: run.pipeline.tenant.slug } : {}),
        tags: {
          stage: "fast-exit",
          engineSha: outcome.sha,
          exitCode: outcome.exitCode,
          elapsedMs: outcome.elapsedMs,
          pipeline: run.pipeline.pipeline.name,
        },
      });
    }
    if (!run.everyPipelineCrashLooping && verdict === "crash") return;
    guard.record(outcome);
  };
}

function reportLaunchError(reporter: CrashReporter, error: unknown): void {
  void reporter.report({ phase: "boot", level: "error", error, tags: { stage: "launch" } });
}

function pipelineExitPolicy(guard: CrashGuard): PipelineExitPolicy {
  return {
    decide: (run, backoffMs) => {
      const outcome = run.engine.guarded ? runOutcome(run) : null;
      if (outcome === null || !guard.shouldRetry(outcome)) return "exit";
      console.log(
        `[phoebe] boot: relaunching the engine in ${Math.round(backoffMs / 1000)}s — ` +
          `a last-good engine commit is available to fall back to.`,
      );
      return "relaunch";
    },
  };
}

type AppMintFn = (slug: string) => Promise<MintedToken & { mintedEnv: MintedCredentials }>;

type AppMinter = AppMintFn & { leases: () => DoctorLeases };

const MINT_REFRESH_MARGIN_MS = 10 * 60 * 1000;

function createAppMintFn(creds: AppCredentials, identity: AppBotIdentity): AppMinter {
  const cache = new Map<string, MintedToken & { mintedEnv: MintedCredentials }>();

  const mint = async (slug: string) => {
    const cached = cache.get(slug);
    if (cached !== undefined && cached.expiresAt - Date.now() > MINT_REFRESH_MARGIN_MS) {
      return cached;
    }
    const { token, expiresAt } = await mintInstallationToken(creds, slug);
    const mintedEnv: MintedCredentials = {
      GH_TOKEN: token,
      PHOEBE_GH_LOGIN: identity.login,
      GIT_AUTHOR_NAME: identity.gitName,
      GIT_AUTHOR_EMAIL: identity.gitEmail,
      GIT_COMMITTER_NAME: identity.gitName,
      GIT_COMMITTER_EMAIL: identity.gitEmail,
    };
    const result = { token, expiresAt, mintedEnv };
    cache.set(slug, result);
    return result;
  };

  return Object.assign(mint, { leases: () => liveLeases(cache, Date.now()) });
}

/**
 * The leases a doctor run is handed (#507 §5): the minted tokens the fleet's
 * own children are running on, keyed by the slug each was minted for.
 *
 * An expired entry is left out rather than re-minted. This is read on the way
 * to spawning a doctor child, and a mint failure there would be a doctor
 * problem caused by nothing doctor did; the tenant whose lease lapsed reports
 * what an unleased App-arm tenant has always reported, and the fleet's own
 * refresh puts the lease back within the poll.
 */
export function liveLeases(
  cache: ReadonlyMap<string, { token: string; expiresAt: number }>,
  nowMs: number,
): DoctorLeases {
  const live: DoctorLeases = {};
  for (const [slug, minted] of cache) {
    if (minted.expiresAt > nowMs) live[slug] = minted.token;
  }
  return live;
}

function workspaceDiscover(
  configDir: string,
  configPath: string,
  initialWorkspace: ResolvedWorkspace,
  appMint?: AppMintFn,
  onHolds: (held: readonly HeldTenant[]) => void = () => {},
): () => FleetDiscoverInput {
  let lastArm = workspaceArm(initialWorkspace);
  let previousHoldKey: string | null = null;
  let summaryLogged = false;
  let previousTenantArms = new Map<string, CredentialArm>();

  const discoveryDeps = {
    loadRepoSlug: loadTenantRepoSlug,
    loadConfigDir: loadTenantConfigDir,
    loadGitIdentity: loadTenantGitIdentity,
    warn: (message: string) => console.warn(message),
  };

  const toFleetResult = async (
    workspace: ResolvedWorkspace,
    discovery: WorkspaceDiscoveryResult,
  ): Promise<FleetDiscoverResult> => {
    const samples: TenantSample[] = [];
    const mintFailedIds: string[] = [];
    const mintFailed: HeldTenant[] = [];

    for (const tenant of discovery.tenants) {
      if (appMint && tenant.slug !== null) {
        const tenantEnv = readTenantEnv(tenant.envPath);
        if (!tenantEnv["GH_TOKEN"]) {
          try {
            const { mintedEnv, expiresAt } = await appMint(tenant.slug);
            const configFp = tenantFingerprint(
              tenant.configPath,
              tenant.envPath,
              tenantSecretStore(tenant),
            );
            samples.push({
              tenant: { ...tenant, mintedEnv },
              fingerprint: configFp !== null ? `${configFp}|mint:${expiresAt}` : null,
            });
          } catch (error) {
            const diagnosis = error instanceof Error ? error.message : String(error);
            console.warn(`[phoebe] boot: tenant ${tenant.slug} held — mint failed: ${diagnosis}.`);
            mintFailedIds.push(tenant.id);
            mintFailed.push({
              id: tenant.id,
              dir: tenant.dir,
              envPath: tenant.envPath,
              slug: tenant.slug,
              reason: `App token mint failed: ${diagnosis}`,
            });
          }
          continue;
        }
      }
      samples.push({
        tenant,
        fingerprint: tenantFingerprint(
          tenant.configPath,
          tenant.envPath,
          tenantSecretStore(tenant),
        ),
      });
    }

    onHolds([
      ...discovery.holds.map((hold) => ({
        id: hold.dir,
        dir: hold.dir,
        envPath: join(hold.dir, TENANT_ENV_FILE),
        slug: hold.slug,
        reason: hold.reason,
      })),
      ...mintFailed,
    ]);
    const allHoldIds = [...reconcileHoldIds(discovery), ...mintFailedIds];
    const holdKey = [workspaceHoldKey(discovery.holds), mintFailedIds.join("\n")].join("|");
    if (!summaryLogged) {
      logWorkspaceBootSummary(configDir, workspace, discovery);
      if (mintFailedIds.length > 0) {
        console.warn(
          `[phoebe] boot: workspace: held ${mintFailedIds.length} tenant(s) — App token mint failed.`,
        );
      }
      summaryLogged = true;
      previousHoldKey = holdKey;
      for (const tenant of discovery.tenants) {
        previousTenantArms.set(tenant.id, tenantArm(tenant.envPath));
      }
    } else {
      const nextArms = new Map<string, CredentialArm>();
      for (const tenant of discovery.tenants) {
        const arm = tenantArm(tenant.envPath);
        nextArms.set(tenant.id, arm);
        const prev = previousTenantArms.get(tenant.id);
        if (prev !== undefined && prev !== arm) {
          const label = tenant.slug ?? tenant.id;
          console.log(`[phoebe] boot: tenant ${label} credential arm: ${prev} → ${arm}.`);
        }
      }
      previousTenantArms = nextArms;
      if (holdKey !== previousHoldKey) {
        logWorkspaceHoldSummary(configDir, workspace, discovery.holds);
        if (mintFailedIds.length > 0) {
          console.warn(
            `[phoebe] boot: workspace: held ${mintFailedIds.length} tenant(s) — App token mint failed.`,
          );
        }
        previousHoldKey = holdKey;
      }
    }
    return { samples, hold: allHoldIds };
  };

  return async () => {
    const rootFingerprint = configFingerprint(configPath);
    let rootConfig: Record<string, unknown>;
    try {
      if (rootFingerprint === null) {
        throw new WorkspaceTenantAxisSkip(
          "root phoebe.config.ts is unreadable — skipping the tenant axis this poll",
        );
      }
      rootConfig = await loadMountedConfig(configPath, rootFingerprint);
    } catch (error) {
      if (error instanceof WorkspaceTenantAxisSkip) throw error;
      console.warn(
        `[phoebe] boot: could not read root config — ${describe(error)}. ` +
          "Skipping the tenant axis this poll (the running fleet is left intact).",
      );
      throw new WorkspaceTenantAxisSkip(describe(error));
    }

    let workspace: ResolvedWorkspace | null;
    try {
      workspace = resolveWorkspace(rootConfig, { root: configDir });
    } catch (error) {
      console.warn(
        `[phoebe] boot: malformed workspace block — ${describe(error)}. ` +
          "Skipping the tenant axis this poll (the running fleet is left intact).",
      );
      throw new WorkspaceTenantAxisSkip(describe(error));
    }

    if (workspace === null) {
      throw new WorkspaceStructuralChangeError(
        "workspace block deleted from phoebe.config.ts — draining the fleet and restarting boot",
      );
    }

    const arm = workspaceArm(workspace);
    if (arm !== lastArm) {
      throw new WorkspaceStructuralChangeError(
        "workspace discovery arm switched (depth ⇄ tenants) — draining the fleet and restarting boot",
      );
    }
    lastArm = arm;

    const discovery = await discoverWorkspaceTenants(configDir, workspace, discoveryDeps);
    return toFleetResult(workspace, discovery);
  };
}

function workspaceHoldKey(holds: readonly WorkspaceHold[]): string {
  return holds
    .map((hold) => `${hold.dir}\0${hold.reason}`)
    .sort()
    .join("\n");
}

function reconcileHoldIds(result: WorkspaceDiscoveryResult): string[] {
  return result.holds.map((hold) => hold.dir);
}

function tenantArm(envPath: string): CredentialArm {
  return resolveCredentialArm(readTenantEnv(envPath), process.env);
}

function buildArmTally(tenants: readonly DiscoveredTenant[]): string {
  if (tenants.length === 0) return "";
  let pat = 0;
  let app = 0;
  for (const tenant of tenants) {
    if (tenantArm(tenant.envPath) === "pat") pat++;
    else app++;
  }
  const parts: string[] = [];
  if (pat > 0) parts.push(`${pat} pat`);
  if (app > 0) parts.push(`${app} app`);
  return ` (${parts.join(", ")})`;
}

function logWorkspaceBootSummary(
  configDir: string,
  workspace: ResolvedWorkspace,
  result: WorkspaceDiscoveryResult,
): void {
  const armTally = buildArmTally(result.tenants);
  if (isExplicitWorkspace(workspace)) {
    const declared = workspace.tenants.length;
    const suffix = declared === 0 ? " (empty declared fleet)" : "";
    const message =
      `[phoebe] boot: workspace mode — supervising ${result.tenants.length} of ${declared} ` +
      `declared tenant(s) on one shared engine${armTally}${suffix}.`;
    if (declared === 0) console.warn(message);
    else console.log(message);
  } else {
    const depthAndTally =
      armTally.length > 0
        ? `(depth ${workspace.depth}, ${armTally.slice(2, -1)})`
        : `(depth ${workspace.depth})`;
    console.log(
      `[phoebe] boot: workspace mode — supervising ${result.tenants.length} tenant(s) ` +
        `on one shared engine ${depthAndTally}.`,
    );
  }
  if (result.holds.length > 0) {
    console.warn(formatWorkspaceHoldSummary(configDir, workspace, result.holds));
  }
}

function logWorkspaceHoldSummary(
  configDir: string,
  workspace: ResolvedWorkspace,
  holds: readonly WorkspaceHold[],
): void {
  console.warn(formatWorkspaceHoldSummary(configDir, workspace, holds));
}

function formatWorkspaceHoldSummary(
  configDir: string,
  workspace: ResolvedWorkspace,
  holds: readonly WorkspaceHold[],
): string {
  if (holds.length === 0) {
    return "[phoebe] boot: workspace: no held tenants.";
  }
  const label = isExplicitWorkspace(workspace) ? "declared tenant(s)" : "tenant(s)";
  const parts = holds.map((hold) => {
    const rel = relative(configDir, hold.dir).replace(/\\/g, "/");
    const name = rel.length > 0 ? rel : hold.dir;
    return `${name} (${hold.reason})`;
  });
  return `[phoebe] boot: workspace: held ${holds.length} ${label}: ${parts.join(", ")}.`;
}

async function loadTenantConfig(configPath: string): Promise<Record<string, unknown>> {
  const fingerprint = configFingerprint(configPath);
  if (fingerprint === null) {
    throw new Error(`config unreadable at ${configPath}`);
  }
  const user = await loadUserConfig(configPath, { reloadKey: fingerprint });
  return user as unknown as Record<string, unknown>;
}

async function loadTenantRepoSlug(configPath: string): Promise<string> {
  const slug = (await loadTenantConfig(configPath))["repoSlug"];
  if (typeof slug !== "string" || slug.trim().length === 0) {
    throw new Error(`missing or empty repoSlug in ${configPath}`);
  }
  return slug.trim();
}

async function loadTenantConfigDir(configPath: string): Promise<string> {
  return readConfigDir(await loadTenantConfig(configPath));
}

async function loadTenantGitIdentity(configPath: string): Promise<GitIdentity | null> {
  return readGitIdentity(await loadTenantConfig(configPath));
}

/**
 * One tenant's reconcile fingerprint: its config *and* its co-located `.env`,
 * so a secrets-only edit relaunches the child (the env scrub reads `.env` at
 * spawn, #61) — with one deliberate blind spot: the `.env` half is a content
 * digest that excludes `GH_TOKEN` (#205), so rotating the PAT alone moves
 * nothing here. The rotated token is delivered in place by the credential
 * lease (`attachCredentialHandler`'s live read); every other `.env` value has
 * no live channel and keeps the relaunch. A null config fingerprint stays
 * null — "unknown", never a change (`diffFleet`) — so a mid-rewrite config
 * does not churn the child; a present config with an absent/unreadable `.env`
 * is a stable `"<config>:"`.
 */
export function tenantFingerprint(
  configPath: string,
  envPath: string,
  store: SecretValues = {},
): string | null {
  const config = configFingerprint(configPath);
  if (config === null) return null;
  let envDigest: string;
  try {
    envDigest = envReconcileDigest(readFileSync(envPath, "utf8"), [], store);
  } catch {
    envDigest = Object.keys(store).length === 0 ? "" : envReconcileDigest("", [], store);
  }
  return `${config}:${envDigest}`;
}

/**
 * `phoebe boot` entry. Loads the mounted config, resolves the engine source to a
 * runnable `src/cli.ts` — a local mount or a github checkout — execs the engine
 * as a long-lived child, and supervises it: reconcile relaunches on a config or
 * ref change, the crash-loop guard pins back to the last-good commit when the
 * tracked ref will not boot, and a container stop drains it and exits with its
 * status. Extra args after `boot` are forwarded to the engine (none ⇒ the
 * persistent loop).
 */
export async function runBoot(argv: readonly string[]): Promise<void> {
  setupGitCredentials({});

  const output = createOutputTap();
  output.install();
  const redactor = createRedactor();
  redactor.learnEnv(process.env);
  const containerSecret = takeContainerSecret(process.env);

  const configDir = process.cwd();
  const configPath = resolveConfigPath(undefined, configDir);
  const hostKnobs = await loadHostKnobs(configPath);
  const intervalMs = reconcileIntervalMs(hostKnobs);

  const stop = installDrainSignal(process, ["SIGTERM", "SIGINT"]);

  const broker = createSlotBroker({
    capacity: resolveEffectiveCap([], process.env, hostKnobs).capacity,
    floorBudget: resolveFloorBudget(process.env, hostKnobs),
    onOverGrant: ({ label, inUse, capacity, outstanding, floorBudget }) =>
      console.log(
        `[phoebe] boot: slot floor — ${label} held no slot with work waiting; granting one ` +
          `over the cap (in use ${inUse}, cap ${capacity}, floor ${outstanding}/${floorBudget}).`,
      ),
    onOverGrantReturned: ({ label, inUse, capacity, outstanding, floorBudget }) =>
      console.log(
        `[phoebe] boot: slot floor — the over-cap slot held by ${label} is free again ` +
          `(in use ${inUse}, cap ${capacity}, floor ${outstanding}/${floorBudget}).`,
      ),
  });

  const rootFingerprint = configFingerprint(configPath);
  const rootConfig = await loadMountedConfig(configPath, rootFingerprint);
  const workspace = resolveWorkspace(rootConfig, { root: configDir });

  const reporter = createBootReporter(rootConfig, workspace !== null ? "workspace" : "solo", {
    redactor,
    configDir,
  });
  const guard = createBootCrashGuard(reporter);

  const deploymentArm: DeploymentArm = workspace !== null ? "workspace" : "solo";
  const dataBase = resolveDataBase(process.env);
  const hold = createFleetHold({ dataBase, log: (message) => console.log(message) });
  const remote = prepareRemote({
    rootConfig,
    dataBase,
    name: deploymentName({ arm: deploymentArm, configDir, soloSlug: soloSlug(rootConfig) }),
    arm: deploymentArm,
    host: readHostPlatform(),
    version: LAUNCHER_VERSION,
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
  });
  const identity = remote.identity();
  const otlpTarget = resolveOtlpTarget(process.env as Record<string, string | undefined>);
  const telemetry: TelemetryForwarder | null =
    otlpTarget === null
      ? null
      : createTelemetryForwarder({
          target: otlpTarget,
          deploymentId: () => remote.identity().deploymentId ?? identity.name,
          onChange: () => deployment.publish(),
        });
  if (otlpTarget !== null) {
    console.log(
      `[phoebe] boot: forwarding unit records as OTLP traces to ${displayUrl(otlpTarget.url)}.`,
    );
  }
  process.env["PHOEBE_DEPLOYMENT_NAME"] = identity.name;
  const editor = createConfigEditor({ rootConfigPath: configPath, dataBase });
  const spendHolds = createSpendHoldRelay({
    refresh: () => deployment.refreshHistory(),
    log: (message) => console.log(message),
  });
  const credentialProxy = createCredentialProxy({
    held: (pipelineId) => spendHolds.holding(pipelineId),
    log: (message) => console.warn(message),
  });
  try {
    const port = await credentialProxy.listen();
    console.log(`[phoebe] boot: credential proxy listening on 127.0.0.1:${port}.`);
  } catch (error) {
    console.warn(
      `[phoebe] boot: the credential proxy could not listen — ${describe(error)}. ` +
        `Agent runs hold their provider key in their env until the next boot.`,
    );
  }
  const deployment = createDeploymentState({
    identity: remote.identity,
    dataBase,
    crashLoop: () => guard.state(),
    slots: () => brokerSlots(broker),
    fleetStop: () => hold.current(),
    telemetry: () => telemetry?.report() ?? null,
    rootConfig: createRootConfigSource(configPath),
    lastEditId: () => editor.lastEditId(),
    edits: () => editor.liveEdits(),
    armOf:
      workspace !== null
        ? (tenant) => tenantArm(tenant.envPath)
        : () => resolveCredentialArm(process.env as Record<string, string | undefined>),
    onWriteError: warnOnce(
      (error) =>
        `[phoebe] boot: could not write the deployment report — ${describe(error)}. ` +
        `Supervision is unaffected; the report is retried on every change.`,
    ),
    onReport: () => remote.push(),
    onSpendHolds: (holds) => spendHolds.update(holds),
  });
  hold.onChange(() => deployment.publish());
  let discoveryHolds: readonly HeldTenant[] = [];
  let containerRefusals: readonly HeldTenant[] = [];
  const heldTenants = (): readonly HeldTenant[] => [...discoveryHolds, ...containerRefusals];
  const containerGate = createContainerGate({
    loadConfig: loadTenantConfig,
    rootConfigPath: configPath,
    onRefused: (refused) => {
      containerRefusals = refused;
      deployment.noteHolds(heldTenants());
    },
    warn: (message) => console.warn(message),
  });
  const observer = createObserveDispatcher({
    stopped: () => hold.current(),
    report: () => deployment.latest(),
    log: (message) => console.log(message),
  });
  const waker = createWakeRouter({
    stopped: () => hold.current(),
    report: () => deployment.latest(),
    noteWake: (pipelineId, source) => deployment.noteWake(pipelineId, source),
    settings: readWakeLeniently(rootConfig),
    log: (message) => console.log(message),
  });
  const paused = createPausedRouter({
    dataBase,
    report: () => deployment.latest(),
    wake: (ask) => waker.request(ask),
    onChange: () => deployment.publish(),
    log: (message) => console.log(message),
  });
  redactor.learn(relayEnvKeys(rootConfig).map((key) => process.env[key]));
  const relay = startConfiguredRelay({
    rootConfig,
    env: process.env,
    dataBase,
    router: waker,
    log: (message) => console.log(message),
  });
  const historyTick = setInterval(() => deployment.refreshHistory(), HISTORY_REFRESH_MS);
  historyTick.unref();
  const secrets = createSecretInventory({ state: deployment, dataBase, processEnv: process.env });

  let doctorLeases: () => DoctorLeases = () => ({});
  const doctor = createDoctorRunner({
    run: () =>
      spawnDoctor({
        entry: join(import.meta.dirname, "cli.ts"),
        cwd: configDir,
        env: process.env,
        leases: doctorLeases(),
        killAfterMs: DOCTOR_DEADLINE_MS + DOCTOR_KILL_GRACE_MS,
      }),
    onSection: (section) => deployment.noteDoctor(section),
    onFailure: ({ outcome, detail }) =>
      console.warn(
        `[phoebe] boot: the doctor run ${outcome === "timed-out" ? "timed out" : "crashed"} — ` +
          `${detail}. The last report stands in the deployment report, with its age.`,
      ),
  });
  doctor.start();
  await remote.start(
    deployment,
    {
      fleetStop: (by) => hold.stop(by),
      fleetStart: (by) => hold.start(by),
      observe: (ask) => observer.request(ask),
      wake: (ask) => waker.request(ask),
      pausedAnswer: (ask) => paused.answer(ask),
      pausedCancel: (ask) => paused.cancel(ask),
      configSet: (edit) => editor.apply(edit),
      doctorRun: (by) => {
        const ask = doctor.request("request", by);
        void ask.result.catch(() => {});
        return {
          outcome: ask.outcome,
          ...(ask.detail !== undefined ? { detail: ask.detail } : {}),
        };
      },
      secretSet: (request) =>
        deliverSecret(request, {
          configPath,
          dataBase,
          processEnv: process.env,
          log: (message) => console.log(message),
          onWritten: ({ tenant, by }) => {
            void secrets.refreshLast();
            void doctor.request("request", by).result.catch(() => {});
            console.log(
              `[phoebe] boot: a remote secret landed for ${tenant} — running doctor and ` +
                `retaking the secrets inventory.`,
            );
          },
        }),
    },
    {
      lines: () => output.lines().map((line) => redactor.redact(line)),
      onLine: (listener) => output.onLine((line) => listener(redactor.redact(line))),
    },
    () => paused.list(),
  );
  const observeDrop = watchObserveDrop({
    dataBase,
    dispatcher: observer,
    log: (message) => console.log(message),
  });
  const wakeDrop = watchWakeDrop({
    dataBase,
    router: waker,
    log: (message) => console.log(message),
  });
  const pausedDrop = watchPausedDrop({
    dataBase,
    router: paused,
    log: (message) => console.log(message),
  });
  if (workspace !== null) {
    let appMint: AppMinter | undefined;
    const appCreds = readAppCredentials(process.env);
    if (appCreds) {
      try {
        const identity = await fetchAppBotIdentity(appCreds);
        console.log(`[phoebe] boot: GitHub App mode active — minting tokens as ${identity.login}.`);
        appMint = createAppMintFn(appCreds, identity);
        const minter = appMint;
        doctorLeases = () => minter.leases();
      } catch (error) {
        console.warn(
          `[phoebe] boot: could not fetch App bot identity — ${describe(error)}. ` +
            `App mode disabled; each tenant must carry its own GH_TOKEN.`,
        );
      }
    }

    let fleetExit: EngineExit;
    try {
      fleetExit = await runFleet({
        configPath,
        guard,
        reporter,
        stop,
        intervalMs,
        argv,
        broker,
        deployment,
        doctor,
        editor,
        hostKnobs,
        secrets,
        hold,
        containerGate,
        observer,
        waker,
        paused,
        telemetry,
        spendHolds,
        credentialProxy,
        output,
        redactor,
        containerSecret,
        heldTenants,
        discover: workspaceDiscover(configDir, configPath, workspace, appMint, (holding) => {
          discoveryHolds = holding;
          deployment.noteHolds(heldTenants());
        }),
      });
    } catch (error) {
      if (error instanceof WorkspaceStructuralChangeError) {
        console.error(`[phoebe] boot: ${error.message}`);
        await reporter.flush();
        propagateExit(1, null);
        return;
      }
      throw error;
    } finally {
      stop.dispose();
      clearInterval(historyTick);
      spendHolds.stop();
      await credentialProxy.close();
      doctor.stop();
      observeDrop.stop();
      wakeDrop.stop();
      pausedDrop.stop();
      relay?.stop();
      waker.stop();
      await remote.stop();
      await reporter.flush();
    }
    propagateExit(fleetExit.code, fleetExit.signal);
    return;
  }

  const soloTenant = resolveSoloTenant(configDir, rootConfig);

  console.log(
    `[phoebe] boot: credential arm: ${resolveCredentialArm(process.env as Record<string, string | undefined>)}.`,
  );

  const soloCredentialCache: CredentialCache = new Map();
  const soloWarnedOverBudget = new Set<string>();

  let soloIdentity: GitIdentity | null = readGitIdentity(rootConfig);
  const launchSolo = async (): Promise<LaunchedEngine> => {
    soloIdentity = readGitIdentity(
      await loadMountedConfig(configPath, configFingerprint(configPath)),
    );
    const engine = await launchTarget(configPath, guard);
    editor.useEngine(engine.entry);
    telemetry?.useEngine(engine.entry);
    containerGate.useEngine(gatedEngineOf(engine));
    deployment.noteEngine({
      ref: engineRefOf(engine),
      sha: engine.sha,
      quarantinedSha: engine.quarantinedSha,
      ...(engine.configs !== undefined ? { config: engine.configs } : {}),
    });
    return engine;
  };

  const spawnSolo = (pipeline: SupervisedPipeline, engine: LaunchedEngine): FleetChild => {
    let settle!: (exit: EngineExit) => void;
    const exited = new Promise<EngineExit>((resolve) => {
      settle = resolve;
    });
    const { env, overridden } = soloIdentityEnv(process.env, soloIdentity);
    const scrubKeys = siblingOnlyEnvKeys(pipeline);
    const store = tenantSecretStore(soloTenant);
    const storeKeys = Object.keys(store);
    const supervisorKeys = [
      ...otelEnvKeys(process.env),
      ...relayEnvKeys(rootConfig).filter((key) => process.env[key] !== undefined),
    ];
    let childEnv =
      env ??
      (scrubKeys.length > 0 ||
      storeKeys.length > 0 ||
      supervisorKeys.length > 0 ||
      containerSecret !== null
        ? { ...process.env }
        : null);
    if (childEnv !== null) {
      for (const key of storeKeys) {
        if (store[key] !== "") childEnv[key] = store[key];
      }
      for (const key of [...scrubKeys, ...supervisorKeys]) delete childEnv[key];
      childEnv = withRunnerEnv(childEnv, { secret: containerSecret, slug: soloTenant.slug });
    }
    learnChildSecrets(redactor, pipeline, childEnv ?? process.env, store);
    if (soloIdentity !== null && overridden.length > 0) {
      console.warn(
        `[phoebe] boot: gitIdentity declares ${soloIdentity.name} <${soloIdentity.email}>, ` +
          `but this deployment's env already sets ${overridden.join(", ")} — the env wins ` +
          `(in solo it is this tenant's own env-file). Unset those vars to use the declaration.`,
      );
    }
    const stderr = createStderrTail();
    let exitedAt: number | null = null;
    const child = spawnSoloChild(engine.entry, pipelineArgv(pipeline, configPath, false, argv), {
      ...(childEnv === null ? {} : { env: childEnv }),
      output: output.source(stderr.observer),
      onExit: (code: number | null, signal: NodeJS.Signals | null) => {
        exitedAt = Date.now();
        deployment.noteExit(pipeline.id, { code, signal });
        void stderr.settled().then(() => settle({ code, signal }));
      },
      onSpawnError: (error: Error) => {
        reportSpawnFailure(pipeline, error);
        deployment.noteExit(pipeline.id, { code: 1, signal: null });
        settle({ code: 1, signal: null });
      },
    });
    attachBroker({ owner: pipeline.id, broker, child });
    attachEngineReports({
      pipelineId: pipeline.id,
      child,
      state: deployment,
      ...(telemetry === null ? {} : { onRecord: telemetry.forward }),
    });
    observer.attach(pipeline, child);
    waker.attach(pipeline, child);
    paused.attach(pipeline, child);
    spendHolds.attach(pipeline, child);
    deployment.noteSpawn(pipeline);
    doctor.noteFleetUp();
    attachCredentialProxy({
      owner: pipeline.id,
      child,
      proxy: credentialProxy,
      log: (message) => console.warn(message),
    });
    attachCredentialHandler({
      tenantId: pipeline.id,
      child,
      cache: soloCredentialCache,
      mint: null,
      readPatToken: () => tenantSecretStore(soloTenant)["GH_TOKEN"] ?? null,
      warnedOverBudget: soloWarnedOverBudget,
    });
    return {
      kill: (signal) => {
        deployment.noteDraining(pipeline.id);
        child.kill(signal);
      },
      exited,
      stderr: stderr.lines,
      exitedAt: () => exitedAt,
    };
  };

  let exit: EngineExit;
  try {
    exit = await superviseFleet({
      onNudge: (wake) => {
        editor.useNudge(wake);
        hold.useNudge(wake);
      },
      launch: launchSolo,
      discover: hold.gate(
        containerGate.gate(() => discoverSolo(soloTenant, () => loadTenantConfig(configPath))),
      ),
      pipelineFingerprint: (pipeline, enumerated) =>
        soloPipelineFingerprint(pipeline, enumerated, tenantSecretStore(soloTenant)),
      spawn: spawnSolo,
      stop,
      intervalMs,
      onChildExit: ({ pipeline, exit }) => reportPipelineExit(pipeline, exit),
      onPipelines: withSecretInventory(
        trackFleetPipelines(broker, deployment, process.env, hostKnobs),
        secrets,
        heldTenants,
      ),
      crashBackoffMs: CRASH_BACKOFF_MS,
      onStateSweep: reportStateSweep,
      onStateSweepError: ({ tenantId, trigger, error }) =>
        console.warn(
          `[phoebe] boot: could not sweep stale state for ${tenantId} (${trigger}) — ` +
            `${describe(error)}. Pipelines spawn as if the sweep had not run.`,
        ),
      onRunEnd: recordRunEnd(guard, reporter),
      onRunTick: ({ engine, elapsedMs }) => {
        if (engine.sha !== null) guard.noteAlive(engine.sha, elapsedMs);
      },
      pipelineExit: { ...pipelineExitPolicy(guard), propagateOnStop: true },
      onEngineChange: (reason) => {
        console.log(
          reason === "config"
            ? "[phoebe] boot: mounted config changed — draining the engine (SIGTERM) and relaunching."
            : "[phoebe] boot: tracked ref advanced — draining the engine (SIGTERM) and relaunching.",
        );
        deployment.noteReconcile(reason);
        doctor.noteReconcile();
      },
      onLaunchError: (error) => {
        console.error(
          `[phoebe] boot: could not launch the engine — ${describe(error)}. Retrying next poll.`,
        );
        reportLaunchError(reporter, error);
      },
      onSampleError: (error) =>
        console.warn(`[phoebe] boot: reconcile poll failed — ${describe(error)}. Ignoring.`),
    });
  } finally {
    stop.dispose();
    clearInterval(historyTick);
    spendHolds.stop();
    await credentialProxy.close();
    doctor.stop();
    observeDrop.stop();
    wakeDrop.stop();
    pausedDrop.stop();
    relay?.stop();
    waker.stop();
    await remote.stop();
    await reporter.flush();
  }
  propagateExit(exit.code, exit.signal);
}

function describe(error: unknown): string {
  return redactSecretShapes(error instanceof Error ? error.message : String(error));
}
