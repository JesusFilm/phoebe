import { useState } from "react";
import type {
  CompanionUpdate,
  HostPlatform,
  LocalInstall,
  LocalReportEvent,
  RemoteRecord,
} from "phoebe-agent/contracts";
import type { Surface } from "./companion.ts";
import {
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Pause,
  Play,
  RotateCcw,
  Settings,
  Square,
  TriangleAlert,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { HostIcon, hostOfProcessPlatform, hostTitle } from "./host-icon.tsx";
import { Spinner } from "~/components/ui/spinner";
import {
  installActions,
  installReading,
  problemCounts,
  workspaceChildren,
  workspaceSummary,
  type RailProblem,
  type InstallAction,
  type RailChild,
} from "./local-install.ts";
import { FOLDER_ATTRIBUTE } from "./context-menu.ts";
import { StatsButton } from "./fleet-stats-page.tsx";
import type { StatsDeployment } from "./fleet-stats.ts";
import { hostnameOf } from "./reachability.ts";
import {
  hostSections,
  remoteActions,
  remoteChildren,
  remoteHost,
  remoteIsWorkspace,
  remoteMarkClass,
  type HostSection,
  type RemoteAction,
  type RemoteRow,
} from "./remote-routes.ts";
import { HOME_HREF, remoteConsoleHref, SETTINGS_HREF } from "./route.ts";
import phoebeMark from "./assets/phoebe-mark.svg";
import { setInboxOpen } from "./prototype-paused-queue/data.ts";
import {
  RailDeploymentPausedBadge,
  RailFootPausedBadge,
  RailInboxEntry,
  RailTenantPausedBadge,
} from "./prototype-paused-queue/variants.tsx";

export function Rail({
  surface,
  installs = [],
  selected = null,
  selectedChild = null,
  update = null,
  busy,
  reports,
  updates,
  problems,
  platform,
  defaultExpanded,
  onSelect,
  onSettings,
  onChild,
  onChildSettings,
  onAction,
  onAdd,
  onHome,
  onOpenInbox,
  onDownload,
  onRestart,
  remotes = [],
  selectedRemote = null,
  now = new Date(),
  tailscale = null,
  localJoins = {},
  remoteJoins = {},
  onRemote,
  onRemoteSettings,
  onAddRemote,
  onPairAgain,
  onOpenRemoteRoute,
  busyRemotes,
  onRemoteAction,
  onRemoteChild,
  selectedRemoteChild = null,
  stats,
  onStats,
}: {
  surface: Surface;
  remotes?: readonly RemoteRecord[];
  selectedRemote?: string | null;
  now?: Date;
  tailscale?: { running: boolean; detail: string } | null;
  localJoins?: Readonly<Record<string, RemoteRecord>>;
  remoteJoins?: Readonly<Record<string, LocalInstall>>;
  onRemote?: (deploymentId: string) => void;
  onRemoteSettings?: (deploymentId: string) => void;
  onAddRemote?: () => void;
  onPairAgain?: (record: RemoteRecord) => void;
  onOpenRemoteRoute?: (record: RemoteRecord) => void;
  busyRemotes?: ReadonlySet<string>;
  onRemoteAction?: (record: RemoteRecord, action: RemoteAction) => void;
  onRemoteChild?: (record: RemoteRecord, child: RailChild) => void;
  selectedRemoteChild?: string | null;
  installs?: LocalInstall[];
  selected?: string | null;
  update?: CompanionUpdate | null;
  busy?: ReadonlySet<string>;
  reports?: Readonly<Record<string, LocalReportEvent>>;
  updates?: Readonly<Record<string, number>>;
  problems?: Readonly<Record<string, readonly RailProblem[]>>;
  platform?: string;
  defaultExpanded?: ReadonlySet<string>;
  onSelect?: (dir: string) => void;
  onSettings?: (dir: string) => void;
  onChild?: (dir: string, child: RailChild) => void;
  onChildSettings?: (dir: string, child: RailChild) => void;
  selectedChild?: string | null;
  onAction?: (dir: string, action: InstallAction) => void;
  onAdd?: () => void;
  onHome?: () => void;
  onOpenInbox?: () => void;
  onDownload?: () => void;
  onRestart?: () => void;
  stats?: readonly StatsDeployment[];
  onStats?: () => void;
}) {
  const companionHost = platform === undefined ? null : hostOfProcessPlatform(platform);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => defaultExpanded ?? new Set());
  return (
    <nav className="rail" aria-label="This machine">
      <RailBrand surface={surface} {...(onHome === undefined ? {} : { onHome })} />
      <RailInboxEntry
        onOpen={() => {
          setInboxOpen(true);
          onOpenInbox?.();
        }}
      />
      <section className="rail-group" aria-label="This machine">
        <h2 className="rail-heading">
          This machine
          {onAdd === undefined ? null : (
            <button type="button" className="rail-add" onClick={onAdd}>
              + add
            </button>
          )}
        </h2>
        {installs.length === 0 ? (
          <p className="rail-empty">No local install yet.</p>
        ) : (
          installs.map((install) => (
            <InstallEntry
              key={install.dir}
              install={install}
              current={install.dir === selected}
              busy={busy?.has(install.dir) ?? false}
              updates={updates?.[install.dir] ?? 0}
              problems={problems?.[install.dir] ?? NO_PROBLEMS}
              host={install.wsl === undefined ? companionHost : "wsl"}
              children={workspaceChildren(install, reports?.[install.dir] ?? null)}
              expanded={expanded.has(install.dir)}
              onToggle={() =>
                setExpanded((held) => {
                  const next = new Set(held);
                  if (next.has(install.dir)) next.delete(install.dir);
                  else next.add(install.dir);
                  return next;
                })
              }
              {...(onSelect !== undefined ? { onSelect } : {})}
              {...(onSettings !== undefined ? { onSettings } : {})}
              {...(onChild !== undefined ? { onChild } : {})}
              {...(onChildSettings !== undefined ? { onChildSettings } : {})}
              selectedChild={install.dir === selected ? selectedChild : null}
              {...(onAction !== undefined ? { onAction } : {})}
              {...(localJoins[install.dir] === undefined
                ? {}
                : {
                    joined: localJoins[install.dir]!,
                    ...(onOpenRemoteRoute === undefined ? {} : { onOpenRemoteRoute }),
                  })}
            />
          ))
        )}
      </section>
      <MachineSections
        sections={hostSections(remotes, now)}
        selected={selectedRemote}
        selectedChild={selectedRemoteChild}
        tailscale={tailscale}
        joins={remoteJoins}
        busy={busyRemotes ?? NO_BUSY}
        expanded={expanded}
        onToggle={(key) =>
          setExpanded((held) => {
            const next = new Set(held);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
          })
        }
        {...(onRemote !== undefined ? { onRemote } : {})}
        {...(onRemoteSettings !== undefined ? { onRemoteSettings } : {})}
        {...(onAddRemote !== undefined ? { onAddRemote } : {})}
        {...(onPairAgain !== undefined ? { onPairAgain } : {})}
        {...(onSelect !== undefined ? { onSelect } : {})}
        {...(onRemoteAction !== undefined ? { onRemoteAction } : {})}
        {...(onRemoteChild !== undefined ? { onRemoteChild } : {})}
      />
      <UpdateNotice
        update={update}
        {...(onDownload !== undefined ? { onDownload } : {})}
        {...(onRestart !== undefined ? { onRestart } : {})}
      />
      <RailFoot
        {...(onStats === undefined ? {} : { stats: stats ?? [], onStats })}
        {...(onSettings === undefined ? {} : { onJumpPausedInstall: onSettings })}
      />
    </nav>
  );
}

