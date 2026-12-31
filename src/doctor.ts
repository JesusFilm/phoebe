import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import {
  CRASH_LOOP_THRESHOLD,
  crashLoopStatePath,
  readCrashLoopState,
  type CrashLoopState,
} from "../bootstrap/crash-loop.ts";
import { type CredentialArm, resolveCredentialArm } from "../bootstrap/credential-arm.ts";
import { deploymentReportPath, readDeploymentReport } from "../bootstrap/deployment-report.ts";
import { ENGINE_CHILD_DEPLOYMENT_KNOBS, parseDotenv } from "../bootstrap/engine-child-env.ts";
import { engineBaseDir } from "../bootstrap/engine-base-dir.mjs";
import {
  mostUnitsAtOnce,
  resolveEffectiveCap,
  resolveFloorBudget,
} from "../bootstrap/slot-broker.ts";
import { readEngineSource, type ResolvedEngineSource } from "../bootstrap/engine-source.ts";
import {
  buildAuthenticatedRepoUrl,
  githubEngineDir,
  LS_REMOTE_TIMEOUT_MS,
} from "../bootstrap/github-engine.ts";
import {
  readRelayStatus,
  relaySettingsProblem,
  relayStatusPath,
  type RelayStatus,
} from "../bootstrap/github-relay.ts";
import { TENANT_CONFIG_FILE } from "../bootstrap/tenants.ts";
import { inspectMintDrop, type MintDropFacts } from "../bootstrap/mint-drop.ts";
import { displayUrl, OTLP_SUPPORTED_PROTOCOL, resolveOtlpTarget } from "../bootstrap/otlp.ts";
import {
  localApiGet,
  readLocalApiStatus,
  serveConfigProxiesTo,
  type LocalApiStatus,
} from "../bootstrap/tailscale-localapi.ts";
import { API_SOCKET_PATH, DESCRIPTOR_PATH, REMOTE_ROUTES } from "./contracts/remote-protocol.ts";
import type { RemoteReport } from "./contracts/remote-protocol.ts";
import type { ServeInspection } from "./tailscale-serve.ts";
import { bootIsMainProcess, isInsideContainer, pidOneCmdline } from "./execution-gate.ts";
import { featureBranch } from "./feature-branch.ts";
import { defaultGit, type GitRunner } from "./git-model.ts";
import { parseParentIssueUrl, pickIntegrationPr } from "./github-client.ts";
import { applyEnvOverlay, loadUserConfig } from "./load-config.ts";
import { PHOEBE_QUARANTINE_LABEL } from "./quarantine.ts";
import {
  latestReleaseTag,
  installedCliVersion,
  latestCliVersion,
  type NpmRunner,
  defaultNpm,
  redactToken,
  releaseVersion,
  compareVersions,
  readDockerfilePin,
} from "./upgrade.ts";
import {
  CONFIG_DEFAULTS,
  DEFAULT_PIPELINE_NAME,
  DEFAULT_PROMPT_FILE_BY_KIND,
  readDeploymentHostKnobs,
  readGithubRelayLeniently,
  readRemoteField,
  REMOTE_CONTAINER_PORT,
  resolveConfig,
  resolveNotice,
  resolveRemote,
  validateNoticeField,
  type NoticeField,
  type PhoebeConfig,
  type PhoebeUserConfig,
  type ResolvedGithubRelay,
  type ResolvedRemote,
} from "./config-schema.ts";
import { noticeSecret, noticeUrlProblem } from "./notice.ts";
import { resolveDataBase } from "./paths.ts";
import { readSecretStore, secretStorePath, tenantStateDir } from "./secret-store.ts";
import { followConfigPointer } from "./config-pointer.ts";
import { enumerateDeclaredEnv, enumerateScheduledKinds } from "./pipeline-enumerate.ts";
import {
  describeUnknownNames,
  readDeploymentLimits,
  type DeploymentLimits,
} from "./container-limits.ts";
import {
  containerLimitsCheck,
  renovateMemoryCheck,
  usageInside,
  usageOnHost,
  type ContainerUsage,
} from "./container-usage.ts";
import { DEPLOYMENT_ENV_REL_PATH } from "./deployment-compose.ts";
import {
  containerHealthInside,
  containerHealthOnHost,
  containerStateCheck,
  type ContainerHealth,
  type HostOfContainers,
} from "./container-health.ts";
import { containerKindProblems } from "./work-kinds/container-kinds.ts";
import { runsRenovate } from "./work-kinds/renovate-use.ts";
import {
  cannotSeeLoginFiles,
  credentialPosture,
  type CredentialPosture,
  describeMissingKey,
  describeUncarriedKey,
  loginFileLabel,
  loginFileProbe,
  type LoginFileProbe,
  providerKeyUses,
  type ProviderKeyUse,
} from "./provider-key.ts";
import {
  silencedStepUpFields,
  stepUpsOf,
  type SilencedStepUpFields,
} from "./provider-selection.ts";
import { resolveMaxUnproductiveRuns } from "./quarantine.ts";
import {
  createWorktreeInspector,
  hasTenantData,
  pipelineOwnership,
  scanStaleState,
  tenantDataDir,
  type StaleItem,
} from "./stale-state.ts";
import {
  readMemberships,
  scanStrayMembers,
  type FeatureGraphSource,
  type LabelledIssue,
  type StrayMember,
} from "./stray-members.ts";
import { enumerateWorkspaceTenants } from "./tenant-commands.ts";
import {
  CONTAINER_NOT_READY,
  containerProblem,
  declaresContainer,
  lifecycleCommandsProblem,
} from "./tenant-container.ts";
import type {
  CheckState,
  DoctorCheck,
  DoctorReport,
  MissingDeclaredEnvKey,
  TenantDoctorRow,
} from "./contracts/doctor.ts";
import {
  createDeadline,
  DEADLINE_DETAIL,
  DOCTOR_DEADLINE_MS,
  noDeadline,
  type Deadline,
} from "./doctor-deadline.ts";
import { DOCTOR_LEASE_ENV, parseDoctorLeases, type DoctorLeases } from "./doctor-lease.ts";
import { readStatus, statusPathFor } from "./unit-event.ts";

export type { CheckState, DoctorCheck, DoctorReport, MissingDeclaredEnvKey, TenantDoctorRow };

/**
 * What {@link scanDeclaredEnv} answers: the declared keys a tenant's scheduled
 * kinds cannot read, or the first line of the error that stopped the scan.
 */
export type DeclaredEnvScan = MissingDeclaredEnvKey[] | { error: string };

/**
 * What {@link scanProviderKeys} answers: every provider a tenant's scheduled
 * kinds run on and whether it can sign in, or the first line of the error that
 * stopped the scan.
 */
export type ProviderKeyScan = ProviderKeyUse[] | { error: string };

/** One scheduled kind that steps up, and what keeps its entries from applying. */
export type KindStepUps = {
  label: string;
  count: number;
  maxUnproductiveRuns: number;
  silenced: SilencedStepUpFields[];
};

/** What {@link scanStepUps} answers, or the first line of the error that stopped the scan. */
export type StepUpScan = KindStepUps[] | { error: string };

/**
 * What {@link scanContainerKinds} answers: what to change about each scheduled
 * kind that the tenant's own container cannot run, or the first line of the
 * error that stopped the scan.
 */
export type ContainerKindScan = string[] | { error: string };

function deadlineCheck(id: string): DoctorCheck {
  return { id, state: "unknown", detail: DEADLINE_DETAIL };
}

/** Fold every check into the report verdict. Pure, for tests. */
export function buildDoctorReport(checks: DoctorCheck[], tenants: TenantDoctorRow[]): DoctorReport {
  const failed = (list: DoctorCheck[]) => list.some((check) => check.state === "fail");
  return {
    checks,
    tenants,
    ok: !failed(checks) && !tenants.some((tenant) => failed(tenant.checks)),
  };
}

/**
 * Read the crash-loop record into a check. A quarantine in force means the
 * container is serving last-known-good code, not what the config names — worth
 * a loud warn even though nothing is "broken" (the guard is doing its job).
 */
export function crashLoopCheck(
  state: CrashLoopState,
  threshold = CRASH_LOOP_THRESHOLD,
): DoctorCheck {
  if (state.failingSha !== null && state.failureCount >= threshold) {
    return {
      id: "crash-loop",
      state: "warn",
      detail:
        `commit ${state.failingSha.slice(0, 12)} is quarantined after ${state.failureCount} fast ` +
        `crashes — the engine is running last-good ${state.lastGoodSha?.slice(0, 12) ?? "(none)"}, ` +
        `NOT the tracked ref's tip, until the ref moves past the bad commit`,
    };
  }
  if (state.failingSha !== null) {
    return {
      id: "crash-loop",
      state: "warn",
      detail:
        `commit ${state.failingSha.slice(0, 12)} has ${state.failureCount} fast crash(es) recorded ` +
        `(quarantine at ${threshold})`,
    };
  }
  return {
    id: "crash-loop",
    state: "ok",
    detail:
      state.lastGoodSha !== null
        ? `no quarantine; last-good fallback target is ${state.lastGoodSha.slice(0, 12)}`
        : "no quarantine (no fallback target recorded yet)",
  };
}

function parseBareVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function readMinBootstrap(engineDir: string): string | null {
  try {
    const raw = readFileSync(join(engineDir, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as unknown;
    if (typeof pkg !== "object" || pkg === null) return null;
    const phoebe = (pkg as Record<string, unknown>)["phoebe"];
    if (typeof phoebe !== "object" || phoebe === null) return null;
    const floor = (phoebe as Record<string, unknown>)["minBootstrap"];
    if (typeof floor !== "string" || !/^\d+\.\d+\.\d+/.test(floor)) return null;
    return floor;
  } catch {
    return null;
  }
}

/**
 * Check whether the effective launcher version meets the engine's declared
 * `phoebe.minBootstrap` floor. A floor violation deadlocks the deployment
 * outright — no work runs until the launcher is updated. Pure, for tests.
 *
 * `minBootstrap === null` means no floor is declared (the engine predates
 * #293, or no checkout is materialized yet); the check reports "does not
 * apply" rather than passing silently, matching the local-mount engine check.
 */
export function launcherFloorCheck(fields: {
  minBootstrap: string | null;
  launcherVersion: string | null;
  launcherSource: "dockerfile" | "npm-global" | "unknown";
}): DoctorCheck {
  if (fields.minBootstrap === null) {
    return {
      id: "launcher-floor",
      state: "ok",
      detail: "no floor declared — check does not apply (engine predates minBootstrap)",
    };
  }
  if (fields.launcherVersion === null) {
    const why =
      fields.launcherSource === "dockerfile"
        ? "Dockerfile has no ARG PHOEBE_AGENT_VERSION pin"
        : fields.launcherSource === "npm-global"
          ? "phoebe-agent is not installed globally here"
          : "launcher version is not readable";
    return {
      id: "launcher-floor",
      state: "unknown",
      detail: `engine floor is ${fields.minBootstrap} but the launcher version is unknown — ${why}`,
    };
  }
  const floor = parseBareVersion(fields.minBootstrap);
  const actual = parseBareVersion(fields.launcherVersion);
  if (floor === null || actual === null) {
    return {
      id: "launcher-floor",
      state: "unknown",
      detail: `could not compare versions — floor: ${fields.minBootstrap}, launcher: ${fields.launcherVersion}`,
    };
  }
  if (compareVersions(actual, floor) < 0) {
    const fix =
      fields.launcherSource === "dockerfile"
        ? `set \`ARG PHOEBE_AGENT_VERSION=${fields.minBootstrap}\` in container/Dockerfile and rebuild the image`
        : `run \`npm install -g phoebe-agent@${fields.minBootstrap}\` and restart`;
    return {
      id: "launcher-floor",
      state: "fail",
      detail:
        `launcher ${fields.launcherVersion} is below the engine floor ${fields.minBootstrap} — ` +
        `this is not a staleness warning: the deployment does no work in this state. Fix: ${fix}`,
    };
  }
  return {
    id: "launcher-floor",
    state: "ok",
    detail: `launcher ${fields.launcherVersion} meets the engine floor ${fields.minBootstrap}`,
  };
}

/**
 * Is the pen there? (#503, #536.)
 *
 * `phoebe config set` writes the root `phoebe.config.ts` and nothing else, which
 * works only because the scaffolded compose mounts that one file read-write over
 * the read-only deployment directory. A deployment that came up before that
 * mount existed reads exactly like one that has it — until the first edit, which
 * fails on a `:ro` filesystem for no reason an operator can see from the
 * refusal. So the check is a `W_OK` probe, and the fix is to recreate the
 * container, because a Compose mount cannot be added to a running one.
 *
 * Only answerable inside the container. On the host the file is an ordinary
 * writable file in the operator's own checkout, which says nothing about how the
 * container sees it — so the answer there is "unknown", never a pass.
 */
export function configPenCheck(fields: {
  configPath: string;
  inContainer: boolean;
  writable: (path: string) => boolean;
}): DoctorCheck {
  if (!fields.inContainer) {
    return {
      id: "config-pen",
      state: "unknown",
      detail:
        "not in the container — run `docker compose exec phoebe phoebe doctor` to check the mount",
    };
  }
  if (fields.writable(fields.configPath)) {
    return {
      id: "config-pen",
      state: "ok",
      detail: `${fields.configPath} is mounted read-write — \`phoebe config set\` can apply an edit`,
    };
  }
  return {
    id: "config-pen",
    state: "warn",
    detail:
      `${fields.configPath} is read-only, so \`phoebe config set\` will refuse every edit. ` +
      `Fix: add the root config as a read-write file mount to the volumes in ` +
      `container/compose.yml (docs/upgrading.md gives the line), then ` +
      `\`phoebe stop && phoebe start\` — a mount cannot be added to a running container. ` +
      `Editing the file by hand works either way.`,
  };
}

/**
 * Whether unit records go to an OpenTelemetry collector (#993), read from the
 * same variables the bootstrapper reads, through the same function. The
 * header values are never printed — they carry the collector's credential —
 * only their names. Pure, for tests.
 */
export function telemetryCheck(env: Record<string, string | undefined>): DoctorCheck {
  const target = resolveOtlpTarget(env);
  if (target === null) {
    return {
      id: "telemetry",
      state: "ok",
      detail:
        "off. Set OTEL_EXPORTER_OTLP_ENDPOINT to forward unit records to an OpenTelemetry collector",
    };
  }
  const headers = Object.keys(target.headers);
  const where =
    `on. Each new unit record goes to ${displayUrl(target.url)} as one OTLP trace ` +
    `(from ${target.from}${headers.length === 0 ? "" : `, with header(s) ${headers.join(", ")}`})`;
  if (target.unsupportedProtocol !== null) {
    return {
      id: "telemetry",
      state: "warn",
      detail:
        `${where}. The protocol is set to \`${target.unsupportedProtocol}\`, which Phoebe does not ` +
        `support. Phoebe sends ${OTLP_SUPPORTED_PROTOCOL} only. Point the endpoint at the collector's ` +
        `OTLP/HTTP receiver, port 4318 by default, and set the protocol to ${OTLP_SUPPORTED_PROTOCOL} or unset it.`,
    };
  }
  return { id: "telemetry", state: "ok", detail: where };
}

/** Everything the `wake` check reads (#1135). Pure data, so the verdict is tested without a stream. */
export type WakeCheckFacts = {
  /** The root config's `wake.githubRelay`, defaults filled; null when there is none. */
  relay: ResolvedGithubRelay | null;
  /** Why the relay cannot start with this environment, or null. */
  problem: string | null;
  /** The relay's host, when its URL parses. */
  host: string | null;
  /** What the running relay client last recorded; null when nothing has. */
  status: RelayStatus | null;
};

const POLL_FALLBACK = "pollIntervalMs stays active as the fallback";

/**
 * The `wake` check (#1135): the GitHub webhook relay's settings and stream.
 * Null, and so no check at all, when `wake.githubRelay` is not configured.
 * Never prints the URL's path or either value. Pure, for tests.
 */
export function wakeCheck(facts: WakeCheckFacts): DoctorCheck | null {
  const id = "wake";
  if (facts.relay === null) return null;
  if (facts.problem !== null) {
    return {
      id,
      state: "fail",
      detail: `GitHub relay: ${facts.problem}, so no relay is dialled; ${POLL_FALLBACK}`,
    };
  }
  const parts: string[] = [`GitHub relay at ${facts.host ?? "?"}, ${facts.relay.secretEnv} set`];
  const status = facts.status;
  let state: CheckState = "ok";
  if (status === null) {
    state = "unknown";
    parts.push(
      "no stream state recorded. The relay runs inside `phoebe boot`, so run doctor where it runs",
    );
  } else {
    if (status.state === "connected") {
      parts.push(`stream connected since ${status.since}`);
    } else if (status.state === "connecting") {
      state = "unknown";
      parts.push(`dialling the stream since ${status.since}`);
    } else {
      state = "warn";
      parts.push(
        `stream down since ${status.since} (${status.lastError ?? "no reason recorded"}); ` +
          `${status.failures} failed dial(s), next at ${status.retryAt ?? "?"}`,
      );
    }
    parts.push(`${status.accepted} verified deliveries`);
    if (status.rejected > 0) {
      state = state === "ok" ? "warn" : state;
      parts.push(
        `${status.rejected} rejected for a missing or wrong X-Hub-Signature-256, the last at ` +
          `${status.lastRejectedAt ?? "?"}. Does the webhook's secret match ${facts.relay.secretEnv}?`,
      );
    }
  }
  parts.push(POLL_FALLBACK);
  return { id, state, detail: parts.join("; ") };
}

/** Gather the `wake` facts from the root config, the environment and the status file. */
export function gatherWakeFacts(opts: {
  rootConfig: Record<string, unknown> | null;
  env: NodeJS.ProcessEnv;
  dataBase: string;
}): WakeCheckFacts {
  const relay = readGithubRelayLeniently(opts.rootConfig);
  if (relay === null) return { relay, problem: null, host: null, status: null };
  const problem = relaySettingsProblem(relay, opts.env);
  let host: string | null = null;
  try {
    host = new URL(opts.env[relay.urlEnv] ?? "").host;
  } catch {}
  return {
    relay,
    problem,
    host,
    status: problem === null ? readRelayStatus(relayStatusPath(opts.dataBase)) : null,
  };
}

/**
 * Everything the `remote` check reads (map #690), gathered from one vantage
 * point. In the container: the listener, LocalAPI on the sidecar arm, the mint
 * drop, and the report's own counts. At a host shell: the overlay files, the
 * running services and published ports, and the same Serve inspection `start`
 * runs. Pure data, so the verdict below is unit-tested without a socket.
 */
export type RemoteCheckFacts = {
  /** The block, resolved; undefined when there is none. */
  remote: ResolvedRemote | undefined;
  /** Why the block could not be read, when that is why `remote` is undefined. */
  configError?: string;
  vantage: "container" | "host";
  /** Does the listener answer the descriptor where the arm says it listens? */
  listener?: { answering: boolean; where: string; detail?: string };
  /** The sidecar arm's daemon, as LocalAPI answers; null when it does not. */
  localApi?: { status: LocalApiStatus | null; servesSocket: boolean | null };
  mintDrop?: MintDropFacts;
  /** The report's `remote` section, when a report exists. */
  reported?: RemoteReport | null;
  /** Too many rejected pair attempts in the last minute (#694). */
  rejections?: { exhausted: boolean; count: number };
  /** Host: the overlay files the arm needs. */
  overlays?: { present: string[]; missing: string[] };
  /** Host: what `compose ps` says is running and published. Null when it could not be asked. */
  services?: { running: string[]; publishedPorts: string[] } | null;
  /** Host arm, from the host: the read-only Serve inspection. */
  serve?: ServeInspection | null;
};

/**
 * The `remote` check's verdict (map #690). One id, two vantage points, and
 * `detail` always says which one answered, since the two see different halves
 * of the same arm. Pure, for tests.
 */
export function remoteCheck(facts: RemoteCheckFacts): DoctorCheck {
  const id = "remote";
  const from = facts.vantage === "container" ? "in the container" : "from the host";
  if (facts.configError !== undefined) {
    return {
      id,
      state: "fail",
      detail: `the \`remote\` block does not parse, so nothing listens: ${facts.configError}`,
    };
  }
  const remote = facts.remote;
  if (remote === undefined) {
    return { id, state: "unknown", detail: "no `remote` block — nothing listens; read locally" };
  }
  const arm = remote.arm;
  const parts: string[] = [`${arm} arm, ${from}`];
  let state: CheckState = "ok";
  const worse = (next: CheckState): void => {
    const rank: Record<CheckState, number> = { ok: 0, unknown: 1, warn: 2, fail: 3 };
    if (rank[next] > rank[state]) state = next;
  };

  if (facts.vantage === "container") {
    const listener = facts.listener;
    if (listener !== undefined) {
      if (listener.answering) parts.push(`listener answers on ${listener.where}`);
      else {
        worse("fail");
        parts.push(
          `nothing answers the descriptor on ${listener.where}` +
            (listener.detail === undefined ? "" : ` (${listener.detail})`) +
            ` — the block is boot-time: \`phoebe stop\` then \`phoebe start\` after adding it`,
        );
      }
    }
    if (arm === "sidecar") {
      const api = facts.localApi;
      if (api === undefined || api.status === null) {
        worse("fail");
        parts.push(
          "LocalAPI does not answer on the shared socket — is the tailscale service up " +
            "(container/compose.tailscale-sidecar.yml), and `phoebe-sockets` mounted on both?",
        );
      } else {
        const { status } = api;
        if (status.backendState !== "Running") {
          worse("warn");
          parts.push(`tailscaled is ${status.backendState} — not on the tailnet yet (TS_AUTHKEY?)`);
        } else {
          parts.push(`node ${status.dnsName ?? "(no DNS name)"}`);
        }
        if (api.servesSocket === false) {
          worse("fail");
          parts.push(
            `Serve does not proxy to ${API_SOCKET_PATH} — container/tailscale/serve.json is not applied ` +
              `(mounted as a directory at /config, and does the node have a certificate domain?)`,
          );
        } else if (api.servesSocket === null) {
          worse("unknown");
          parts.push("Serve's config could not be read");
        }
      }
    }
    const drop = facts.mintDrop;
    if (drop !== undefined) {
      if (!drop.exists || !drop.isDirectory || !drop.ownedByRoot) {
        worse("fail");
        parts.push(
          `${drop.path} ${!drop.exists ? "is missing" : !drop.isDirectory ? "is not a directory" : "is not owned by root"} — ` +
            `\`phoebe pair\` cannot mint; the Dockerfile creates it in the image, and a volume or ` +
            `--tmpfs over /run hides it`,
        );
      }
    }
    if (facts.reported?.tampered === true) {
      worse("fail");
      parts.push(
        "state/sessions.json differs from what the bootstrapper last wrote — a row was added or changed by another hand; read the devices list",
      );
    }
    if (facts.rejections?.exhausted === true) {
      worse("warn");
      parts.push(
        `${facts.rejections.count} pair attempts rejected in the last minute — every attempt answers 429 for 60 s`,
      );
    }
    const url = facts.reported?.url ?? null;
    if (url !== null) parts.push(url, `MCP at ${url}${REMOTE_ROUTES.mcp}`);
    else if (arm === "host")
      parts.push("no tailnet URL recorded yet — `phoebe start` on the host records it");
  } else {
    const overlays = facts.overlays;
    if (overlays !== undefined && overlays.missing.length > 0) {
      worse("fail");
      parts.push(
        `missing ${overlays.missing.join(", ")} — run \`phoebe init\` again to scaffold the overlays`,
      );
    }
    const services = facts.services;
    if (services === null) {
      worse("unknown");
      parts.push("could not ask Compose what is running");
    } else if (services !== undefined) {
      const hasSidecar = services.running.includes("tailscale");
      const phoebeUp = services.running.includes("phoebe");
      const published = services.publishedPorts.some((port) =>
        port.endsWith(`:${REMOTE_CONTAINER_PORT}`),
      );
      if (!phoebeUp) {
        worse("warn");
        parts.push("container not running");
      } else if (arm === "sidecar" && !hasSidecar) {
        worse("warn");
        parts.push(
          "no tailscale service running — started without the sidecar overlay? `phoebe stop` then `phoebe start`",
        );
      } else if (arm === "host" && hasSidecar) {
        worse("warn");
        parts.push(
          "a tailscale sidecar is still running from the other arm — `phoebe start` removes it",
        );
      } else if (arm === "host" && !published) {
        worse("warn");
        parts.push(
          `port ${REMOTE_CONTAINER_PORT} is not published on loopback — started without the host overlay? \`phoebe stop\` then \`phoebe start\``,
        );
      } else if (arm === "sidecar" && published) {
        worse("warn");
        parts.push(
          `port ${REMOTE_CONTAINER_PORT} is published, which the sidecar arm never does — \`phoebe stop\` then \`phoebe start\``,
        );
      }
    }
    if (arm === "host") {
      const serve = facts.serve;
      if (serve === null || serve === undefined) {
        worse("unknown");
        parts.push("Serve not inspected");
      } else if (serve.state === "ready") {
        parts.push(
          `${serve.url} serves this deployment`,
          `MCP at ${serve.url}${REMOTE_ROUTES.mcp}`,
        );
      } else if (serve.state === "unmapped") {
        worse("warn");
        parts.push(`${serve.url} is not mapped — \`phoebe start\` maps it`);
      } else {
        worse("fail");
        parts.push(serve.detail);
      }
    }
  }
  return { id, state, detail: parts.join("; ") };
}

/** Probe the descriptor where the arm says the listener is. Injectable for tests. */
export type DescriptorProbe = (
  where: { socketPath: string } | { host: string; port: number },
) => Promise<{ answering: boolean; detail?: string }>;

/** GET the descriptor over node:http, on a socket or loopback. */
export const defaultDescriptorProbe: DescriptorProbe = (where) =>
  new Promise((resolve) => {
    const req = httpRequest(
      {
        ...("socketPath" in where
          ? { socketPath: where.socketPath }
          : { host: where.host, port: where.port }),
        path: DESCRIPTOR_PATH,
        method: "GET",
        headers: { accept: "application/json" },
      },
      (res) => {
        res.resume();
        resolve(
          res.statusCode === 200
            ? { answering: true }
            : { answering: false, detail: `HTTP ${res.statusCode ?? "?"}` },
        );
      },
    );
    req.setTimeout(PROBE_TIMEOUT_MS, () => req.destroy(new Error("timed out")));
    req.on("error", (error: Error) => resolve({ answering: false, detail: error.message }));
    req.end();
  });

/** The seams the `remote` gather reaches the world through. */
export type RemoteGatherDeps = {
  probe?: DescriptorProbe;
  mintDrop?: () => MintDropFacts;
  localApi?: () => Promise<RemoteCheckFacts["localApi"]>;
  /** Host arm, from the host: the read-only Serve inspection. */
  inspectServe?: (remote: Extract<ResolvedRemote, { arm: "host" }>) => Promise<ServeInspection>;
  /** Host: what Compose says is running. */
  services?: () => Promise<RemoteCheckFacts["services"]>;
};

function readRemoteBlock(rootConfig: Record<string, unknown> | null): {
  remote: ResolvedRemote | undefined;
  error: string | null;
} {
  if (rootConfig === null) return { remote: undefined, error: null };
  try {
    const field = readRemoteField(rootConfig);
    return { remote: field === undefined ? undefined : resolveRemote(field), error: null };
  } catch (error) {
    return { remote: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Gather the `remote` facts from wherever doctor is running. */
export async function gatherRemoteFacts(opts: {
  rootConfig: Record<string, unknown> | null;
  configDir: string;
  dataBase: string;
  inContainer: boolean;
  env: NodeJS.ProcessEnv;
  deps?: RemoteGatherDeps;
}): Promise<RemoteCheckFacts> {
  const { remote, error } = readRemoteBlock(opts.rootConfig);
  const vantage = opts.inContainer ? "container" : "host";
  const facts: RemoteCheckFacts = {
    remote,
    vantage,
    ...(error !== null ? { configError: error } : {}),
  };
  if (remote === undefined) return facts;
  const deps = opts.deps ?? {};
  if (opts.inContainer) {
    const probe = deps.probe ?? defaultDescriptorProbe;
    const where: Parameters<DescriptorProbe>[0] =
      remote.arm === "sidecar"
        ? { socketPath: API_SOCKET_PATH }
        : { host: "127.0.0.1", port: REMOTE_CONTAINER_PORT };
    const answered = await probe(where);
    facts.listener = {
      answering: answered.answering,
      where: "socketPath" in where ? where.socketPath : `${where.host}:${where.port}`,
      ...(answered.detail !== undefined ? { detail: answered.detail } : {}),
    };
    if (remote.arm === "sidecar") {
      facts.localApi = await (deps.localApi ?? defaultLocalApi)();
    }
    facts.mintDrop = (deps.mintDrop ?? (() => inspectMintDrop()))();
    facts.reported = readDeploymentReport(deploymentReportPath(opts.dataBase))?.remote ?? null;
    const budget = facts.reported?.pairRejections;
    if (budget !== undefined) {
      facts.rejections = { exhausted: budget.refusing, count: budget.lastMinute };
    }
    return facts;
  }
  const needed = [join(opts.configDir, "container", `compose.tailscale-${remote.arm}.yml`)];
  if (remote.arm === "sidecar")
    needed.push(join(opts.configDir, "container", "tailscale", "serve.json"));
  const missing = needed.filter((file) => !existsSync(file));
  facts.overlays = {
    present: needed.filter((file) => !missing.includes(file)),
    missing,
  };
  facts.services = deps.services === undefined ? null : await deps.services();
  if (remote.arm === "host") {
    facts.serve = deps.inspectServe === undefined ? null : await deps.inspectServe(remote);
  }
  return facts;
}

async function defaultLocalApi(): Promise<RemoteCheckFacts["localApi"]> {
  const get = localApiGet();
  const status = await readLocalApiStatus(get);
  if (status === null) return { status: null, servesSocket: null };
  return { status, servesSocket: await serveConfigProxiesTo(get, API_SOCKET_PATH) };
}

/** The seams every check reaches the world through — all injectable (#552). */
export type DoctorDeps = {
  /** Defaults to `process.env`; the CLI passes the real environment. */
  env?: NodeJS.ProcessEnv;
  git?: GitRunner;
  npm?: NpmRunner;
  fetchFn?: typeof fetch;
  /**
   * The run's clock (#507 §7). Defaults to a fresh {@link DOCTOR_DEADLINE_MS}
   * one; a test passes {@link noDeadline} or a short one of its own.
   */
  deadline?: Deadline;
  /** The `remote` check's probes (map #690), injectable for tests. */
  remote?: RemoteGatherDeps;
  /** Whether this process is in the deployment's container. */
  inContainer?: boolean;
  /** How Docker is asked about tenants' own containers from the host (#1318, #1320). */
  docker?: Pick<HostOfContainers, "runner" | "dockerAvailable">;
};

const PROBE_TIMEOUT_MS = 30_000;

/**
 * Classify a repo-probe status. Only 401/403/404 are token verdicts — a 429 or
 * a 5xx says GitHub is rate-limiting or down, and blaming the token for those
 * would send an operator off to re-mint a credential that is fine. Pure, for
 * tests.
 */
export function describeRepoProbe(status: number, slug: string): { ok: boolean; detail: string } {
  if (status === 200) return { ok: true, detail: "reachable with this token (HTTP 200)" };
  if (status === 401 || status === 403 || status === 404) {
    return {
      ok: false,
      detail:
        `HTTP ${status} from GET /repos/${slug} — the token cannot see the repo. ` +
        `Run node scripts/verify-tenant-token.mjs for the per-permission diagnosis`,
    };
  }
  return {
    ok: false,
    detail:
      `HTTP ${status} from GET /repos/${slug} — not a token verdict ` +
      `(rate limiting or a GitHub outage?); retry before re-minting anything`,
  };
}

/**
 * Fetch all label names for a repo via `GET /repos/{slug}/labels`. Returns the
 * full list on success, or `null` when the request fails or is denied. A non-200
 * response means the token lacks Issues:read — map that to `unknown` rather than
 * reporting labels as missing and emitting a spurious `gh label create` fix.
 * Paginates up to 5 pages (500 labels) to handle repos with many labels.
 */
export async function fetchRepoLabels(
  slug: string,
  token: string,
  fetchFn: typeof fetch,
): Promise<string[] | null> {
  const names: string[] = [];
  for (let page = 1; page <= 5; page++) {
    let res: Response;
    try {
      res = await fetchFn(`https://api.github.com/repos/${slug}/labels?per_page=100&page=${page}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "phoebe-doctor",
          authorization: `Bearer ${token}`,
        },
      });
    } catch {
      return null;
    }
    if (res.status !== 200) return null;
    const body: unknown = await res.json();
    if (!Array.isArray(body)) return null;
    const pageNames = (body as unknown[])
      .filter(
        (item): item is { name: string } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>)["name"] === "string",
      )
      .map((item) => item.name);
    names.push(...pageNames);
    if (pageNames.length < 100) break;
  }
  return names;
}

/**
 * Verify that `readyLabel`, `processingLabel`, `mergedLabel` and
 * `prOptOutLabel` exist in the tenant's repo. Fails and names each missing label with the exact
 * `gh label create` command to fix it. Pure, for tests.
 */
export function labelsCheck(fields: {
  missing: string[];
  present: string[];
  slug: string;
}): DoctorCheck {
  if (fields.missing.length === 0) {
    return {
      id: "labels",
      state: "ok",
      detail: `readyLabel, processingLabel, mergedLabel, prOptOutLabel, and ${PHOEBE_QUARANTINE_LABEL} all exist in ${fields.slug}`,
    };
  }
  const fixes = fields.missing
    .map((name) => `gh label create ${JSON.stringify(name)} --repo ${fields.slug}`)
    .join("  ");
  return {
    id: "labels",
    state: "fail",
    detail: `label(s) missing from ${fields.slug}: ${fields.missing.join(", ")}. Fix: ${fixes}`,
  };
}

async function githubJson(url: string, token: string, fetchFn: typeof fetch): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "phoebe-doctor",
        authorization: `Bearer ${token}`,
      },
    });
  } catch {
    return null;
  }
  if (res.status !== 200) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

const STRAY_ISSUE_PAGES = 5;

type RestIssue = {
  number: number;
  title: string;
  state: string;
  body: string | null;
  labels: Array<{ name: string }>;
  parent_issue_url?: string | null;
  pull_request?: unknown;
};

function isRestIssue(value: unknown): value is RestIssue {
  const row = value as Record<string, unknown> | null;
  return (
    typeof row === "object" &&
    row !== null &&
    typeof row["number"] === "number" &&
    typeof row["title"] === "string" &&
    Array.isArray(row["labels"])
  );
}

function labelNames(issue: RestIssue): string[] {
  return issue.labels
    .filter((label): label is { name: string } => typeof label?.name === "string")
    .map((label) => label.name);
}

/**
 * Every open issue in the repo wearing at least one of `labels`, deduplicated —
 * the population the stray-member check walks, and the whole of what it costs.
 * `null` when any read failed, or a label's page walk hit `STRAY_ISSUE_PAGES`
 * before running out of issues: either way the list would be short, and a short
 * list reads as "fewer strays" — the one wrong answer this check must not give.
 *
 * One request per label because GitHub's `labels` filter is an AND, so the four
 * names cannot be asked for in a single query.
 */
export async function fetchOpenLabelledIssues(
  slug: string,
  token: string,
  fetchFn: typeof fetch,
  labels: readonly string[],
): Promise<LabelledIssue[] | null> {
  const byNumber = new Map<number, LabelledIssue>();
  for (const label of new Set(labels)) {
    let complete = false;
    for (let page = 1; page <= STRAY_ISSUE_PAGES; page++) {
      const body = await githubJson(
        `https://api.github.com/repos/${slug}/issues?state=open&per_page=100&page=${page}` +
          `&labels=${encodeURIComponent(label)}`,
        token,
        fetchFn,
      );
      if (!Array.isArray(body)) return null;
      for (const row of body) {
        if (!isRestIssue(row) || row.pull_request !== undefined) continue;
        byNumber.set(row.number, {
          number: row.number,
          title: row.title,
          labels: labelNames(row),
        });
      }
      if (body.length < 100) {
        complete = true;
        break;
      }
    }
    if (!complete) return null;
  }
  return [...byNumber.values()];
}

/**
 * The membership walk's two reads, over the REST API doctor already probes the
 * repo with. `null` from either one means "could not read", which the walk
 * treats as unaffiliated — a graph doctor cannot see is never reported as a
 * leftover.
 */
export function restFeatureGraphSource(fields: {
  slug: string;
  token: string;
  fetchFn: typeof fetch;
  branchPrefix: string;
}): FeatureGraphSource {
  const { slug, token, fetchFn, branchPrefix } = fields;
  const owner = slug.split("/")[0] ?? "";
  return {
    async issueGraphNode(issueNumber) {
      const raw = await githubJson(
        `https://api.github.com/repos/${slug}/issues/${issueNumber}`,
        token,
        fetchFn,
      );
      if (!isRestIssue(raw)) return null;
      return {
        number: raw.number,
        title: raw.title,
        labels: labelNames(raw),
        body: raw.body ?? "",
        closed: (raw.state ?? "").toLowerCase() === "closed",
        parentNumber: parseParentIssueUrl(raw.parent_issue_url, slug),
      };
    },
    async featureIntegrationPr(featureIssueNumber) {
      const head = `${owner}:${featureBranch(featureIssueNumber, branchPrefix)}`;
      const raw = await githubJson(
        `https://api.github.com/repos/${slug}/pulls?state=all&per_page=100` +
          `&head=${encodeURIComponent(head)}`,
        token,
        fetchFn,
      );
      if (!Array.isArray(raw)) return null;
      const rows = raw
        .filter(
          (row): row is { number: number; state: string; merged_at?: string | null } =>
            typeof row === "object" &&
            row !== null &&
            typeof (row as Record<string, unknown>)["number"] === "number" &&
            typeof (row as Record<string, unknown>)["state"] === "string",
        )
        .map((row) => ({
          number: row.number,
          state: row.merged_at ? "MERGED" : row.state,
        }));
      return { pr: pickIntegrationPr(rows) };
    },
  };
}

/**
 * The `stray-members` check (#448/#487) — open members of a feature that has
 * ended, still wearing a label Phoebe reads.
 *
 * Warn, never fail, on the same reasoning as `stale-state`: a leftover label is
 * a chore, and a doctor that exits 1 over one trains an operator to ignore its
 * exit code. Every finding names the member, the feature, and the one repair
 * Phoebe deliberately did not make. Pure, for tests.
 */
export function strayMembersCheck(fields: {
  slug: string;
  strays: readonly StrayMember[];
}): DoctorCheck {
  const { slug, strays } = fields;
  if (strays.length === 0) {
    return {
      id: "stray-members",
      state: "ok",
      detail: `no open member of a retired feature is still labelled in ${slug}`,
    };
  }
  const parts = [`${strays.length} stray member(s) in ${slug}`];
  for (const stray of strays) {
    const ended = stray.end === "merged" ? "merged" : "was cancelled";
    parts.push(
      `#${stray.issueNumber} "${stray.issueTitle}" still wears ` +
        `${stray.labels.map((name) => JSON.stringify(name)).join(", ")} after feature ` +
        `#${stray.featureIssueNumber} "${stray.featureTitle}" ${ended} — ${stray.hint}`,
    );
  }
  return { id: "stray-members", state: "warn", detail: parts.join("; ") };
}

/**
 * Walk the tenant's labelled issues and report the ones whose feature has
 * ended. Unknown — never a finding — when the issue list could not be read.
 */
export async function tenantStrayMembers(fields: {
  slug: string;
  token: string;
  fetchFn: typeof fetch;
  watched: readonly string[];
  walk: { featureLabel: string; branchPrefix: string; partOfPattern: string };
}): Promise<DoctorCheck> {
  const issues = await fetchOpenLabelledIssues(
    fields.slug,
    fields.token,
    fields.fetchFn,
    fields.watched,
  );
  if (issues === null) {
    return {
      id: "stray-members",
      state: "unknown",
      detail:
        `could not list open labelled issues for ${fields.slug} — token may lack ` +
        `Issues:read permission, or one label has more than ${STRAY_ISSUE_PAGES * 100} ` +
        `open issues. Grant the permission or trim the label and re-run \`phoebe doctor\`.`,
    };
  }
  const source = restFeatureGraphSource({
    slug: fields.slug,
    token: fields.token,
    fetchFn: fields.fetchFn,
    branchPrefix: fields.walk.branchPrefix,
  });
  const memberships = await readMemberships({
    issueNumbers: issues.map((issue) => issue.number),
    source,
    walk: fields.walk,
  });
  const strays = scanStrayMembers({
    issues,
    watched: fields.watched,
    membership: (issueNumber) => memberships.get(issueNumber) ?? { state: "none" },
  });
  return strayMembersCheck({ slug: fields.slug, strays });
}

/**
 * Warn when a tenant has overridden `promptFiles.issue` with a vendored file
 * that lacks the blocker-recording rule added in #368. When a blocked issue
 * has no such rule, the agent burns runs and quarantines instead of parking.
 *
 * Skips entirely when the tenant uses the shipped default prompt. Passes when
 * the vendored file contains "blocked by" (case-insensitive) — the phrase the
 * agent must write to the issue body, stable enough that a reworded-but-correct
 * prompt still passes. Pure, for tests.
 */
export function promptDriftCheck(fields: {
  issuePromptPath: string;
  defaultIssuePromptPath: string;
  promptContent: string | null;
}): DoctorCheck {
  if (fields.issuePromptPath === fields.defaultIssuePromptPath) {
    return {
      id: "prompt-drift",
      state: "ok",
      detail: "issues prompt: using the shipped default",
    };
  }
  if (fields.promptContent === null) {
    return {
      id: "prompt-drift",
      state: "warn",
      detail:
        `vendored issues prompt at ${fields.issuePromptPath} could not be read — ` +
        `verify the file exists and is readable`,
    };
  }
  const hasBlockerRule = /blocked[\s_]+by\b/i.test(fields.promptContent);
  if (hasBlockerRule) {
    return {
      id: "prompt-drift",
      state: "ok",
      detail: `vendored issues prompt at ${fields.issuePromptPath} includes a blocker-recording rule`,
    };
  }
  return {
    id: "prompt-drift",
    state: "warn",
    detail:
      `vendored issues prompt at ${fields.issuePromptPath} has no blocker-recording rule — ` +
      `without it, blocked issues burn runs and quarantine instead of parking cleanly. ` +
      `The shipped prompt has the agent call \`mark_blocked_by\`, which writes ` +
      `\`Blocked by #N\` into the body (see prompts/issues-prompt.md for the current text).`,
  };
}

async function probeRepo(
  slug: string,
  token: string,
  fetchFn: typeof fetch,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetchFn(`https://api.github.com/repos/${slug}`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "phoebe-doctor",
        authorization: `Bearer ${token}`,
      },
    });
    return describeRepoProbe(res.status, slug);
  } catch (error) {
    return {
      ok: false,
      detail: `could not reach api.github.com: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const TENANT_PROBE_CONCURRENCY = 4;

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Which declared keys (#425) a tenant's scheduled kinds cannot read, or why the
 * question could not be answered at all — a config that will not load, a custom
 * kind module that throws — which the check reports as `unknown` rather than
 * inventing a shortfall out of a different fault.
 *
 * A tenant whose root config is a pointer (#663) is scanned on the governing
 * config it points at, the same file boot runs the tenant on.
 *
 * Loading kind modules installs the resolved config on a process-wide holder,
 * so this is deliberately awaited one tenant at a time, ahead of the concurrent
 * repo probes.
 */
export async function scanDeclaredEnv(opts: {
  configPath: string;
  env: Record<string, string | undefined>;
}): Promise<DeclaredEnvScan> {
  try {
    const { config, configDir } = await loadScannedConfig(opts.configPath);
    const declarations = await enumerateDeclaredEnv(config, configDir);
    return declarations.flatMap(({ pipeline, kind, keys }) =>
      keys
        .filter((key) => {
          const value = opts.env[key];
          return value === undefined || value.trim().length === 0;
        })
        .map((key) => ({ pipeline, kind, key })),
    );
  } catch (error) {
    return { error: firstErrorLine(error) };
  }
}

async function loadScannedConfig(
  configPath: string,
): Promise<{ user: PhoebeUserConfig; config: PhoebeConfig; configDir: string }> {
  const governing = await followConfigPointer(configPath);
  const user = await loadUserConfig(governing);
  return {
    user,
    config: resolveConfig(user, { dataBase: resolveDataBase(process.env) }),
    configDir: dirname(governing),
  };
}

/**
 * A workspace tenant's env as its engine child holds it, for the settings it
 * reads: the deployment-wide `PHOEBE_*` knobs from the container env, under the
 * tenant's own non-blank values, the way `buildEngineChildEnv` layers them. A
 * container-wide `PHOEBE_AGENT` moves every tenant's provider, so the
 * provider-key scan has to see it.
 */
export function tenantKnobEnv(
  deploymentEnv: Readonly<Record<string, string | undefined>>,
  tenantEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENGINE_CHILD_DEPLOYMENT_KNOBS) {
    const value = deploymentEnv[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  for (const [key, value] of Object.entries(tenantEnv)) {
    if (value !== "") out[key] = value;
  }
  return out;
}

function firstErrorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.trim();
}

/**
 * The tenant finding for a scheduled kind whose declared key is missing. The
 * engine child would refuse to boot on exactly this, so doctor says so first —
 * the same relationship the prompt-file check has with its boot assertion.
 */
export function declaredEnvCheck(missing: DeclaredEnvScan | null, envLabel: string): DoctorCheck {
  if (missing === null) {
    return {
      id: "declared-env",
      state: "unknown",
      detail: "not evaluated (config or work-kind modules failed to load)",
    };
  }
  if (!Array.isArray(missing)) {
    return {
      id: "declared-env",
      state: "unknown",
      detail: `not evaluated (config or work-kind modules failed to load: ${missing.error})`,
    };
  }
  if (missing.length === 0) {
    return {
      id: "declared-env",
      state: "ok",
      detail: "every scheduled kind can read the env keys it declares",
    };
  }
  return {
    id: "declared-env",
    state: "fail",
    detail:
      `${missing.map((m) => `${m.pipeline}/${m.kind} declares ${m.key}`).join(", ")} — ` +
      `not set in ${envLabel}. Those pipelines' children refuse to boot until the key is ` +
      `set (or the kind is disabled).`,
  };
}

/**
 * Which providers a tenant's scheduled kinds run on, and whether each one's
 * `providerEnv` key is set (#886). The provider is resolved per kind the way
 * the engine resolves it, against the env its child holds. Loads kind modules
 * like {@link scanDeclaredEnv}, so it is awaited one tenant at a time too.
 */
export async function scanProviderKeys(opts: {
  configPath: string;
  env: Record<string, string | undefined>;
  loginFile: LoginFileProbe;
  home?: string | undefined;
}): Promise<ProviderKeyScan> {
  try {
    const { config, configDir } = await loadScannedConfig(opts.configPath);
    const kinds = await enumerateScheduledKinds(config, configDir);
    return providerKeyUses({
      kinds: kinds.map(({ pipeline, kind, definition, config: rowConfig }) => ({
        kind,
        label: `${pipeline}/${kind}`,
        config: rowConfig,
        definitionDefaults: definition,
      })),
      env: opts.env,
      loginFile: opts.loginFile,
      home: opts.home,
    });
  } catch (error) {
    return { error: firstErrorLine(error) };
  }
}

/**
 * The tenant finding for a provider that cannot sign in (#886). `buildAgentEnv`
 * forwards an unset key as nothing, so the child boots and every unit dies on
 * the CLI's "Not logged in"; doctor says so before the first one does. Presence
 * only, and the value is never printed.
 */
export function providerKeyCheck(scan: ProviderKeyScan | null, envLabel: string): DoctorCheck {
  if (scan === null) {
    return {
      id: "provider-key",
      state: "unknown",
      detail: "not evaluated (config or work-kind modules failed to load)",
    };
  }
  if (!Array.isArray(scan)) {
    return {
      id: "provider-key",
      state: "unknown",
      detail: `not evaluated (config or work-kind modules failed to load: ${scan.error})`,
    };
  }
  const uncarried = scan.filter((use) => use.notCarried !== undefined);
  if (uncarried.length > 0) {
    return {
      id: "provider-key",
      state: "fail",
      detail:
        `${uncarried.map((use) => describeUncarriedKey(use, envLabel)).join("; ")}. ` +
        `The pipeline refuses to boot until then.`,
    };
  }
  const missing = scan.filter((use) => use.state === "missing");
  if (missing.length > 0) {
    return {
      id: "provider-key",
      state: "fail",
      detail:
        `${missing.map((use) => describeMissingKey(use, envLabel)).join("; ")}. ` +
        `Its agent will fail on "Not logged in", and the pipeline refuses to boot until it ` +
        `can sign in.`,
    };
  }
  const unverifiable = scan.filter((use) => use.state === "unverifiable");
  if (unverifiable.length > 0) {
    return {
      id: "provider-key",
      state: "warn",
      detail:
        `${unverifiable
          .map(
            (use) =>
              `${describeMissingKey(use, envLabel)}, so the agent signs in only if the ` +
              `container holds ${loginFileLabel(use.provider)}`,
          )
          .join("; ")}. ` + `Doctor cannot see that file from outside the container.`,
    };
  }
  if (scan.length === 0) {
    return { id: "provider-key", state: "ok", detail: "no scheduled kind runs an agent" };
  }
  return {
    id: "provider-key",
    state: "ok",
    detail: scan
      .map((use) =>
        use.state !== "set"
          ? `${use.provider}: signs in from ${loginFileLabel(use.provider)}`
          : use.legacyKey === undefined
            ? `${use.provider}: ${use.key} set`
            : `${use.provider}: ${use.key} unset, read from ${use.legacyKey} (rename it to ${use.key})`,
      )
      .join("; "),
  };
}

/**
 * What every scheduled kind's step-ups can and cannot do under this tenant's
 * env (#1170). Loads kind modules like {@link scanDeclaredEnv}, so it is awaited
 * one tenant at a time too.
 */
export async function scanStepUps(opts: {
  configPath: string;
  env: Record<string, string | undefined>;
}): Promise<StepUpScan> {
  try {
    const { config, configDir } = await loadScannedConfig(opts.configPath);
    const maxUnproductiveRuns = resolveMaxUnproductiveRuns(opts.env, config.maxUnproductiveRuns);
    const kinds = await enumerateScheduledKinds(config, configDir);
    return kinds.flatMap(({ pipeline, kind, definition, config: rowConfig }) => {
      const declared = { kind, config: rowConfig, definitionDefaults: definition };
      const stepUps = stepUpsOf(declared);
      if (stepUps.length === 0) return [];
      return [
        {
          label: `${pipeline}/${kind}`,
          count: stepUps.length,
          maxUnproductiveRuns,
          silenced: silencedStepUpFields({ ...declared, env: opts.env }),
        },
      ];
    });
  } catch (error) {
    return { error: firstErrorLine(error) };
  }
}

/**
 * The tenant finding for step-ups that do less than their config says (#1170): an
 * entry past the `maxUnproductiveRuns - 1` a unit can reach before quarantine, and
 * a field a per-kind env name pins on every run. Null when no kind steps up, and
 * when the scan stopped, which the `provider-key` check already reports.
 */
export function stepUpsCheck(scan: StepUpScan | null): DoctorCheck | null {
  if (scan === null || !Array.isArray(scan) || scan.length === 0) return null;
  const problems = scan.flatMap(({ label, count, maxUnproductiveRuns, silenced }) => {
    const reachable = maxUnproductiveRuns - 1;
    const unreachable = Array.from({ length: count }, (_, index) => index).slice(reachable);
    return [
      ...(unreachable.length > 0
        ? [
            `${label}: ${unreachable.map((index) => `\`stepUps[${index}]\``).join(", ")} can ` +
              `never run, since maxUnproductiveRuns is ${maxUnproductiveRuns} and quarantine ` +
              `comes first`,
          ]
        : []),
      ...silenced.map(
        ({ via, fields }) =>
          `${label}: ${via} silences ${fields.map((field) => `\`${field}\``).join(", ")}`,
      ),
    ];
  });
  if (problems.length > 0) {
    return { id: "step-ups", state: "warn", detail: `${problems.join("; ")}.` };
  }
  return {
    id: "step-ups",
    state: "ok",
    detail: scan.map(({ label, count }) => `${label}: ${count} step-up(s)`).join("; "),
  };
}

/**
 * Which scheduled kinds a tenant's own container cannot run (#1305). Loads kind
 * modules like {@link scanDeclaredEnv}, so it is awaited one tenant at a time too.
 */
export async function scanContainerKinds(opts: { configPath: string }): Promise<ContainerKindScan> {
  try {
    const { config, configDir } = await loadScannedConfig(opts.configPath);
    if (config.container === undefined) return [];
    const kinds = await enumerateScheduledKinds(config, configDir);
    return containerKindProblems(
      kinds.map(({ kind, definition, config: rowConfig }) => ({
        name: kind,
        definition,
        config: rowConfig,
      })),
    );
  } catch (error) {
    return { error: firstErrorLine(error) };
  }
}

/**
 * The tenant finding for kinds its own container cannot run (#1305), which boot
 * refuses. Null when there are none, and when the scan stopped, which the
 * `provider-key` check already reports.
 */
export function containerKindsCheck(scan: ContainerKindScan | null): DoctorCheck | null {
  if (scan === null || !Array.isArray(scan) || scan.length === 0) return null;
  return { id: "container-kinds", state: "fail", detail: scan.join(" ") };
}

/** What one tenant asks of the machine (#1320), as its config says. */
export type TenantLoad = {
  hasContainer: boolean;
  /** Whether its own config sets `deployment.containers`. */
  setsLimits: boolean;
  runsRenovate: boolean;
  pipelines: { name: string; concurrency: number; disabled: boolean }[];
};

/**
 * What a tenant asks of the machine, or null when its config does not load,
 * which other checks report. Loads kind modules like {@link scanDeclaredEnv}.
 */
export async function scanTenantLoad(configPath: string): Promise<TenantLoad | null> {
  try {
    const { user, config, configDir } = await loadScannedConfig(configPath);
    const kinds = await enumerateScheduledKinds(config, configDir);
    return {
      hasContainer: config.container !== undefined,
      setsLimits: user.deployment?.containers !== undefined,
      runsRenovate: kinds.some(
        ({ pipeline, kind, config: rowConfig }) =>
          !config.disabled &&
          !config.pipelines[pipeline]?.disabled &&
          runsRenovate(kind, rowConfig),
      ),
      pipelines: Object.entries(config.pipelines).map(([name, { concurrency, disabled }]) => ({
        name,
        concurrency,
        disabled,
      })),
    };
  } catch {
    return null;
  }
}

/**
 * The checks on what tenants' containers may use and do use (#1320), by the
 * tenant's directory. `solo` is a tenant that runs alone, whose own config is
 * the root config.
 */
export async function containerUseChecks(opts: {
  tenants: readonly { dir: string; slug: string | null; load: TenantLoad | null }[];
  solo: boolean;
  limits: DeploymentLimits | string;
  rootConfig: Record<string, unknown> | null;
  env: NodeJS.ProcessEnv;
  usage: () => Promise<ContainerUsage>;
}): Promise<Map<string, DoctorCheck[]>> {
  const { tenants, solo, limits, rootConfig, env } = opts;
  const checks = new Map<string, DoctorCheck[]>();
  const inUse = tenants.filter(({ load }) => load?.hasContainer || load?.runsRenovate);
  if (inUse.length === 0) return checks;

  const knobs = readDeploymentHostKnobs(rootConfig);
  const fleet = tenants.flatMap(({ dir, load }) =>
    (load?.pipelines ?? []).map(({ name, concurrency }) => ({
      id: `${dir}#${name}`,
      tenantId: dir,
      priority: 0,
      concurrency,
    })),
  );
  const { capacity, source } = resolveEffectiveCap(fleet, env, knobs);
  const floorBudget = resolveFloorBudget(env, knobs);
  const isCapKnown = source !== "derived" || tenants.every(({ load }) => load !== null);
  const usage = await opts.usage();
  for (const { dir, slug, load } of inUse) {
    const { hasContainer, setsLimits, pipelines } = load!;
    const running = pipelines.filter(({ disabled }) => !disabled);
    const renovate = load!.runsRenovate ? renovateMemoryCheck(usage) : null;
    checks.set(dir, [
      ...(hasContainer
        ? [
            containerLimitsCheck({
              slug,
              limits: typeof limits === "string" ? limits : limits.of(dir),
              mostUnits: isCapKnown
                ? mostUnitsAtOnce(
                    running.map(({ concurrency }) => concurrency),
                    { capacity, floorBudget },
                  )
                : null,
              usage,
              setsItsOwn: setsLimits && !solo,
            }),
          ]
        : []),
      ...(renovate === null ? [] : [renovate]),
    ]);
  }
  return checks;
}

function limitsOrProblem(
  rootConfig: Record<string, unknown> | null,
  configDir: string,
): DeploymentLimits | string {
  try {
    return readDeploymentLimits(rootConfig ?? {}, configDir);
  } catch (error) {
    return firstErrorLine(error);
  }
}

/**
 * The deployment finding on the root config's limits (#1320): a refused block, or
 * limits that belong to no tenant. Null when there is neither.
 */
export function rootLimitsCheck(
  limits: DeploymentLimits | string,
  dirs: readonly string[],
): DoctorCheck | null {
  if (typeof limits === "string") return { id: "container-limits", state: "fail", detail: limits };
  const names = limits.namesOutside(dirs);
  if (names.length === 0) return null;
  return { id: "container-limits", state: "warn", detail: describeUnknownNames(names) };
}

/**
 * Where each provider's credential sits relative to its agent (#1137):
 * `proxied` behind the bootstrapper's loopback proxy, `direct-file-login` in a
 * login file under the agent's `HOME`, or `direct-env` in the agent's own
 * environment. A direct posture warns, because a prompt-injected agent can
 * read that credential, and the detail names the providers of each. A provider that cannot sign in at all is the
 * `provider-key` check's finding, not this one's.
 */
export function credentialIsolationCheck(scan: ProviderKeyScan | null): DoctorCheck | null {
  if (scan === null || !Array.isArray(scan)) return null;
  const postures = scan.flatMap((use) => {
    const posture = credentialPosture(use);
    return posture === null ? [] : [{ use, posture }];
  });
  if (postures.length === 0) return null;
  const detail = postures.map(({ use, posture }) => `${use.provider}: ${posture}`).join("; ");
  const direct = postures.filter(({ posture }) => posture !== "proxied");
  if (direct.length === 0) {
    return {
      id: "credential-isolation",
      state: "ok",
      detail: `${detail} (proxied runs need a supervising bootstrapper; without one the agent holds the key directly)`,
    };
  }
  const withPosture = (wanted: CredentialPosture): string[] => [
    ...new Set(direct.flatMap(({ use, posture }) => (posture === wanted ? [use.provider] : []))),
  ];
  const inEnv = withPosture("direct-env");
  const inFile = withPosture("direct-file-login");
  return {
    id: "credential-isolation",
    state: "warn",
    detail: [
      `${detail}.`,
      ...(inEnv.length === 0
        ? []
        : [
            `${inEnv.join(", ")} ${inEnv.length === 1 ? "holds its" : "hold their"} key in the ` +
              `agent's environment, where the agent can read it.`,
          ]),
      ...(inFile.length === 0
        ? []
        : [`${inFile.join(", ")} can sign in from a login file that the agent can read.`]),
      `See docs/trust.md#credential-proxy`,
    ].join(" "),
  };
}

/**
 * The `secret-store` check (#504) — the loud half of "the store wins over the
 * `.env`".
 *
 * The store is the tier above the tenant's file, so a key set in both means a
 * file edit that does nothing, which is exactly the silent failure #503 traded
 * away. Warn, never fail: shadowing is a state an operator chose and may have
 * meant, and the same relationship `prompt-drift` has with its files. The
 * remedy is named in the line — clear the store entry and the file governs
 * again.
 *
 * A store that will not parse is its own warn. Every delivery path reads it
 * fail-closed (values simply do not arrive), so nothing else in the deployment
 * would ever mention the file is broken.
 */
export function secretStoreCheck(fields: {
  store: Record<string, string> | null;
  shadowed: readonly string[];
  envLabel: string;
  path: string;
}): DoctorCheck {
  if (fields.store === null) {
    return {
      id: "secret-store",
      state: "warn",
      detail: `${fields.path} will not parse — no console-set secret is reaching this tenant`,
    };
  }
  const keys = Object.keys(fields.store);
  if (keys.length === 0) {
    return { id: "secret-store", state: "ok", detail: "no console-set secrets" };
  }
  const shadowed = [...fields.shadowed].sort();
  if (shadowed.length === 0) {
    return {
      id: "secret-store",
      state: "ok",
      detail: `${keys.length} key(s) set in the store; nothing shadowed`,
    };
  }
  return {
    id: "secret-store",
    state: "warn",
    detail:
      `${shadowed.join(", ")} set in the secret store and in ${fields.envLabel} — the store wins. ` +
      `\`phoebe secret clear <KEY>\` hands the key back to the file.`,
  };
}

/** What doctor knows about one tenant's secret store. */
export type TenantSecretStore = {
  /** The store's contents, or null when the file exists and will not parse. */
  values: Record<string, string> | null;
  /** Where it is — null when the tenant has no slug, so no store is possible. */
  path: string | null;
  /** Keys it sets that `lower` also sets. */
  shadowed: string[];
};

/**
 * Read one tenant's store the way doctor needs it: the values, the path to name
 * in a line, and the collisions against the tier below. A slug-less tenant has
 * no store to read and no check to run.
 */
export function readTenantSecretStore(
  slug: string | null,
  dataBase: string,
  lower: Record<string, string | undefined>,
): TenantSecretStore {
  const stateDir = tenantStateDir(slug, dataBase);
  if (stateDir === null) return { values: {}, path: null, shadowed: [] };
  const path = secretStorePath(stateDir);
  let values: Record<string, string> | null;
  try {
    values = readSecretStore(stateDir);
  } catch {
    values = null;
  }
  const shadowed =
    values === null
      ? []
      : Object.keys(values).filter((key) => {
          const beneath = lower[key];
          return typeof beneath === "string" && beneath.length > 0;
        });
  return { values, path, shadowed };
}

function readTenantDotenv(envPath: string): Record<string, string> {
  try {
    return parseDotenv(readFileSync(envPath, "utf8"));
  } catch {
    return {};
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * Which credential one tenant's checks run on (#507 §5). Its own `GH_TOKEN`
 * first — a tenant carrying one is on the PAT arm and the supervisor leases it
 * nothing — then whatever was leased for its slug. Pure, for tests.
 *
 * The arm is decided elsewhere and deliberately: a lease does not move a tenant
 * onto the PAT arm, it only means the App arm's checks can be answered for
 * once.
 */
export function tenantCredential(fields: {
  own: string | undefined;
  slug: string | null;
  leases: DoctorLeases;
}): { token: string | undefined; leased: boolean } {
  const own = nonEmpty(fields.own);
  if (own !== undefined) return { token: own, leased: false };
  const leased = fields.slug === null ? undefined : nonEmpty(fields.leases[fields.slug]);
  return { token: leased, leased: leased !== undefined };
}

/**
 * The credential-aware token check for one tenant. Pure, for tests.
 *
 * Three cases:
 * - App arm: absent GH_TOKEN is expected — returns `ok`.
 * - PAT arm, token present: returns `ok`.
 * - PAT arm, no token, outside the container: returns `unknown` (unverifiable —
 *   GH_APP_ID is only visible inside the container, so doctor cannot
 *   tell whether this is an unconfigured PAT or a healthy App-arm deployment).
 * - PAT arm, no token, inside the container: returns `fail` (genuine shortfall).
 */
export function tenantTokenCheck(fields: {
  arm: CredentialArm;
  token: string | undefined;
  envLabel: string;
  inContainer: boolean;
  leased?: boolean;
}): DoctorCheck {
  if (fields.arm === "app") {
    return {
      id: "token",
      state: "ok",
      detail:
        fields.leased === true
          ? "App arm: installation token minted by the GitHub App, leased to this run"
          : "App arm: installation token minted by the GitHub App at runtime",
    };
  }
  if (fields.token !== undefined) {
    return { id: "token", state: "ok", detail: `GH_TOKEN present in ${fields.envLabel}` };
  }
  if (!fields.inContainer) {
    return {
      id: "token",
      state: "unknown",
      detail:
        `unverifiable — no GH_TOKEN in ${fields.envLabel} and the credential source is not ` +
        `visible outside the container (run \`docker compose exec phoebe phoebe doctor\` for a definitive check)`,
    };
  }
  return {
    id: "token",
    state: "fail",
    detail:
      `no GH_TOKEN in ${fields.envLabel} — the supervisor scrubs its own env, so this ` +
      `tenant's child boots with no token at all`,
  };
}

/**
 * The `stale-state` check (#411/#426) — doctor's first look at the repos data
 * directory, and its only one.
 *
 * The sweep runs at facility boot and after a pipeline-set change, so between those
 * triggers orphaned state simply sits there. This is what makes it visible,
 * including the dirty worktrees the sweep refused to delete: those are the ones
 * an operator has to act on, and nothing else in the deployment would ever
 * mention them.
 *
 * Warn, never fail. Accumulated dirt is a chore, not a fault, and a doctor that
 * exits 1 over a leftover directory trains an operator to ignore its exit code.
 */
export function staleStateCheck(fields: {
  dataDir: string;
  items: readonly StaleItem[];
}): DoctorCheck {
  const { dataDir, items } = fields;
  if (items.length === 0) {
    return { id: "stale-state", state: "ok", detail: `nothing orphaned under ${dataDir}` };
  }
  const tiers = new Map<string, number>();
  for (const item of items) tiers.set(item.tier, (tiers.get(item.tier) ?? 0) + 1);
  const byTier = [...tiers].map(([tier, count]) => `${tier} ${count}`).join(", ");
  const kept = items.filter((item) => item.reclaim !== null);
  const parts = [`${items.length} orphan(s) under ${dataDir} (${byTier})`];
  parts.push(
    kept.length === items.length
      ? "none of it auto-reclaimable"
      : `${items.length - kept.length} the next sweep reclaims`,
  );
  for (const item of kept) {
    parts.push(`left in place: ${item.path} — ${item.detail}; to reclaim, ${item.reclaim}`);
  }
  return { id: "stale-state", state: "warn", detail: parts.join("; ") };
}

async function tenantStaleState(fields: {
  configPath: string;
  dataBase: string;
  git?: GitRunner;
}): Promise<DoctorCheck> {
  let config;
  try {
    config = resolveConfig(await loadUserConfig(fields.configPath), { dataBase: fields.dataBase });
  } catch (error) {
    return {
      id: "stale-state",
      state: "unknown",
      detail: `not evaluated (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const dataDir = tenantDataDir(config.paths);
  if (!hasTenantData(config.paths)) {
    return { id: "stale-state", state: "unknown", detail: `not evaluated (no data at ${dataDir})` };
  }
  const items = scanStaleState({
    paths: config.paths,
    ownership: pipelineOwnership(config),
    inspector: createWorktreeInspector({
      repoDir: config.paths.repoDir,
      defaultBranch: config.defaultBranch,
      ...(fields.git !== undefined ? { git: fields.git } : {}),
    }),
  });
  return staleStateCheck({ dataDir, items });
}

/**
 * The tenant finding while its engines report that the tenant's own container is
 * out of date. Null, and so no check at all, when none does.
 */
export async function containerImageCheck(fields: {
  configPath: string;
  dataBase: string;
  env: NodeJS.ProcessEnv;
}): Promise<DoctorCheck | null> {
  const { configPath, dataBase, env } = fields;
  let config;
  try {
    config = resolveConfig(applyEnvOverlay(await loadUserConfig(configPath), env), { dataBase });
  } catch {
    return null;
  }
  if (config.container === undefined) return null;
  for (const pipeline of Object.keys(config.pipelines)) {
    const status = readStatus(statusPathFor(config.paths.stateDir, pipeline));
    if (status?.containerOutOfDate === undefined) continue;
    return { id: "container-image", state: "warn", detail: status.containerOutOfDate };
  }
  return null;
}

/**
 * The tenant finding while `legacyAgentGitHubToken` is on (#1140): every agent
 * child holds `GH_TOKEN`, so a prompt-injected agent can reach all of GitHub the
 * token can, not just the unit tools.
 */
export const LEGACY_AGENT_GITHUB_TOKEN_CHECK: DoctorCheck = {
  id: "agent-gh-token",
  state: "warn",
  detail:
    "legacyAgentGitHubToken is on — every agent child gets GH_TOKEN and can use GitHub " +
    "beyond its unit tools. Move prompt overrides that run `gh` or `git push` to the unit " +
    "tools, then remove the setting.",
};

/**
 * The `notice` check (#1200): whether a tenant's notices have a URL they can go
 * to. Null, and so no check at all, without a `notice` block. It reads
 * variables and sends nothing, because a request could start work at the
 * receiver, and it never prints a value.
 */
export function noticeCheck(
  block: unknown,
  env: Readonly<Record<string, string | undefined>>,
): DoctorCheck | null {
  if (block === undefined) return null;
  const id = "notice";
  try {
    validateNoticeField(block);
  } catch (error) {
    return { id, state: "fail", detail: firstErrorLine(error) };
  }
  const notice = resolveNotice(block as NoticeField);
  const problem = noticeUrlProblem(notice, env);
  if (problem !== null) return { id, state: "fail", detail: `${problem}, so no notice is sent` };
  const events = notice.events.length > 0 ? notice.events.join(", ") : "no event";
  const signed =
    noticeSecret(notice, env) !== null
      ? `signed with ${notice.secretEnv}`
      : `unsigned, because ${notice.secretEnv} is not set`;
  return { id, state: "ok", detail: `${notice.urlEnv} set; sent on ${events}; ${signed}` };
}

/**
 * The `container` check: null, and so no check at all, for a tenant without the
 * block. A failure is a combination boot refuses. `rootConfig` is the
 * deployment's own config, which for a tenant that runs alone is the same file.
 */
export function containerCheck(
  user: Record<string, unknown>,
  rootConfig: Record<string, unknown> | null,
): DoctorCheck | null {
  if (!declaresContainer(user)) return null;
  const id = "container";
  const problem =
    containerProblem(user) ??
    (rootConfig === null ? null : lifecycleCommandsProblem(rootConfig, "the root config"));
  if (problem !== null) return { id, state: "fail", detail: problem };
  return { id, state: "warn", detail: CONTAINER_NOT_READY };
}

export async function tenantRow(fields: {
  path: string;
  slug: string | null;
  arm: CredentialArm;
  token: string | undefined;
  envLabel: string;
  fetchFn: typeof fetch;
  inContainer: boolean;
  configPath?: string;
  declaredEnv?: DeclaredEnvScan | null;
  providerKeys?: ProviderKeyScan | null;
  stepUps?: StepUpScan | null;
  containerKinds?: ContainerKindScan | null;
  containerUse?: readonly DoctorCheck[];
  containerHealth?: ContainerHealth;
  dataBase?: string;
  env?: NodeJS.ProcessEnv;
  git?: GitRunner;
  leased?: boolean;
  secrets?: TenantSecretStore;
  deadline?: Deadline;
  rootConfig?: Record<string, unknown> | null;
}): Promise<TenantDoctorRow> {
  const checks: DoctorCheck[] = [];
  const deadline = fields.deadline ?? noDeadline();

  let configLoaded = false;
  let issuePromptPath: string | undefined;
  let readyLabel: string = CONFIG_DEFAULTS.readyLabel;
  let researchLabel: string = CONFIG_DEFAULTS.researchLabel;
  let processingLabel: string = CONFIG_DEFAULTS.processingLabel;
  let mergedLabel: string = CONFIG_DEFAULTS.mergedLabel;
  let prOptOutLabel: string = CONFIG_DEFAULTS.prOptOutLabel;
  let featureLabel: string = CONFIG_DEFAULTS.featureLabel;
  let branchPrefix: string = CONFIG_DEFAULTS.branchPrefix;
  let partOfPattern: string = CONFIG_DEFAULTS.partOfPattern;

  if (fields.configPath !== undefined) {
    let disabled = false;
    let legacyAgentGitHubToken = false;
    let notice: unknown;
    let container: DoctorCheck | null = null;
    try {
      const user = applyEnvOverlay(
        await loadUserConfig(fields.configPath),
        fields.env ?? process.env,
      );
      const anyUser = user as {
        disabled?: unknown;
        legacyAgentGitHubToken?: unknown;
        notice?: unknown;
        promptFiles?: { issue?: unknown };
        pipelines?: Record<string, { kinds?: Record<string, { promptFile?: unknown }> }>;
        readyLabel?: unknown;
        researchLabel?: unknown;
        processingLabel?: unknown;
        mergedLabel?: unknown;
        prOptOutLabel?: unknown;
        featureLabel?: unknown;
        branchPrefix?: unknown;
        partOfPattern?: unknown;
      };
      disabled = anyUser.disabled === true;
      legacyAgentGitHubToken = anyUser.legacyAgentGitHubToken === true;
      notice = anyUser.notice;
      container = containerCheck(
        user as unknown as Record<string, unknown>,
        fields.rootConfig ?? null,
      );
      if (typeof anyUser.readyLabel === "string") readyLabel = anyUser.readyLabel;
      if (typeof anyUser.researchLabel === "string") researchLabel = anyUser.researchLabel;
      if (typeof anyUser.processingLabel === "string") processingLabel = anyUser.processingLabel;
      if (typeof anyUser.mergedLabel === "string") mergedLabel = anyUser.mergedLabel;
      if (typeof anyUser.prOptOutLabel === "string") prOptOutLabel = anyUser.prOptOutLabel;
      if (typeof anyUser.featureLabel === "string") featureLabel = anyUser.featureLabel;
      if (typeof anyUser.branchPrefix === "string") branchPrefix = anyUser.branchPrefix;
      if (typeof anyUser.partOfPattern === "string") partOfPattern = anyUser.partOfPattern;
      const rawIssuePath =
        anyUser.pipelines?.[DEFAULT_PIPELINE_NAME]?.kinds?.["issues"]?.promptFile ??
        anyUser.promptFiles?.issue;
      if (typeof rawIssuePath === "string" && rawIssuePath.trim().length > 0) {
        issuePromptPath = rawIssuePath;
      }
      configLoaded = true;
    } catch {}
    if (disabled) {
      checks.push({
        id: "disabled",
        state: "ok",
        detail: "tenant is disabled — no agent work will start until `disabled` is removed",
      });
    }
    if (container !== null) {
      checks.push(container);
      if (container.state !== "fail" && fields.containerHealth !== undefined) {
        checks.push(containerStateCheck(fields.slug, fields.containerHealth));
      }
    }
    if (legacyAgentGitHubToken) checks.push(LEGACY_AGENT_GITHUB_TOKEN_CHECK);
    const noticeFinding = noticeCheck(notice, fields.env ?? process.env);
    if (noticeFinding !== null) checks.push(noticeFinding);
  }

  if (fields.declaredEnv !== undefined) {
    checks.push(declaredEnvCheck(fields.declaredEnv, fields.envLabel));
  }

  if (fields.providerKeys !== undefined) {
    checks.push(providerKeyCheck(fields.providerKeys, fields.envLabel));
    const isolation = credentialIsolationCheck(fields.providerKeys);
    if (isolation !== null) checks.push(isolation);
  }

  const stepUps = stepUpsCheck(fields.stepUps ?? null);
  if (stepUps !== null) checks.push(stepUps);

  const containerKinds = containerKindsCheck(fields.containerKinds ?? null);
  if (containerKinds !== null) checks.push(containerKinds);
  checks.push(...(fields.containerUse ?? []));

  if (fields.configPath !== undefined && fields.dataBase !== undefined) {
    const { configPath, dataBase, env = process.env } = fields;
    const image = await containerImageCheck({ configPath, dataBase, env });
    if (image !== null) checks.push(image);
  }

  if (fields.secrets !== undefined && fields.secrets.path !== null) {
    checks.push(
      secretStoreCheck({
        store: fields.secrets.values,
        shadowed: fields.secrets.shadowed,
        envLabel: fields.envLabel,
        path: fields.secrets.path,
      }),
    );
  }

  const tokenCheck = tenantTokenCheck(fields);
  checks.push(tokenCheck);

  let repoPassed = false;
  if (fields.arm === "app" && fields.token === undefined) {
    checks.push({
      id: "repo",
      state: "unknown",
      detail: "not probed (App arm — repo access verified at runtime when the token is minted)",
    });
  } else if (fields.token !== undefined) {
    if (fields.slug === null) {
      checks.push({ id: "repo", state: "unknown", detail: "not probed (no repoSlug)" });
    } else {
      const probe = await deadline.race(probeRepo(fields.slug, fields.token, fields.fetchFn));
      if (!probe.done) {
        checks.push(deadlineCheck("repo"));
      } else {
        repoPassed = probe.value.ok;
        checks.push({
          id: "repo",
          state: probe.value.ok ? "ok" : "fail",
          detail: probe.value.detail,
        });
      }
    }
  } else {
    checks.push({
      id: "repo",
      state: "unknown",
      detail:
        tokenCheck.state === "unknown"
          ? "not probed (credential source unverifiable outside the container)"
          : "not probed (no token)",
    });
  }

  if (fields.configPath !== undefined && !configLoaded) {
    checks.push({ id: "labels", state: "unknown", detail: "not evaluated (config load failed)" });
  } else if (fields.slug !== null && repoPassed && fields.token !== undefined) {
    const listed = await deadline.race(fetchRepoLabels(fields.slug, fields.token, fields.fetchFn));
    const allLabels = listed.done ? listed.value : null;
    if (!listed.done) {
      checks.push(deadlineCheck("labels"));
    } else if (allLabels === null) {
      checks.push({
        id: "labels",
        state: "unknown",
        detail:
          `could not list labels for ${fields.slug} — token may lack Issues:read permission. ` +
          `Grant it and re-run \`phoebe doctor\`.`,
      });
    } else {
      const labelNames = [
        readyLabel,
        processingLabel,
        mergedLabel,
        prOptOutLabel,
        PHOEBE_QUARANTINE_LABEL,
      ];
      const missing = labelNames.filter((name) => !allLabels.includes(name));
      const present = labelNames.filter((name) => allLabels.includes(name));
      checks.push(labelsCheck({ missing, present, slug: fields.slug }));
    }
  } else {
    const reason =
      fields.slug === null
        ? "no repoSlug"
        : fields.token === undefined
          ? "no token"
          : "repo check did not pass";
    checks.push({ id: "labels", state: "unknown", detail: `not probed (${reason})` });
  }

  if (fields.configPath !== undefined && !configLoaded) {
    checks.push({
      id: "stray-members",
      state: "unknown",
      detail: "not evaluated (config load failed)",
    });
  } else if (fields.slug !== null && repoPassed && fields.token !== undefined) {
    const strays = await deadline.race(
      tenantStrayMembers({
        slug: fields.slug,
        token: fields.token,
        fetchFn: fields.fetchFn,
        watched: [readyLabel, researchLabel, processingLabel, mergedLabel],
        walk: { featureLabel, branchPrefix, partOfPattern },
      }),
    );
    checks.push(strays.done ? strays.value : deadlineCheck("stray-members"));
  } else {
    const reason =
      fields.slug === null
        ? "no repoSlug"
        : fields.token === undefined
          ? "no token"
          : "repo check did not pass";
    checks.push({ id: "stray-members", state: "unknown", detail: `not probed (${reason})` });
  }

  if (fields.configPath !== undefined) {
    if (!configLoaded) {
      checks.push({
        id: "prompt-drift",
        state: "unknown",
        detail: "not evaluated (config load failed)",
      });
    } else {
      const defaultPath = DEFAULT_PROMPT_FILE_BY_KIND.issues;
      const effectivePath = issuePromptPath ?? defaultPath;
      let promptContent: string | null = null;
      if (effectivePath !== defaultPath) {
        try {
          const resolvedPath = isAbsolute(effectivePath)
            ? effectivePath
            : join(dirname(fields.configPath), effectivePath);
          promptContent = readFileSync(resolvedPath, "utf8");
        } catch {
          promptContent = null;
        }
      }
      checks.push(
        promptDriftCheck({
          issuePromptPath: effectivePath,
          defaultIssuePromptPath: defaultPath,
          promptContent,
        }),
      );
    }
  }

  if (fields.configPath !== undefined && fields.dataBase !== undefined) {
    const stale = await deadline.race(
      tenantStaleState({
        configPath: fields.configPath,
        dataBase: fields.dataBase,
        ...(fields.git !== undefined ? { git: fields.git } : {}),
      }),
    );
    checks.push(stale.done ? stale.value : deadlineCheck("stale-state"));
  }

  return { path: fields.path, slug: fields.slug, checks };
}

async function healthBefore(deadline: Deadline, host: HostOfContainers): Promise<ContainerHealth> {
  const cancel = new AbortController();
  const asked = await deadline.race(containerHealthOnHost({ ...host, signal: cancel.signal }));
  if (asked.done) return asked.value;
  cancel.abort();
  return { reported: new Map(), seen: new Map(), whyUnknown: DEADLINE_DETAIL };
}

/**
 * The doctor verb: run every check and assemble the report. Renders nothing and
 * decides no exit code — the CLI printer and the companion's install tab format
 * the same value (#552).
 */
export async function runDoctor(
  opts: { configDir: string },
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const git = deps.git ?? defaultGit;
  const npm = deps.npm ?? defaultNpm;
  const fetchFn = deps.fetchFn ?? fetch;
  const env = deps.env ?? process.env;
  const token = env["GH_TOKEN"];
  const checks: DoctorCheck[] = [];
  const deadline = deps.deadline ?? createDeadline(DOCTOR_DEADLINE_MS);
  const inContainer = deps.inContainer ?? isInsideContainer();
  const leases: DoctorLeases = parseDoctorLeases(env[DOCTOR_LEASE_ENV]);

  const configPath = join(opts.configDir, TENANT_CONFIG_FILE);
  let source: ResolvedEngineSource | null = null;
  let rootConfig: Record<string, unknown> | null = null;
  if (!existsSync(configPath)) {
    checks.push({
      id: "config",
      state: "fail",
      detail: `no ${TENANT_CONFIG_FILE} at ${opts.configDir}`,
    });
  } else {
    try {
      rootConfig = (await loadUserConfig(configPath)) as unknown as Record<string, unknown>;
      source = readEngineSource(rootConfig);
      checks.push({
        id: "config",
        state: "ok",
        detail:
          source.source === "github"
            ? `loads; engine: github ${source.repo}@${source.ref}`
            : "loads; engine: local mount",
      });
    } catch (error) {
      checks.push({
        id: "config",
        state: "fail",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let latestTag: string | null = null;
  if (source !== null && source.source === "github") {
    try {
      const url = buildAuthenticatedRepoUrl(source.repo, token);
      const output = git(["ls-remote", "--tags", url], { timeout: LS_REMOTE_TIMEOUT_MS });
      latestTag = latestReleaseTag(output);
      checks.push({
        id: "repo",
        state: "ok",
        detail: `${source.repo} answers ls-remote${token ? " with GH_TOKEN" : " (no token — public access)"}`,
      });
    } catch (error) {
      checks.push({
        id: "repo",
        state: "fail",
        detail:
          `${source.repo} did not answer ls-remote${token ? " with GH_TOKEN" : ""}: ` +
          redactToken(error instanceof Error ? error.message : String(error), token),
      });
    }

    let materialized = "";
    const cloneDir = githubEngineDir(engineBaseDir(env), source.repo);
    if (existsSync(join(cloneDir, ".git"))) {
      try {
        materialized = `; materialized ${git(["-C", cloneDir, "rev-parse", "HEAD"]).trim().slice(0, 12)}`;
      } catch {
        materialized = "; materialized commit unreadable";
      }
    } else {
      materialized = "; no engine checkout yet (first boot pending?)";
    }
    const refVersion = releaseVersion(source.ref);
    if (refVersion === null) {
      checks.push({
        id: "engine",
        state: "ok",
        detail:
          `tracking \`${source.ref}\` (auto-upgrades on push)` +
          (latestTag !== null ? `; latest release ${latestTag}` : "") +
          materialized,
      });
    } else if (latestTag !== null && compareVersions(refVersion, releaseVersion(latestTag)!) < 0) {
      checks.push({
        id: "engine",
        state: "warn",
        detail: `pinned ${source.ref}, behind latest ${latestTag} — \`phoebe upgrade\` to advance${materialized}`,
      });
    } else {
      checks.push({
        id: "engine",
        state: latestTag !== null ? "ok" : "unknown",
        detail:
          `pinned ${source.ref}` +
          (latestTag !== null ? ` (latest ${latestTag})` : " (latest unknown)") +
          materialized,
      });
    }
  } else if (source !== null) {
    checks.push({
      id: "repo",
      state: "unknown",
      detail: "local engine mount — no remote to probe",
    });
    checks.push({
      id: "engine",
      state: "ok",
      detail: "local mount — version pinning does not apply",
    });
  } else {
    checks.push({
      id: "repo",
      state: "unknown",
      detail: "not probed — config resolution failed (see the config check)",
    });
    checks.push({
      id: "engine",
      state: "unknown",
      detail: "not probed — config resolution failed (see the config check)",
    });
  }

  const installed = installedCliVersion(npm);
  const latestCli = latestCliVersion(npm);
  if (installed === null) {
    checks.push({
      id: "cli",
      state: "unknown",
      detail: inContainer
        ? "baked into the image (npm global lookup does not apply in-container)"
        : "phoebe-agent is not npm-installed globally here (npx run, or a repo checkout?)",
    });
  } else if (latestCli === null) {
    checks.push({
      id: "cli",
      state: "unknown",
      detail: `${installed} installed; registry unreachable`,
    });
  } else if (installed === latestCli) {
    checks.push({ id: "cli", state: "ok", detail: `${installed} (latest)` });
  } else {
    checks.push({
      id: "cli",
      state: "warn",
      detail: `${installed} installed, latest is ${latestCli} — \`phoebe upgrade --cli\` to advance`,
    });
  }

  checks.push(crashLoopCheck(readCrashLoopState(crashLoopStatePath(engineBaseDir(env)))));

  if (inContainer) {
    const cmdline = pidOneCmdline();
    checks.push(
      bootIsMainProcess(cmdline)
        ? { id: "supervisor", state: "ok", detail: "phoebe boot is the container's main process" }
        : {
            id: "supervisor",
            state: "fail",
            detail: `PID 1 is \`${cmdline.trim() || "unreadable"}\`, not phoebe boot`,
          },
    );
  } else {
    checks.push({
      id: "supervisor",
      state: "unknown",
      detail:
        "not in the container — run `docker compose exec phoebe phoebe doctor` for a live check",
    });
  }

  if (source === null) {
    checks.push({
      id: "launcher-floor",
      state: "unknown",
      detail: "not probed — config resolution failed (see the config check)",
    });
  } else if (source.source !== "github") {
    checks.push({
      id: "launcher-floor",
      state: "ok",
      detail: "local mount — floor check does not apply",
    });
  } else {
    const floorEngineDir = githubEngineDir(engineBaseDir(env), source.repo);
    const minBootstrap = existsSync(join(floorEngineDir, ".git"))
      ? readMinBootstrap(floorEngineDir)
      : null;
    const dockerfilePath = join(opts.configDir, "container", "Dockerfile");
    let launcherVersion: string | null = null;
    let launcherSource: "dockerfile" | "npm-global" | "unknown" = "unknown";
    if (existsSync(dockerfilePath)) {
      const pin = readDockerfilePin(readFileSync(dockerfilePath, "utf8"));
      launcherSource = "dockerfile";
      if (pin.kind === "pinned") launcherVersion = pin.version;
    } else {
      const inst = installedCliVersion(npm);
      if (inst !== null) {
        launcherVersion = inst;
        launcherSource = "npm-global";
      }
    }
    checks.push(launcherFloorCheck({ minBootstrap, launcherVersion, launcherSource }));
  }

  const dataBase = resolveDataBase(env);

  checks.push(
    configPenCheck({
      configPath: join(opts.configDir, TENANT_CONFIG_FILE),
      inContainer,
      writable: (path) => {
        try {
          accessSync(path, constants.W_OK);
          return true;
        } catch {
          return false;
        }
      },
    }),
  );

  checks.push(
    remoteCheck(
      await gatherRemoteFacts({
        rootConfig,
        configDir: opts.configDir,
        dataBase,
        inContainer,
        env,
        ...(deps.remote !== undefined ? { deps: deps.remote } : {}),
      }),
    ),
  );

  checks.push(telemetryCheck(env));

  const wake = wakeCheck(gatherWakeFacts({ rootConfig, env, dataBase }));
  if (wake !== null) checks.push(wake);

  const tenants: TenantDoctorRow[] = [];
  const loginFile = inContainer ? loginFileProbe(env["HOME"]) : cannotSeeLoginFiles;
  const home = inContainer ? env["HOME"] : undefined;
  const containerHealth = inContainer
    ? containerHealthInside(dataBase)
    : await healthBefore(deadline, { ...deps.docker, configDir: opts.configDir });
  const enumeration = await enumerateWorkspaceTenants({ configDir: opts.configDir });
  const limits = limitsOrProblem(rootConfig, opts.configDir);
  const containerUse = async (
    found: readonly { dir: string; slug: string | null; configPath: string }[],
  ): Promise<Map<string, DoctorCheck[]>> => {
    const loads: { dir: string; slug: string | null; load: TenantLoad | null }[] = [];
    for (const { dir, slug, configPath: path } of found) {
      loads.push({ dir, slug, load: deadline.expired() ? null : await scanTenantLoad(path) });
    }
    return await containerUseChecks({
      tenants: loads,
      solo: enumeration === null,
      limits,
      rootConfig,
      env: { ...readTenantDotenv(join(opts.configDir, DEPLOYMENT_ENV_REL_PATH)), ...env },
      usage: async () => {
        if (inContainer) return usageInside();
        const cancel = new AbortController();
        const asked = await deadline.race(
          usageOnHost({ configDir: opts.configDir, ...deps.docker, signal: cancel.signal }),
        );
        if (asked.done) return asked.value;
        cancel.abort();
        return { engineMemory: null, volumes: DEADLINE_DETAIL };
      },
    });
  };
  const knownDirs = [
    ...(enumeration?.tenants ?? [{ dir: opts.configDir }]),
    ...(enumeration?.holds ?? []),
  ].map(({ dir }) => dir);
  const rootLimits = rootLimitsCheck(limits, knownDirs);
  if (rootLimits !== null) checks.push(rootLimits);
  if (enumeration !== null) {
    const dotenvByTenant = new Map<string, Record<string, string>>();
    const storeByTenant = new Map<string, TenantSecretStore>();
    const declaredEnvByTenant = new Map<string, DeclaredEnvScan | null>();
    const providerKeysByTenant = new Map<string, ProviderKeyScan | null>();
    const stepUpsByTenant = new Map<string, StepUpScan | null>();
    const containerKindsByTenant = new Map<string, ContainerKindScan | null>();
    for (const tenant of enumeration.tenants) {
      const dotenv = readTenantDotenv(tenant.envPath);
      const store = readTenantSecretStore(tenant.slug, dataBase, dotenv);
      storeByTenant.set(tenant.id, store);
      const tenantEnv = { ...dotenv, ...store.values };
      dotenvByTenant.set(tenant.id, tenantEnv);
      declaredEnvByTenant.set(
        tenant.id,
        deadline.expired()
          ? null
          : await scanDeclaredEnv({ configPath: tenant.configPath, env: tenantEnv }),
      );
      providerKeysByTenant.set(
        tenant.id,
        deadline.expired()
          ? null
          : await scanProviderKeys({
              configPath: tenant.configPath,
              env: tenantKnobEnv(env, tenantEnv),
              loginFile,
              home,
            }),
      );
      stepUpsByTenant.set(
        tenant.id,
        deadline.expired()
          ? null
          : await scanStepUps({
              configPath: tenant.configPath,
              env: tenantKnobEnv(env, tenantEnv),
            }),
      );
      containerKindsByTenant.set(
        tenant.id,
        deadline.expired() ? null : await scanContainerKinds({ configPath: tenant.configPath }),
      );
    }
    const useByTenant = await containerUse(enumeration.tenants);
    tenants.push(
      ...(await mapBounded(enumeration.tenants, TENANT_PROBE_CONCURRENCY, (tenant) => {
        const tenantEnv = dotenvByTenant.get(tenant.id) ?? {};
        const own = nonEmpty(tenantEnv["GH_TOKEN"]);
        const credential = tenantCredential({ own, slug: tenant.slug, leases });
        return tenantRow({
          declaredEnv: declaredEnvByTenant.get(tenant.id) ?? null,
          providerKeys: providerKeysByTenant.get(tenant.id) ?? null,
          stepUps: stepUpsByTenant.get(tenant.id) ?? null,
          containerKinds: containerKindsByTenant.get(tenant.id) ?? null,
          containerUse: useByTenant.get(tenant.dir) ?? [],
          containerHealth,
          path: tenant.dir,
          slug: tenant.slug,
          arm: resolveCredentialArm({ GH_TOKEN: own }, deps.env),
          token: credential.token,
          leased: credential.leased,
          deadline,
          envLabel: tenant.envPath,
          fetchFn,
          inContainer,
          configPath: tenant.configPath,
          rootConfig,
          dataBase,
          env: tenantEnv,
          secrets: storeByTenant.get(tenant.id) ?? { values: {}, path: null, shadowed: [] },
          git,
        });
      })),
    );
    for (const hold of enumeration.holds) {
      tenants.push({
        path: hold.dir,
        slug: hold.slug,
        checks: [{ id: "discovery", state: "fail", detail: `held — ${hold.reason}` }],
      });
    }
  } else if (rootConfig !== null && typeof rootConfig["repoSlug"] === "string") {
    const slug = rootConfig["repoSlug"];
    const soloStore = readTenantSecretStore(slug, dataBase, env);
    const soloUse = await containerUse([{ dir: opts.configDir, slug, configPath }]);
    const soloEnv: NodeJS.ProcessEnv = { ...deps.env, ...soloStore.values };
    const credential = tenantCredential({ own: nonEmpty(soloEnv["GH_TOKEN"]), slug, leases });
    tenants.push(
      await tenantRow({
        path: opts.configDir,
        slug,
        declaredEnv: deadline.expired()
          ? null
          : await scanDeclaredEnv({ configPath, env: soloEnv }),
        providerKeys: deadline.expired()
          ? null
          : await scanProviderKeys({
              configPath,
              env: soloEnv,
              loginFile,
              home,
            }),
        stepUps: deadline.expired() ? null : await scanStepUps({ configPath, env: soloEnv }),
        containerKinds: deadline.expired() ? null : await scanContainerKinds({ configPath }),
        containerUse: soloUse.get(opts.configDir) ?? [],
        containerHealth,
        arm: resolveCredentialArm(soloEnv),
        token: credential.token,
        leased: credential.leased,
        deadline,
        envLabel: "the environment",
        fetchFn,
        inContainer,
        configPath,
        rootConfig,
        dataBase,
        env: soloEnv,
        secrets: soloStore,
        git,
      }),
    );
  }

  deadline.cancel();
  return buildDoctorReport(checks, tenants);
}

const STATE_MARK: Record<CheckState, string> = { ok: "✓", warn: "!", fail: "✗", unknown: "?" };

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ["[phoebe] doctor"];
  for (const check of report.checks) {
    lines.push(`  ${STATE_MARK[check.state]} ${check.id.padEnd(11)} ${check.detail}`);
  }
  if (report.tenants.length > 0) {
    lines.push("tenants:");
    for (const tenant of report.tenants) {
      lines.push(`  ${tenant.path}${tenant.slug !== null ? `  (${tenant.slug})` : ""}`);
      for (const check of tenant.checks) {
        lines.push(`      ${STATE_MARK[check.state]} ${check.id.padEnd(6)} ${check.detail}`);
      }
    }
  }
  const failing =
    report.checks.filter((c) => c.state === "fail").length +
    report.tenants.flatMap((t) => t.checks).filter((c) => c.state === "fail").length;
  lines.push(
    report.ok ? "healthy: no failing checks." : `${failing} failing check(s) — see above.`,
  );
  return lines.join("\n");
}

const DOCTOR_HELP_TEXT = `phoebe doctor — deployment health checks (report-only)

Usage:
  phoebe doctor [--json]

Checks: cli version vs npm latest; engine pin vs latest release (+ the commit
actually materialized); root config loads; engine repo reachable with GH_TOKEN;
crash-loop/quarantine state (are you silently on last-known-good?); supervisor
liveness (in-container only); launcher version vs the engine's minBootstrap floor
(a floor violation deadlocks the deployment — not the same as being merely stale).
In workspace mode every tenant is swept — token present the way its child reads
it, repo reachable with that token, the four workflow labels present in the
repo, no open member of a retired feature left wearing one, every env key a
scheduled work kind declares set in that tenant's .env, the provider key each
scheduled kind's agent signs in with (the var providerEnv names) set, an https
notice URL when the config has a \`notice\` block (nothing is sent to it), a
\`container\` block that Phoebe refuses or cannot run units in yet, a tenant's own
container that cannot be used, with the reason and the fix (on the host this
asks Docker too, and tells a missing network from a stopped container), the
memory and CPU limits of that container beside the most units it can run at once
and its disk use, too little memory for a dependency kind's Renovate source, and
(when the issues prompt is overridden) that it includes the blocker-recording
rule.

A run answers within five minutes; a check that does not finish by then reports
\`?\` (deadline passed) rather than holding the whole report open. The
bootstrapper runs doctor itself — at boot, after a reconcile, on request and
every six hours — and its runs carry each tenant's installation token, so the
repo, labels and stray-member checks are real on App-arm deployments. That
report, with its age, is in \`<data>/state/deployment.json\`; this command prints
and changes nothing.

The full six-permission token probe is scripts/verify-tenant-token.mjs.
Exit code is 1 when any check fails. \`phoebe upgrade\` moves versions;
doctor reports whether the version you are on works.
`;

/** `phoebe doctor` entry. */
export async function runDoctorCli(argv: readonly string[]): Promise<void> {
  let json = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(DOCTOR_HELP_TEXT);
      return;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    throw new Error(`Unknown flag \`${arg}\` for \`phoebe doctor\`. See \`phoebe doctor --help\`.`);
  }
  const report = await runDoctor({ configDir: process.cwd() }, { env: process.env });
  process.stdout.write(json ? `${JSON.stringify(report)}\n` : `${formatDoctorReport(report)}\n`);
  if (!report.ok) process.exitCode = 1;
}
