import { useState, type ReactNode } from "react";
import type { EditReceipt } from "phoebe-agent/contracts";
import { ContainerOutages, type ContainerFix } from "./container-outage.tsx";
import { age } from "./facts.ts";
import { NeedsALook, PipelineBreakdown, PipelineWeek, WeekCard } from "./history-glance.tsx";
import { spendViewOf } from "./spend.ts";
import { HistoryTab } from "./history-tab.tsx";
import type { HistoryReader } from "./history.ts";
import { observerTargetsOf, type ObserveRunner } from "./observer.ts";
import {
  bootstrapperOf,
  cellsOf,
  childrenOf,
  fleetHistoryOf,
  historyOf,
  tenantsOf,
  type ReportReading,
} from "./report.ts";
import type { ConfigReading, ConnectionCard, DeploymentTab } from "./tabs.ts";

export function DeploymentTabPanel({
  tab,
  reading,
  connection,
  config,
  now,
  empty,
  writes = {},
  overview,
  containerFix,
  history,
  onTab,
  frozen = false,
}: {
  tab: DeploymentTab;
  reading: ReportReading;
  connection: ConnectionCard;
  config: ConfigReading | null;
  now: Date;
  empty: ReactNode;
  writes?: { config?: ReactNode; secrets?: ReactNode; doctor?: ReactNode };
  overview?: ReactNode;
  containerFix?: ContainerFix;
  history?: { reader: HistoryReader; scope: string; observe?: ObserveRunner };
  onTab?: (tab: DeploymentTab) => void;
  frozen?: boolean;
}) {
  if (tab === "config") return <ConfigTab config={config} writes={writes.config} />;
  if (tab === "history" && history !== undefined) {
    const records = (
      <HistoryTab
        reader={history.reader}
        scope={history.scope}
        cells={reading.kind === "read" ? cellsOf(reading.report) : []}
        now={now}
        {...(history.observe === undefined || reading.kind !== "read"
          ? {}
          : {
              observer: {
                targets: observerTargetsOf(reading.report),
                run: history.observe,
              },
            })}
      />
    );
    return frozen && reading.kind === "read" ? <div className="greyed">{records}</div> : records;
  }
  if (reading.kind !== "read") {
    return (
      <section>
        <h2>{TAB_HEADINGS[tab]}</h2>
        {reading.kind === "unreadable" ? (
          <p className="refusal">
            This report is stamped schema {reading.schema}, which this console does not know how to
            read. Nothing below it would be true.
          </p>
        ) : (
          empty
        )}
      </section>
    );
  }
  const body = ((): ReactNode => {
    switch (tab) {
      case "overview":
        return (
          <>
            <ContainerOutages
              report={reading.report}
              now={now}
              {...(containerFix === undefined ? {} : { fix: containerFix })}
            />
            <OverviewHistory
              reading={reading}
              now={now}
              {...(history === undefined ? {} : { history })}
              {...(onTab === undefined ? {} : { onHistory: () => onTab("history") })}
            />
            <OverviewTab reading={reading} connection={connection} now={now} />
            {overview}
          </>
        );
      case "pipelines":
        return <PipelinesTab reading={reading} now={now} />;
      case "history":
        return history === undefined ? (
          <section>
            <h2>History</h2>
            <p className="muted">This page has no way to read this deployment's history.</p>
          </section>
        ) : (
          <HistoryTab
            reader={history.reader}
            scope={history.scope}
            cells={cellsOf(reading.report)}
            now={now}
            {...(history.observe === undefined
              ? {}
              : {
                  observer: {
                    targets: observerTargetsOf(reading.report),
                    run: history.observe,
                  },
                })}
          />
        );
      case "doctor":
        return <DoctorTab reading={reading} now={now} writes={writes.doctor} />;
      case "secrets":
        return <SecretsTab writes={writes.secrets} />;
    }
  })();
  return frozen ? <div className="greyed">{body}</div> : body;
}

const TAB_HEADINGS: Record<DeploymentTab, string> = {
  overview: "Overview",
  pipelines: "Pipelines",
  history: "History",
  doctor: "Doctor",
  secrets: "Secrets",
  config: "Config",
};

function OverviewHistory({
  reading,
  now,
  history,
  onHistory,
}: {
  reading: Extract<ReportReading, { kind: "read" }>;
  now: Date;
  history?: { reader: HistoryReader; scope: string };
  onHistory?: () => void;
}) {
  const summary = fleetHistoryOf(reading.report);
  return (
    <>
      <WeekCard summary={summary} now={now} spend={spendViewOf(reading.report)} />
      {summary === null || history === undefined ? null : (
        <NeedsALook
          reader={history.reader}
          scope={history.scope}
          asOf={summary.asOf}
          now={now}
          showTenant={tenantsOf(reading.report).length > 1}
          {...(onHistory === undefined ? {} : { onHistory })}
        />
      )}
    </>
  );
}

