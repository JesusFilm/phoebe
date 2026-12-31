import { DEPLOYMENT_SCHEMA } from "phoebe-agent/contracts";
import type {
  AlertMessage,
  ChildLiveness,
  ContainerAlertFacts,
  DeploymentReport,
  FleetCell,
  LocalAlertEvent,
  LocalReportEvent,
  NotifiedAlerts,
  PipelineAlertFacts,
  Reachability,
  RemoteAlertEvent,
  ReportAlertFacts,
  StoredReport,
  TenantEffectiveConfig,
  TenantFacts,
} from "phoebe-agent/contracts";
import {
  alertEdges,
  alertText,
  ALERT_SCHEMA,
  INFORMATIONAL_CONDITIONS,
  nextContainerAlertAt,
} from "phoebe-agent/contracts/alerts";
import { spendCrossingText, spendReleaseText } from "phoebe-agent/contracts/spend";

/** Where the `url` on a local install's alert points: this companion's own page. */
export const COMPANION_ORIGIN = "phoebe://console";

export type CompanionAlertsOptions = {
  /** Injected so a test does not race a clock. */
  clock?: () => Date;
};

/** One remote as the rule reads it: the record's clocks and the supervisor's reading. */
export type RemoteAlertInput = {
  deploymentId: string;
  name: string;
  reachability: Reachability;
  /** The last thing heard, ISO, or null before anything was. */
  lastHeardAt: string | null;
  /** The descriptor's id moved under the stored one. */
  maybeReplaced: boolean;
  report: StoredReport | null;
  /** The map as persisted on the record. */
  notified: NotifiedAlerts;
  /** Has a first evaluation already seeded the map? */
  seeded: boolean;
};

/** What a remote evaluation hands back: the alerts to raise, and the map to persist. */
export type RemoteAlertOutcome = {
  alerts: RemoteAlertEvent[];
  notified: NotifiedAlerts;
  seeded: boolean;
  /**
   * When to evaluate again though nothing new is heard, in ms since the epoch: a
   * tenant's container that is down now becomes an alert then. Null when none does.
   */
  recheckAt: number | null;
};

export type CompanionAlerts = {
  /**
   * One finished local read. Returns the alerts to raise — empty on the read
   * that seeded this install, and empty on every read where nothing moved,
   * which is almost all of them.
   */
  local: (event: LocalReportEvent) => LocalAlertEvent[];
  /**
   * One remote, re-evaluated: on every supervisor emission, and on the clock
   * that carries a dark remote past the five-minute mark. The map comes in off
   * the record and goes back out to be persisted; a blocked remote is handed
   * straight back with nothing raised.
   */
  remote: (input: RemoteAlertInput) => RemoteAlertOutcome;
  /** Forget one install: a removed folder must not leave a count behind. */
  forgetInstall: (dir: string) => void;
  /** Forget one remote: a signed-out or forgotten record must not leave a count behind. */
  forgetRemote: (deploymentId: string) => void;
  /** Subjects — local installs and remote routes — in any raised condition (#524 §4). */
  badge: () => number;
};

type Raised = Map<string, Set<string>>;

/** Where the `url` on a remote's alert points: the remote route's page. */
export function remoteAlertUrl(deploymentId: string): string {
  return `${COMPANION_ORIGIN}/#/r/${encodeURIComponent(deploymentId)}`;
}

