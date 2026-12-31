import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AlertBody,
  BootstrapNeed,
  BootstrapPlan,
  BootstrapRun,
  BootstrapTool,
  CompanionUpdate,
  DesktopBridge,
  HarnessReport,
  LocalInstall,
  LocalReportEvent,
  RemoteRecord,
  VerbRunRequest,
  CompanionEnvironment,
  InstallPatch,
} from "phoebe-agent/contracts";
import type { Surface } from "./companion.ts";
import {
  consoleThemeChoiceOf,
  SYSTEM_CONSOLE_THEME,
  type ConsoleThemeChoice,
} from "./console-themes.ts";
import { ConsoleView, RemoteConsoleView, useSystemDark } from "./console-view.tsx";
import { ChevronRight } from "lucide-react";
import { routeCrumbs, type Crumbs } from "./crumbs.ts";
import { SettingsPage } from "./settings-page.tsx";
import { hostOfProcessPlatform } from "./host-icon.tsx";
import {
  availableUpdates,
  claudeAuthProblem,
  rootProblem,
  toolsProblem,
  updatesReading,
  volumesProblem,
  updatesSignature,
  type AvailableUpdate,
} from "./harness.ts";
import { InstallPage } from "./install-page.tsx";
import { TenantPage } from "./tenant-page.tsx";
import {
  dockerReading,
  hasOwnContainer,
  type InstallAction,
  type RailChild,
  type RailProblem,
} from "./local-install.ts";
import {
  busyInstalls,
  NO_ACTIVITY,
  runAnswered,
  runAsked,
  runEnded,
  runSeen,
  type RunActivity,
} from "./run-activity.ts";
import { createNotifier, type AlertSubject, type Notifiable } from "./notifications.ts";
import { AddRemote } from "./add-remote.tsx";
import { Rail } from "./rail.tsx";
import { RemotePage } from "./remote-page.tsx";
import { createRemoteClient } from "./remote-client.ts";
import {
  defaultDeviceLabel,
  hostSections,
  localJoins,
  remoteJoins,
  type RemoteAction,
} from "./remote-routes.ts";
import {
  ADD_HREF,
  HOME_HREF,
  HOME_ROUTE,
  PAUSED_HREF,
  parseRoute,
  remoteConsoleHref,
  remoteHref,
  SETUP_HREF,
  STATS_HREF,
  type Route,
} from "./route.ts";
import { FleetStatsPage } from "./fleet-stats-page.tsx";
import { statsDeployments, type StatsArm } from "./fleet-stats.ts";
import { localHistory } from "./history.ts";
import {
  deploymentKeyOf,
  localPaused,
  pausedDeployments,
  waitingTotal,
  type PausedDeployment,
} from "./paused.ts";
import { PausedInbox, type PausedFocus } from "./paused-page.tsx";
import { SetupPage } from "./setup-page.tsx";
import { readContext, textToCopy } from "./context-menu.ts";
import { CLI_CHANNEL } from "./logs-channels.ts";
import { UpdateAlerts } from "./update-alert.tsx";
import { exitOf } from "./verb-run.ts";
import { useLatest } from "./hooks.ts";

