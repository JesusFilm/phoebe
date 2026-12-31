import type { ContainerOutage } from "./container-outage.ts";
import type { CredentialArm } from "./credential-arm.ts";
import type { ConfigEditValue } from "./config-edit.ts";
import type { DoctorSection } from "./doctor.ts";
import type { TenantEffectiveConfig } from "./effective-config.ts";
import type { PipelineSource, PipelineState, WedgedVerdict } from "./pipeline-state.ts";
import type { FleetStop, RemoteReport } from "./remote-protocol.ts";
import type { SecretsSection } from "./secrets.ts";
import type { StatusSnapshot } from "./status-snapshot.ts";
import type { CellSpend } from "./spend.ts";
import type { HistorySummary } from "./unit-record.ts";

/** The report shape this engine writes. Bump on a breaking change, never on an addition. */
export const DEPLOYMENT_SCHEMA = 1;

/** Which supervision arm the deployment runs: the root is the tenant, or a tree of them. */
export type DeploymentArm = "solo" | "workspace";

/**
 * The kind of machine a deployment runs on, as far as its bootstrapper can tell
 * from inside the container: the kernel it sees. A WSL2 kernel is `wsl` whether
 * the daemon is Docker Desktop's or a distro's own, a LinuxKit kernel is Docker
 * Desktop on a Mac, and `windows` or `macos` outright means the bootstrapper is
 * running on the host itself, with no container at all.
 */
export type HostPlatform = "windows" | "macos" | "linux" | "wsl";

/**
 * Who this deployment is (#505 §3, reshaped by map #690). `name` is the solo
 * tenant's `repoSlug` or the workspace root's directory name; `deploymentId`
 * is the random id minted once onto the data volume (`state/deployment-id`),
 * the one thing a paired client keys a deployment on — a wiped volume is a new
 * deployment, and that is what the companion's `replaced` reason detects.
 */
export type DeploymentIdentity = {
  name: string;
  /** `dep_` and 26 Crockford base32 characters. Absent only on a report older than map #690. */
  deploymentId?: string;
  arm: DeploymentArm;
  /**
   * Where this deployment runs. Optional because a bootstrapper from before it
   * was reported says nothing here, and an addition moves no schema.
   */
  host?: HostPlatform;
};

/** Where a supervised child is in its lifecycle, transients included. */
export type ChildState = "running" | "draining" | "exited";

/** How a child last ended. `signal` is a name (`SIGTERM`), never a number. */
export type ChildExit = { code: number | null; signal: string | null; at: string };

/**
 * One supervised pipeline's child, as the bootstrapper sees it — the process
 * line of the console's two lines per pipeline (#507). The other line is the
 * fleet cell's `state`, which comes from the snapshot rather than from here.
 */
export type ChildLiveness = {
  /** `<tenantId>#<pipeline>` — the key every section uses for a pipeline. */
  id: string;
  state: ChildState;
  /** When it entered `state`: running since, draining since, exited at. */
  since: string;
  /**
   * How many times this pipeline's child has died on its own since the container
   * booted. Counted at the death, so a child inside its respawn backoff already
   * shows the death that is about to bring it back.
   */
  restarts: number;
  /** Its last self-death was fast enough to count as a crash-loop tick (#401). */
  crashLooping: boolean;
  lastExit: ChildExit | null;
  /**
   * When this child last reported a completed loop pass over IPC — the clock the
   * `no-pass` wedged clause reads.
   *
   * **Never render it as an age.** The report is rewritten when something
   * changes, not once per pass, so a healthy idle pipeline's `lastPassAt`
   * deliberately goes stale between writes. The only published form of the pass
   * clock is `noPassForMs` inside a wedged verdict, which is stamped at the
   * moment the verdict is taken.
   */
  lastPassAt: string | null;
};

/** The crash-loop guard's record, as it stands (bootstrap/crash-loop.ts). */
export type CrashLoopRecord = {
  lastGoodSha: string | null;
  failingSha: string | null;
  failureCount: number;
};

