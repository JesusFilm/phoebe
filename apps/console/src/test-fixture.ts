import { DEPLOYMENT_SCHEMA, EFFECTIVE_CONFIG_VERSION } from "phoebe-agent/contracts";
import type {
  BootstrapNeed,
  BootstrapPlan,
  BootstrapTool,
  ChildLiveness,
  CompanionEnvironment,
  GithubAppCreated,
  GithubTokenVerdict,
  CompanionUpdate,
  ConfigReport,
  DeploymentReport,
  DesktopBridge,
  DoctorCheck,
  DoctorSection,
  FleetCell,
  HarnessApplyOutcome,
  HarnessName,
  HarnessReport,
  HarnessUpdate,
  HarnessUpdateOutcome,
  AgentRunRecord,
  ContainerOutage,
  HistoryPage,
  HistoryQuery,
  HistoryRecord,
  HistorySummary,
  HistoryWindow,
  ObserveRequest,
  ObserveResponse,
  PausedUnitRow,
  PausedVerbResponse,
  RemotePassthrough,
  RemoteResponse,
  InstallDirectoryFacts,
  InstallRepair,
  LocalAlertEvent,
  LocalInstall,
  LocalReportEvent,
  RepairOutcome,
  StoredReport,
  TenantEffectiveConfig,
  TenantFacts,
  VerbRun,
  VerbRunRequest,
  PairResult,
  RemoteAlertEvent,
  RemoteRecord,
  RemoteReportEvent,
  SessionRow,
} from "phoebe-agent/contracts";

export const NOW = new Date("2026-09-18T12:00:00.000Z");

/** `seconds` ago, as an ISO instant. */
export function ago(seconds: number): string {
  return new Date(NOW.getTime() - seconds * 1000).toISOString();
}

export function tenant(overrides: Partial<TenantFacts> = {}): TenantFacts {
  return {
    id: "/etc/phoebe",
    slug: "JesusFilm/youtube-studio",
    path: "/etc/phoebe",
    held: false,
    reason: null,
    configValid: true,
    envPresent: true,
    retainedData: true,
    arm: "app",
    ...overrides,
  };
}

/** A tenant's own container that has been down for ten minutes. */
export function outage(overrides: Partial<ContainerOutage> = {}): ContainerOutage {
  return {
    reason: "not-answering",
    problem: "Its container does not answer.",
    fix: "Run `phoebe start` on the host.",
    since: ago(600),
    ...overrides,
  };
}

export function cell(overrides: Partial<FleetCell> = {}): FleetCell {
  return {
    id: "/etc/phoebe#work",
    tenant: tenant(),
    pipeline: "work",
    source: "enumerated",
    disabled: false,
    concurrency: 1,
    state: "working",
    wedged: { wedged: false },
    snapshot: null,
    ...overrides,
  };
}

export function child(overrides: Partial<ChildLiveness> = {}): ChildLiveness {
  return {
    id: "/etc/phoebe#work",
    state: "running",
    since: ago(3600),
    restarts: 0,
    crashLooping: false,
    lastExit: null,
    lastPassAt: ago(60),
    ...overrides,
  };
}

export function check(overrides: Partial<DoctorCheck> = {}): DoctorCheck {
  return { id: "cli", state: "ok", detail: "phoebe-agent 0.13.0", ...overrides };
}

export function doctor(overrides: Partial<DoctorSection> = {}): DoctorSection {
  return {
    report: {
      checks: [check(), check({ id: "engine" })],
      tenants: [{ path: "/etc/phoebe", slug: "JesusFilm/youtube-studio", checks: [check()] }],
      ok: true,
    },
    at: ago(3 * 3600),
    trigger: "schedule",
    updatedAt: ago(3 * 3600),
    ...overrides,
  };
}

/**
 * One tenant's effective config, with every source on the tree at once: a value
 * the file set, one a `PHOEBE_*` variable took off it, a deprecated alias, a
 * kind inheriting its pipeline's provider, a model derived from that provider,
 * a default nobody touched, and the `deployment` block that does not survive
 * JSON.
 */