export function App({
  surface,
  bridge = null,
}: {
  surface: Surface;
  bridge?: DesktopBridge | null;
}) {
  const route = useRoute();
  const [installs, setInstalls] = useState<LocalInstall[]>([]);
  const [reports, setReports] = useState<Record<string, LocalReportEvent>>({});
  const [openInstall, setOpenInstall] = useState<string | null>(null);
  const [openView, setOpenView] = useState<"console" | "settings" | "tenant">("console");
  const [openChild, setOpenChild] = useState<string | null>(null);
  const [openTenant, setOpenTenant] = useState<string | null>(null);
  const [openChannel, setOpenChannel] = useState<string | null>(null);
  const [notifications, setNotifications] = useState(true);
  const [consoleTheme, setConsoleTheme] = useState<ConsoleThemeChoice>(SYSTEM_CONSOLE_THEME);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(false);
  const [harnessReports, setHarnessReports] = useState<Record<string, HarnessReport>>({});
  const [pausedAlert, setPausedAlert] = useState<PausedAlert | null>(null);
  const systemDark = useSystemDark();
  const chooseNotifications = (wanted: boolean): void => {
    setNotifications(wanted);
    if (wanted && typeof Notification !== "undefined") void Notification.requestPermission();
    if (bridge === null) return;
    void bridge.preferences
      .set({ notifications: wanted, consoleTheme, autoCheckUpdates })
      .then((saved) => setNotifications(saved.notifications), ignore);
  };
  const chooseAutoCheckUpdates = (wanted: boolean): void => {
    setAutoCheckUpdates(wanted);
    if (bridge === null) return;
    void bridge.preferences
      .set({ notifications, consoleTheme, autoCheckUpdates: wanted })
      .then((saved) => setAutoCheckUpdates(saved.autoCheckUpdates === true), ignore);
  };
  const chooseConsoleTheme = (choice: ConsoleThemeChoice): void => {
    setConsoleTheme(choice);
    if (bridge === null) return;
    void bridge.preferences
      .set({ notifications, consoleTheme: choice, autoCheckUpdates })
      .then((saved) => setConsoleTheme(consoleThemeChoiceOf(saved.consoleTheme)), ignore);
  };
  const now = useNow(1000);

  useEffect(() => {
    setOpenInstall(null);
  }, [route]);

  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.preferences.get().then((preferences) => {
      if (!live) return;
      setNotifications(preferences.notifications);
      setConsoleTheme(consoleThemeChoiceOf(preferences.consoleTheme));
      setAutoCheckUpdates(preferences.autoCheckUpdates === true);
    }, ignore);
    return () => {
      live = false;
    };
  }, [bridge]);

  const openAlert = useCallback((notifiable: Notifiable) => {
    globalThis.focus();
    const subject = notifiable.subject;
    if (notifiable.condition === "needs-input") {
      setPausedAlert((before) => ({
        seq: (before?.seq ?? 0) + 1,
        subject,
        pipeline: notifiable.pipeline,
        since: notifiable.since ?? null,
      }));
      setOpenInstall(null);
      window.location.hash = PAUSED_HREF;
      return;
    }
    if (subject?.arm === "local") setOpenInstall(subject.install);
    if (subject?.arm === "remote") window.location.hash = remoteHref(subject.deploymentId);
  }, []);

  const notifier = useMemo(
    () =>
      typeof Notification === "undefined"
        ? null
        : createNotifier({ Notification, open: openAlert }),
    [openAlert],
  );

  const wanted = useLatest(notifications);

  const notify = useCallback(
    (alert: AlertBody, arm: AlertSubject["arm"]) => {
      notifier?.show({
        alert,
        arm,
        enabled: wanted(),
        focused: typeof document === "undefined" ? false : document.hasFocus(),
      });
    },
    [notifier, wanted],
  );

  const updatesByInstall = useMemo(() => {
    const found: Record<string, AvailableUpdate[]> = {};
    for (const install of installs) {
      const updates = availableUpdates(
        install,
        reports[install.dir] ?? null,
        harnessReports[install.dir] ?? null,
      );
      if (updates.length > 0) found[install.dir] = updates;
    }
    return found;
  }, [installs, reports, harnessReports]);

  useEffect(() => {
    if (bridge === null) return;
    return bridge.harness.reports(({ install, report }) => {
      setHarnessReports((held) => ({ ...held, [install]: report }));
    });
  }, [bridge]);

  const installProblems = useMemo(() => {
    const found: Record<string, RailProblem[]> = {};
    for (const install of installs) {
      const problems = [
        ...rootProblem(install, reports[install.dir] ?? null, harnessReports[install.dir] ?? null),
        ...volumesProblem(harnessReports[install.dir] ?? null),
        ...toolsProblem(install, reports[install.dir] ?? null, harnessReports[install.dir] ?? null),
        ...claudeAuthProblem(harnessReports[install.dir] ?? null, (slug) =>
          hasOwnContainer(install, reports[install.dir] ?? null, slug),
        ),
      ];
      if (problems.length > 0) found[install.dir] = problems;
    }
    return found;
  }, [installs, reports, harnessReports]);

  const readLocally = useRef<Record<string, string>>({});
  useEffect(() => {
    if (bridge === null) return;
    for (const install of installs) {
      if (install.state === "not-initialised") continue;
      const standing = `${install.state}:${install.containerVersion ?? ""}`;
      if (readLocally.current[install.dir] === standing) continue;
      readLocally.current[install.dir] = standing;
      void bridge.harness.check(install.dir, { lookUp: false }).catch(ignore);
    }
  }, [bridge, installs]);

  const toldUpdates = useRef<Record<string, string>>({});
  useEffect(() => {
    for (const install of installs) {
      const updates = updatesByInstall[install.dir];
      if (updates === undefined) continue;
      const signature = updatesSignature(updates);
      if (toldUpdates.current[install.dir] === signature) continue;
      toldUpdates.current[install.dir] = signature;
      notifier?.raise(
        {
          tag: `${install.dir}:updates`,
          title: install.name,
          body: `Updates are available: ${updatesReading(updates)}.`,
          subject: { arm: "local", install: install.dir },
          pipeline: null,
        },
        {
          enabled: wanted(),
          focused: typeof document === "undefined" ? false : document.hasFocus(),
        },
      );
    }
  }, [installs, updatesByInstall, notifier, wanted]);

  useEffect(() => {
    if (bridge === null || typeof document === "undefined") return;
    const onContextMenu = (event: MouseEvent): void => {
      const read = readContext(
        event.target instanceof Element ? event.target : null,
        document.getSelection()?.toString() ?? "",
      );
      if (read === null) return;
      event.preventDefault();
      void bridge.menu.show(read.request).then(
        (choice) => {
          const text = textToCopy(choice, read);
          if (text !== null) void navigator.clipboard.writeText(text).catch(ignore);
          if (choice === "select-all" && read.box instanceof Element) {
            const range = document.createRange();
            range.selectNodeContents(read.box);
            const selection = document.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
        },
        (error: unknown) => {
          console.warn("The right-click's choice was refused:", error);
        },
      );
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [bridge]);

  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.installs.list().then(
      (listed) => {
        if (live) setInstalls(listed);
      },
      () => undefined,
    );
    const unsubscribe = bridge.installs.changes((changed) => setInstalls(changed));
    return () => {
      live = false;
      unsubscribe();
    };
  }, [bridge]);

  useEffect(() => {
    if (bridge === null) return;
    return bridge.installs.reports((event) => {
      setReports((held) => ({ ...held, [event.install]: event }));
    });
  }, [bridge]);

  useEffect(() => {
    if (bridge === null) return;
    return bridge.installs.alerts((event) => notify(event.alert, "local"));
  }, [bridge, notify]);

  const [remotes, setRemotes] = useState<RemoteRecord[]>([]);
  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.remotes.list().then(
      (listed) => {
        if (live) setRemotes(listed);
      },
      () => undefined,
    );
    const offChanges = bridge.remotes.changes((changed) => setRemotes(changed));
    const offReports = bridge.remotes.reports((event) =>
      setRemotes((held) =>
        held.some((record) => record.deploymentId === event.deploymentId)
          ? held.map((record) =>
              record.deploymentId === event.deploymentId ? event.record : record,
            )
          : [...held, event.record],
      ),
    );
    const offAlerts = bridge.remotes.alerts((event) => notify(event.alert, "remote"));
    return () => {
      live = false;
      offChanges();
      offReports();
      offAlerts();
    };
  }, [bridge, notify]);

  const [tailscale, setTailscale] = useState<{ running: boolean; detail: string } | null>(null);
  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    const ask = (): void => {
      bridge.remotes.tailscale().then(
        (answer) => {
          if (live) setTailscale(answer);
        },
        () => undefined,
      );
    };
    ask();
    const timer = setInterval(ask, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [bridge]);

  const [adding, setAdding] = useState<{ prefill: string; label?: string } | null>(null);
  const pairAgain = useCallback(
    (record: RemoteRecord) => setAdding({ prefill: record.url, label: record.label }),
    [],
  );

  const paired = useCallback((record: RemoteRecord) => {
    setRemotes((held) =>
      held.some((candidate) => candidate.deploymentId === record.deploymentId)
        ? held.map((candidate) =>
            candidate.deploymentId === record.deploymentId ? record : candidate,
          )
        : [...held, record],
    );
  }, []);

  const [busyRemotes, setBusyRemotes] = useState<ReadonlySet<string>>(() => new Set());
  const runRemoteAction = useCallback(
    async (record: RemoteRecord, action: RemoteAction): Promise<void> => {
      if (bridge === null) return;
      const id = record.deploymentId;
      setBusyRemotes((held) => new Set(held).add(id));
      try {
        const client = createRemoteClient(bridge, id);
        await (action === "pause" ? client.fleetStop() : client.fleetStart());
      } catch {
      } finally {
        setBusyRemotes((held) => {
          const next = new Set(held);
          next.delete(id);
          return next;
        });
      }
    },
    [bridge],
  );

  const dropRemote = useCallback(
    (record: RemoteRecord, how: "signOut" | "forget") => {
      if (bridge === null) return;
      const call = how === "signOut" ? bridge.remotes.signOut : bridge.remotes.forget;
      void call(record.deploymentId).then(
        () => {
          setRemotes((held) =>
            held.filter((candidate) => candidate.deploymentId !== record.deploymentId),
          );
          if (window.location.hash.startsWith(`#/r/${encodeURIComponent(record.deploymentId)}`)) {
            window.location.hash = HOME_HREF;
          }
        },
        () => undefined,
      );
    },
    [bridge],
  );

  useEffect(() => {
    if (bridge === null || openInstall === null) return;
    bridge.installs.refresh(openInstall).then(
      (event) => setReports((held) => ({ ...held, [event.install]: event })),
      () => undefined,
    );
    return undefined;
  }, [bridge, openInstall]);

  useEffect(() => {
    if (bridge === null || openInstall === null || typeof window === "undefined") return;
    const reread = (): void => {
      bridge.installs.refresh(openInstall).then(
        (event) => setReports((held) => ({ ...held, [event.install]: event })),
        () => undefined,
      );
    };
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, [bridge, openInstall]);

  const addInstall = useCallback(
    (inside?: "wsl") => {
      if (bridge === null) return;
      void bridge.installs.pick(inside).then(async (dir) => {
        if (dir === null) return;
        const added = await bridge.installs.add(dir);
        setInstalls(added);
        const state = added.find((install) => install.dir === dir)?.state;
        setOpenView(state === "not-initialised" ? "settings" : "console");
        setOpenTenant(null);
        setOpenInstall(dir);
      });
    },
    [bridge],
  );

  const [wslDistros, setWslDistros] = useState<string[]>([]);
  const [platform, setPlatform] = useState<string | null>(null);
  const [environment, setEnvironment] = useState<CompanionEnvironment | null>(null);
  const readings = useRef(0);
  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    const take = (probed: CompanionEnvironment): void => {
      if (!live) return;
      readings.current += 1;
      setWslDistros(probed.wslDistros);
      setPlatform(probed.platform);
      setEnvironment(probed);
    };
    bridge.environment().then(take, () => undefined);
    const stop = bridge.environmentChanges(take);
    return () => {
      live = false;
      stop();
    };
  }, [bridge]);

  const { plan: setupPlan, run: setupRun, runStep } = useBootstrap(bridge, environment);

  const sentToSetup = useRef(false);
  useEffect(() => {
    if (environment === null || sentToSetup.current) return;
    sentToSetup.current = true;
    if (dockerReading(environment).kind === "ready") return;
    if (parseRoute(window.location.hash).page === "home") window.location.hash = SETUP_HREF;
  }, [environment]);

  const dockerReady = environment !== null && dockerReading(environment).kind === "ready";
  useEffect(() => {
    if (route.page === "setup" && dockerReady) window.location.hash = HOME_HREF;
  }, [route.page, dockerReady]);

  useEffect(() => {
    if (bridge === null || route.page !== "setup" || dockerReady) return;
    const timer = setInterval(() => {
      const asked = readings.current;
      bridge.environment().then((probed) => {
        if (readings.current === asked) setEnvironment(probed);
      }, noop);
    }, SETUP_REPROBE_MS);
    return () => clearInterval(timer);
  }, [bridge, route.page, dockerReady]);

  const [activity, setActivity] = useState<RunActivity>(NO_ACTIVITY);
  const activityRef = useRef(activity);
  activityRef.current = activity;
  useEffect(() => {
    if (bridge === null) return;
    const offLines = bridge.runs.lines((line) => {
      if (activityRef.current.runs.has(line.runId)) return;
      for (const install of installs) {
        void bridge.runs.current(install.dir).then((current) => {
          if (current !== null && current.runId === line.runId && current.exit === undefined) {
            setActivity((held) => runSeen(held, line.runId, install.dir));
          }
        }, noop);
      }
    });
    const offExits = bridge.runs.exits((exit) => {
      setActivity((held) => runEnded(held, exit.runId));
    });
    return () => {
      offLines();
      offExits();
    };
  }, [bridge, installs]);

  const startTracked = useCallback(
    async (request: VerbRunRequest): Promise<string | null> => {
      if (bridge === null) return null;
      setActivity((held) => runAsked(held, request.install));
      let runId: string | null = null;
      try {
        runId = await bridge.runs.start(request);
      } catch {
        runId = null;
      }
      setActivity((held) => runAnswered(held, request.install, runId));
      return runId;
    },
    [bridge],
  );

  const runAction = useCallback(
    async (dir: string, action: InstallAction): Promise<void> => {
      if (bridge === null) return;
      switch (action) {
        case "start":
          await startTracked({ install: dir, verb: "start" });
          return;
        case "pause":
          await startTracked({ install: dir, verb: "stop" });
          return;
        case "stop":
          await startTracked({ install: dir, verb: "stop", now: true });
          return;
        case "restart": {
          const stopped = await startTracked({ install: dir, verb: "stop" });
          if (stopped === null) return;
          await exitOf(bridge, dir, stopped);
          await startTracked({ install: dir, verb: "start" });
          return;
        }
      }
    },
    [bridge, startTracked],
  );

  const forgetInstall = useCallback(
    (dir: string) => {
      if (bridge === null) return;
      void bridge.installs.remove(dir).then((remaining) => {
        setInstalls(remaining);
        setOpenInstall((current) => (current === dir ? null : current));
      });
    },
    [bridge],
  );

  const updateInstall = useCallback(
    async (dir: string, patch: InstallPatch): Promise<void> => {
      if (bridge === null) return;
      const { installs: next, dir: now } = await bridge.installs.update(dir, patch);
      setInstalls(next);
      if (now !== dir) setOpenInstall((current) => (current === dir ? now : current));
    },
    [bridge],
  );

  const open = installs.find((install) => install.dir === openInstall) ?? null;
  const update = useCompanionUpdate(bridge);
  const joinsByInstall = useMemo(
    () => localJoins(installs, reports, remotes),
    [installs, reports, remotes],
  );
  const joinsByRemote = useMemo(
    () => remoteJoins(installs, reports, remotes),
    [installs, reports, remotes],
  );
  const paused = useMemo(
    () => pausedDeployments(installs, reports, remotes, joinsByRemote),
    [installs, reports, remotes, joinsByRemote],
  );
  const pausedFocus = useMemo(
    (): PausedFocus | null =>
      pausedAlert === null
        ? null
        : {
            seq: pausedAlert.seq,
            hint: {
              deployment: deploymentKeyOf(pausedAlert.subject, joinsByRemote),
              pipeline: pausedAlert.pipeline,
              since: pausedAlert.since,
            },
          },
    [pausedAlert, joinsByRemote],
  );
  const pausedSource = useCallback(
    (deployment: PausedDeployment) =>
      bridge === null
        ? null
        : deployment.arm.kind === "local"
          ? localPaused(bridge, deployment.arm.dir)
          : createRemoteClient(bridge, deployment.arm.deploymentId).paused,
    [bridge],
  );
  const stats = useMemo(
    () => statsDeployments(installs, reports, remotes, joinsByRemote),
    [installs, reports, remotes, joinsByRemote],
  );
  const statsReader = useCallback(
    (arm: StatsArm) =>
      bridge === null
        ? null
        : arm.kind === "local"
          ? localHistory(bridge, arm.dir)
          : createRemoteClient(bridge, arm.deploymentId).history,
    [bridge],
  );
  const openRemote =
    route.page === "remote"
      ? (remotes.find((record) => record.deploymentId === route.deploymentId) ?? null)
      : null;
  const deviceLabel = defaultDeviceLabel(null);

  return (
    <div className="frame">
      <Rail
        surface={surface}
        installs={installs}
        selected={openInstall}
        selectedChild={openView === "tenant" ? openChild : null}
        onSelect={(dir) => {
          setOpenView("console");
          setOpenTenant(null);
          setOpenChannel(null);
          setOpenInstall(dir);
        }}
        onHome={() => setOpenInstall(null)}
        reports={reports}
        updates={Object.fromEntries(
          Object.entries(updatesByInstall).map(([dir, updates]) => [dir, updates.length]),
        )}
        problems={installProblems}
        {...(platform === null ? {} : { platform })}
        update={update}
        remotes={remotes}
        selectedRemote={route.page === "remote" ? route.deploymentId : null}
        now={now}
        tailscale={tailscale}
        localJoins={joinsByInstall}
        remoteJoins={joinsByRemote}
        waiting={waitingTotal(paused)}
        pausedOpen={route.page === "paused" && open === null}
        {...(bridge === null
          ? {}
          : {
              onAdd: () => {
                setOpenInstall(null);
                window.location.hash = ADD_HREF;
              },
              busy: busyInstalls(activity),
              onSettings: (dir: string) => {
                setOpenView("settings");
                setOpenTenant(null);
                setOpenInstall(dir);
              },
              onChild: (dir: string, child: RailChild) => {
                setOpenView("console");
                setOpenTenant(child.slug);
                setOpenChannel(null);
                setOpenInstall(dir);
              },
              onChildSettings: (dir: string, child: RailChild) => {
                setOpenView("tenant");
                setOpenChild(child.dir);
                setOpenTenant(null);
                setOpenInstall(dir);
              },
              onAction: (dir: string, action: InstallAction) => {
                setOpenView("console");
                setOpenTenant(null);
                setOpenChannel(CLI_CHANNEL);
                setOpenInstall(dir);
                void runAction(dir, action);
              },
              onDownload: () => void bridge.updates.download().catch(noop),
              onRestart: () => void bridge.updates.restart().catch(noop),
              onRemote: (deploymentId: string) => {
                setOpenInstall(null);
                window.location.hash = remoteConsoleHref(deploymentId);
              },
              onRemoteSettings: (deploymentId: string) => {
                setOpenInstall(null);
                window.location.hash = remoteHref(deploymentId);
              },
              onAddRemote: () => setAdding({ prefill: "" }),
              onPairAgain: pairAgain,
              onOpenRemoteRoute: (record: RemoteRecord) => {
                setOpenInstall(null);
                window.location.hash = remoteHref(record.deploymentId);
              },
              busyRemotes,
              onRemoteAction: (record: RemoteRecord, action: RemoteAction) => {
                setOpenInstall(null);
                window.location.hash = remoteConsoleHref(record.deploymentId);
                void runRemoteAction(record, action);
              },
              onRemoteChild: (record: RemoteRecord, child: RailChild) => {
                setOpenInstall(null);
                window.location.hash = remoteConsoleHref(
                  record.deploymentId,
                  child.slug ?? undefined,
                );
              },
              selectedRemoteChild:
                route.page === "remote" && route.console === true ? (route.tenant ?? null) : null,
              stats,
              onStats: () => {
                setOpenInstall(null);
                window.location.hash = STATS_HREF;
              },
              onPaused: () => {
                setOpenInstall(null);
                window.location.hash = PAUSED_HREF;
              },
            })}
      />
      <section className="pane">
        <RouteLine
          crumbs={routeCrumbs({
            surface,
            route,
            open,
            view: openView,
            tenant: openTenant,
            remote: openRemote,
            child:
              open?.workspace?.children
                .filter((child) => child.dir === openChild)
                .map((child) => child.slug ?? child.name)[0] ?? null,
          })}
        />
        {bridge === null ? null : (
          <UpdateAlerts
            bridge={bridge}
            installs={installs}
            events={reports}
            reports={harnessReports}
            onReview={(dir) => {
              setOpenView("settings");
              setOpenTenant(null);
              setOpenInstall(dir);
            }}
          />
        )}
        {open !== null && bridge !== null && openView === "console" ? (
          <ConsoleView
            key={`${open.dir}#${openTenant ?? ""}#${openChannel ?? ""}`}
            bridge={bridge}
            install={open}
            channel={openChannel}
            host={
              open.wsl === undefined
                ? platform === null
                  ? null
                  : hostOfProcessPlatform(platform)
                : "wsl"
            }
            report={reports[open.dir] ?? null}
            problems={installProblems[open.dir] ?? []}
            tenant={openTenant}
            theme={consoleTheme}
            onSettings={() => setOpenView("settings")}
          />
        ) : open !== null && bridge !== null && openView === "tenant" && openChild !== null ? (
          <TenantPage
            key={`${open.dir}#${openChild}`}
            install={open}
            tenant={openChild}
            bridge={bridge}
            report={reports[open.dir] ?? null}
            now={now}
            onWorkspace={() => setOpenView("settings")}
          />
        ) : open !== null && bridge !== null ? (
          <InstallPage
            key={open.dir}
            install={open}
            bridge={bridge}
            onTenant={(dir) => {
              setOpenChild(dir);
              setOpenView("tenant");
            }}
            onConsole={() => {
              setOpenTenant(null);
              setOpenChannel(null);
              setOpenView("console");
            }}
            onCli={() => {
              setOpenTenant(null);
              setOpenChannel(CLI_CHANNEL);
              setOpenView("console");
            }}
            report={reports[open.dir] ?? null}
            now={now}
            onUpdate={updateInstall}
            onForget={forgetInstall}
            joined={joinsByInstall[open.dir] ?? null}
            defaultLabel={deviceLabel}
            onOpenRemote={(record) => {
              setOpenInstall(null);
              window.location.hash = remoteHref(record.deploymentId);
            }}
            onPaired={paired}
          />
        ) : route.page === "remote" && bridge !== null ? (
          openRemote === null ? (
            <main className="main">
              <h1>Not paired</h1>
              <p className="muted">
                This companion holds no pairing for{" "}
                <span className="mono">{route.deploymentId}</span>. Add it from the rail with a
                pairing link, or an address and a code.
              </p>
            </main>
          ) : route.console === true ? (
            <RemoteConsoleView
              key={openRemote.deploymentId}
              bridge={bridge}
              record={openRemote}
              now={now}
              theme={consoleTheme}
              tenant={route.tenant ?? null}
              onSettings={() => {
                window.location.hash = remoteHref(openRemote.deploymentId);
              }}
            />
          ) : (
            <RemotePage
              key={openRemote.deploymentId}
              record={openRemote}
              bridge={bridge}
              tab={route.tab ?? "overview"}
              now={now}
              joined={joinsByRemote[openRemote.deploymentId] ?? null}
              onTab={(tab) => {
                window.location.hash = remoteHref(openRemote.deploymentId, tab);
              }}
              onConsole={() => {
                window.location.hash = remoteConsoleHref(openRemote.deploymentId);
              }}
              onPairAgain={pairAgain}
              onSignOut={(record) => dropRemote(record, "signOut")}
              onForget={(record) => dropRemote(record, "forget")}
              onOpenLocal={(install) => {
                setOpenView("console");
                setOpenTenant(null);
                setOpenChannel(null);
                setOpenInstall(install.dir);
              }}
            />
          )
        ) : route.page === "paused" && bridge !== null ? (
          <PausedInbox
            deployments={paused}
            sourceOf={pausedSource}
            now={now}
            focus={pausedFocus}
            onFocused={() => setPausedAlert(null)}
          />
        ) : route.page === "stats" && bridge !== null ? (
          <FleetStatsPage deployments={stats} readerOf={statsReader} now={now} />
        ) : route.page === "setup" ? (
          <SetupPage
            environment={environment}
            plan={setupPlan}
            run={setupRun}
            {...(bridge === null ? {} : { onRun: runStep })}
          />
        ) : route.page === "settings" ? (
          <SettingsPage
            surface={surface}
            environment={environment}
            systemDark={systemDark}
            notifications={notifications}
            consoleTheme={consoleTheme}
            autoCheckUpdates={autoCheckUpdates}
            update={update}
            {...(bridge === null
              ? {}
              : {
                  onNotifications: chooseNotifications,
                  onConsoleTheme: chooseConsoleTheme,
                  onAutoCheckUpdates: chooseAutoCheckUpdates,
                  onCheckUpdate: () => void bridge.updates.check().catch(noop),
                  onDownloadUpdate: () => void bridge.updates.download().catch(noop),
                  onRestartUpdate: () => void bridge.updates.restart().catch(noop),
                })}
          />
        ) : (
          <CompanionHome
            installs={installs}
            remotes={remotes}
            now={now}
            tailscale={tailscale}
            dockerReady={environment === null || dockerReading(environment).kind === "ready"}
            onAdd={bridge === null ? undefined : () => addInstall()}
            onAddWsl={
              bridge === null || wslDistros.length === 0 ? undefined : () => addInstall("wsl")
            }
            onAddRemote={bridge === null ? undefined : () => setAdding({ prefill: "" })}
            onPairAgain={pairAgain}
          />
        )}
      </section>
      {adding !== null && bridge !== null ? (
        <AddRemote
          bridge={bridge}
          defaultLabel={deviceLabel}
          prefill={adding.prefill}
          {...(adding.label === undefined ? {} : { prefillLabel: adding.label })}
          records={remotes}
          joinedInstallOf={(deploymentId) =>
            remoteJoins(installs, reports, [{ deploymentId } as RemoteRecord])[deploymentId] ?? null
          }
          tailscaleRunning={tailscale === null ? null : tailscale.running}
          onPaired={paired}
          onClose={() => setAdding(null)}
          onOpen={(deploymentId) => {
            setAdding(null);
            setOpenInstall(null);
            window.location.hash = remoteHref(deploymentId);
          }}
        />
      ) : null}
    </div>
  );
}

