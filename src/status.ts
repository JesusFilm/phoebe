import { readFileSync } from "node:fs";
import type {
  ChildLiveness,
  DeploymentReport,
  FleetCell,
  TenantFacts,
} from "./contracts/deployment.ts";
import type { RemoteReport } from "./contracts/remote-protocol.ts";
import type { DoctorReport, DoctorSection } from "./contracts/doctor.ts";
import type { HistorySummary, HistoryWindow } from "./contracts/unit-record.ts";
import {
  spendCrossingText,
  spendReleaseText,
  type SpendCrossing,
  type SpendHold,
} from "./contracts/spend.ts";
import { spendLimitKey, spendLimitPath } from "./spend.ts";
import { REASON_NAMES } from "./container-outage.ts";
import { readContainerTenants, type ContainerTenants } from "./container-tenants.ts";
import { deploymentReportPath } from "../bootstrap/deployment-report.ts";
import type { DeploymentField } from "./config-schema.ts";
import { readDeploymentCommands } from "./deployment-command.ts";
import {
  composeFailureError,
  dockerOnPath,
  findPhoebeService,
  formatResolveFailure,
  isContainerRunning,
  noDockerMessage,
  PHOEBE_SERVICE,
  parseComposePsJson,
  resolveDeploymentCompose,
  runCompose,
  type CommandRunner,
  type ComposePsRow,
  type DeploymentCompose,
} from "./deployment-compose.ts";
import { bootIsMainProcess, isInsideContainer } from "./execution-gate.ts";
import { resolveDataBase } from "./paths.ts";
import { lookAtTenantContainers, type SeenContainer } from "./tenant-container-state.ts";
import { formatAge } from "./pipeline-listing.ts";

export { PHOEBE_SERVICE };

/** Which verb the operator typed. `list` is the deprecated alias (#508 §3). */
export type StatusVerb = "status" | "list";

export type ParsedStatusArgs = {
  help: boolean;
  /** Print `state/deployment.json` verbatim. */
  json: boolean;
  /** Inline the whole doctor table under the doctor line. */
  verbose: boolean;
  /** Exit 1 on anything worth a look — see {@link statusFindings}. */
  check: boolean;
};

export function parseStatusArgs(
  argv: readonly string[],
  verb: StatusVerb = "status",
): ParsedStatusArgs {
  const parsed: ParsedStatusArgs = { help: false, json: false, verbose: false, check: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--verbose") parsed.verbose = true;
    else if (arg === "--check") parsed.check = true;
    else {
      throw new Error(
        `Unknown flag \`${arg}\` for \`phoebe ${verb}\`. See \`phoebe ${verb} --help\`.`,
      );
    }
  }
  return parsed;
}

export const STATUS_HELP_TEXT = `phoebe status — what this deployment is doing, from its own report

Usage:
  phoebe status              The text view (bootstrapper, remote, fleet, history, doctor)
  phoebe status --verbose    ...with a history line per pipeline and doctor's full table
  phoebe status --json       Print state/deployment.json verbatim
  phoebe status --check      Exit 1 when something needs a look

Reads the deployment report the bootstrapper keeps on the data volume and
renders it — every state and verdict in the view is the report's, derived once
there so that this command, the console and the companion cannot disagree.

Run it either side of the container wall. Inside, it reads the file. On the
host it drives the deployment's container/compose.yml and execs itself in the
container, passing flags and exit code through; a container that is not running
is reported before any exec. For tenants with a container of their own it also
asks Docker, and says whether each one is missing, stopped, frozen or out of
memory. --json leaves that out.

--check exits 1 on: a wedged or crash-looping pipeline, a failing doctor check
in the report, a held tenant, a tenant whose own container cannot be used, a
spend ceiling holding a pipeline, no
bootstrapper, or no report. Doctor warnings, spend warning limits and stale
pipeline directories do not trip it.
`;

export const LIST_HELP_TEXT = `phoebe list — deprecated alias for the fleet section of \`phoebe status\`

Usage:
  phoebe list [--json] [--check] [--verbose]

Prints \`phoebe status\`'s fleet section and nothing else. Every flag behaves as
it does there, --json included: it prints the whole deployment report verbatim.
Use \`phoebe status\`; this alias goes away at the next major.
`;

