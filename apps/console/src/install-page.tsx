import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CANCELLABLE_VERBS } from "phoebe-agent/contracts";
import type {
  CompanionEnvironment,
  DesktopBridge,
  EditReceipt,
  LocalInstall,
  LocalReportEvent,
  RemoteRecord,
  SecretSetOutcome,
  VerbRun,
  VerbRunRequest,
  InstallPatch,
} from "phoebe-agent/contracts";
import { DeploymentTabPanel, ReceiptPanel } from "./deployment-tabs.tsx";
import { localHistory } from "./history.ts";
import { localObserve } from "./observer.ts";
import {
  configSetRequest,
  dockerReading,
  landingTab,
  localConfig,
  tenantConfigs,
  type TenantConfigReading,
  localConnection,
  offeredVerbs,
  outcomeReading,
  renderableReport,
  secretSetReading,
  secretSetRequest,
  secretWriterReading,
  versionReading,
} from "./local-install.ts";
import { SETUP_HREF } from "./route.ts";
import { ChevronRight, TerminalSquare } from "lucide-react";
import { Button } from "~/components/ui/button";
import { ConfigSpace } from "./config-form.tsx";
import { ProjectSettings } from "./project-settings.tsx";
import { readReport } from "./report.ts";
import { DEPLOYMENT_TABS, tabHasContent, type ConfigReading, type DeploymentTab } from "./tabs.ts";
import { HarnessSection } from "./harness-section.tsx";
import { hostnameOf } from "./reachability.ts";
import { LocalDevices, RemoteStep } from "./remote-step.tsx";
import { setupApplies, SetupSteps } from "./setup-steps.tsx";
import { receiptOfRun, useInstallRun } from "./verb-run.ts";
import { countForInstall, usePausedStore } from "./prototype-paused-queue/data.ts";
import { usePausedVariant } from "./prototype-paused-queue/switcher.tsx";
import {
  OverviewPausedBanner,
  VariantBDeploymentPausedTab,
} from "./prototype-paused-queue/variants.tsx";

