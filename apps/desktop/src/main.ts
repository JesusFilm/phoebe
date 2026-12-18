import { spawn } from "node:child_process";
import { accessSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  shell,
} from "electron";
import electronUpdater from "electron-updater";
import type {
  CompanionEnvironment,
  CompanionPreferences,
  ClaudeSignInOutcome,
  ContextMenuChoice,
  ContextMenuRequest,
  CompanionUpdate,
  LocalInstall,
  LocalReportEvent,
  RemotePassthrough,
  VerbRun,
  VerbRunRequest,
  InstallPatch,
  InstallRepair,
  RepairOutcome,
  HarnessApplyOutcome,
  HarnessName,
  HarnessRemoveOutcome,
  HarnessReport,
  HarnessUpdate,
  HarnessUpdateOutcome,
  HistoryPage,
  HistoryQuery,
  ObserveRequest,
  ObserveResponse,
  PausedListResponse,
  PausedVerbResponse,
  ToolAddOutcome,
} from "phoebe-agent/contracts";
import { createCompanionAlerts } from "./alerting.ts";
import { claudeLoginCommand } from "./claude-auth.ts";
import { contextMenuTemplate } from "./context-menu.ts";
import { openTerminal } from "./open-folder.ts";
import { answering, BRIDGE_CHANNELS, BridgeRefusal, type BridgeResult } from "./channels.ts";
import {
  addInstall,
  COMPANION_FILE,
  readCompanionFile,
  removeInstall,
  writeCompanionFile,
  type CompanionFile,
  updateInstall,
} from "./companion-file.ts";
import { CONSOLE_SCHEME, consoleFileFor } from "./console-scheme.ts";
import { consoleSource } from "./console-source.ts";
import { createContainerLogs } from "./container-logs.ts";
import {
  defaultEventSpawner,
  readContainerReport,
  watchContainerEvents,
} from "./container-read.ts";
import { deploymentDirOf } from "./deployment-dir.ts";
import { createBootstrap, makeHas, type BootstrapSpawner } from "./bootstrap.ts";
import { probeDocker } from "./docker.ts";
import { appRequestArg, createGithubApp } from "./github-app.ts";
import { repoSlugArg, verifyGithubToken } from "./github-token.ts";
import { CONTAINER_UID, grantEnvAccess } from "./env-access.ts";
import { tenantFilesOf } from "./tenant-files.ts";
import { createHarness } from "./harness.ts";
import { readContainerHistory } from "./history-read.ts";
import { runContainerObserve } from "./observe-run.ts";
import { readContainerPaused, runContainerPausedVerb } from "./paused-run.ts";
import { allInstallFacts, directoryFactsWithAccess, installFacts } from "./install-facts.ts";
import { createLocalReads } from "./local-read.ts";
import { createRemoteArm, type RemoteArm } from "./remote-arm.ts";
import { createUpdateWatch } from "./update-watch.ts";
import {
  defaultCommandRunner,
  formatResolveFailure,
  resolveDeploymentCompose,
  type CommandRunner,
  type DeploymentCompose,
} from "../../../src/deployment-compose.ts";
import { findTailscaleCli, parseTailscaleStatus } from "../../../src/tailscale-serve.ts";
import { CHECK_EVERY_MS, createCompanionUpdates, type UpdaterControls } from "./updates.ts";
import { createDispatchVerb, packageRoot } from "./verb-dispatch.ts";
import { createVerbRuns } from "./verb-runs.ts";
import {
  applicationMenuTemplate,
  chromeShortcutFor,
  titleBarOverlayFor,
  windowChromeOptions,
  type ChromeShortcut,
} from "./window-chrome.ts";
import {
  listWslDistros,
  WSL_PICKER_ROOT,
  wslEventSpawner,
  wslLocationOf,
  wslRunner,
} from "./wsl.ts";

protocol.registerSchemesAsPrivileged([
  {
    scheme: CONSOLE_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

if (!app.requestSingleInstanceLock()) app.exit(0);

function consoleBundleDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "console")
    : path.join(import.meta.dirname, "..", "..", "..", "console");
}

function companionFile(): string {
  return path.join(app.getPath("userData"), COMPANION_FILE);
}

function readCompanion(): CompanionFile {
  try {
    return readCompanionFile(companionFile());
  } catch (error) {
    throw new BridgeRefusal({
      code: "unknown",
      message: error instanceof Error ? error.message : String(error),
      instruction: `Fix or delete ${companionFile()} and reopen the companion.`,
    });
  }
}

const alerts = createCompanionAlerts();

function showBadge(): void {
  app.setBadgeCount(alerts.badge());
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(channel, payload);
  }
}