export function effectiveConfig(
  overrides: Partial<TenantEffectiveConfig> = {},
): TenantEffectiveConfig {
  return {
    tenant: "JesusFilm/youtube-studio",
    configPath: "/etc/phoebe/phoebe.config.ts",
    error: null,
    fields: {
      repoSlug: {
        value: "JesusFilm/youtube-studio",
        source: "file",
        via: "phoebe.config.ts",
        reader: "both",
      },
      engine: {
        value: "v0.13.0",
        source: "file",
        via: "phoebe.config.ts",
        reader: "bootstrapper",
      },
      deployment: {
        value: "a compose file and two mounts",
        source: "file",
        via: "phoebe.config.ts",
        reader: "bootstrapper",
        opaque: true,
      },
      pipelines: {
        work: {
          concurrency: {
            value: 2,
            source: "overlay",
            via: "PHOEBE_WORK_CONCURRENCY",
            from: "tenantEnv",
            reader: "engine",
            shadowed: [{ source: "file", via: "phoebe.config.ts", value: 1 }],
          },
          workOrder: {
            value: "oldest-first",
            source: "alias",
            via: "workOrder",
            reader: "engine",
          },
          kinds: {
            research: {
              provider: {
                value: "claude-code",
                source: "inherited",
                via: "pipelines.work.provider",
                reader: "engine",
              },
              model: {
                value: "opus",
                source: "derived",
                via: "defaultModels.claude-code",
                reader: "engine",
              },
              runBudgetMs: { value: null, source: "default", reader: "engine" },
            },
          },
        },
      },
    },
    env: { GH_TOKEN: { present: true, from: "tenantEnv" } },
    warnings: [
      {
        path: "pipelines.work.workOrder",
        message: "workOrder is the old name for order; both are read and the old one warns",
      },
    ],
    ...overrides,
  };
}

/** Section 5 of the report: the config file it came from, and a row per tenant. */
export function configReport(overrides: Partial<ConfigReport> = {}): ConfigReport {
  return {
    version: EFFECTIVE_CONFIG_VERSION,
    root: { path: "/etc/phoebe/phoebe.config.ts", fingerprint: "sha256:9f2c1b7e" },
    tenants: [effectiveConfig()],
    omitted: 0,
    updatedAt: ago(12),
    ...overrides,
  };
}

export function report(overrides: Partial<DeploymentReport> = {}): DeploymentReport {
  return {
    schema: DEPLOYMENT_SCHEMA,
    identity: { name: "youtube-studio", arm: "solo", host: "linux" },
    bootstrapper: {
      engineRef: "v0.13.0",
      engineSha: "dd6f67d",
      quarantinedSha: null,
      crashLoop: { lastGoodSha: "dd6f67d", failingSha: null, failureCount: 0 },
      reconcile: { phase: "idle", since: ago(3600) },
      children: [child()],
      slots: { capacity: 2, inUse: 1, waiting: 0, overGranted: 0, floorBudget: 0 },
      updatedAt: ago(12),
    },
    remote: {
      configured: false,
      arm: null,
      url: null,
      sessions: { active: 0, expired: 0 },
      tampered: false,
      updatedAt: ago(12),
    },
    fleet: { tenants: [tenant()], cells: [cell()], updatedAt: ago(12) },
    config: configReport(),
    doctor: doctor(),
    updatedAt: ago(12),
    ...overrides,
  };
}

export function stored(
  body: unknown = report(),
  overrides: Partial<StoredReport> = {},
): StoredReport {
  return {
    schema: DEPLOYMENT_SCHEMA,
    receivedAt: ago(12),
    report: body,
    ...overrides,
  };
}

/** One paired record (map #690), connected and reporting, with the fields a test cares about spelled out. */
export function remote(overrides: Partial<RemoteRecord> = {}): RemoteRecord {
  return {
    deploymentId: "dep_YT",
    url: "https://youtube-studio.tail4f2c.ts.net",
    name: "youtube-studio",
    label: "Mike's MacBook",
    arm: "host",
    protocol: 1,
    scopes: ["read", "operate"],
    expiresAt: new Date(NOW.getTime() + 20 * 86_400_000).toISOString(),
    sessionId: "ses_me",
    pairedAt: ago(3600),
    lastHeardAt: ago(5),
    lastReport: stored(
      report({ identity: { name: "youtube-studio", arm: "solo", deploymentId: "dep_YT" } }),
    ),
    reachability: "connected",
    ...overrides,
  };
}

/** One local install, with only the fields a test cares about spelled out. */
export function install(overrides: Partial<LocalInstall> = {}): LocalInstall {
  return {
    dir: "/repos/youtube-studio",
    name: "youtube-studio",
    addedAt: ago(3600),
    state: "running",
    containerVersion: "0.13.0",
    ...overrides,
  };
}