function MachineSections({
  sections,
  selected,
  selectedChild,
  tailscale,
  joins,
  busy,
  expanded,
  onToggle,
  onRemote,
  onRemoteSettings,
  onAddRemote,
  onPairAgain,
  onSelect,
  onRemoteAction,
  onRemoteChild,
}: {
  sections: HostSection[];
  selected: string | null;
  selectedChild: string | null;
  tailscale: { running: boolean; detail: string } | null;
  joins: Readonly<Record<string, LocalInstall>>;
  busy: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggle: (deploymentId: string) => void;
  onRemote?: (deploymentId: string) => void;
  onRemoteSettings?: (deploymentId: string) => void;
  onAddRemote?: () => void;
  onPairAgain?: (record: RemoteRecord) => void;
  onSelect?: (dir: string) => void;
  onRemoteAction?: (record: RemoteRecord, action: RemoteAction) => void;
  onRemoteChild?: (record: RemoteRecord, child: RailChild) => void;
}) {
  if (sections.length === 0 && onAddRemote === undefined) return null;
  return (
    <>
      {tailscale !== null && !tailscale.running ? (
        <p className="rail-tailscale warning" role="status">
          Tailscale is off on this machine; remotes cannot be reached
        </p>
      ) : null}
      {sections.map((section) => (
        <section key={section.host} className="rail-group machine" aria-label={section.host}>
          <h2 className="rail-heading">
            <span
              className="rail-host mono"
              title="a machine on your tailnet; every deployment paired there"
            >
              {section.host}
            </span>
          </h2>
          {section.rows.map((row) => (
            <RemoteEntry
              key={row.record.deploymentId}
              row={row}
              current={row.record.deploymentId === selected}
              selectedChild={row.record.deploymentId === selected ? selectedChild : null}
              busy={busy.has(row.record.deploymentId)}
              expanded={expanded.has(row.record.deploymentId)}
              onToggle={() => onToggle(row.record.deploymentId)}
              joined={joins[row.record.deploymentId] ?? null}
              {...(onRemote !== undefined ? { onRemote } : {})}
              {...(onRemoteSettings !== undefined ? { onRemoteSettings } : {})}
              {...(onPairAgain !== undefined ? { onPairAgain } : {})}
              {...(onSelect !== undefined ? { onSelect } : {})}
              {...(onRemoteAction !== undefined ? { onRemoteAction } : {})}
              {...(onRemoteChild !== undefined ? { onRemoteChild } : {})}
            />
          ))}
        </section>
      ))}
      {onAddRemote === undefined ? null : (
        <section className="rail-group machine add-remote">
          <button type="button" className="rail-add rail-add-remote" onClick={onAddRemote}>
            + add remote
          </button>
        </section>
      )}
    </>
  );
}