/**
 * Is the bootstrapper relaunching the fleet onto a different engine, and why?
 *
 * `lastEditId` is the id of the last config edit this deployment applied to its
 * own root config (#503, #536) — the thread a console pulls to get from "my edit
 * was written" to "and here is what the deployment did about it". It is on the
 * reconcile section rather than beside the config section because that is the
 * question it answers: an edit's receipt ends at `written`, and what happened
 * next is a reconcile. Absent until this deployment has applied one.
 */
export type ReconcileState =
  | { phase: "idle"; since: string; lastEditId?: string }
  | { phase: "reconciling"; reason: "config" | "ref"; since: string; lastEditId?: string };

/** The global concurrency broker's numbers (#407): the cap and what is against it. */
export type SlotReport = {
  capacity: number;
  inUse: number;
  waiting: number;
  /** Over-cap grants outstanding fleet-wide — the slot floor's breach, bounded. */
  overGranted: number;
  floorBudget: number;
};

/** What the bootstrapper itself is doing. */
export type BootstrapperReport = {
  /** The engine ref as the config names it; `"local"` for a mounted engine. */
  engineRef: string | null;
  /** The commit actually running. Null for a local mount — there is nothing to name. */
  engineSha: string | null;
  /**
   * The commit this launch is running away from, when it is a crash-loop
   * fallback: the deployment is deliberately behind its own config, and that is
   * worth saying out loud.
   */
  quarantinedSha: string | null;
  crashLoop: CrashLoopRecord;
  reconcile: ReconcileState;
  /** One entry per supervised pipeline, keyed the same as the fleet's cells. */
  children: ChildLiveness[];
  slots: SlotReport;
  /**
   * The fleet is held down by a paired device (map #690): every pipeline
   * drained, nothing respawned until a start. Null while it runs; absent on a
   * report from a bootstrapper that predates the verb, which a reader treats
   * as running. An addition, so it does not move {@link DEPLOYMENT_SCHEMA}.
   */
  stopped?: FleetStop | null;
  /**
   * How forwarding unit records to an OpenTelemetry collector is going (#993).
   * Null when forwarding is off; absent on a report from a bootstrapper that
   * predates it. An addition, so it does not move {@link DEPLOYMENT_SCHEMA}.
   */
  telemetry?: TelemetryReport | null;
  updatedAt: string;
};

/**
 * The bootstrapper's OTLP forwarding counters since it started (#993). Counts
 * only: nothing is queued, so a dropped trace is gone and counted here.
 */
export type TelemetryReport = {
  /** Traces the collector took whole. */
  sent: number;
  /** Traces given up on: refused, partly rejected, or still failing after the one retry. */
  dropped: number;
  /**
   * Why the latest send failed, cleared by the next one that succeeds. Non-null
   * means every send since the last delivery has failed.
   */
  lastError: string | null;
  lastSentAt: string | null;
};

/**
 * Tenant-level facts, as `phoebe list` shows them. They repeat across the cells
 * of one tenant on purpose: a console's row is the (tenant × pipeline) cell, and
 * a reader that had to join two tables to draw one row would be recomputing.
 */
export type TenantFacts = {
  /** The tenant's normalized config dir — its reconcile identity. */
  id: string;
  /** `owner/repo` when discovery recovered it; null otherwise. */
  slug: string | null;
  /** Display path: the tenant directory. */
  path: string;
  /** Discovery or enumeration would skip this tenant now; its children may still run. */
  held: boolean;
  /** Why it is held — the discovery error itself. Null when it is not. */
  reason: string | null;
  configValid: boolean;
  envPresent: boolean;
  retainedData: boolean;
  arm: CredentialArm;
  /**
   * Why the tenant's own container cannot be used, or null when its engines are
   * connected to it. Absent for a tenant without one, and until one of the
   * tenant's engines has said. An addition, so it does not move
   * {@link DEPLOYMENT_SCHEMA}.
   */
  container?: ContainerOutage | null;
};