/** The Docker check, on a machine where everything is where it should be. */
export function environment(overrides: Partial<CompanionEnvironment> = {}): CompanionEnvironment {
  return {
    companionVersion: "0.13.0",
    platform: "linux",
    docker: { present: true, composeVersion: "v2.29.7", daemonRunning: true },
    wslDistros: [],
    ...overrides,
  };
}

/**
 * A desktop bridge that answers with whatever the test hands it and refuses
 * everything else. Written once here because both the surface test and the
 * render tests need a whole one — the contract has no optional members, which
 * is what stops a page from feature-detecting its way around a missing arm.
 */
export function bridge(answers: BridgeAnswers = {}): DesktopBridge {
  let historyAsked = 0;
  return {
    remotes: {
      list: () => Promise.resolve(answers.remotes ?? []),
      pair: () =>
        Promise.resolve(
          answers.pairResult ?? { outcome: "unreachable", detail: "nothing answered" },
        ),
      request: (deploymentId, passthrough) => {
        answers.remoteRequests?.push({ deploymentId, ...passthrough });
        return answers.remoteRequest === undefined
          ? Promise.resolve({ status: 404, body: { error: "not-found" } })
          : answers.remoteRequest(deploymentId, passthrough);
      },
      signOut: () => Promise.resolve(),
      forget: () => Promise.resolve(),
      sessions: () => Promise.resolve(answers.sessions ?? []),
      revoke: () => Promise.resolve({ outcome: "revoked" }),
      changes: () => () => undefined,
      reports: (onReport) => {
        for (const event of answers.remoteReports ?? []) onReport(event);
        return () => undefined;
      },
      alerts: (onAlert) => {
        for (const event of answers.remoteAlerts ?? []) onAlert(event);
        return () => undefined;
      },
      tailscale: () => Promise.resolve(answers.tailscale ?? { running: true, detail: "Running" }),
      logs: {
        follow: () => Promise.resolve(answers.remoteLogs ?? []),
        stop: () => Promise.resolve(),
        lines: () => () => undefined,
        ended: () => () => undefined,
      },
    },
    version: () => Promise.resolve("0.13.0"),
    environment: () => Promise.resolve(answers.environment ?? environment()),
    environmentChanges: () => () => undefined,
    bootstrap: {
      plan: () => Promise.resolve(answers.bootstrapPlan ?? { steps: [], blocked: [] }),
      run: (step) => {
        answers.bootstrapRuns?.push(step);
        return Promise.resolve({
          tool: step.tool,
          need: step.need,
          command: "",
          startedAt: "2026-10-22T12:00:00.000Z",
          lines: [],
        });
      },
      current: () => Promise.resolve(null),
      lines: () => () => undefined,
      exits: () => () => undefined,
    },
    installs: {
      list: () => Promise.resolve(answers.installs ?? []),
      pick: () => Promise.resolve(answers.picked ?? null),
      add: () => Promise.resolve(answers.installs ?? []),
      remove: () => Promise.resolve([]),
      update: (dir, patch) =>
        Promise.resolve({ installs: answers.installs ?? [], dir: patch.dir ?? dir }),
      changes: () => () => undefined,
      reports: (onReport) => {
        for (const event of answers.reports ?? []) onReport(event);
        return () => undefined;
      },
      refresh: (dir) => {
        const event = (answers.reports ?? []).find((candidate) => candidate.install === dir);
        return event === undefined ? Promise.reject(notAnInstall(dir)) : Promise.resolve(event);
      },
      repair: (dir, repair) => {
        answers.repaired?.push({ dir, repair });
        return Promise.resolve(answers.repair ?? { fixed: true, detail: "fixed" });
      },
      alerts: (onAlert) => {
        for (const event of answers.alerts ?? []) onAlert(event);
        return () => undefined;
      },
      history: (dir, query) => {
        historyAsked += 1;
        answers.historyQueries?.push({ dir, query });
        const pages = answers.history;
        if (pages === undefined || pages.length === 0) return Promise.reject(notAnInstall(dir));
        return Promise.resolve(pages[Math.min(historyAsked, pages.length) - 1] ?? null);
      },
      observe: (dir, request) => {
        answers.observeAsks?.push({ dir, request });
        return answers.observe === undefined
          ? Promise.reject(notAnInstall(dir))
          : Promise.resolve(answers.observe);
      },
      paused: (dir) => {
        const listed = answers.paused?.[dir];
        return listed === undefined
          ? Promise.reject(notAnInstall(dir))
          : Promise.resolve(listed === null ? null : { paused: listed });
      },
      answerPaused: (dir, questionId, text) => {
        answers.pausedAsks?.push({ dir, verb: "answer", questionId, text });
        return Promise.resolve(
          answers.pausedAnswer === undefined
            ? { outcome: "answered", questionId, detail: "answer recorded" }
            : answers.pausedAnswer(questionId, "answer"),
        );
      },
      cancelPaused: (dir, questionId) => {
        answers.pausedAsks?.push({ dir, verb: "cancel", questionId });
        return Promise.resolve(
          answers.pausedAnswer === undefined
            ? { outcome: "cancelled", questionId, detail: "paused work dropped" }
            : answers.pausedAnswer(questionId, "cancel"),
        );
      },
    },
    harness: {
      check: (dir, opts) => {
        answers.harnessChecks?.push({ dir, lookUp: opts.lookUp });
        return answers.harness === undefined
          ? Promise.reject(notAnInstall(dir))
          : Promise.resolve(answers.harness);
      },
      signInClaude: () => Promise.resolve({ opened: true, detail: "opened" }),
      addTool: (dir, tool) => {
        answers.toolAdds?.push({ dir, tool });
        return Promise.resolve({ kind: "added", tool, file: `${dir}/container/Dockerfile` });
      },
      remove: (dir, harness) => {
        answers.harnessRemovals?.push({ dir, harness });
        return Promise.resolve({ kind: "removed", harness, file: `${dir}/container/Dockerfile` });
      },
      apply: (dir, harness) => {
        answers.harnessApplies?.push({ dir, harness });
        return Promise.resolve(
          answers.harnessApply ?? { kind: "applied", harness, version: "0.0.0" },
        );
      },
      reports: () => () => undefined,
      update: (dir, update) => {
        answers.harnessUpdates?.push({ dir, update });
        return Promise.resolve(
          answers.harnessUpdate ?? {
            kind: "moved",
            harness: update.harness,
            from: null,
            to: update.version,
            file: `${dir}/container/Dockerfile`,
          },
        );
      },
    },
    runs: {
      start: (request) => {
        answers.started?.push(request);
        return Promise.resolve(answers.runId ?? "run-1");
      },
      current: () => Promise.resolve(answers.run ?? null),
      cancel: () => Promise.resolve(),
      lines: () => () => undefined,
      exits: () => () => undefined,
    },
    menu: { show: () => Promise.resolve(null) },
    logs: {
      follow: () => Promise.resolve(answers.logs ?? []),
      stop: () => Promise.resolve(),
      lines: () => () => undefined,
      ended: () => () => undefined,
    },
    github: {
      verifyToken: (slug, token) => {
        answers.tokenChecks?.push({ slug, token });
        return answers.tokenVerdict === undefined
          ? Promise.reject(new Error("no verdict in this test"))
          : Promise.resolve(answers.tokenVerdict);
      },
      createApp: (dir, request) => {
        answers.appRequests?.push({ dir, ...request });
        return answers.appCreated === undefined
          ? Promise.reject(new Error("no App in this test"))
          : Promise.resolve(answers.appCreated);
      },
    },
    updates: {
      state: () => Promise.resolve(answers.update ?? { kind: "checking" }),
      check: () => {
        answers.updateCalls?.push("check");
        return Promise.resolve();
      },
      download: () => {
        answers.updateCalls?.push("download");
        return Promise.resolve();
      },
      restart: () => {
        answers.updateCalls?.push("restart");
        return Promise.resolve();
      },
      changes: () => () => undefined,
    },
    preferences: {
      get: () =>
        Promise.resolve({ notifications: true, consoleTheme: "system", autoCheckUpdates: false }),
      set: (preferences) => Promise.resolve(preferences),
    },
  };
}