export function createCompanionAlerts(options: CompanionAlertsOptions = {}): CompanionAlerts {
  const clock = options.clock ?? (() => new Date());
  const notified = new Map<string, NotifiedAlerts>();
  const raisedLocal: Raised = new Map();
  const raisedRemote: Raised = new Map();

  return {
    remote(input) {
      if (input.reachability === "blocked") {
        return { alerts: [], notified: input.notified, seeded: input.seeded, recheckAt: null };
      }
      const held: NotifiedAlerts = { ...input.notified };
      if (!raisedRemote.has(input.deploymentId)) {
        for (const [key, entry] of Object.entries(held)) {
          mark(raisedRemote, input.deploymentId, key, entry.state);
        }
      }
      const at = clock().toISOString();
      const heardAt = input.lastHeardAt === null ? null : Date.parse(input.lastHeardAt);
      const report = reportFactsOf(input.report);
      const recheckAt = nextContainerAlertAt(report, at);
      const quiet =
        heardAt === null || !Number.isFinite(heardAt)
          ? null
          : Math.max(0, clock().getTime() - heardAt);
      const edges = alertEdges({
        facts: {
          fingerprint: input.deploymentId,
          name: input.name,
          connection: input.reachability,
          quietForMs: input.reachability === "connected" ? null : quiet,
          quietSince:
            input.reachability === "connected" || heardAt === null ? null : input.lastHeardAt,
          maybeReplaced: input.maybeReplaced,
          report,
        },
        notified: held,
        now: at,
      });
      for (const edge of edges) {
        held[edge.key] = { state: edge.state, at, since: edge.since };
        mark(raisedRemote, input.deploymentId, edge.key, edge.state);
      }
      if (!input.seeded) return { alerts: [], notified: held, seeded: true, recheckAt };
      return {
        seeded: true,
        notified: held,
        recheckAt,
        alerts: edges.map((edge) => ({
          type: "alert",
          deploymentId: input.deploymentId,
          at,
          alert: {
            schema: ALERT_SCHEMA,
            kind: "alert",
            condition: edge.condition,
            state: edge.state,
            deployment: { name: input.name, keyFingerprint: input.deploymentId },
            ...(edge.pipeline !== null ? { pipeline: edge.pipeline } : {}),
            ...(edge.tenant !== null ? { tenant: edge.tenant } : {}),
            since: edge.since,
            detail: edge.detail,
            text: alertText({ name: input.name, edge }),
            url: remoteAlertUrl(input.deploymentId),
          } satisfies AlertMessage,
        })),
      };
    },

    forgetRemote(deploymentId) {
      raisedRemote.delete(deploymentId);
    },

    local(event) {
      const seeding = !notified.has(event.install);
      const held = notified.get(event.install) ?? {};
      const at = clock().toISOString();
      const edges = alertEdges({
        facts: {
          fingerprint: event.install,
          name: event.facts.name,
          connection: null,
          quietForMs: null,
          quietSince: null,
          maybeReplaced: false,
          report: reportAlertFacts(event),
        },
        notified: held,
        now: at,
      });
      for (const edge of edges) {
        held[edge.key] = { state: edge.state, at, since: edge.since };
        mark(raisedLocal, event.install, edge.key, edge.state);
      }
      notified.set(event.install, held);
      if (seeding) return [];
      return edges.map((edge) => ({
        type: "alert",
        install: event.install,
        at,
        alert: {
          schema: ALERT_SCHEMA,
          kind: "alert",
          condition: edge.condition,
          state: edge.state,
          deployment: { name: event.facts.name, keyFingerprint: event.install },
          ...(edge.pipeline !== null ? { pipeline: edge.pipeline } : {}),
          ...(edge.tenant !== null ? { tenant: edge.tenant } : {}),
          since: edge.since,
          detail: edge.detail,
          text: alertText({ name: event.facts.name, edge }),
          url: `${COMPANION_ORIGIN}/#/d/${encodeURIComponent(event.install)}`,
        } satisfies AlertMessage,
      }));
    },

    forgetInstall(dir) {
      notified.delete(dir);
      raisedLocal.delete(dir);
    },

    badge: () => raisedLocal.size + raisedRemote.size,
  };
}

function mark(raised: Raised, subject: string, key: string, state: "raised" | "cleared"): void {
  if (informational(key)) return;
  const conditions = raised.get(subject) ?? new Set<string>();
  if (state === "raised") conditions.add(key);
  else conditions.delete(key);
  if (conditions.size === 0) raised.delete(subject);
  else raised.set(subject, conditions);
}

/**
 * One local read, projected onto what the edge rule reads — or null when there
 * is nothing to read, which leaves all three conditions exactly where they were.
 *
 * A report stamped with a schema this build does not know is the same answer as
 * no report. Guessing at fields whose meaning moved is how a companion ends up
 * waking someone at 3 a.m. about a pipeline that is fine.
 */
export function reportAlertFacts(event: LocalReportEvent): ReportAlertFacts | null {
  return reportFactsOf(event.report);
}

/** The same projection off a stored report alone, which is all a remote has. */
export function reportFactsOf(stored: StoredReport | null): ReportAlertFacts | null {
  if (stored === null || stored.schema !== DEPLOYMENT_SCHEMA) return null;
  const body = stored.report;
  if (!isRecord(body)) return null;
  const report = body as unknown as DeploymentReport;

  const children = new Map<string, ChildLiveness>(
    childrenOf(report).map((child) => [child.id, child]),
  );

  return {
    at: stored.receivedAt,
    doctor: "unknown",
    doctorDetail: "",
    pipelines: cellsOf(report).map((cell) => pipelineAlertFacts(cell, children.get(cell.id))),
    containers: containersOf(report),
  };
}