function CompanionHome({
  installs,
  remotes,
  now,
  tailscale,
  dockerReady,
  onAdd,
  onAddWsl,
  onAddRemote,
  onPairAgain,
}: {
  installs: LocalInstall[];
  remotes: readonly RemoteRecord[];
  now: Date;
  tailscale: { running: boolean; detail: string } | null;
  dockerReady: boolean;
  onAdd: (() => void) | undefined;
  onAddWsl: (() => void) | undefined;
  onAddRemote: (() => void) | undefined;
  onPairAgain: (record: RemoteRecord) => void;
}) {
  const sections = hostSections(remotes, now);
  return (
    <main className="main">
      <h1>Phoebe</h1>
      {tailscale !== null && !tailscale.running ? (
        <p className="warning" role="status">
          Tailscale is off on this machine, so no remote below can be reached. Start it; every
          remote retries at once.
        </p>
      ) : null}
      {sections.map((section) => (
        <section key={section.host} className="machine" aria-label={section.host}>
          <h2>
            <span className="mono">{section.host}</span>{" "}
            <span className="muted small">
              {section.rows.length === 1 ? "1 deployment" : `${section.rows.length} deployments`}
            </span>
          </h2>
          <ul className="cards">
            {section.rows.map((row) => (
              <li
                key={row.record.deploymentId}
                className={`cell${row.attention ? " attention" : ""}`}
              >
                <a href={remoteHref(row.record.deploymentId)}>
                  <strong>{row.record.name}</strong>
                </a>{" "}
                <span className={`muted ${row.tone}`}>{row.text}</span>
                {row.blocked === null ? null : (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="quiet"
                      onClick={() =>
                        row.blocked?.action === "update" ? undefined : onPairAgain(row.record)
                      }
                    >
                      {row.blocked.action}
                    </button>
                  </>
                )}
                {row.expiry === null ? null : <div className="warning small">{row.expiry}</div>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {onAddRemote === undefined ? null : (
        <p className="actions">
          <button type="button" onClick={onAddRemote}>
            + add a remote
          </button>{" "}
          <span className="muted small">paste a pairing link, or an address and a code</span>
        </p>
      )}
      <section>
        <h2>This machine</h2>
        {dockerReady ? null : (
          <p className="refusal">
            Docker is not ready on this machine, so no local install can start.{" "}
            <a href={SETUP_HREF}>Set up this machine</a>.
          </p>
        )}
        {installs.length === 0 ? (
          <p className="muted">
            No local install yet. A local install is a repository folder on this machine that the
            companion drives through Docker Compose.
            {onAddWsl === undefined
              ? null
              : " A folder inside a WSL distro counts, and its Docker is asked inside the distro."}
          </p>
        ) : (
          <p className="muted">
            {installs.length} local install{installs.length === 1 ? "" : "s"}. Pick one on the rail
            to take it from nothing to running.
          </p>
        )}
        {onAdd === undefined ? null : (
          <p className="actions">
            <button type="button" onClick={onAdd}>
              Add a folder
            </button>
            {onAddWsl === undefined ? null : (
              <button type="button" onClick={onAddWsl}>
                Add a WSL folder
              </button>
            )}
          </p>
        )}
      </section>
    </main>
  );
}

function ignore(): void {}

type PausedAlert = {
  seq: number;
  subject: AlertSubject | null;
  pipeline: string | null;
  since: string | null;
};

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() =>
    typeof window === "undefined" ? HOME_ROUTE : parseRoute(window.location.hash),
  );
  useEffect(() => {
    const onHashChange = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    onHashChange();
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return route;
}

function useCompanionUpdate(bridge: DesktopBridge | null): CompanionUpdate | null {
  const [update, setUpdate] = useState<CompanionUpdate | null>(null);

  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.updates.state().then(
      (state) => {
        if (live) setUpdate(state);
      },
      () => undefined,
    );
    const unsubscribe = bridge.updates.changes((changed) => setUpdate(changed));
    return () => {
      live = false;
      unsubscribe();
    };
  }, [bridge]);

  return update;
}

function useNow(everyMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

function noop(): void {}

const SETUP_REPROBE_MS = 15_000;

function useBootstrap(
  bridge: DesktopBridge | null,
  environment: CompanionEnvironment | null,
): {
  plan: BootstrapPlan | null;
  run: BootstrapRun | null;
  runStep: (step: { tool: BootstrapTool; need: BootstrapNeed }) => void;
} {
  const [plan, setPlan] = useState<BootstrapPlan | null>(null);
  const [run, setRun] = useState<BootstrapRun | null>(null);

  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.bootstrap.plan().then((read) => {
      if (live) setPlan(read);
    }, ignore);
    return () => {
      live = false;
    };
  }, [bridge, environment]);

  useEffect(() => {
    if (bridge === null) return;
    let live = true;
    bridge.bootstrap.current().then((held) => {
      if (live) setRun(held);
    }, ignore);
    const stopLines = bridge.bootstrap.lines((line) =>
      setRun((held) => (held === null ? held : { ...held, lines: [...held.lines, line] })),
    );
    const stopExits = bridge.bootstrap.exits((exit) =>
      setRun((held) => (held === null ? held : { ...held, exit })),
    );
    return () => {
      live = false;
      stopLines();
      stopExits();
    };
  }, [bridge]);

  const runStep = useCallback(
    (step: { tool: BootstrapTool; need: BootstrapNeed }) => {
      if (bridge === null) return;
      bridge.bootstrap.run(step).then(setRun, ignore);
    },
    [bridge],
  );

  return { plan, run, runStep };
}

function RouteLine({ crumbs }: { crumbs: Crumbs }) {
  return (
    <header className="pane-route">
      <nav className="crumbs" aria-label="Where you are">
        {crumbs.map((crumb, index) => (
          <span key={index} className={index === crumbs.length - 1 ? "crumb current" : "crumb"}>
            {index === 0 ? null : <ChevronRight size={13} aria-hidden="true" />}
            <span className="crumb-text">{crumb}</span>
          </span>
        ))}
      </nav>
    </header>
  );
}