function OverviewTab({
  reading,
  connection,
  now,
}: {
  reading: Extract<ReportReading, { kind: "read" }>;
  connection: ConnectionCard;
  now: Date;
}) {
  const report = reading.report;
  const bootstrapper = bootstrapperOf(report);
  const cells = cellsOf(report);
  const tenants = tenantsOf(report);
  const slots = bootstrapper?.slots ?? null;

  return (
    <>
      <section>
        <h2>Connection</h2>
        <p>
          <strong>{connection.arm}</strong> <span className="mono">{connection.detail}</span>
          {connection.link === undefined ? null : (
            <a
              className="chip route-chip"
              href={connection.link.href}
              title={connection.link.title}
            >
              {connection.link.text}
            </a>
          )}
        </p>
        <p className="muted">{connection.note}</p>
      </section>
      <section>
        <h2>Overview</h2>
        <dl className="pairs">
          <Pair label="Name" value={report.identity?.name ?? "unnamed"} />
          <Pair label="Arm" value={report.identity?.arm ?? "unknown"} />
          <Pair
            label="Engine"
            value={`${bootstrapper?.engineRef ?? "unknown ref"}${
              bootstrapper?.engineSha === null || bootstrapper?.engineSha === undefined
                ? ""
                : ` · ${bootstrapper.engineSha}`
            }`}
          />
          {bootstrapper?.quarantinedSha == null ? null : (
            <Pair
              label="Quarantined"
              value={`running away from ${bootstrapper.quarantinedSha} after a crash loop`}
            />
          )}
          <Pair
            label="Reconcile"
            value={
              bootstrapper?.reconcile?.phase === "reconciling"
                ? `relaunching the fleet, ${bootstrapper.reconcile.reason} moved`
                : "idle"
            }
          />
          {slots === null ? null : (
            <Pair
              label="Slots"
              value={`${slots.inUse}/${slots.capacity} in use, ${slots.waiting} waiting`}
            />
          )}
          <Pair
            label="Fleet"
            value={`${tenants.length} tenant(s), ${cells.length} pipeline(s)${
              bootstrapper?.stopped == null
                ? ""
                : ` · stopped by ${bootstrapper.stopped.by} ${age(bootstrapper.stopped.at, now)} ago`
            }`}
          />
          {bootstrapper?.telemetry == null ? null : (
            <>
              <dt>Telemetry</dt>
              <dd>
                {`OpenTelemetry: ${bootstrapper.telemetry.sent} sent, ${bootstrapper.telemetry.dropped} dropped${
                  bootstrapper.telemetry.lastSentAt === null
                    ? ""
                    : `, last sent ${age(bootstrapper.telemetry.lastSentAt, now)} ago`
                }`}
                {bootstrapper.telemetry.lastError === null ? null : (
                  <span className="chip warn" title={bootstrapper.telemetry.lastError}>
                    sends failing
                  </span>
                )}
              </dd>
            </>
          )}
          <Pair label="Report" value={`read ${age(reading.receivedAt, now)} ago`} />
        </dl>
      </section>
    </>
  );
}