function containersOf(report: DeploymentReport): ContainerAlertFacts[] {
  const tenants: unknown = report.fleet?.tenants;
  if (!Array.isArray(tenants)) return [];
  return (tenants.filter(isRecord) as TenantFacts[]).map(({ id, slug, path, container }) => ({
    tenant: slug ?? path ?? id,
    outage: container ?? (container === null || setsNoContainer(report, slug) ? null : "unknown"),
  }));
}

function setsNoContainer(report: DeploymentReport, slug: string | null): boolean {
  const rows: unknown = report.config?.tenants;
  if (slug === null || !Array.isArray(rows)) return false;
  const row = (rows.filter(isRecord) as TenantEffectiveConfig[]).find(
    ({ tenant }) => tenant === slug,
  );
  if (!isRecord(row?.fields)) return false;
  const block = row.fields["container"];
  return (
    !isRecord(block) ||
    Object.values(block).every((leaf) => !isRecord(leaf) || leaf["value"] === null)
  );
}

function pipelineAlertFacts(cell: FleetCell, child: ChildLiveness | undefined): PipelineAlertFacts {
  const wedged = cell.wedged?.wedged === true;
  const crashLooping = child?.crashLooping === true;
  return {
    pipeline: pipelineName(cell),
    wedged,
    wedgedDetail: wedged ? wedgedDetail(cell) : "",
    crashLooping,
    crashLoopDetail: crashLooping ? `${child?.restarts ?? 0} restart(s)` : "",
    ...spendAlertFacts(cell),
    ...pausedAlertFacts(cell),
  };
}

function informational(key: string): boolean {
  return INFORMATIONAL_CONDITIONS.some(
    (condition) => key === condition || key.startsWith(`${condition}:`),
  );
}

function pausedAlertFacts(cell: FleetCell): Pick<PipelineAlertFacts, "paused"> {
  const paused = isRecord(cell.paused) ? cell.paused : null;
  if (paused === null || typeof paused.count !== "number") return {};
  return {
    paused: {
      count: paused.count,
      newestAskedAt: typeof paused.newestAskedAt === "string" ? paused.newestAskedAt : null,
    },
  };
}

function spendAlertFacts(
  cell: FleetCell,
): Pick<
  PipelineAlertFacts,
  "spendWarning" | "spendWarningDetail" | "spendCeiling" | "spendCeilingDetail"
> {
  const spend = isRecord(cell.spend) ? cell.spend : null;
  const warnings = Array.isArray(spend?.warnings) ? spend.warnings : [];
  const hold = isRecord(spend?.hold) ? spend.hold : null;
  return {
    spendWarning: warnings.length > 0,
    spendWarningDetail: warnings.map((warning) => spendCrossingText(warning)).join("; "),
    spendCeiling: hold !== null,
    spendCeilingDetail:
      hold === null
        ? ""
        : `${spendCrossingText(hold)}, held until about ${spendReleaseText(hold.releaseAt)}`,
  };
}

function pipelineName(cell: FleetCell): string {
  const tenant = cell.tenant?.path ?? cell.tenant?.id ?? null;
  return tenant === null ? cell.id : `${tenant}/${cell.pipeline}`;
}

function wedgedDetail(cell: FleetCell): string {
  const verdict = cell.wedged;
  if (verdict.wedged !== true) return "";
  if (verdict.reason === "no-pass") {
    return `no pass for ${Math.max(Math.floor(verdict.noPassForMs / 60_000), 1)} min`;
  }
  return "a unit is overdue";
}

function cellsOf(report: DeploymentReport): FleetCell[] {
  const fleet = report.fleet;
  if (!isRecord(fleet) || !Array.isArray(fleet.cells)) return [];
  return (fleet.cells.filter(isRecord) as FleetCell[]).filter(
    (cell) => cell.source === "enumerated",
  );
}

function childrenOf(report: DeploymentReport): ChildLiveness[] {
  const bootstrapper = report.bootstrapper;
  if (!isRecord(bootstrapper) || !Array.isArray(bootstrapper.children)) return [];
  return bootstrapper.children.filter(isRecord) as ChildLiveness[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