/** What a test wants the bridge above to answer with. */
export type BridgeAnswers = {
  /** What `logs.follow` hands a pane that opens: the lines held so far. */
  logs?: string[];
  environment?: CompanionEnvironment;
  installs?: LocalInstall[];
  /**
   * What `installs.history` answers, page after page; the last repeats. Unset,
   * it is refused. `null` is an install too old to serve history.
   */
  history?: (HistoryPage | null)[];
  /** Every query `installs.history` was asked. */
  historyQueries?: { dir: string; query: HistoryQuery }[];
  /** What `installs.observe` answers; null is an engine too old to know the verb. */
  observe?: ObserveResponse | null;
  observeAsks?: { dir: string; request: ObserveRequest }[];
  /**
   * What `installs.paused` lists, by install. An install absent is refused;
   * null is an engine too old to know the verb.
   */
  paused?: Record<string, PausedUnitRow[] | null>;
  /** What answering or cancelling answers; unset, it succeeds. */
  pausedAnswer?: (questionId: string, verb: "answer" | "cancel") => PausedVerbResponse | null;
  /** Every answer and cancel the inbox sent to a local install. */
  pausedAsks?: { dir: string; verb: "answer" | "cancel"; questionId: string; text?: string }[];
  /** What `remotes.request` answers; unset, every request is a 404. */
  remoteRequest?: (deploymentId: string, passthrough: RemotePassthrough) => Promise<RemoteResponse>;
  /** Every request a page sent to a remote. */
  remoteRequests?: ({ deploymentId: string } & RemotePassthrough)[];
  /** What a harness check answers with; unset, the check is refused. */
  harness?: HarnessReport;
  harnessChecks?: { dir: string; lookUp: boolean }[];
  harnessUpdate?: HarnessUpdateOutcome;
  harnessUpdates?: { dir: string; update: HarnessUpdate }[];
  harnessApply?: HarnessApplyOutcome;
  harnessApplies?: { dir: string; harness: HarnessName }[];
  harnessRemovals?: { dir: string; harness: HarnessName }[];
  toolAdds?: { dir: string; tool: string }[];
  /** What a repair answers with, and where each one asked for is recorded. */
  repair?: RepairOutcome;
  repaired?: { dir: string; repair: InstallRepair }[];
  picked?: string | null;
  run?: VerbRun | null;
  runId?: string;
  /** Collects every run the page asked for. */
  started?: VerbRunRequest[];
  /** What the local read loop has emitted, one event per install (#556). */
  reports?: LocalReportEvent[];
  /** What main raised over a local install (#559). */
  alerts?: LocalAlertEvent[];
  /** The remote arm (map #690): the records, what a pair answers, the devices list, the events. */
  remotes?: RemoteRecord[];
  pairResult?: PairResult;
  sessions?: SessionRow[];
  remoteReports?: RemoteReportEvent[];
  remoteAlerts?: RemoteAlertEvent[];
  /** What `remotes.logs.follow` hands a pane that opens: the deployment's backlog. */
  remoteLogs?: string[];
  tailscale?: { running: boolean; detail: string } | null;
  /** Where the companion's own update stands (#525 §3). */
  update?: CompanionUpdate;
  /** Collects the update buttons the page pressed. */
  updateCalls?: string[];
  /** What a GitHub token check answers, and which checks were asked for. */
  tokenVerdict?: GithubTokenVerdict;
  tokenChecks?: { slug: string; token: string }[];
  /** What creating a GitHub App answers, and what was asked for. */
  appCreated?: GithubAppCreated;
  appRequests?: { dir: string; owner: string; name: string }[];
  /** What the setup page is offered, and the steps it asked to run. */
  bootstrapPlan?: BootstrapPlan;
  bootstrapRuns?: { tool: BootstrapTool; need: BootstrapNeed }[];
};