/** The one-line notice `phoebe list` prints before its output (#508 §3). */
export const LIST_DEPRECATION_NOTICE =
  "[phoebe] `phoebe list` is deprecated: `phoebe status` shows this same fleet section " +
  "plus the bootstrapper, remote and doctor lines. The alias goes away at the next major.";

/** The report as it sits on disk: the parsed object and the bytes it came from. */
export type ReportFile = { raw: string; report: DeploymentReport };

/**
 * Read the report, or null when there is none. The raw text is kept because
 * `--json` prints the file rather than a re-serialization of it.
 *
 * An unreadable file is null too, and for the same reason a missing one is: both
 * mean this command has nothing to render, and the header it prints instead says
 * so. A parse failure throws — a file that exists but is not a report is a fault
 * worth a non-zero exit, not a deployment state.
 */
export function readReportFile(
  path: string,
  read: (target: string) => string = (target) => readFileSync(target, "utf8"),
): ReportFile | null {
  let raw: string;
  try {
    raw = read(path);
  } catch {
    return null;
  }
  return { raw, report: JSON.parse(raw) as DeploymentReport };
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function sinceOf(stamp: string, now: number): string {
  const at = Date.parse(stamp);
  return Number.isFinite(at) ? formatAge(now - at) : "unknown";
}

function ageOf(stamp: string, now: number): string {
  const since = sinceOf(stamp, now);
  return since === "unknown" ? since : `${since} ago`;
}

/**
 * The bootstrapper line: which engine is running, whether it is the one the
 * config names, whether a relaunch is under way, and how old the report is
 * (#508 §2). The report age is dropped when the header above already carries it
 * — a bootstrapper that is not running has one age, not two.
 */
export function formatBootstrapperLine(
  report: DeploymentReport,
  opts: { now: number; withReportAge: boolean },
): string {
  const { bootstrapper } = report;
  const ref = bootstrapper.engineRef ?? "unknown ref";
  const sha = bootstrapper.engineSha === null ? null : shortSha(bootstrapper.engineSha);
  const parts = [`engine ${ref}${sha === null ? "" : ` → ${sha}`}`];
  if (bootstrapper.quarantinedSha !== null) {
    parts.push(`quarantined (avoiding ${shortSha(bootstrapper.quarantinedSha)})`);
  } else if (bootstrapper.crashLoop.failingSha !== null) {
    parts.push(
      `crash-loop (${shortSha(bootstrapper.crashLoop.failingSha)} ×${bootstrapper.crashLoop.failureCount})`,
    );
  }
  if (bootstrapper.reconcile.phase === "reconciling") {
    parts.push(`reconciling (${bootstrapper.reconcile.reason})`);
  }
  parts.push(`slots ${bootstrapper.slots.inUse}/${bootstrapper.slots.capacity}`);
  if (opts.withReportAge) parts.push(`report ${ageOf(report.updatedAt, opts.now)}`);
  return `[phoebe] bootstrapper  ${parts.join("  ")}`;
}

/**
 * The remote line, or null when this deployment has no `remote` block (map
 * #690). Facts only: the arm, the tailnet URL once the deployment learned it,
 * how many devices are paired, and the one flag worth a word on this line —
 * whether the sessions file moved under the bootstrapper. Whether a device can
 * reach it is the companion's own reading, not the deployment's.
 */
export function formatRemoteLine(remote: RemoteReport | undefined, now: number): string | null {
  if (remote === undefined || !remote.configured) return null;
  const parts = [`${remote.arm ?? "?"} arm`];
  parts.push(remote.url ?? "no tailnet URL yet");
  const { active, expired } = remote.sessions;
  const devices = `${active} device${active === 1 ? "" : "s"} paired`;
  parts.push(expired > 0 ? `${devices} (${expired} expired)` : devices);
  if (remote.tampered) parts.push("sessions file tampered — see doctor");
  parts.push(`updated ${ageOf(remote.updatedAt, now)}`);
  return `[phoebe] remote        ${parts.join("  ")}`;
}

function formatHealthColumns(tenant: TenantFacts): string {
  const flag = (label: string, on: boolean): string => `${on ? "✓" : "✗"} ${label}`;
  return (
    `${flag("config", tenant.configValid)}  ${flag("env", tenant.envPresent)}  ` +
    `${flag("data", tenant.retainedData)}  arm: ${tenant.arm}`
  );
}

function formatTenantRow(tenant: TenantFacts): string {
  const slugSuffix = tenant.slug !== null ? `  (${tenant.slug})` : "";
  const held = `held — ${tenant.reason ?? "held"}`;
  const detail = !tenant.held
    ? formatHealthColumns(tenant)
    : tenant.slug !== null
      ? `${held}  ${formatHealthColumns(tenant)}`
      : held;
  return `  ${tenant.path}${slugSuffix}\n      ${detail}`;
}

/** Why a tenant's own container cannot be used, and the fix (#1318). None when it can be. */
export function formatContainerLines({ container }: TenantFacts, now: number): string[] {
  if (container === undefined || container === null) return [];
  const { reason, problem, fix, since } = container;
  return [
    `container: ${REASON_NAMES[reason]} for ${sinceOf(since, now)}. ${problem}`,
    `fix: ${fix}`,
  ];
}

function formatCellMark(cell: FleetCell): string {
  if (cell.source === "stale") return "  (stale)";
  if (cell.source === "disk") return "  (from disk)";
  return cell.disabled ? "  (disabled)" : "";
}

/**
 * The process line — the bootstrapper's half of a pipeline (#507 §2): is there a
 * child, since when, and what it has been doing to itself. A cell with no child
 * entry is not supervised by this bootstrapper at all, which is the honest thing
 * to say about a stale or on-disk cell.
 */
export function formatProcessLine(child: ChildLiveness | undefined, now: number): string {
  if (child === undefined) return "not supervised";
  const parts: string[] = [];
  if (child.state === "exited") {
    const exit = child.lastExit;
    const how =
      exit === null
        ? "exited"
        : exit.signal !== null
          ? `exited on ${exit.signal}`
          : `exited (code ${exit.code ?? "unknown"})`;
    parts.push(`${how} ${ageOf(child.since, now)}`);
  } else {
    parts.push(`${child.state} ${sinceOf(child.since, now)}`);
  }
  if (child.restarts > 0) {
    parts.push(`${child.restarts} restart${child.restarts === 1 ? "" : "s"}`);
  }
  if (child.crashLooping) parts.push("crash-looping");
  return parts.join(", ");
}

/**
 * The state line — what the pipeline's own snapshot last said, as the report
 * derived it, with the wedged verdict beside it. `k/N` counts the units the
 * snapshot carries against the pipeline's declared concurrency; nothing here
 * re-derives the state or the verdict.
 *
 * The wedged detail names the clause, and for the pass clause the silence the
 * report stamped. `lastPassAt` itself is never shown as an age (#507 §3): the
 * file is not rewritten per pass, so between writes it is deliberately stale.
 */
export function formatStateLine(cell: FleetCell): string {
  const parts: string[] = [];
  if (cell.state === "working") {
    const units = cell.snapshot?.currentUnits ?? [];
    const capacity =
      cell.concurrency !== null ? `${units.length}/${cell.concurrency}` : String(units.length);
    const refs = units.map((current) => `${current.unit.kind} ${current.unit.id}`).join(", ");
    parts.push(`working ${capacity}${refs.length > 0 ? ` ${refs}` : ""}`);
  } else {
    parts.push(cell.state);
  }
  if (cell.wedged.wedged) {
    parts.push(
      cell.wedged.reason === "unit-overdue"
        ? "wedged? unit past its budget"
        : `wedged? no pass for ${formatAge(cell.wedged.noPassForMs)}`,
    );
  }
  return parts.join("  ");
}

/** `2026-05-05 21:00 UTC (in 21h)`: when a hold should let go, to the minute. */
export function formatReleaseAt(stamp: string, now: number): string {
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return spendReleaseText(stamp);
  return `${spendReleaseText(stamp)} (in ${formatAge(at - now)})`;
}

function formatCrossing(
  crossing: SpendCrossing,
  level: "warn" | "ceiling",
  pipeline: string,
): string {
  const path = spendLimitPath(
    crossing.scope,
    level,
    spendLimitKey(crossing.measure, crossing.window),
    pipeline,
  );
  return `${spendCrossingText(crossing)} (${path})`;
}

/**
 * The spend lines under a pipeline (#991): the ceiling holding it, which reads
 * "held until about", and a line for each warning limit it has reached. None
 * for a cell no limit covers or whose spend is under every limit.
 */
export function formatSpendLines(cell: FleetCell, now: number): string[] {
  const spend = cell.spend;
  if (spend === undefined) return [];
  const lines: string[] = [];
  if (spend.hold !== null) lines.push(formatHoldLine(spend.hold, cell.pipeline, now));
  for (const warning of spend.warnings) {
    lines.push(`spend warning: ${formatCrossing(warning, "warn", cell.pipeline)}`);
  }
  return lines;
}

function formatHoldLine(hold: SpendHold, pipeline: string, now: number): string {
  return (
    `spend ceiling: ${formatCrossing(hold, "ceiling", pipeline)}; held until about ` +
    `${formatReleaseAt(hold.releaseAt, now)}, or until a config edit raises or removes it`
  );
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/**
 * One history window in a line: the units, the ones that did not complete, and
 * the cost by basis (#918 §3). API spend and the subscription estimate are
 * printed side by side and never added: one was billed, the other is a list
 * price. A window whose units reported no cost at all says so, rather than
 * printing a zero that reads as "free".
 */
export function formatHistoryWindow(window: HistoryWindow): string {
  const counts = [`${window.units} unit${window.units === 1 ? "" : "s"}`];
  if (window.outcomes.unproductive > 0) {
    counts.push(`${window.outcomes.unproductive} unproductive`);
  }
  if (window.outcomes.failed > 0) counts.push(`${window.outcomes.failed} failed`);
  if (window.outcomes["timed-out"] > 0) counts.push(`${window.outcomes["timed-out"]} timed out`);
  if (window.outcomes.abandoned > 0) counts.push(`${window.outcomes.abandoned} abandoned`);
  const parts = [counts.join(", ")];
  const costs: string[] = [];
  if (window.costUsd.api > 0) costs.push(`${usd(window.costUsd.api)} api`);
  if (window.costUsd.subscriptionEstimate > 0) {
    costs.push(`${usd(window.costUsd.subscriptionEstimate)} est.`);
  }
  if (costs.length > 0) parts.push(costs.join(" + "));
  else if (window.units > 0 && window.unitsWithoutCost === window.units) parts.push("tokens only");
  return parts.join("  ");
}

function formatHistorySummary(history: HistorySummary): string {
  return `24h  ${formatHistoryWindow(history.last24h)}`;
}

/**
 * The deployment's history line (#929), or null for a report written before the
 * bootstrapper summed history — absent is "not reported", and printing zeros
 * for it would say the deployment did nothing.
 */
export function formatHistoryLine(history: HistorySummary | undefined): string | null {
  if (history === undefined) return null;
  return `[phoebe] history       ${formatHistorySummary(history)}`;
}

function childrenById(report: DeploymentReport): Map<string, ChildLiveness> {
  return new Map(report.bootstrapper.children.map((child) => [child.id, child]));
}

/** When the pipeline was last woken and by what (#1133), or null when it has not been. */
export function formatWakeLine(cell: FleetCell, now: number): string | null {
  if (cell.lastWakeAt === undefined) return null;
  const source = cell.lastWakeSource === undefined ? "" : ` (${cell.lastWakeSource})`;
  return `last wake ${ageOf(cell.lastWakeAt, now)}${source}`;
}

/**
 * The fleet section: every tenant's row, and under it two lines per pipeline —
 * the process line and the state line (#507 §2). This is the whole of what
 * `phoebe list` prints, which is what makes it an alias rather than a second
 * reader.
 */
export function formatFleetSection(
  report: DeploymentReport,
  now: number,
  opts: { verbose?: boolean } = {},
): string {
  const { fleet } = report;
  const children = childrenById(report);
  const header =
    `[phoebe] fleet         ${fleet.tenants.length} tenant(s), ${fleet.cells.length} pipeline(s)` +
    `  updated ${ageOf(fleet.updatedAt, now)}`;
  const lines: string[] = [header];
  if (fleet.tenants.length === 0) {
    lines.push("  (no tenants — nothing declared here)");
    return lines.join("\n");
  }
  for (const tenant of fleet.tenants) {
    lines.push(formatTenantRow(tenant));
    for (const line of formatContainerLines(tenant, now)) lines.push(`      ${line}`);
    const cells = fleet.cells.filter((cell) => cell.tenant.id === tenant.id);
    const [outOfDate] = cells.flatMap(({ source, snapshot }) =>
      source === "stale" ? [] : (snapshot?.containerOutOfDate ?? []),
    );
    if (outOfDate !== undefined) lines.push(`      container: ${outOfDate}`);
    const width = Math.max(0, ...cells.map((cell) => cell.pipeline.length));
    for (const cell of cells) {
      lines.push(
        `        ${cell.pipeline.padEnd(width)}  ${formatProcessLine(children.get(cell.id), now)}` +
          formatCellMark(cell),
      );
      lines.push(`        ${" ".repeat(width)}  ${formatStateLine(cell)}`);
      for (const line of formatSpendLines(cell, now)) {
        lines.push(`        ${" ".repeat(width)}  ${line}`);
      }
      const wake = formatWakeLine(cell, now);
      if (wake !== null) lines.push(`        ${" ".repeat(width)}  ${wake}`);
      if (opts.verbose === true && cell.history !== undefined) {
        lines.push(`        ${" ".repeat(width)}  history ${formatHistorySummary(cell.history)}`);
      }
    }
  }
  return lines.join("\n");
}

/**
 * Doctor in one line: the counts and their age, or that a run is in flight, or
 * that the bootstrapper has never run one. "Never run" is a fact about this
 * deployment, not a verdict about its health.
 */
export function formatDoctorLine(section: DoctorSection | undefined, now: number): string {
  const prefix = "[phoebe] doctor        ";
  if (section === undefined) return `${prefix}never run`;
  if (section.running !== undefined) {
    return `${prefix}running ${sinceOf(section.running.since, now)} (${section.running.trigger})`;
  }
  if (section.report === null || section.at === null) return `${prefix}never run`;
  const report = section.report;
  const checks = [...report.checks, ...report.tenants.flatMap((tenant) => tenant.checks)];
  const count = (state: string): number => checks.filter((check) => check.state === state).length;
  const fails = count("fail");
  const warns = count("warn");
  const verdict = fails === 0 && warns === 0 ? "healthy" : `${fails} fail, ${warns} warn`;
  const parts = [`${verdict} — ${ageOf(section.at, now)} (${section.trigger})`];
  if (section.lastAttempt !== undefined) {
    parts.push(`last attempt ${section.lastAttempt.outcome} ${ageOf(section.lastAttempt.at, now)}`);
  }
  return `${prefix}${parts.join("  ")}`;
}

/** The header that states a bootstrapper which is not running (#508 §4). */
export function formatDarkHeader(report: DeploymentReport, now: number): string {
  return `[phoebe] bootstrapper not running; last report ${ageOf(report.updatedAt, now)}`;
}

/** What `status` says when the volume carries no report at all (#508 §4). */
export const NO_REPORT_MESSAGE =
  "[phoebe] no deployment report: the bootstrapper has not booted on this volume.";

export type StatusView = {
  report: DeploymentReport;
  now: number;
  /** Is `phoebe boot` the container's main process? */
  bootAlive: boolean;
  /** `list` prints the fleet section alone. */
  section: "all" | "fleet";
  verbose: boolean;
  /** Doctor's own table, for `--verbose`. Injected so this stays a pure render. */
  doctorTable?: (report: DoctorReport) => string;
};

/**
 * The whole text view, in the priority order #508 §2 fixes: what the
 * bootstrapper is doing, then the remote line, then the fleet and its history
 * line (#929), then doctor. Priority order is the point — an operator reads
 * down until something is wrong and stops.
 */
export function formatStatusReport(view: StatusView): string {
  const { report, now } = view;
  const lines: string[] = [];
  if (!view.bootAlive) lines.push(formatDarkHeader(report, now));
  if (view.section === "fleet") {
    lines.push(formatFleetSection(report, now));
    return lines.join("\n");
  }
  lines.push(formatBootstrapperLine(report, { now, withReportAge: view.bootAlive }));
  const remote = formatRemoteLine(report.remote, now);
  if (remote !== null) lines.push(remote);
  lines.push(formatFleetSection(report, now, { verbose: view.verbose }));
  const history = formatHistoryLine(report.fleet.history);
  if (history !== null) lines.push(history);
  lines.push(formatDoctorLine(report.doctor, now));
  if (view.verbose && report.doctor?.report != null && view.doctorTable !== undefined) {
    lines.push(
      view
        .doctorTable(report.doctor.report)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    );
  }
  return lines.join("\n");
}

/**
 * Everything `--check` exits 1 for, named (#508 §5). One list, so a host cron
 * and the console agree on "needs a look": a wedged pipeline, a crash-looping
 * one, a failing doctor check in the cached report, a held tenant, a tenant
 * whose own container cannot be used (#1318), a
 * spend ceiling holding a pipeline (#991), a bootstrapper that is not running,
 * or no report at all. Doctor *warnings*, spend warning limits and stale
 * pipeline directories are deliberately not here — neither is a thing to
 * wake anyone for.
 */
export function statusFindings(opts: {
  report: DeploymentReport | null;
  bootAlive: boolean;
}): string[] {
  if (opts.report === null) return ["no deployment report"];
  const findings: string[] = [];
  if (!opts.bootAlive) findings.push("bootstrapper not running");
  for (const cell of opts.report.fleet.cells) {
    if (cell.wedged.wedged) findings.push(`wedged: ${cell.id} (${cell.wedged.reason})`);
  }
  for (const child of opts.report.bootstrapper.children) {
    if (child.crashLooping) findings.push(`crash-looping: ${child.id}`);
  }
  const doctor = opts.report.doctor;
  if (doctor?.report != null && !doctor.report.ok) findings.push("doctor: failing check(s)");
  for (const tenant of opts.report.fleet.tenants) {
    if (tenant.held) findings.push(`held tenant: ${tenant.path}`);
    if (tenant.container) {
      findings.push(`container of ${tenant.path}: ${REASON_NAMES[tenant.container.reason]}`);
    }
  }
  for (const cell of opts.report.fleet.cells) {
    const hold = cell.spend?.hold ?? null;
    if (hold !== null) {
      findings.push(`spend ceiling: ${cell.id} (held until about ${hold.releaseAt})`);
    }
  }
  return findings;
}

type StatusIo = {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
};

export type StatusDeps = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  inContainer?: boolean;
  /** Is `phoebe boot` PID 1? Only consulted on the in-container arm. */
  bootAlive?: boolean;
  /** Reads `state/deployment.json`; throwing means "no report". */
  readReport?: (path: string) => string;
  runner?: CommandRunner;
  dockerAvailable?: boolean;
  exists?: (path: string) => boolean;
  /** The `deployment` block, when the config carries one (#261). */
  deploymentCommands?: DeploymentField;
  /** The tenants with a container of their own. Without it, Docker is not asked about any. */
  containerTenants?: () => Promise<ContainerTenants>;
  now?: number;
  io?: Partial<StatusIo>;
};

function statusIo(deps: StatusDeps | undefined): StatusIo {
  return {
    stdout: deps?.io?.stdout ?? ((text) => process.stdout.write(text)),
    stderr: deps?.io?.stderr ?? ((line) => process.stderr.write(`${line}\n`)),
  };
}

async function loadDoctorTable(): Promise<(report: DoctorReport) => string> {
  const { formatDoctorReport } = await import("./doctor.ts");
  return (report) => formatDoctorReport(report);
}

/**
 * The in-container arm: read the file, render it, and answer `--check`. The one
 * live question it asks is whether `phoebe boot` is still the container's main
 * process — everything else in the view is the report's.
 */
export async function runStatusInContainer(opts: {
  parsed: ParsedStatusArgs;
  verb: StatusVerb;
  deps?: StatusDeps;
}): Promise<number> {
  const deps = opts.deps;
  const io = statusIo(deps);
  const now = deps?.now ?? Date.now();
  const path = deploymentReportPath(resolveDataBase(deps?.env ?? process.env));
  const file =
    deps?.readReport !== undefined ? readReportFile(path, deps.readReport) : readReportFile(path);
  const bootAlive = deps?.bootAlive ?? bootIsMainProcess();

  if (file === null) {
    if (opts.parsed.json) {
      throw new Error(
        "No deployment report to print: the bootstrapper has not booted on this volume, " +
          `so there is no ${path}.`,
      );
    }
    io.stdout(`${NO_REPORT_MESSAGE}\n`);
    return opts.parsed.check ? 1 : 0;
  }

  if (opts.parsed.json) {
    io.stdout(file.raw.endsWith("\n") ? file.raw : `${file.raw}\n`);
  } else {
    io.stdout(
      `${formatStatusReport({
        report: file.report,
        now,
        bootAlive,
        section: opts.verb === "list" ? "fleet" : "all",
        verbose: opts.parsed.verbose,
        ...(opts.parsed.verbose && opts.verb === "status"
          ? { doctorTable: await loadDoctorTable() }
          : {}),
      })}\n`,
    );
  }

  if (!opts.parsed.check) return 0;
  const findings = statusFindings({ report: file.report, bootAlive });
  if (findings.length === 0) return 0;
  io.stderr(`[phoebe] needs a look: ${findings.join("; ")}`);
  return 1;
}

/** The flags to hand the in-container run, rebuilt rather than forwarded raw. */
export function statusExecArgv(verb: StatusVerb, parsed: ParsedStatusArgs): string[] {
  const argv = ["exec", "-T", PHOEBE_SERVICE, "phoebe", verb];
  if (parsed.json) argv.push("--json");
  if (parsed.verbose) argv.push("--verbose");
  if (parsed.check) argv.push("--check");
  return argv;
}

/** What Compose says about the deployment's containers. */
export async function composePs(
  deployment: DeploymentCompose,
  runner: CommandRunner | undefined,
): Promise<ReturnType<typeof parseComposePsJson>> {
  const result = await runCompose({
    deployment,
    args: ["ps", "-a", "--format", "json"],
    ...(runner !== undefined ? { runner } : {}),
  });
  if (result.code !== 0) throw composeFailureError(result, "ps");
  return parseComposePsJson(result.stdout);
}

/** What the host says when the deployment drives its own runtime (#261). */
export function deploymentBlockMessage(verb: StatusVerb): string {
  return (
    `\`phoebe ${verb}\` reads the deployment report inside the container, and a config with a ` +
    "`deployment` block has no Compose file to exec through. Run it in your own runtime — " +
    `for Docker that is \`docker exec <container> phoebe ${verb}\`.`
  );
}

/** One tenant's own container as Docker has it, with the fix when it does not run (#1318). */
export function formatSeenContainer(slug: string, seen: SeenContainer): string {
  const line = `[phoebe] docker        ${slug}: ${seen.state}`;
  return seen.state === "running" ? line : `${line}. ${seen.problem}\n      fix: ${seen.fix}`;
}

async function showTenantContainers(
  service: ComposePsRow,
  opts: {
    readonly deps: StatusDeps | undefined;
    readonly check: boolean;
    readonly json: boolean;
  },
): Promise<number> {
  const { deps, check, json } = opts;
  const io = statusIo(deps);
  try {
    const { tenants } = (await deps?.containerTenants?.()) ?? { tenants: [] };
    if (tenants.length === 0) return 0;
    const seen = await lookAtTenantContainers({
      service,
      slugs: tenants.map(({ slug }) => slug),
      ...(deps?.runner !== undefined ? { runner: deps.runner } : {}),
    });
    if (!json) {
      for (const [slug, container] of seen) io.stdout(`${formatSeenContainer(slug, container)}\n`);
    }
    const down = [...seen].filter(([, { state }]) => state !== "running");
    if (!check || down.length === 0) return 0;
    const findings = down.map(([slug, { state }]) => `container of ${slug}: ${state}`);
    io.stderr(`[phoebe] needs a look: ${findings.join("; ")}`);
    return 1;
  } catch (error) {
    io.stderr(
      `[phoebe] Docker could not be asked about tenants' containers: ${(error as Error).message}`,
    );
    return 0;
  }
}

/**
 * The host arm (#508 §1): a thin exec, never a second reader. Compose answers
 * "is the container running" before any exec, because a stopped container is a
 * fact about the deployment and not a failure of this command to parse
 * something. The exec inherits stdio, so `--json` reaches the operator's pipe
 * unchanged and the in-container exit code is the one that comes back. Only what
 * Docker knows of tenants' own containers is added here, because nothing inside
 * the container can ask it (#1318).
 */
export async function runStatusOnHost(opts: {
  parsed: ParsedStatusArgs;
  verb: StatusVerb;
  deps?: StatusDeps;
}): Promise<number> {
  const deps = opts.deps;
  const io = statusIo(deps);
  const cwd = deps?.cwd ?? process.cwd();

  if (deps?.deploymentCommands !== undefined) {
    throw new Error(deploymentBlockMessage(opts.verb));
  }
  if (!(deps?.dockerAvailable ?? dockerOnPath())) throw new Error(noDockerMessage(opts.verb));

  const resolved = resolveDeploymentCompose(cwd, deps?.exists);
  if ("kind" in resolved) throw new Error(formatResolveFailure(resolved));

  const service = findPhoebeService(await composePs(resolved, deps?.runner));
  if (service === undefined || !isContainerRunning(service)) {
    io.stdout("[phoebe] container not running — nothing is reading or writing the report.\n");
    io.stderr("Start it with `phoebe start`, then ask again.");
    return 1;
  }

  const result = await runCompose({
    deployment: resolved,
    args: statusExecArgv(opts.verb, opts.parsed),
    inheritStdio: true,
    ...(deps?.runner !== undefined ? { runner: deps.runner } : {}),
  });
  const { json, check } = opts.parsed;
  if (opts.verb !== "status" || (json && !check)) return result.code;
  const shown = await showTenantContainers(service, { deps, check, json });
  return result.code || shown;
}

/**
 * `phoebe status` / `phoebe list`. Picks its arm from the container marker — the
 * same fact doctor's `supervisor` check reads — and sets the exit code from
 * whichever arm ran.
 */
export async function runStatusCli(
  argv: readonly string[],
  verb: StatusVerb = "status",
  deps?: StatusDeps,
): Promise<void> {
  const parsed = parseStatusArgs(argv, verb);
  const io = statusIo(deps);
  if (parsed.help) {
    io.stdout(verb === "list" ? LIST_HELP_TEXT : STATUS_HELP_TEXT);
    return;
  }
  if (verb === "list") io.stderr(LIST_DEPRECATION_NOTICE);

  const inContainer = deps?.inContainer ?? isInsideContainer();
  const code = inContainer
    ? await runStatusInContainer({ parsed, verb, ...(deps !== undefined ? { deps } : {}) })
    : await runStatusOnHost({
        parsed,
        verb,
        deps: {
          containerTenants: () => readContainerTenants(deps?.cwd ?? process.cwd()),
          ...deps,
          ...(deps?.deploymentCommands === undefined
            ? await hostDeploymentCommands(deps?.cwd ?? process.cwd())
            : {}),
        },
      });
  if (code !== 0) process.exitCode = code;
}

async function hostDeploymentCommands(
  cwd: string,
): Promise<{ deploymentCommands?: DeploymentField }> {
  const commands = await readDeploymentCommands(cwd);
  return commands !== undefined ? { deploymentCommands: commands } : {};
}
