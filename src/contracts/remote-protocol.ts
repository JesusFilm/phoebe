import type { DeploymentArm } from "./deployment.ts";

/** The protocol this build speaks. Mirrored by hand in index.mjs. */
export const REMOTE_PROTOCOL = 1;

/** The one open read: who answers here, before any code is spent. */
export const DESCRIPTOR_PATH = "/.well-known/phoebe/deployment";

/**
 * The listener's Unix socket on the sidecar arm, in the directory both
 * services mount. Never a TCP port there: in userspace mode netstack forwards
 * an unserved tailnet port to loopback, so a loopback listener would answer
 * every tailnet device around Serve (#691).
 */
export const API_SOCKET_PATH = "/var/run/phoebe/api.sock";

/**
 * The paths under `/api`, as one closed record. A string literal copied into a
 * fetch is how a path drifts; importing it is how it does not.
 */
export const REMOTE_ROUTES = {
  descriptor: DESCRIPTOR_PATH,
  pair: "/api/pair",
  report: "/api/report",
  events: "/api/events",
  session: "/api/session",
  sessions: "/api/sessions",
  configSet: "/api/config-set",
  doctorRun: "/api/doctor-run",
  secrets: "/api/secrets",
  logs: "/api/logs",
  history: "/api/history",
  fleetStop: "/api/fleet/stop",
  fleetStart: "/api/fleet/start",
  observe: "/api/observe",
  wake: "/api/wake",
} as const;

/** What a session may do: `read` sees, `operate` changes files or the store. */
export type RemoteScope = "read" | "operate";

/** What a client says it is at pair time. */
export type RemoteDeviceType = "desktop" | "mobile";

/** The open descriptor's body. */
export type RemoteDescriptor = {
  /** `dep_` and 26 Crockford base32 characters, minted once per data volume. */
  deploymentId: string;
  name: string;
  protocol: number;
  /** The `phoebe-agent` version the bootstrapper runs. */
  version: string;
  arm: "sidecar" | "host";
};

/** `POST /api/pair`'s body. */
export type PairRequest = {
  code: string;
  client: { label: string; deviceType: RemoteDeviceType; os: string };
};

/** `POST /api/pair`'s answer: the one time the token exists on the wire. */
export type PairResponse = {
  token: string;
  expiresAt: string;
  scopes: RemoteScope[];
  deploymentId: string;
};

/** One paired device's standing, as the list and `phoebe sessions` show it. */
export type SessionRow = {
  id: string;
  scopes: RemoteScope[];
  label: string;
  deviceType: RemoteDeviceType;
  os: string;
  /** The `Tailscale-User-Login` Serve supplied at pair time; null on the host arm. */
  pairedAs: string | null;
  issuedAt: string;
  expiresAt: string;
  lastSeenAt: string;
};

/** `GET /api/session`'s answer: this session, minus what the list adds. */
export type SessionSelf = Pick<SessionRow, "id" | "label" | "scopes" | "issuedAt" | "expiresAt">;

/** `GET /api/sessions`'s answer. */
export type SessionsResponse = { sessions: SessionRow[]; self: string };

/** The 401 body. `expired` is said because the client holds the token and the message differs. */
export type UnauthenticatedBody = { error: "unauthenticated"; reason: "expired" | "unknown" };

/** The 403 body: right token, wrong scope. */
export type ForbiddenBody = { error: "forbidden"; needs: RemoteScope };

/** `GET /api/report`'s answer. */
export type ReportResponse<R = unknown> = { report: R | null; builtAt: string | null };

/** `POST /api/doctor-run`'s answer: the runner's own words. */
export type DoctorRunResponse = { outcome: "started" | "joined" | "refused"; detail?: string };

/**
 * `POST /api/fleet/stop` and `/api/fleet/start`'s answer. `unchanged` is a
 * stop on a fleet already held, or a start on one already running: nothing
 * moved, and the report says which it was.
 */
export type FleetVerbResponse = {
  outcome: "stopped" | "started" | "unchanged" | "refused";
  detail?: string;
};

/**
 * `POST /api/observe`'s body (#937), and what the console's "Run observer"
 * asks for (#938). `tenant` is needed only when more than one tenant declares
 * the observer; `lookback` is a period like `14d` that holds for this run only.
 */
export type ObserveRequest = { tenant?: string; lookback?: string };

/**
 * `POST /api/observe`'s answer, and what `phoebe observe` prints. `started`
 * means the observer's pipeline has the ask and will run it on its next pass;
 * `refused` says why not in `detail`. Nothing is queued either way.
 */
export type ObserveResponse = {
  outcome: "started" | "refused";
  detail: string;
  /** The tenant the run is for, once one was settled on. */
  tenant?: string;
  /** With a refusal because a run is in flight: when that run started. */
  runningSince?: string;
};

/**
 * `POST /api/wake`'s body (#1133). Both fields narrow the targets: no tenant
 * means every tenant, no pipeline means every pipeline of the tenants named.
 */
export type WakeRequest = { tenant?: string; pipeline?: string };

/** One pipeline a wake was for: the tenant's `owner/repo` and the pipeline's name. */
export type WakeTarget = { tenant: string; pipeline: string };

/**
 * `POST /api/wake`'s answer, and what `phoebe wake` prints. `woken` means at
 * least one target was sent a wake, and `targets` lists the ones that were;
 * `detail` names any it skipped. `noop` means nothing was sent, because a
 * fleet stop, a spend hold or a `disabled` switch keeps the targets idle;
 * `targets` lists what the ask matched and `detail` says why. `refused` means
 * the ask named a tenant or pipeline this deployment does not have, and
 * `targets` is empty. A wake carries no work: the woken pipeline starts its
 * next pass now and reads GitHub for what to do.
 */
export type WakeResponse = {
  outcome: "woken" | "noop" | "refused";
  targets: WakeTarget[];
  detail?: string;
};

/**
 * The fleet is held down (map #690): who asked and when. Null on the report's
 * bootstrapper section while the fleet runs. The container and the API stay
 * up under a stop — that is what lets a device start it again — so this is
 * not the container being down, which only `phoebe stop` on the host does.
 */
export type FleetStop = { by: string; at: string };

/** The first event on `/api/logs`: what the deployment held when the stream opened. */
export type LogsBacklog = { lines: string[] };

/** One `line` event on `/api/logs`. */
export type LogsLineEvent = { line: string };

/** The deployment report's section (replaces the relay's). */
export type RemoteReport = {
  /** Is there a `remote` block at all? */
  configured: boolean;
  arm: "sidecar" | "host" | null;
  /** `https://<node>.ts.net[:port]`, once the deployment has learned it. */
  url: string | null;
  sessions: { active: number; expired: number };
  /** The sessions file differs from what this bootstrapper last wrote (#696). */
  tampered: boolean;
  /**
   * The pair budget (#694): rejected attempts in the last minute, and whether
   * every attempt is being refused for it. Optional, so an older report reads.
   */
  pairRejections?: { lastMinute: number; refusing: boolean };
  updatedAt: string;
};

export type { DeploymentArm };