export function InstallPage({
  install,
  bridge,
  report,
  now,
  onConsole,
  onCli,
  onTenant,
  onUpdate,
  onForget,
  joined = null,
  defaultLabel = "this companion",
  onOpenRemote,
  onPaired,
}: {
  install: LocalInstall;
  bridge: DesktopBridge;
  report: LocalReportEvent | null;
  now: Date;
  joined?: RemoteRecord | null;
  defaultLabel?: string;
  onOpenRemote?: (record: RemoteRecord) => void;
  onPaired?: (record: RemoteRecord) => void;
  onConsole?: () => void;
  onCli?: () => void;
  onTenant?: (dir: string) => void;
  onUpdate: (dir: string, patch: InstallPatch) => Promise<void>;
  onForget: (dir: string) => void;
}) {
  const [chosenTab, setTab] = useState<DeploymentTab | "install" | "paused">(() =>
    landingTab(install),
  );
  const pausedVariant = usePausedVariant();
  const pausedStore = usePausedStore();
  const pausedTabOn = pausedVariant === "B";
  const pausedCount = countForInstall(pausedStore.items, install.dir);
  const tab = chosenTab === "paused" && !pausedTabOn ? "overview" : chosenTab;
  useEffect(() => {
    if (pausedTabOn && pausedStore.tabJump?.installDir === install.dir) {
      setTab("paused");
    }
  }, [pausedTabOn, pausedStore.tabJump, install.dir]);
  const [environment, setEnvironment] = useState<CompanionEnvironment | null>(null);
  const { run, running, trouble, start, rebuild } = useInstallRun(bridge, install.dir);

  useEffect(() => {
    let live = true;
    bridge.environment().then(
      (probed) => {
        if (live) setEnvironment(probed);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [bridge, run?.exit]);

  const [setupShown, setSetupShown] = useState(false);
  const setup = setupShown || setupApplies(install, report);
  useEffect(() => {
    if (setup) setSetupShown(true);
  }, [setup]);

  const reading = readReport(renderableReport(install, report));
  const config = localConfig(report);
  const tenants = tenantConfigs(report);
  const available = {
    report: reading.kind === "read" || install.state === "running",
    config: config !== null,
  };

  return (
    <main className="main install-tab">
      <div className="page-body">
        <div className="install-title">
          <h1>{install.name}</h1>
          {joined === null || onOpenRemote === undefined ? null : (
            <button
              type="button"
              className="chip route-chip"
              title="the same deployment over Tailscale, as any other device sees it"
              onClick={() => onOpenRemote(joined)}
            >
              ↗ {hostnameOf(joined.url)}
            </button>
          )}
          {onConsole === undefined ? null : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="console-open"
              title="Open the console"
              aria-label="Open the console"
              onClick={onConsole}
            >
              <TerminalSquare aria-hidden="true" />
            </Button>
          )}
        </div>
        <ProjectSettings
          install={install}
          onUpdate={(patch) => onUpdate(install.dir, patch)}
          onPickLocation={() => bridge.installs.pick(install.wsl === undefined ? undefined : "wsl")}
        />

        <nav className="tabs" aria-label="This install">
          <button
            type="button"
            className={`tab${tab === "install" ? " current" : ""}`}
            {...(tab === "install" ? { "aria-current": "page" as const } : {})}
            onClick={() => setTab("install")}
          >
            install
          </button>
          {DEPLOYMENT_TABS.map((name) => {
            const enabled = tabHasContent(name, available);
            return (
              <button
                key={name}
                type="button"
                className={`tab${tab === name ? " current" : ""}`}
                disabled={!enabled}
                {...(tab === name ? { "aria-current": "page" as const } : {})}
                {...(enabled ? {} : { title: "Needs a running container." })}
                onClick={() => setTab(name)}
              >
                {name}
              </button>
            );
          })}
          {pausedTabOn ? (
            <button
              type="button"
              className={`tab${tab === "paused" ? " current" : ""}`}
              {...(tab === "paused" ? { "aria-current": "page" as const } : {})}
              onClick={() => setTab("paused")}
            >
              paused{pausedCount > 0 ? ` (${pausedCount})` : ""}
            </button>
          ) : null}
        </nav>

        {tab === "install" ? (
          <InstallTab
            install={install}
            environment={environment}
            run={run}
            running={running}
            trouble={trouble}
            onStart={start}
            onForget={onForget}
            onCancel={(runId) => void bridge.runs.cancel(runId).catch(() => {})}
            {...(onCli === undefined ? {} : { onCli })}
            setup={
              setup ? (
                <SetupSteps
                  install={install}
                  report={report}
                  run={run}
                  running={running}
                  trouble={trouble}
                  onStart={start}
                  onVerifyToken={(slug, token) => bridge.github.verifyToken(slug, token)}
                  onCreateApp={(request) => bridge.github.createApp(install.dir, request)}
                />
              ) : null
            }
            harness={
              <HarnessSection
                install={install}
                bridge={bridge}
                event={report}
                busy={running}
                onRebuild={() => rebuild(install.state === "running")}
                run={run}
                onStart={start}
                {...(onTenant === undefined ? {} : { onTenant })}
              />
            }
            remote={
              install.state === "not-initialised" || install.tenantOnly === true ? null : (
                <RemoteStep
                  install={install}
                  bridge={bridge}
                  report={report}
                  run={run}
                  running={running}
                  onStart={start}
                  joined={joined}
                  defaultLabel={defaultLabel}
                  onOpenRemote={onOpenRemote ?? (() => undefined)}
                  onPaired={onPaired ?? (() => undefined)}
                />
              )
            }
          />
        ) : tab === "paused" ? (
          <VariantBDeploymentPausedTab installDir={install.dir} />
        ) : (
          <>
            {tab === "overview" ? (
              <OverviewPausedBanner
                installDir={install.dir}
                onOpenPausedTab={() => setTab("paused")}
              />
            ) : null}
            <DeploymentTabPanel
              tab={tab}
              reading={reading}
              connection={{
                ...localConnection(install),
                ...(joined === null
                  ? {}
                  : {
                      link: {
                        href: `#/r/${encodeURIComponent(joined.deploymentId)}`,
                        text: `↗ ${hostnameOf(joined.url)}`,
                        title: "the same deployment over Tailscale, as any other device sees it",
                      },
                    }),
              }}
              config={config}
              now={now}
              history={{
                reader: localHistory(bridge, install.dir),
                scope: install.dir,
                observe: localObserve(bridge, install.dir),
              }}
              onTab={setTab}
              overview={
                <LocalDevices
                  install={install}
                  report={report}
                  run={run}
                  running={running}
                  now={now}
                  onStart={start}
                />
              }
              empty={
                <NoReport
                  install={install}
                  reason={
                    report !== null && report.install === install.dir
                      ? (report.reason ?? null)
                      : null
                  }
                  onOpenInstall={() => setTab("install")}
                />
              }
              writes={{
                config: (
                  <>
                    {config === null || config.kind === "absent" ? null : (
                      <ConfigSpace
                        install={install}
                        config={config}
                        running={running}
                        receipt={receiptOfRun(run, config.path)}
                        onStart={start}
                        status={<UpgradeStatus run={run} />}
                        label="the root config"
                        file={
                          <ConfigEditForm
                            install={install}
                            config={config}
                            running={running}
                            receipt={receiptOfRun(run, config.path)}
                            onStart={start}
                          />
                        }
                      />
                    )}
                    <TenantList
                      tenants={tenants}
                      {...(onTenant === undefined ? {} : { onTenant })}
                    />
                  </>
                ),
                secrets: (
                  <p className="muted">
                    Setting one on a local install is on the install tab, where it is reachable with
                    nothing running — which is where the first <code>GH_TOKEN</code> is typed.{" "}
                    <button type="button" className="quiet" onClick={() => setTab("install")}>
                      Go to the install tab
                    </button>
                  </p>
                ),
              }}
            />
          </>
        )}
      </div>
    </main>
  );
}

function NoReport({
  install,
  reason,
  onOpenInstall,
}: {
  install: LocalInstall;
  reason: string | null;
  onOpenInstall: () => void;
}) {
  if (install.state === "running") {
    return reason === null ? (
      <p className="muted">Reading this install&apos;s report…</p>
    ) : (
      <p className="refusal">The container answered with no report: {reason}</p>
    );
  }
  return (
    <>
      <p className="muted">
        {install.state === "not-initialised"
          ? "This folder has no Phoebe install in it yet, so there is no container to read."
          : "This tab reads a running deployment's report, and this install's container is not up."}
      </p>
      <p>
        <button type="button" className="quiet" onClick={onOpenInstall}>
          Go to the install tab
        </button>
      </p>
    </>
  );
}

/**
 * The install tab: Docker, the verbs this install can be asked for, the output.
 *
 * Exported because it is the tab with the buttons on it, and a test that asks
 * which buttons an install is offered should not have to click its way to them.
 */
export function InstallTab({
  install,
  environment,
  run,
  running,
  trouble,
  onStart,
  onForget,
  onCancel,
  onCli,
  harness,
  remote,
  setup,
}: {
  install: LocalInstall;
  environment: CompanionEnvironment | null;
  run: VerbRun | null;
  running: boolean;
  trouble: string | null;
  onStart: (request: VerbRunRequest) => void;
  onForget: (dir: string) => void;
  onCancel: (runId: string) => void;
  onCli?: () => void;
  harness?: ReactNode;
  remote?: ReactNode;
  setup?: ReactNode;
}) {
  const offered = offeredVerbs(install);
  const [forgetting, setForgetting] = useState(false);

  return (
    <>
      {setup}
      {install.wsl === undefined ? (
        <section>
          <h2>Docker</h2>
          <DockerCheck environment={environment} />
        </section>
      ) : null}

      {offered.solo ? (
        <section className="offer" aria-label="Run it on its own">
          <h2>This folder is a tenant. Run it on its own too?</h2>
          <p className="muted">
            A workspace runs this folder&apos;s container, so there is nothing here to start. It can
            also be a deployment of its own: the scaffold goes into{" "}
            <span className="mono">.phoebe/</span> under the folder, the tenant&apos;s config moves
            in with it, and the root is left a pointer to it, so the workspace and the new
            deployment run on one config and one <span className="mono">.env</span>. It stays a
            tenant either way.
          </p>
          <div className="verbs">
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "init", beside: "tenant" })}
            >
              Run it on its own too
            </button>
          </div>
        </section>
      ) : null}

      <section>
        <h2>This install</h2>
        <p>
          <span className={`mark ${install.state}`} aria-hidden="true" />
          {install.state === "running"
            ? "The container is up."
            : install.state === "stopped"
              ? "The container is not up."
              : "This folder has no Phoebe install in it yet."}
          {install.detail === undefined ? null : <span className="muted"> — {install.detail}</span>}
        </p>
        <div className="verbs">
          {offered.init ? (
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "init" })}
            >
              Init
            </button>
          ) : null}
          {offered.start ? (
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "start" })}
            >
              Start
            </button>
          ) : null}
          {offered.stop ? (
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "stop" })}
            >
              Stop
            </button>
          ) : null}
          {offered.upgrade ? (
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "upgrade", check: true })}
            >
              Check for upgrades
            </button>
          ) : null}
          {offered.doctor ? (
            <button
              type="button"
              disabled={running}
              onClick={() => onStart({ install: install.dir, verb: "doctor" })}
            >
              Doctor
            </button>
          ) : null}
          {forgetting ? null : (
            <button type="button" className="quiet" onClick={() => setForgetting(true)}>
              Forget
            </button>
          )}
        </div>
        {forgetting ? (
          <p className="confirm" role="alert">
            Forget <strong>{install.name}</strong>? It leaves the rail; nothing on disk is deleted.{" "}
            <button type="button" className="danger" onClick={() => onForget(install.dir)}>
              Forget
            </button>{" "}
            <button type="button" className="quiet" onClick={() => setForgetting(false)}>
              Keep
            </button>
          </p>
        ) : null}
        <Versions install={install} environment={environment} />
        {forgetting ? null : (
          <p className="muted">
            Forgetting removes this install from the companion. Nothing on disk is deleted.
          </p>
        )}
        {trouble === null ? null : <p className="refusal">{trouble}</p>}
      </section>

      {remote}

      {harness}

      <SecretSetForm install={install} running={running} run={run} onStart={onStart} />

      <section>
        <h2>Last run</h2>
        <RunStatus run={run} onCancel={onCancel} onCli={onCli} />
      </section>
    </>
  );
}