function RemoteEntry({
  row,
  current,
  selectedChild,
  busy,
  expanded,
  onToggle,
  joined,
  onRemote,
  onRemoteSettings,
  onPairAgain,
  onSelect,
  onRemoteAction,
  onRemoteChild,
}: {
  row: RemoteRow;
  current: boolean;
  selectedChild: string | null;
  busy: boolean;
  expanded: boolean;
  onToggle: () => void;
  joined: LocalInstall | null;
  onRemote?: (deploymentId: string) => void;
  onRemoteSettings?: (deploymentId: string) => void;
  onPairAgain?: (record: RemoteRecord) => void;
  onSelect?: (dir: string) => void;
  onRemoteAction?: (record: RemoteRecord, action: RemoteAction) => void;
  onRemoteChild?: (record: RemoteRecord, child: RailChild) => void;
}) {
  const { record } = row;
  const href = remoteConsoleHref(record.deploymentId);
  const host = remoteHost(row.reading);
  const platformTitle = hostTitle(host);
  const workspace = remoteIsWorkspace(row.reading);
  const children = workspace ? remoteChildren(row.reading) : [];
  const actions = onRemoteAction === undefined ? [] : remoteActions(row);
  const summed = workspaceSummary(children);
  const summary =
    row.tone === "connected" || (summed !== null && summed.errors + summed.warnings > 0)
      ? summed
      : null;
  return (
    <div
      className={`rail-entry remote state-${row.tone}${current ? " current" : ""}${row.tone === "blocked" ? " blocked" : ""}${row.attention ? " attention" : ""}`}
    >
      {workspace ? (
        <button
          type="button"
          className="rail-chevron"
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${record.name}` : `Expand ${record.name}`}
          title={expanded ? "Hide the children" : `${children.length} in this workspace`}
          onClick={onToggle}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
        </button>
      ) : null}
      <a
        className="rail-select"
        href={href}
        title={`${record.name} at ${record.url}`}
        aria-current={current ? "page" : undefined}
        onClick={(event) => {
          if (onRemote === undefined) return;
          event.preventDefault();
          onRemote(record.deploymentId);
        }}
      >
        <div className="name">
          <span className={remoteMarkClass(row)} aria-hidden="true" />
          <span className="platform" title={platformTitle} aria-label={platformTitle}>
            <HostIcon host={host} />
          </span>
          {record.name}
          {row.port === null ? null : <span className="muted mono rail-port">:{row.port}</span>}
        </div>
        <div className="sub">
          {row.tone === "disconnected" ? (
            <Spinner
              className="rail-spinner motion-safe:animate-spin motion-reduce:animate-pulse"
              size={11}
              strokeWidth={2.25}
              aria-label={`Reconnecting to ${record.name}`}
            />
          ) : null}
          {row.text}
        </div>
      </a>
      {busy ? (
        <span className="rail-actions">
          <Spinner
            className="rail-spinner motion-safe:animate-spin motion-reduce:animate-pulse"
            size={14}
            strokeWidth={2.25}
            aria-label={`Working on ${record.name}`}
          />
        </span>
      ) : actions.length === 0 && onRemoteSettings === undefined ? null : (
        <span className="rail-actions">
          {actions.map((action) => {
            const [Icon, label] = ACTION_ICONS[action];
            return (
              <Button
                key={action}
                variant="ghost"
                size="icon-xs"
                className="rail-action"
                title={`${label} ${record.name}`}
                aria-label={`${label} ${record.name}`}
                onClick={() => onRemoteAction?.(record, action)}
              >
                <Icon strokeWidth={2.25} aria-hidden="true" />
              </Button>
            );
          })}
          {onRemoteSettings === undefined ? null : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="rail-gear"
              title={`Settings for ${record.name}`}
              aria-label={`Settings for ${record.name}`}
              onClick={() => onRemoteSettings(record.deploymentId)}
            >
              <Settings aria-hidden="true" />
            </Button>
          )}
        </span>
      )}
      {row.blocked === null && row.expiry === null ? null : (
        <div className="rail-summary warning">
          {row.blocked === null ? row.expiry : null}
          {onPairAgain === undefined ? null : (
            <button
              type="button"
              className="rail-add"
              onClick={() => (row.blocked?.action === "update" ? undefined : onPairAgain(record))}
            >
              {row.blocked?.action ?? "pair again"}
            </button>
          )}
        </div>
      )}
      {joined === null ? null : (
        <div className="rail-summary">
          <button
            type="button"
            className="chip route-chip"
            title="the folder on this machine, read over compose exec"
            onClick={() => onSelect?.(joined.dir)}
          >
            ↗ this machine
          </button>
        </div>
      )}
      {summary === null ? null : (
        <div className="rail-summary">
          {summary.text}
          <ProblemBadges
            errors={summary.errors}
            warnings={summary.warnings}
            title={`Across the tenants of ${record.name}`}
          />
        </div>
      )}
      {workspace && expanded ? (
        <ul className="rail-children" aria-label={`Children of ${record.name}`}>
          {children.length === 0 ? (
            <li className="rail-child muted">no tenants in the fleet yet</li>
          ) : (
            children.map((child) => (
              <li
                key={child.dir}
                className={`rail-child-row${child.slug !== null && child.slug === selectedChild ? " current" : ""}`}
              >
                <button
                  type="button"
                  className={`rail-child${child.enabled === false ? " disabled" : ""}`}
                  title={[child.dir, ...child.problems.map(problemLine)].join("\n")}
                  onClick={() => onRemoteChild?.(record, child)}
                >
                  <span
                    className={`mark ${child.tone}${child.active ? " active" : ""}`}
                    aria-hidden="true"
                  />
                  <span className="label">{child.label}</span>
                  <ProblemBadges {...problemCounts(child.problems)} />
                  {child.text === "" ? null : <span className="word">{child.text}</span>}
                </button>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

const NO_BUSY: ReadonlySet<string> = new Set();

function RailBrand({ surface, onHome }: { surface: Surface; onHome?: () => void }) {
  return (
    <header className="rail-brand">
      <a
        className="rail-home"
        href={HOME_HREF}
        {...(onHome === undefined ? {} : { onClick: onHome })}
      >
        <img className="rail-mark" src={phoebeMark} alt="" aria-hidden="true" />
        {surface === "companion" ? "Phoebe" : "Phoebe console"}
      </a>
    </header>
  );
}

function RailFoot({
  stats,
  onStats,
  onJumpPausedInstall,
}: {
  stats?: readonly StatsDeployment[];
  onStats?: () => void;
  onJumpPausedInstall?: (dir: string) => void;
}) {
  return (
    <footer className="rail-foot" style={{ display: "flex", alignItems: "center", gap: 4 }}>
      <a className="rail-settings" href={SETTINGS_HREF} aria-label="Settings" title="Settings">
        <Settings size={16} aria-hidden="true" />
      </a>
      {onStats === undefined ? null : <StatsButton deployments={stats ?? []} onOpen={onStats} />}
      <RailFootPausedBadge
        {...(onJumpPausedInstall === undefined ? {} : { onJumpInstall: onJumpPausedInstall })}
      />
    </footer>
  );
}

function UpdateNotice({
  update,
  onDownload,
  onRestart,
}: {
  update: CompanionUpdate | null;
  onDownload?: () => void;
  onRestart?: () => void;
}) {
  if (update === null) return null;

  switch (update.kind) {
    case "available":
      return (
        <footer className="rail-update">
          Phoebe {update.version} is available.{" "}
          {onDownload === undefined ? null : (
            <button type="button" className="rail-add" onClick={onDownload}>
              Download
            </button>
          )}
        </footer>
      );
    case "downloading":
      return (
        <footer className="rail-update">
          Downloading Phoebe {update.version}… {update.percent}%
        </footer>
      );
    case "ready":
      return (
        <footer className="rail-update">
          Phoebe {update.version} installs when you quit.{" "}
          {onRestart === undefined ? null : (
            <button type="button" className="rail-add" onClick={onRestart}>
              Restart now
            </button>
          )}
        </footer>
      );
    default:
      return null;
  }
}

function InstallEntry({
  install,
  current,
  busy,
  updates = 0,
  problems = NO_PROBLEMS,
  host,
  children,
  expanded,
  onToggle,
  onSelect,
  onSettings,
  onChild,
  onChildSettings,
  selectedChild,
  onAction,
  joined = null,
  onOpenRemoteRoute,
}: {
  install: LocalInstall;
  current: boolean;
  joined?: RemoteRecord | null;
  onOpenRemoteRoute?: (record: RemoteRecord) => void;
  busy: boolean;
  updates?: number;
  problems?: readonly RailProblem[];
  host: HostPlatform | null;
  children: RailChild[];
  expanded: boolean;
  onToggle: () => void;
  onSelect?: (dir: string) => void;
  onSettings?: (dir: string) => void;
  onChild?: (dir: string, child: RailChild) => void;
  onChildSettings?: (dir: string, child: RailChild) => void;
  selectedChild: string | null;
  onAction?: (dir: string, action: InstallAction) => void;
}) {
  const reading = installReading(install);
  const actions = onAction === undefined ? [] : installActions(install);
  const workspace = install.workspace !== undefined;
  const summed = workspaceSummary(children);
  const summary =
    install.state === "running" || (summed !== null && summed.errors + summed.warnings > 0)
      ? summed
      : null;
  const platformTitle = hostTitle(host, install.wsl?.distro);
  const folderAttribute = { [FOLDER_ATTRIBUTE]: install.dir };
  return (
    <div
      className={`rail-entry local state-${reading.tone}${current ? " current" : ""}`}
      {...folderAttribute}
    >
      {workspace ? (
        <button
          type="button"
          className="rail-chevron"
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${install.name}` : `Expand ${install.name}`}
          title={expanded ? "Hide the children" : `${children.length} in this workspace`}
          onClick={onToggle}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
        </button>
      ) : null}
      <button
        type="button"
        className="rail-select"
        title={install.name}
        aria-current={current ? "page" : undefined}
        onClick={() => onSelect?.(install.dir)}
      >
        <div className="name">
          <span className={`mark ${reading.tone}`} aria-hidden="true" />
          <span className="platform" title={platformTitle} aria-label={platformTitle}>
            <HostIcon host={host} />
          </span>
          {install.name}
        </div>
        <div className="sub">
          {reading.text}
          <RailDeploymentPausedBadge
            installDir={install.dir}
            onJump={() => onSettings?.(install.dir)}
          />
          <ProblemBadges
            {...problemCounts(problems)}
            title={problems.map(problemLine).join("\n")}
          />
          {updates === 0 ? null : (
            <span
              className="rail-updates"
              title={`${updates} ${updates === 1 ? "update" : "updates"} available`}
              aria-label={`${updates} ${updates === 1 ? "update" : "updates"} available`}
            >
              <ArrowUpCircle size={11} aria-hidden="true" />
              {updates}
            </span>
          )}
        </div>
      </button>
      {busy ? (
        <span className="rail-actions">
          <Spinner
            className="rail-spinner motion-safe:animate-spin motion-reduce:animate-pulse"
            size={14}
            strokeWidth={2.25}
            aria-label={`Working on ${install.name}`}
          />
        </span>
      ) : (
        <span className="rail-actions">
          {actions.map((action) => {
            const [Icon, label] = ACTION_ICONS[action];
            return (
              <Button
                key={action}
                variant="ghost"
                size="icon-xs"
                className="rail-action"
                title={`${label} ${install.name}`}
                aria-label={`${label} ${install.name}`}
                onClick={() => onAction?.(install.dir, action)}
              >
                <Icon strokeWidth={2.25} aria-hidden="true" />
              </Button>
            );
          })}
          {onSettings === undefined ? null : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="rail-gear"
              title={`Settings for ${install.name}`}
              aria-label={`Settings for ${install.name}`}
              onClick={() => onSettings(install.dir)}
            >
              <Settings aria-hidden="true" />
            </Button>
          )}
        </span>
      )}
      {joined === null ? null : (
        <div className="rail-summary">
          <button
            type="button"
            className="chip route-chip"
            title="the same deployment over Tailscale, as any other device sees it"
            onClick={() => onOpenRemoteRoute?.(joined)}
          >
            ↗ {hostnameOf(joined.url)}
          </button>
        </div>
      )}
      {summary === null ? null : (
        <div className="rail-summary">
          {summary.text}
          <ProblemBadges
            errors={summary.errors}
            warnings={summary.warnings}
            title={`Across the tenants of ${install.name}`}
          />
        </div>
      )}
      {workspace && expanded ? (
        <ul className="rail-children" aria-label={`Children of ${install.name}`}>
          {children.length === 0 ? (
            <li className="rail-child muted">no children with a config yet</li>
          ) : (
            children.map((child) => (
              <li
                key={child.dir}
                className={`rail-child-row${child.dir === selectedChild ? " current" : ""}`}
                {...{ [FOLDER_ATTRIBUTE]: child.dir }}
              >
                <button
                  type="button"
                  className={`rail-child${child.enabled === false ? " disabled" : ""}`}
                  title={[child.dir, ...child.problems.map(problemLine)].join("\n")}
                  onClick={() => onChild?.(install.dir, child)}
                >
                  <span
                    className={`mark ${child.tone}${child.active ? " active" : ""}`}
                    aria-hidden="true"
                  />
                  <span className="label">{child.label}</span>
                  <RailTenantPausedBadge installDir={install.dir} tenantSlug={child.slug} />
                  <ProblemBadges {...problemCounts(child.problems)} />
                  {child.text === "" ? null : <span className="word">{child.text}</span>}
                </button>
                {onChildSettings === undefined ? null : (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="rail-gear"
                    title={`Config of ${child.label}`}
                    aria-label={`Config of ${child.label}`}
                    onClick={() => onChildSettings(install.dir, child)}
                  >
                    <Settings aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

const NO_PROBLEMS: readonly RailProblem[] = [];

function problemLine(problem: RailProblem): string {
  return `${problem.level === "error" ? "Error" : "Warning"} — ${problem.text}`;
}

function ProblemBadges({
  errors,
  warnings,
  title,
}: {
  errors: number;
  warnings: number;
  title?: string;
}) {
  if (errors === 0 && warnings === 0) return null;
  return (
    <span className="rail-problems" {...(title === undefined ? {} : { title })}>
      {errors === 0 ? null : (
        <span
          className="rail-problem error"
          aria-label={`${errors} ${errors === 1 ? "error" : "errors"}`}
        >
          <CircleAlert size={11} aria-hidden="true" />
          {errors}
        </span>
      )}
      {warnings === 0 ? null : (
        <span
          className="rail-problem warning"
          aria-label={`${warnings} ${warnings === 1 ? "warning" : "warnings"}`}
        >
          <TriangleAlert size={11} aria-hidden="true" />
          {warnings}
        </span>
      )}
    </span>
  );
}

const ACTION_ICONS: Record<InstallAction | RemoteAction, [typeof Play, string]> = {
  start: [Play, "Start"],
  pause: [Pause, "Pause"],
  stop: [Square, "Stop"],
  restart: [RotateCcw, "Restart"],
};