async function listInstalls(): Promise<LocalInstall[]> {
  const stored = readCompanion().installs;
  const docker = await probeDocker();
  const installs = await allInstallFacts(stored, { dockerPresent: docker.present });
  reads.sync(installs);
  return installs;
}

async function factsFor(dir: string): Promise<LocalInstall | null> {
  const stored = readCompanion().installs.find((install) => install.dir === dir);
  if (stored === undefined) return null;
  const docker = await probeDocker();
  return installFacts(stored, { dockerPresent: docker.present });
}

const harness = createHarness({
  runnerFor: (dir) => {
    const wsl = wslLocationOf(dir);
    return wsl === null ? defaultCommandRunner : wslRunner(wsl, defaultCommandRunner);
  },
  template: () =>
    readFileSync(path.join(packageRoot(), "templates", "container", "Dockerfile"), "utf8"),
});

const updateWatch = createUpdateWatch({
  enabled: () => readCompanion().preferences.autoCheckUpdates,
  installs: listInstalls,
  check: (install, lookUp) =>
    harness.check({ dir: install.dir, running: install.state === "running", lookUp }),
  emit: (install, report) => broadcast(BRIDGE_CHANNELS.harnessReport, { install, report }),
});

async function openClaudeSignIn(): Promise<ClaudeSignInOutcome> {
  const command = claudeLoginCommand(process.platform);
  if (command === null) {
    return { opened: false, detail: `No terminal is known to open on ${process.platform}.` };
  }
  const probe = await defaultCommandRunner({
    file: process.platform === "win32" ? "where.exe" : "sh",
    args: process.platform === "win32" ? ["claude"] : ["-c", "command -v claude"],
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  if (probe.code !== 0) {
    return {
      opened: false,
      detail:
        "Claude Code is not on this machine's PATH. Install it (npm install -g @anthropic-ai/claude-code) and try again, or run `claude setup-token` wherever it is and paste the token below.",
    };
  }
  return new Promise((resolve) => {
    const child = spawn(command.file, [...command.args], {
      detached: true,
      stdio: "ignore",
      shell: process.platform === "win32",
    });
    child.once("error", (error) => resolve({ opened: false, detail: error.message }));
    child.once("spawn", () => {
      child.unref();
      resolve({
        opened: true,
        detail:
          "A terminal opened with `claude setup-token`. Finish the sign-in in the browser it opens, then paste the token it prints below.",
      });
    });
  });
}

async function heldInstall(dir: string): Promise<LocalInstall> {
  const install = await factsFor(dir);
  if (install === null) {
    throw new BridgeRefusal({
      code: "refused",
      message: `${dir} is not a local install the companion knows`,
    });
  }
  return install;
}

const reads = createLocalReads({
  facts: factsFor,
  directory: (install) => directoryFactsWithAccess(install),
  read: async (install) => {
    const deployment = resolveDeploymentCompose(deploymentDirOf(install.dir).dir);
    if ("kind" in deployment) return { ok: false, reason: "no container/compose.yml yet" };
    const wsl = wslLocationOf(install.dir);
    return readContainerReport({
      deployment,
      ...(wsl === null ? {} : { runner: wslRunner(wsl, defaultCommandRunner) }),
    });
  },
  watch: (install, onChange) => {
    const deployment = resolveDeploymentCompose(deploymentDirOf(install.dir).dir);
    if ("kind" in deployment) return () => undefined;
    const wsl = wslLocationOf(install.dir);
    return watchContainerEvents({
      deployment,
      onChange,
      ...(wsl === null ? {} : { deps: { spawn: wslEventSpawner(wsl, defaultEventSpawner) } }),
    });
  },
  emit: (event) => {
    broadcast(BRIDGE_CHANNELS.installsReport, event);
    for (const alert of alerts.local(event)) {
      broadcast(BRIDGE_CHANNELS.installsAlert, alert);
    }
    showBadge();
  },
});

const logs = createContainerLogs({
  onLine: (line) => broadcast(BRIDGE_CHANNELS.logsLine, line),
  onEnded: (end) => broadcast(BRIDGE_CHANNELS.logsEnded, end),
});

async function editInstalls(change: (contents: CompanionFile) => CompanionFile) {
  writeCompanionFile(companionFile(), change(readCompanion()));
  const installs = await listInstalls();
  broadcast(BRIDGE_CHANNELS.installsChanged, installs);
  return installs;
}

const runs = createVerbRuns({
  dispatch: createDispatchVerb({
    installState: async (dir) => (await factsFor(dir))?.state ?? "not-initialised",
  }),
  onLine: (line) => broadcast(BRIDGE_CHANNELS.runLine, line),
  onExit: (exit) => {
    broadcast(BRIDGE_CHANNELS.runExit, exit);
    void listInstalls().then(
      (installs) => broadcast(BRIDGE_CHANNELS.installsChanged, installs),
      () => undefined,
    );
  },
});

let remotes: RemoteArm | null = null;
let arming: Promise<RemoteArm> | null = null;

function withArm<T>(use: (arm: RemoteArm) => T | Promise<T>): Promise<BridgeResult<T>> {
  return answering(async () => {
    if (arming === null) {
      throw new BridgeRefusal({
        code: "not-initialised",
        message: "the companion is still starting",
      });
    }
    return use(await arming);
  });
}

async function tailscaleStatus(): Promise<{ running: boolean; detail: string } | null> {
  const cli = findTailscaleCli({ run: defaultCommandRunner, fetchFn: fetch });
  if (cli === null) return null;
  const result = await defaultCommandRunner({ file: cli.file, args: ["status", "--json"] }).catch(
    () => ({ code: 1, stdout: "", stderr: "" }),
  );
  if (result.code !== 0) return { running: false, detail: "not answering" };
  const status = parseTailscaleStatus(result.stdout);
  if (status === null) return { running: false, detail: "not answering" };
  return { running: status.backendState === "Running", detail: status.backendState };
}
const APP_ICON = path.join(
  import.meta.dirname,
  "..",
  "assets",
  "icon",
  process.platform === "win32" ? "phoebe.ico" : "phoebe-256.png",
);

const UNPACKAGED_UPDATER: UpdaterControls = {
  autoDownload: false,
  autoInstallOnAppQuit: false,
  allowDowngrade: false,
  setFeedURL: () => {
    throw new Error("a checkout updates with git, not with the updater");
  },
  checkForUpdates: () =>
    Promise.reject(new Error("a checkout updates with git, not with the updater")),
  downloadUpdate: () =>
    Promise.reject(new Error("a checkout updates with git, not with the updater")),
  quitAndInstall: () => {
    throw new Error("a checkout updates with git, not with the updater");
  },
};

function runChromeShortcut(window: BrowserWindow, shortcut: ChromeShortcut): void {
  const contents = window.webContents;
  switch (shortcut) {
    case "reload":
      contents.reload();
      return;
    case "force-reload":
      contents.reloadIgnoringCache();
      return;
    case "toggle-devtools":
      contents.toggleDevTools();
      return;
    case "zoom-in":
      contents.zoomLevel += 0.5;
      return;
    case "zoom-out":
      contents.zoomLevel -= 0.5;
      return;
    case "reset-zoom":
      contents.zoomLevel = 0;
      return;
    case "toggle-fullscreen":
      window.setFullScreen(!window.isFullScreen());
      return;
    case "quit":
      app.quit();
  }
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 880,
    minHeight: 560,
    icon: APP_ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#14171c" : "#fafafa",
    title: "Phoebe",
    ...windowChromeOptions(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  window.on("focus", () => remotes?.poke());

  window.webContents.on("before-input-event", (event, input) => {
    const shortcut = chromeShortcutFor(input, process.platform, !app.isPackaged);
    if (shortcut === null) return;
    event.preventDefault();
    runChromeShortcut(window, shortcut);
  });

  void window.loadURL(consoleSource(process.argv));
}

app.on("second-instance", () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (window === undefined) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});

app.whenReady().then(
  () => {
    if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(APP_ICON);

    const menu = applicationMenuTemplate(process.platform, !app.isPackaged);
    Menu.setApplicationMenu(menu === null ? null : Menu.buildFromTemplate(menu));

    if (process.platform !== "darwin") {
      nativeTheme.on("updated", () => {
        const overlay = titleBarOverlayFor(nativeTheme.shouldUseDarkColors);
        for (const window of BrowserWindow.getAllWindows()) window.setTitleBarOverlay(overlay);
      });
    }

    protocol.handle(CONSOLE_SCHEME, async (request) => {
      const file = consoleFileFor(request.url, consoleBundleDir());
      if (file === null) return new Response("not found", { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });

    ipcMain.handle(BRIDGE_CHANNELS.version, (): BridgeResult<string> => {
      return { ok: true, value: __COMPANION_VERSION__ };
    });

    async function readEnvironment(): Promise<CompanionEnvironment> {
      return {
        companionVersion: __COMPANION_VERSION__,
        platform: process.platform,
        docker: await probeDocker(),
        wslDistros: await listWslDistros(),
      };
    }
    ipcMain.handle(BRIDGE_CHANNELS.environment, () =>
      answering<CompanionEnvironment>(readEnvironment),
    );

    const runShell: BootstrapSpawner = (command) =>
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    const has = makeHas(process.platform, process.env["PATH"], (file) => accessSync(file));
    const bootstrap = createBootstrap({
      machine: async () => ({
        platform: process.platform,
        docker: await probeDocker(),
        has,
        env: process.env,
      }),
      spawn: runShell,
      probe: () => probeDocker(),
      onLine: (line) => broadcast(BRIDGE_CHANNELS.bootstrapLine, line),
      onExit: (exit) => broadcast(BRIDGE_CHANNELS.bootstrapExit, exit),
      onDocker: () => {
        void readEnvironment().then(
          (environment) => broadcast(BRIDGE_CHANNELS.environmentChanged, environment),
          () => undefined,
        );
      },
    });
    ipcMain.handle(BRIDGE_CHANNELS.bootstrapPlan, () => answering(bootstrap.plan));
    ipcMain.handle(
      BRIDGE_CHANNELS.bootstrapRun,
      (_event, step: { tool: "docker"; need: "install" | "start" }) =>
        answering(() => bootstrap.run(step)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.bootstrapCurrent, () => answering(() => bootstrap.current()));

    const autoUpdater = app.isPackaged ? electronUpdater.autoUpdater : null;
    const updates = createCompanionUpdates({
      updater: autoUpdater ?? UNPACKAGED_UPDATER,
      platform: process.platform,
      packaged: app.isPackaged,
      feed: () => Promise.resolve({ kind: "latest" }),
      onChange: (update) => broadcast(BRIDGE_CHANNELS.updateChanged, update),
    });

    if (autoUpdater !== null) {
      autoUpdater.on("update-available", (info) => updates.available(info.version));
      autoUpdater.on("update-not-available", () => updates.notAvailable());
      autoUpdater.on("download-progress", (progress) => updates.progress(progress.percent));
      autoUpdater.on("update-downloaded", (info) => {
        updates.downloaded(info.version);
        void offerRestart(info.version);
      });
      autoUpdater.on("error", (error) => updates.failed(error));
    }

    ipcMain.handle(BRIDGE_CHANNELS.githubVerifyToken, (_event, slug: unknown, token: unknown) =>
      answering(() => {
        if (typeof token !== "string") throw new Error("The token must be a string.");
        return verifyGithubToken(repoSlugArg(slug), token);
      }),
    );
    ipcMain.handle(BRIDGE_CHANNELS.githubCreateApp, (_event, dir: string, request: unknown) =>
      answering(async () => {
        const asked = appRequestArg(request);
        const install = await heldInstall(dir);
        return createGithubApp(install.dir, asked, {
          open: (url) => shell.openExternal(url),
        });
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.updateState, () =>
      answering<CompanionUpdate>(() => updates.state()),
    );
    ipcMain.handle(BRIDGE_CHANNELS.updateCheck, () => answering<void>(updates.check));
    ipcMain.handle(BRIDGE_CHANNELS.updateDownload, () => answering<void>(updates.download));
    ipcMain.handle(BRIDGE_CHANNELS.updateRestart, () => answering<void>(() => updates.restart()));

    ipcMain.handle(BRIDGE_CHANNELS.installsList, () => answering(listInstalls));

    ipcMain.handle(BRIDGE_CHANNELS.installsPick, (_event, inside?: "wsl") =>
      answering<string | null>(async () => {
        const picked = await dialog.showOpenDialog({
          title: inside === "wsl" ? "Add a local install from WSL" : "Add a local install",
          message: "Pick the repository folder Phoebe runs from.",
          properties: ["openDirectory", "createDirectory"],
          ...(inside === "wsl" ? { defaultPath: WSL_PICKER_ROOT } : {}),
        });
        return picked.canceled ? null : (picked.filePaths[0] ?? null);
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsAdd, (_event, dir: string) =>
      answering(() =>
        editInstalls((contents) => addInstall(contents, dir, new Date().toISOString())),
      ),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsRemove, (_event, dir: string) =>
      answering(() => {
        alerts.forgetInstall(dir);
        logs.stop(dir);
        showBadge();
        return editInstalls((contents) => removeInstall(contents, dir));
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsUpdate, (_event, dir: string, patch: InstallPatch) =>
      answering(async () => {
        const now = path.resolve(patch.dir ?? dir);
        const installs = await editInstalls((contents) => updateInstall(contents, dir, patch));
        if (now !== path.resolve(dir)) {
          alerts.forgetInstall(dir);
          logs.stop(dir);
          showBadge();
        }
        return { installs, dir: now };
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsRefresh, (_event, dir: string) =>
      answering<LocalReportEvent>(() => reads.refresh(dir)),
    );

    const runningContainer = async (
      dir: string,
      reads: string,
    ): Promise<{ deployment: DeploymentCompose; runner?: CommandRunner }> => {
      const install = await heldInstall(dir);
      if (install.state !== "running") {
        throw new BridgeRefusal({
          code: "container-not-running",
          message: `${reads} the running container, and this install's is not up.`,
        });
      }
      const deployment = resolveDeploymentCompose(deploymentDirOf(install.dir).dir);
      if ("kind" in deployment) {
        throw new BridgeRefusal({
          code: "not-initialised",
          message: "This install has no container/compose.yml yet.",
        });
      }
      const wsl = wslLocationOf(install.dir);
      return {
        deployment,
        ...(wsl === null ? {} : { runner: wslRunner(wsl, defaultCommandRunner) }),
      };
    };

    ipcMain.handle(BRIDGE_CHANNELS.installsHistory, (_event, dir: string, query: HistoryQuery) =>
      answering<HistoryPage | null>(async () => {
        const container = await runningContainer(dir, "History is read from");
        return readContainerHistory({ ...container, query: query ?? {} });
      }),
    );

    ipcMain.handle(
      BRIDGE_CHANNELS.installsObserve,
      (_event, dir: string, request: ObserveRequest) =>
        answering<ObserveResponse | null>(async () => {
          const container = await runningContainer(dir, "An observer run is asked for through");
          return runContainerObserve({ ...container, request: request ?? {} });
        }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsPaused, (_event, dir: string) =>
      answering<PausedListResponse | null>(async () => {
        const container = await runningContainer(dir, "Waiting units are read from");
        return readContainerPaused(container);
      }),
    );

    ipcMain.handle(
      BRIDGE_CHANNELS.installsAnswerPaused,
      (_event, dir: string, questionId: string, text: string) =>
        answering<PausedVerbResponse | null>(async () => {
          const container = await runningContainer(dir, "An answer is sent through");
          return runContainerPausedVerb({
            ...container,
            ask: { verb: "answer", questionId, text },
          });
        }),
    );

    ipcMain.handle(
      BRIDGE_CHANNELS.installsCancelPaused,
      (_event, dir: string, questionId: string) =>
        answering<PausedVerbResponse | null>(async () => {
          const container = await runningContainer(dir, "A cancel is sent through");
          return runContainerPausedVerb({ ...container, ask: { verb: "cancel", questionId } });
        }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.installsRepair, (_event, dir: string, repair: InstallRepair) =>
      answering<RepairOutcome>(async () => {
        const install = await factsFor(dir);
        if (repair.kind === "volume-ownership") {
          await heldInstall(dir);
          const outcome = await harness.ownVolumes(dir);
          const report = await harness
            .check({ dir, running: install?.state === "running", lookUp: false })
            .catch(() => null);
          if (report !== null) broadcast(BRIDGE_CHANNELS.harnessReport, { install: dir, report });
          return outcome;
        }
        const child = install?.workspace?.children.find(
          (candidate) => candidate.dir === repair.tenant,
        );
        if (install === null || child === undefined) {
          throw new BridgeRefusal({
            code: "refused",
            message: `${repair.tenant} is not a tenant of an install the companion holds`,
          });
        }
        const file = tenantFilesOf(child.dir).envPath;
        const how = await grantEnvAccess(install.dir, file);
        await reads.refresh(dir).catch(() => undefined);
        return how === "failed"
          ? { fixed: false, detail: `${file} could not be opened to the container's user.` }
          : {
              fixed: true,
              detail:
                how === "acl"
                  ? `The container's user (uid ${CONTAINER_UID}) may now read ${file}, and nobody else gained anything.`
                  : `${file} is now readable by every user on this machine: there was no ACL tool to name the container's user alone.`,
            };
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessCheck, (_event, dir: string, opts: { lookUp: boolean }) =>
      answering<HarnessReport>(async () => {
        const report = await harness.check({
          dir,
          running: (await heldInstall(dir)).state === "running",
          lookUp: opts?.lookUp === true,
        });
        broadcast(BRIDGE_CHANNELS.harnessReport, { install: dir, report });
        return report;
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessRemove, (_event, dir: string, name: HarnessName) =>
      answering<HarnessRemoveOutcome>(async () => {
        await heldInstall(dir);
        const outcome = harness.remove(dir, name);
        if (outcome.kind === "removed") await reads.refresh(dir).catch(() => undefined);
        return outcome;
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessAddTool, (_event, dir: string, tool: string) =>
      answering<ToolAddOutcome>(async () => {
        const install = await heldInstall(dir);
        const outcome = harness.addTool(dir, tool);
        if (outcome.kind === "added") {
          const report = await harness
            .check({ dir, running: install.state === "running", lookUp: false })
            .catch(() => null);
          if (report !== null) broadcast(BRIDGE_CHANNELS.harnessReport, { install: dir, report });
        }
        return outcome;
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessSignInClaude, () =>
      answering<ClaudeSignInOutcome>(() => openClaudeSignIn()),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessApply, (_event, dir: string, name: HarnessName) =>
      answering<HarnessApplyOutcome>(async () => {
        const install = await heldInstall(dir);
        if (install.state !== "running") {
          return { kind: "refused", harness: name, why: "the install is not running" };
        }
        return harness.apply(dir, name);
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.harnessUpdate, (_event, dir: string, update: HarnessUpdate) =>
      answering<HarnessUpdateOutcome>(async () => {
        await heldInstall(dir);
        const outcome = await harness.update(dir, update);
        if (outcome.kind === "moved") await reads.refresh(dir).catch(() => undefined);
        return outcome;
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.runStart, (_event, request: VerbRunRequest) =>
      answering<string>(() => runs.start(request)),
    );

    ipcMain.handle(BRIDGE_CHANNELS.runCurrent, (_event, install: string) =>
      answering<VerbRun | null>(() => runs.current(install)),
    );

    ipcMain.handle(BRIDGE_CHANNELS.runCancel, (_event, runId: string) =>
      answering<void>(() => runs.cancel(runId)),
    );

    ipcMain.handle(BRIDGE_CHANNELS.menuShow, (event, request: ContextMenuRequest) =>
      answering<ContextMenuChoice | null>(async () => {
        const chosen = await new Promise<ContextMenuChoice | null>((resolve) => {
          let choice: ContextMenuChoice | null = null;
          const menu = Menu.buildFromTemplate(
            contextMenuTemplate(request, (made) => {
              choice = made;
            }),
          );
          const window = BrowserWindow.fromWebContents(event.sender);
          menu.popup({
            ...(window === null ? {} : { window }),
            callback: () => resolve(choice),
          });
        });
        if (request.kind === "folder" && chosen === "open-folder") {
          const failure = await shell.openPath(request.dir);
          if (failure !== "") throw new BridgeRefusal({ code: "refused", message: failure });
        }
        if (request.kind === "folder" && chosen === "open-terminal") {
          await openTerminal(request.dir);
        }
        return chosen;
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.logsFollow, (_event, dir: string) =>
      answering<string[]>(() => {
        const deployment = resolveDeploymentCompose(deploymentDirOf(dir).dir);
        if ("kind" in deployment) {
          throw new BridgeRefusal({
            code: "not-initialised",
            message: formatResolveFailure(deployment),
            instruction: "Init and start this install; its container is what prints logs.",
          });
        }
        const wsl = wslLocationOf(dir);
        const spawner =
          wsl === null ? defaultEventSpawner : wslEventSpawner(wsl, defaultEventSpawner);
        return logs.follow(dir, deployment, spawner);
      }),
    );

    ipcMain.handle(BRIDGE_CHANNELS.logsStop, (_event, dir: string) =>
      answering<void>(() => logs.stop(dir)),
    );

    ipcMain.handle(BRIDGE_CHANNELS.preferencesGet, () =>
      answering<CompanionPreferences>(() => readCompanion().preferences),
    );

    ipcMain.handle(BRIDGE_CHANNELS.preferencesSet, (_event, preferences: CompanionPreferences) =>
      answering<CompanionPreferences>(() => {
        const contents = readCompanion();
        const next = { ...contents, preferences: { ...contents.preferences, ...preferences } };
        writeCompanionFile(companionFile(), next);
        updateWatch.refresh();
        return next.preferences;
      }),
    );

    arming = createRemoteArm({
      userDataDir: app.getPath("userData"),
      safeStorage,
      fetchFn: (input, init) =>
        net.fetch(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          init,
        ),
      alerts,
      tailscaleStatus,
      emit: {
        changed: (records) => broadcast(BRIDGE_CHANNELS.remotesChanged, records),
        report: (event) => broadcast(BRIDGE_CHANNELS.remotesReport, event),
        alert: (event) => {
          broadcast(BRIDGE_CHANNELS.remotesAlert, event);
          showBadge();
        },
        logLine: (line) => broadcast(BRIDGE_CHANNELS.remotesLogLine, line),
        logsEnded: (end) => broadcast(BRIDGE_CHANNELS.remotesLogsEnded, end),
      },
      log: (line) => console.log(line),
    });
    ipcMain.handle(BRIDGE_CHANNELS.remotesList, () => withArm((arm) => arm.list()));
    ipcMain.handle(
      BRIDGE_CHANNELS.remotesPair,
      (_event, input: { url: string; code: string; label: string }) =>
        withArm((arm) => arm.pair(input)),
    );
    ipcMain.handle(
      BRIDGE_CHANNELS.remotesRequest,
      (_event, deploymentId: string, passthrough: RemotePassthrough) =>
        withArm((arm) => arm.request(deploymentId, passthrough)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.remotesSignOut, (_event, deploymentId: string) =>
      withArm((arm) => arm.signOut(deploymentId)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.remotesForget, (_event, deploymentId: string) =>
      withArm((arm) => arm.forget(deploymentId)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.remotesSessions, (_event, deploymentId: string) =>
      withArm((arm) => arm.sessions(deploymentId)),
    );
    ipcMain.handle(
      BRIDGE_CHANNELS.remotesRevoke,
      (_event, deploymentId: string, sessionId: string) =>
        withArm((arm) => arm.revoke(deploymentId, sessionId)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.remotesTailscale, () => withArm((arm) => arm.tailscale()));
    ipcMain.handle(BRIDGE_CHANNELS.remotesLogsFollow, (_event, deploymentId: string) =>
      withArm((arm) => arm.followLogs(deploymentId)),
    );
    ipcMain.handle(BRIDGE_CHANNELS.remotesLogsStop, (_event, deploymentId: string) =>
      withArm<void>((arm) => arm.stopLogs(deploymentId)),
    );
    powerMonitor.on("resume", () => remotes?.poke());
    powerMonitor.on("unlock-screen", () => remotes?.poke());
    void arming.then(
      (arm) => {
        remotes = arm;
        arm.start();
      },
      (error: unknown) => console.error("[phoebe] the remote arm could not start:", error),
    );

    createWindow();
    updateWatch.refresh();

    void updates.check();
    setInterval(() => void updates.check(), CHECK_EVERY_MS);

    async function offerRestart(version: string): Promise<void> {
      const options = {
        type: "info" as const,
        message: `Phoebe ${version} is downloaded.`,
        detail: "Restart now to run it, or keep working and it installs when you quit.",
        buttons: ["Restart now", "Later"],
        defaultId: 0,
        cancelId: 1,
      };
      const window = BrowserWindow.getAllWindows()[0];
      const { response } =
        window === undefined
          ? await dialog.showMessageBox(options)
          : await dialog.showMessageBox(window, options);
      if (response === 0) updates.restart();
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  },
  (error: unknown) => {
    console.error("the companion could not start:", error);
    app.exit(1);
  },
);

app.on("before-quit", () => {
  reads.stop();
  logs.stopAll();
  void arming?.then(
    (arm) => arm.stop(),
    () => undefined,
  );
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