/**
 * One field of the config, changed in place (#503, #527 §11).
 *
 * The fingerprint is not an input. It is whatever the tab above is showing, sent
 * with the edit, and the writer refuses `stale` when the file has moved since —
 * which is the whole of the concurrency story on both arms. There is nothing for
 * an operator to copy and nothing for them to get wrong.
 *
 * The value is typed as a JSON literal rather than guessed at. A config leaf is
 * a literal, and `"main"` and `main` are a string either way while `300000` and
 * `"300000"` are not — a form that decided for the operator would be the one
 * place a number quietly became a string.
 */
export function ConfigEditForm({
  install,
  config,
  running,
  receipt,
  onStart,
  tenant,
  heading = "Change one field",
}: {
  install: LocalInstall;
  config: ConfigReading | null;
  running: boolean;
  receipt: EditReceipt | null;
  onStart: (request: VerbRunRequest) => void;
  tenant?: string;
  heading?: string;
}) {
  const [field, setField] = useState("");
  const [literal, setLiteral] = useState("");
  const [unreadable, setUnreadable] = useState<string | null>(null);

  if (config === null || config.kind === "absent") return null;
  const file = config;

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    let request: VerbRunRequest;
    try {
      request = configSetRequest({
        install,
        config: file,
        path: field,
        literal,
        ...(tenant === undefined ? {} : { tenant }),
      });
    } catch (error) {
      setUnreadable(error instanceof Error ? error.message : String(error));
      return;
    }
    setUnreadable(null);
    onStart(request);
  }

  return (
    <>
      <h2>{heading}</h2>
      <p className="muted">
        Written straight to <span className="mono">{file.path}</span> on this machine. The edit
        checks itself against the file as this tab read it: if it has moved since, the edit is
        refused and says what to type instead.
      </p>
      <form className="verbs" onSubmit={submit}>
        <input
          aria-label="Config path"
          className="mono"
          placeholder="pipelines.work.pollIntervalMs"
          value={field}
          onChange={(event) => setField(event.target.value)}
        />
        <input
          aria-label="Value, as a JSON literal"
          className="mono"
          placeholder='300000, "main", true, null, ["renovate/"]'
          value={literal}
          onChange={(event) => setLiteral(event.target.value)}
        />
        <button type="submit" disabled={running || field.trim().length === 0}>
          Set
        </button>
      </form>
      {unreadable === null ? null : <p className="refusal">{unreadable}</p>}
      {receipt === null ? null : <ReceiptPanel receipt={receipt} />}
    </>
  );
}