/** One (tenant × pipeline) cell: the fleet matrix, one row per entry. */
export type FleetCell = {
  /** `<tenantId>#<pipeline>`. */
  id: string;
  tenant: TenantFacts;
  /** The pipeline's name within its tenant. */
  pipeline: string;
  source: PipelineSource;
  /** The pipeline's hot off-switch. False for a cell that was not enumerated. */
  disabled: boolean;
  /** The declared `concurrency` — the N in `working k/N`; null when unknown. */
  concurrency: number | null;
  /** Derived from the snapshot below, once, here. */
  state: PipelineState;
  /** Derived here too, and widened by the pass clock the bootstrapper holds. */
  wedged: WedgedVerdict;
  /** The raw `status.json` as the engine last wrote it; null when there is none. */
  snapshot: StatusSnapshot | null;
  /**
   * This pipeline's unit history, summed (#929). Counts and sums only, so the
   * report stays a bounded set of current facts. Absent on a report from a
   * bootstrapper that predates it, which a reader states as "not reported"
   * rather than as "no units"; an addition, so it does not move
   * {@link DEPLOYMENT_SCHEMA}.
   */
  history?: HistorySummary;
  /**
   * The spend limits on this cell (#990): the ceiling holding it, if one does,
   * and the warning limits it has reached. Present only on a live cell that a
   * tenant or pipeline `spend` block covers. An addition, so it does not move
   * {@link DEPLOYMENT_SCHEMA}.
   */
  spend?: CellSpend;
  /**
   * When this pipeline was last woken (#1133): the moment the bootstrapper sent
   * it a wake. Absent until the first wake since the bootstrapper started. An
   * addition, so it does not move {@link DEPLOYMENT_SCHEMA}.
   */
  lastWakeAt?: string;
  /** Who sent {@link FleetCell.lastWakeAt}'s wake. Present exactly when it is. */
  lastWakeSource?: WakeSource;
  /**
   * The units on this pipeline waiting for a person's answer (#1142), read off
   * its paused-unit files. Absent on a report from a bootstrapper that predates
   * it, and on a cell whose tenant has no state yet. An addition, so it does
   * not move {@link DEPLOYMENT_SCHEMA}.
   */
  paused?: CellPaused;
};

/** How many units wait on a person, and since when. */
export type CellPaused = {
  count: number;
  /** When the longest-waiting question was asked; null when none waits. */
  oldestAskedAt: string | null;
  /**
   * When the latest question was asked; null when none waits. A later value
   * than last time means another unit paused, which is what raises the
   * `needs-input` alert again.
   */
  newestAskedAt: string | null;
};

/**
 * Where a wake came from (#1133): `api` is `POST /api/wake`, `cli` is
 * `phoebe wake`, `answer` is an answer to a paused unit, and `webhook` is a
 * GitHub event.
 */
export type WakeSource = "api" | "cli" | "answer" | "webhook";

export type FleetReport = {
  /**
   * Every tenant this deployment knows about, pipelines or no pipelines. A
   * tenant held before its config was ever readable runs nothing and so fills no
   * cell, and it is exactly the tenant an operator needs to see — so the rows
   * are listed here and the matrix below is what hangs off them.
   */
  tenants: TenantFacts[];
  /** The (tenant × pipeline) matrix, one entry per cell. */
  cells: FleetCell[];
  /**
   * Every cell's unit history summed as one, over the same windows and at the
   * same `asOf` as the cells' own (#929). Absent on an older report, like
   * {@link FleetCell.history}.
   */
  history?: HistorySummary;
  updatedAt: string;
};

/**
 * The remote section (map #690): how this deployment is reached over Tailscale,
 * if at all. Present whether or not a `remote` block exists, because "nothing
 * listens" is a fact a console states rather than infers from a missing key.
 * The shape is `RemoteReport` in remote-protocol.ts.
 */
export type { RemoteReport } from "./remote-protocol.ts";

/**
 * One config edit this deployment applied to its own files and has not seen
 * committed (#503). The ledger itself lives on the data volume
 * (`state/config-edits.json`); the report ships the **live** entries, which is
 * what lets a console say "edits not yet in a commit" without reading the
 * deployment's git.
 *
 * An entry leaves the live set when the file's fingerprint moves by a hand other
 * than the writer's — the operator edited it, or committed it. There is no
 * "mark committed" action and no verb for one.
 */