function PipelinesTab({
  reading,
  now,
}: {
  reading: Extract<ReportReading, { kind: "read" }>;
  now: Date;
}) {
  const cells = cellsOf(reading.report);
  const children = childrenOf(reading.report);
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const open = chosen ?? new Set(cells[0] === undefined ? [] : [cells[0].id]);
  const toggle = (id: string): void => {
    const after = new Set(open);
    if (after.has(id)) after.delete(id);
    else after.add(id);
    setChosen(after);
  };

  if (cells.length === 0) {
    return (
      <section>
        <h2>Pipelines</h2>
        <p className="muted">This deployment has enumerated no pipelines.</p>
      </section>
    );
  }

  return (
    <section>
      <h2>Pipelines</h2>
      <table className="rows">
        <thead>
          <tr>
            <th>Tenant</th>
            <th>Pipeline</th>
            <th>State</th>
            <th>Child</th>
            <th>Units, 7 days</th>
            <th>Did not complete</th>
            <th>Cost, 7 days</th>
          </tr>
        </thead>
        <tbody>
          {cells.map((cell) => {
            const child = children.get(cell.id);
            const summary = historyOf(cell);
            const expanded = open.has(cell.id);
            const breakdown = `breakdown-${cell.id}`;
            return [
              <tr key={cell.id}>
                <td className="mono">{cell.tenant?.path ?? cell.tenant?.id ?? "—"}</td>
                <td>
                  <button
                    type="button"
                    className="quiet expander"
                    aria-expanded={expanded}
                    aria-controls={breakdown}
                    title={expanded ? "Hide its history" : "Show its history"}
                    onClick={() => toggle(cell.id)}
                  >
                    {expanded ? "▾" : "▸"} {cell.pipeline}
                  </button>
                  {cell.disabled ? <span className="chip">disabled</span> : null}
                </td>
                <td>
                  {cell.state}
                  {cell.wedged?.wedged === true ? (
                    <span className="chip fail">wedged: {cell.wedged.reason}</span>
                  ) : null}
                </td>
                <td>
                  {child === undefined ? (
                    <span className="muted">no child</span>
                  ) : (
                    <>
                      {child.state}
                      {child.restarts > 0 ? (
                        <span className="muted"> · {child.restarts} restart(s)</span>
                      ) : null}
                      {child.crashLooping ? <span className="chip warn">crash-looping</span> : null}
                    </>
                  )}
                </td>
                <PipelineWeek summary={summary} />
              </tr>,
              expanded ? (
                <tr key={`${cell.id}-history`} id={breakdown} className="breakdown-row">
                  <td colSpan={7}>
                    <PipelineBreakdown summary={summary} now={now} />
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
    </section>
  );
}

function DoctorTab({
  reading,
  now,
  writes,
}: {
  reading: Extract<ReportReading, { kind: "read" }>;
  now: Date;
  writes?: ReactNode;
}) {
  const section = reading.report.doctor;
  const report = section?.report ?? null;
  return (
    <section>
      <h2>Doctor</h2>
      {section === undefined || section === null || report === null ? (
        <p className="muted">This report carries no doctor run yet, so there is nothing to show.</p>
      ) : (
        <>
          <p className="muted">
            Last run {section.at === null ? "never" : `${age(section.at, now)} ago`}
            {section.trigger === null ? "" : ` (${section.trigger})`}
            {section.running === undefined ? "" : " · a run is in flight"}
          </p>
          <table className="rows">
            <thead>
              <tr>
                <th>Check</th>
                <th>State</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {report.checks.map((check) => (
                <tr key={check.id}>
                  <td className="mono">{check.id}</td>
                  <td>
                    <span className={`chip check ${check.state}`}>{check.state}</span>
                  </td>
                  <td>{check.detail}</td>
                </tr>
              ))}
              {report.tenants.flatMap((tenant) =>
                tenant.checks.map((check) => (
                  <tr key={`${tenant.path}#${check.id}`}>
                    <td className="mono">
                      {tenant.slug ?? tenant.path} · {check.id}
                    </td>
                    <td>
                      <span className={`chip check ${check.state}`}>{check.state}</span>
                    </td>
                    <td>{check.detail}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </>
      )}
      {writes}
    </section>
  );
}

function SecretsTab({ writes }: { writes?: ReactNode }) {
  return (
    <section>
      <h2>Secrets</h2>
      <p className="muted">
        A secret is write-only. Nothing reads one back here, and nothing in this report carries a
        value.
      </p>
      {writes}
    </section>
  );
}

function ConfigTab({ config, writes }: { config: ConfigReading | null; writes?: ReactNode }) {
  if (config === null) {
    return (
      <section>
        <h2>Config</h2>
        <p className="muted">Reading the config…</p>
      </section>
    );
  }
  if (config.kind === "absent") {
    return (
      <section>
        <h2>Config</h2>
        <p className="muted">
          No <code>phoebe.config.ts</code> at <span className="mono">{config.path}</span>.
        </p>
      </section>
    );
  }
  return (
    <section>
      <h2>Config</h2>
      {writes ?? <pre className="config mono">{config.text}</pre>}
    </section>
  );
}

/**
 * One edit receipt, rendered — the same component on both arms (#527 §16).
 *
 * A refusal always carries the exact manual edit (#503), and it is rendered
 * verbatim rather than summarised. "Console proposes, operator applies" only
 * works if what the operator is meant to apply is on the screen.
 */
export function ReceiptPanel({ receipt }: { receipt: EditReceipt }) {
  if (receipt.state === "written") {
    return (
      <p className="outcome">
        Wrote <span className="mono">{receipt.path}</span> ={" "}
        <span className="mono">{JSON.stringify(receipt.value)}</span> in{" "}
        <span className="mono">{receipt.file}</span>. The deployment reconciles onto it the way it
        would a hand edit.
      </p>
    );
  }
  return (
    <>
      <p className="refusal">
        Refused ({receipt.reason}): {receipt.why}
      </p>
      <pre className="config mono">{receipt.instruction}</pre>
    </>
  );
}

function Pair({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}