/**
 * One secret, set on this install (#527 §7, §8).
 *
 * The value lives in this component's state and nowhere else: the field clears
 * on submit, nothing renders it back, and main holds it for the run and no
 * longer. The form also says which of the two writers will take it, because that
 * is a reading of the install's state rather than a choice, and an operator is
 * entitled to know where a token is about to land before they paste one.
 */
export function SecretSetForm({
  install,
  running,
  run,
  onStart,
}: {
  install: LocalInstall;
  running: boolean;
  run: VerbRun | null;
  onStart: (request: VerbRunRequest) => void;
}) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [tenant, setTenant] = useState("");
  const outcome = secretOutcomeOfRun(run);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    onStart(secretSetRequest({ install, key, value, tenant }));
    setValue("");
  }

  return (
    <section>
      <h2>Set a secret</h2>
      <p className="muted">{secretWriterReading(install)}</p>
      <p className="muted">
        The value goes straight from this window to this machine. Nothing is sealed to anybody and
        nothing is sent anywhere else.
      </p>
      <form className="verbs" onSubmit={submit}>
        <input
          aria-label="Secret key"
          className="mono"
          placeholder="GH_TOKEN"
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
        <input
          aria-label="Secret value"
          type="password"
          autoComplete="off"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <input
          aria-label="Tenant, on a workspace"
          className="mono"
          placeholder="owner/repo (a workspace only)"
          value={tenant}
          onChange={(event) => setTenant(event.target.value)}
        />
        <button type="submit" disabled={running || key.trim().length === 0 || value.length === 0}>
          Set
        </button>
      </form>
      {outcome === null ? null : <p className="outcome">{secretSetReading(outcome)}</p>}
    </section>
  );
}