export type EditLedgerEntry = {
  /** The edit's id, as its receipt carried it. */
  id: string;
  /** The file the value went into, as the deployment names it. */
  file: string;
  /** The dotted path of the leaf that was written. */
  path: string;
  /** What was written. A leaf is a literal; nothing here carries an object. */
  value: ConfigEditValue;
  at: string;
  /** Who asked: the paired session's `pairedAs` or `device:<label>`; absent for a shell run. */
  by?: string;
};

/**
 * The config source a later edit checks itself against (#503). Only the root
 * `phoebe.config.ts` is mounted read-write, so it is the one file a console can
 * ask this deployment to change, and the one file worth fingerprinting here.
 *
 * The fingerprint hashes the file's bytes rather than its stat, because the
 * question it answers is "is this still the text I was shown" — an edit that
 * landed inside one mtime tick would slip past a stat. Null when the file could
 * not be read, which refuses every edit rather than admitting one blind.
 */
export type ConfigSource = {
  path: string;
  /** `sha256:<hex>` over the file's bytes, or null when it could not be read. */
  fingerprint: string | null;
};

/**
 * Section 5 of the report: the effective config, one row per tenant (#501 §5,
 * #502). It rides in every report because it is kilobytes and it moves only when
 * a config does — so any reader of a report can show settings without a second
 * read, and a console and a terminal cannot disagree about what a tenant is
 * configured to do.
 *
 * Each row is what the running engine's own `phoebe config --json` answered for
 * that tenant, verbatim. A tenant whose settings are unknown — held, a file that
 * will not load, an engine that could not be asked — is the error arm of
 * {@link TenantEffectiveConfig}, never a stale resolution kept because it was
 * the last good one.
 *
 * **Bounded, unlike the fleet matrix.** A tenant's tree is a few kilobytes and a
 * workspace declares no ceiling on tenants, so the section is written to a byte
 * budget (bootstrap/config-report.ts): rows are filled in tenant-id order until
 * the budget is spent, and the rest are counted in {@link ConfigReport.omitted}.
 * The tenants left out are read by asking that tenant directly, which is a
 * second read for the rare deployment rather than a megabyte per write for
 * every one.
 */
export type ConfigReport = {
  /** The shape version the engine reported — `EFFECTIVE_CONFIG_VERSION`. */
  version: number;
  root: ConfigSource;
  /** One row per tenant, in tenant-id order, up to the section's byte budget. */
  tenants: TenantEffectiveConfig[];
  /** How many tenants the budget left out. Zero for every ordinary deployment. */
  omitted: number;
  updatedAt: string;
};

/** The whole report. One file, one model, every reader. */
export type DeploymentReport = {
  schema: number;
  identity: DeploymentIdentity;
  bootstrapper: BootstrapperReport;
  remote: RemoteReport;
  fleet: FleetReport;
  /**
   * What the last `phoebe doctor` run found, with its age (#507 §4). The
   * bootstrapper spawns those runs; a manual `phoebe doctor` prints and touches
   * nothing here.
   */
  doctor: DoctorSection;
  /**
   * Config edits applied here and not yet in a commit (#503). Absent until the
   * writer that keeps the ledger lands (#547); an addition, so it does not move
   * {@link DEPLOYMENT_SCHEMA}, and a reader treats absence as "none known"
   * rather than as "none".
   */
  edits?: EditLedgerEntry[];
  /**
   * Every tenant's effective config, as the running engine computed it (#502,
   * #535). Absent until the bootstrapper that embeds the engine's answer lands
   * (#535), and absent from a deployment running an engine older than that; an
   * addition, so it does not move {@link DEPLOYMENT_SCHEMA}, and a reader treats
   * absence as "this deployment did not report its settings", never as "this
   * deployment has none".
   */
  config?: ConfigReport;
  /**
   * Which secrets each tenant has and where they come from (#504, #550) —
   * presence and provenance, never a value. Absent on a report from a
   * deployment that predates the section, which a reader treats as "not
   * known" rather than as "this tenant has no secrets".
   */
  secrets?: SecretsSection;
  /** When any section last moved. */
  updatedAt: string;
};