/** The directory facts main derives with no container involved (#527 §6). */
export function directory(overrides: Partial<InstallDirectoryFacts> = {}): InstallDirectoryFacts {
  return {
    configPath: "/repos/youtube-studio/phoebe.config.ts",
    configText: 'export default defineConfig({ repoSlug: "JesusFilm/youtube-studio" })\n',
    configFingerprint: "sha256:0f1e2d3c4b5a6978",
    envPresent: true,
    bootstrapperRunning: true,
    ...overrides,
  };
}

/** One read the loop finished, for whichever install the test is about. */
export function localReport(overrides: Partial<LocalReportEvent> = {}): LocalReportEvent {
  const facts = overrides.facts ?? install();
  return {
    type: "report",
    install: facts.dir,
    at: ago(2),
    facts,
    directory: directory({ bootstrapperRunning: facts.state === "running" }),
    report:
      facts.state === "running"
        ? { schema: DEPLOYMENT_SCHEMA, receivedAt: ago(2), report: report() }
        : null,
    ...overrides,
  };
}

/** What main refuses a read of a folder it does not hold with (#527 §16). */
export function notAnInstall(dir: string): Error {
  return Object.assign(new Error(`${dir} is not a local install the companion knows`), {
    code: "refused",
  });
}

/** One agent run as a unit record holds it: a Claude run on an API key. */
export function agentRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    startedAt: ago(2 * 3600),
    durationMs: 9 * 60_000,
    exitCode: 0,
    promptSha: "sha256:0123456789abcdef",
    inputTokens: 12_300,
    outputTokens: 4_500,
    cacheReadTokens: 210_000,
    cacheWriteTokens: 8_000,
    reasoningTokens: null,
    costUsd: 0.42,
    turns: 31,
    providerDurationMs: 8 * 60_000,
    stopReason: "end_turn",
    reportedModels: ["claude-opus-5-5"],
    usageComplete: true,
    costBasis: "api",
    toolCalls: { Bash: 12, Edit: 4 },
    ...overrides,
  };
}