function secretOutcomeOfRun(run: VerbRun | null): SecretSetOutcome | null {
  const outcome = run?.exit?.outcome;
  return outcome?.verb === "secret set" ? outcome.outcome : null;
}

function Versions({
  install,
  environment,
}: {
  install: LocalInstall;
  environment: CompanionEnvironment | null;
}) {
  const reading = versionReading(install, environment);
  return (
    <p className="muted">
      {reading.text}
      {reading.note === null ? null : ` — ${reading.note}`}
    </p>
  );
}

function DockerCheck({ environment }: { environment: CompanionEnvironment | null }) {
  const reading = dockerReading(environment);
  switch (reading.kind) {
    case "probing":
      return <p className="muted">Looking for Docker…</p>;
    case "missing":
      return (
        <p className="refusal">
          <code>docker</code> is not on this machine&apos;s PATH, and Phoebe drives Docker Compose.{" "}
          <a href={SETUP_HREF}>Set up this machine</a> installs it.
        </p>
      );
    case "daemon-down":
      return (
        <p className="refusal">
          Docker is installed but its daemon did not answer.{" "}
          <a href={SETUP_HREF}>Set up this machine</a> starts it.
        </p>
      );
    case "ready":
      return <p className="muted">{reading.text}</p>;
  }
}

function RunStatus({
  run,
  onCancel,
  onCli,
}: {
  run: VerbRun | null;
  onCancel: (runId: string) => void;
  onCli?: () => void;
}) {
  if (run === null) {
    return <p className="muted">Nothing has run on this install yet.</p>;
  }

  const finished = run.exit !== undefined;
  const cancellable = !finished && CANCELLABLE_VERBS.includes(run.verb);

  return (
    <>
      <p className="muted">
        <code>phoebe {run.verb}</code> ·{" "}
        {finished ? (run.exit!.code === 0 ? "finished" : `exited ${run.exit!.code}`) : "running…"}
        {cancellable ? (
          <>
            {" "}
            <button type="button" className="quiet" onClick={() => onCancel(run.runId)}>
              Cancel
            </button>
          </>
        ) : null}
      </p>
      {run.exit?.outcome === undefined ? null : (
        <p className={run.exit.code === 0 ? "outcome" : "refusal"}>
          {outcomeReading(run.exit.outcome)}
        </p>
      )}
      <div className="verbs">
        <button type="button" disabled={onCli === undefined} onClick={onCli}>
          Open its output in the console
        </button>
      </div>
    </>
  );
}

function UpgradeStatus({ run }: { run: VerbRun | null }) {
  if (run === null || run.verb !== "upgrade") return null;
  if (run.exit === undefined) {
    return (
      <p className="muted">
        Moving the engine. The console&apos;s cli tab has the run&apos;s output.
      </p>
    );
  }
  if (run.exit.outcome !== undefined) {
    return <p className="outcome">{outcomeReading(run.exit.outcome)}</p>;
  }
  return (
    <p className="refusal">
      The engine was not moved. The console&apos;s cli tab has what the run said.
    </p>
  );
}

function TenantList({
  tenants,
  onTenant,
}: {
  tenants: TenantConfigReading[];
  onTenant?: (dir: string) => void;
}) {
  if (tenants.length === 0) return null;
  return (
    <section className="tenant-configs" aria-label="Tenants">
      <h2>Tenants</h2>
      <p className="muted">
        Each child of this workspace keeps its own <code>phoebe.config.ts</code>. The root above
        names the fleet; these say what each member does.
      </p>
      <ul className="tenant-list">
        {tenants.map((tenant) => (
          <li key={tenant.dir}>
            <button
              type="button"
              className="tenant-link"
              disabled={onTenant === undefined}
              title={`Open the config of ${tenant.label}`}
              onClick={() => onTenant?.(tenant.dir)}
            >
              <span className="tenant-label">{tenant.label}</span>
              <span className="muted mono">
                {tenant.config.kind === "absent"
                  ? `no phoebe.config.ts in ${tenant.dir}`
                  : tenant.config.path}
              </span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
