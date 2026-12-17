import { DEPLOYMENT_SCHEMA } from "phoebe-agent/contracts";
import type { DesktopBridge } from "phoebe-agent/contracts";
import { bridge, cell, child, directory, install, report, tenant } from "../test-fixture.ts";
import { LOCAL_INSTALL_DIR, PROD_INSTALL_DIR, subscribePrototypeLogs } from "./data.ts";

const iso = (secondsAgo: number): string => new Date(Date.now() - secondsAgo * 1000).toISOString();

/** Fake DesktopBridge with two deployments so the paused-unit prototype runs in a plain browser. */
export function prototypePausedBridge(): DesktopBridge {
  const phoebeTenant = tenant({
    id: `${LOCAL_INSTALL_DIR}/phoebe`,
    slug: "JesusFilm/phoebe",
    path: `${LOCAL_INSTALL_DIR}/phoebe`,
  });
  const studioTenant = tenant({
    id: `${LOCAL_INSTALL_DIR}/youtube-studio`,
    slug: "JesusFilm/youtube-studio",
    path: `${LOCAL_INSTALL_DIR}/youtube-studio`,
  });
  const coreTenant = tenant({
    id: PROD_INSTALL_DIR,
    slug: "JesusFilm/core",
    path: PROD_INSTALL_DIR,
  });

  const localInstall = install({
    dir: LOCAL_INSTALL_DIR,
    name: "phoebe-local",
    addedAt: iso(86_400 * 14),
    workspace: {
      children: [
        {
          dir: `${LOCAL_INSTALL_DIR}/phoebe`,
          name: "phoebe",
          slug: "JesusFilm/phoebe",
        },
        {
          dir: `${LOCAL_INSTALL_DIR}/youtube-studio`,
          name: "youtube-studio",
          slug: "JesusFilm/youtube-studio",
        },
      ],
    },
  });

  const prodInstall = install({
    dir: PROD_INSTALL_DIR,
    name: "prod-box",
    addedAt: iso(86_400 * 30),
  });

  const localReport = report({
    bootstrapper: {
      engineRef: "v0.19.0",
      engineSha: "a84e21c",
      quarantinedSha: null,
      crashLoop: { lastGoodSha: "a84e21c", failingSha: null, failureCount: 0 },
      reconcile: { phase: "idle", since: iso(3600) },
      children: [
        child({ id: `${LOCAL_INSTALL_DIR}/phoebe#work`, since: iso(7200), lastPassAt: iso(25) }),
        child({
          id: `${LOCAL_INSTALL_DIR}/phoebe#research`,
          since: iso(7200),
          lastPassAt: iso(40),
        }),
        child({
          id: `${LOCAL_INSTALL_DIR}/youtube-studio#work`,
          since: iso(7200),
          lastPassAt: iso(18),
        }),
      ],
      slots: { capacity: 3, inUse: 1, waiting: 0, overGranted: 0, floorBudget: 0 },
      updatedAt: iso(10),
    },
    fleet: {
      tenants: [phoebeTenant, studioTenant],
      cells: [
        cell({
          id: `${LOCAL_INSTALL_DIR}/phoebe#work`,
          tenant: phoebeTenant,
          pipeline: "work",
          concurrency: 2,
          state: "working",
        }),
        cell({
          id: `${LOCAL_INSTALL_DIR}/phoebe#research`,
          tenant: phoebeTenant,
          pipeline: "research",
          concurrency: 1,
          state: "idle",
        }),
        cell({
          id: `${LOCAL_INSTALL_DIR}/youtube-studio#work`,
          tenant: studioTenant,
          pipeline: "work",
          concurrency: 2,
          state: "idle",
        }),
      ],
      updatedAt: iso(10),
    },
    updatedAt: iso(10),
  });

  const prodReport = report({
    bootstrapper: {
      engineRef: "v0.19.0",
      engineSha: "a84e21c",
      quarantinedSha: null,
      crashLoop: { lastGoodSha: "a84e21c", failingSha: null, failureCount: 0 },
      reconcile: { phase: "idle", since: iso(9600) },
      children: [child({ id: `${PROD_INSTALL_DIR}#work`, since: iso(9600), lastPassAt: iso(55) })],
      slots: { capacity: 2, inUse: 0, waiting: 0, overGranted: 0, floorBudget: 0 },
      updatedAt: iso(15),
    },
    fleet: {
      tenants: [coreTenant],
      cells: [
        cell({
          id: `${PROD_INSTALL_DIR}#work`,
          tenant: coreTenant,
          pipeline: "work",
          concurrency: 2,
          state: "idle",
        }),
      ],
      updatedAt: iso(15),
    },
    updatedAt: iso(15),
  });

  const initialLogs = [
    "[phoebe-local:JesusFilm/phoebe:work] mcp: unit #1142 called ask_human (q_wake_empty_body, question 1/3)",
    "[phoebe-local:JesusFilm/phoebe:work] checkpointed dirty worktree -> refs/phoebe/paused/work/issues/1142",
    "[phoebe-local:JesusFilm/phoebe:work] released fleet slot (1/3 in use), posted phoebe:paused comment on #1142",
    "[phoebe-local:JesusFilm/youtube-studio:work] mcp: PR #418 called ask_human (q_review_v1_shim, question 2/3)",
    "[phoebe-local:JesusFilm/phoebe:research] mcp: issue #1149 called ask_human (q_research_cf_account, question 1/3)",
    "[phoebe-local:JesusFilm/phoebe:work] waiting on poll (300s) or wake signal...",
  ];

  const base = bridge({
    installs: [localInstall, prodInstall],
    reports: [
      {
        type: "report",
        install: LOCAL_INSTALL_DIR,
        at: iso(2),
        facts: localInstall,
        directory: directory(),
        report: { schema: DEPLOYMENT_SCHEMA, receivedAt: iso(2), report: localReport },
      },
      {
        type: "report",
        install: PROD_INSTALL_DIR,
        at: iso(3),
        facts: prodInstall,
        directory: directory(),
        report: { schema: DEPLOYMENT_SCHEMA, receivedAt: iso(3), report: prodReport },
      },
    ],
    logs: initialLogs,
  });

  const logHistory = new Map<string, string[]>([
    [LOCAL_INSTALL_DIR, [...initialLogs]],
    [
      PROD_INSTALL_DIR,
      [
        "[prod-box:JesusFilm/core:work] mcp: issue #89 called ask_human (q_core_auth_migration, question 3/3)",
        "[prod-box:JesusFilm/core:work] checkpointed -> refs/phoebe/paused/work/issues/89 (expires in 3h)",
      ],
    ],
  ]);

  return {
    ...base,
    logs: {
      ...base.logs,
      follow: async (dir) => [...(logHistory.get(dir) ?? initialLogs)],
      lines: (listener) =>
        subscribePrototypeLogs((installDir, line) => {
          const bucket = logHistory.get(installDir) ?? [];
          bucket.push(line);
          logHistory.set(installDir, bucket);
          listener({ install: installDir, line });
        }),
    },
  };
}