/** One unit record as the history read returns it: an issue that completed. */
export function historyRecord(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    v: 1,
    tenant: "JesusFilm/youtube-studio",
    pipeline: "work",
    cell: "/etc/phoebe#work",
    unit: { kind: "issues", id: "issue:88" },
    outcome: "completed",
    quarantined: false,
    detail: null,
    startedAt: ago(2 * 3600),
    settledAt: ago(2 * 3600 - 600),
    durationMs: 10 * 60_000,
    runBudgetMs: 60 * 60_000,
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    branch: "phoebe/issue-88",
    headSha: "abc1234",
    prNumber: null,
    engineCommit: "3e4b6b6d63a5f39441c7309f53262d3a018a22cb",
    agentRuns: [agentRun()],
    ...overrides,
  };
}

/** A page of history holding `records`, with totals that are only placeholders. */
export function historyPage(
  records: HistoryRecord[],
  overrides: Partial<HistoryPage> = {},
): HistoryPage {
  return {
    records,
    summary: {
      units: records.length,
      byOutcome: {
        completed: records.length,
        unproductive: 0,
        failed: 0,
        "timed-out": 0,
        abandoned: 0,
        paused: 0,
        lost: 0,
      },
      quarantined: 0,
      costUsd: { api: 0.42, subscriptionEstimate: 0 },
      unitsWithoutCost: 0,
      unitsWithPartialUsage: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    nextBefore: null,
    retained: { "/etc/phoebe#work": ago(30 * 86_400) },
    ...overrides,
  };
}

/** One window of a unit history summary: ten units, one of them failed, on an API key. */
export function historyWindow(overrides: Partial<HistoryWindow> = {}): HistoryWindow {
  return {
    units: 10,
    outcomes: {
      completed: 9,
      unproductive: 0,
      failed: 1,
      "timed-out": 0,
      abandoned: 0,
      paused: 0,
      lost: 0,
    },
    quarantined: 0,
    costUsd: { api: 4.2, subscriptionEstimate: 0 },
    unitsWithoutCost: 0,
    unitsWithPartialUsage: 0,
    tokens: { input: 123_000, output: 45_000, cacheRead: 2_100_000, cacheWrite: 80_000 },
    ...overrides,
  };
}

/** A unit history summary (#929) as the report carries it, summed an hour ago. */
export function historySummary(
  overrides: { last24h?: Partial<HistoryWindow>; last7d?: Partial<HistoryWindow> } = {},
): HistorySummary {
  return {
    asOf: ago(3600),
    last24h: historyWindow({
      units: 2,
      outcomes: {
        completed: 2,
        unproductive: 0,
        failed: 0,
        "timed-out": 0,
        abandoned: 0,
        paused: 0,
        lost: 0,
      },
      costUsd: { api: 0.84, subscriptionEstimate: 0 },
      ...overrides.last24h,
    }),
    last7d: historyWindow(overrides.last7d),
  };
}

/** One unit waiting for an answer (#1142), as `phoebe paused --json` lists it. */
export function pausedRow(overrides: Partial<PausedUnitRow> = {}): PausedUnitRow {
  return {
    questionId: "q_1",
    tenant: "JesusFilm/phoebe",
    pipeline: "work",
    kind: "issues",
    unit: "issue:42",
    target: {
      type: "issue",
      number: 42,
      title: "Wake every pipeline on an empty body",
      url: "https://github.com/JesusFilm/phoebe/issues/42",
    },
    question: "Should an empty body wake every pipeline?",
    context: "bootstrap/wake.ts mirrors observe.ts.",
    choices: ["Wake every pipeline", "Require a tenant"],
    allowFreeform: true,
    askedAt: ago(3600),
    expiresAt: new Date(NOW.getTime() + 6 * 86_400_000).toISOString(),
    questionIndex: 1,
    maxQuestionsPerUnit: 3,
    ...overrides,
  };
}
