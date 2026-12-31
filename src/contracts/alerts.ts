import type { ContainerOutage } from "./container-outage.ts";

type RelayConnectionState = "connected" | "disconnected" | "dark" | "unseen";

/** The `schema` integer every alert body carries. Versioned like the report. */
export const ALERT_SCHEMA = 1;

/**
 * How long after the last heartbeat a deployment's silence becomes an alert
 * (#515 §4). Five minutes, and a constant rather than a setting for the same
 * reason the heartbeat is one: an operator who tuned it would be making the
 * alert disagree with the console.
 *
 * Deliberately longer than `RELAY_DARK_AFTER_MS`. The console says "dark since"
 * from the 60 s mark and the alert waits out the next four minutes, so the most
 * common cause of darkness — a deployment being restarted — is usually over
 * before anything is sent.
 */
export const ALERT_DARK_AFTER_MS = 5 * 60_000;

/**
 * How long a tenant's own container has to be unavailable before that becomes
 * an alert (#1319). A container that is replaced or restarted is usually back
 * before then.
 */
export const ALERT_CONTAINER_AFTER_MS = 5 * 60_000;

/**
 * The nine conditions: the five #515 §3 lists, in its order, then the two
 * spend conditions (#991, decision #978), then `needs-input` (#1142) and
 * `container-down` (#1319). Two are
 * the relay's own — `dark` and `replaced` are read off connection facts — and
 * the rest come off a pushed report, which is why a companion watching a local
 * install raises only those.
 *
 * `spend-warning` is a pipeline past a warning limit: raised once when the
 * limit is crossed, cleared when the window falls back under it, and work goes
 * on. `spend-ceiling` is a pipeline a ceiling holds, raised while admission is
 * held and cleared when the hold lifts.
 *
 * `needs-input` is informational: nothing is wrong, a unit asked a person a
 * question and waits for the answer. It is raised when a unit on the pipeline
 * pauses, raised again each time another one does, and cleared when none waits.
 *
 * `container-down` is per tenant: its own container has been unavailable for
 * {@link ALERT_CONTAINER_AFTER_MS}. A new reason does not raise it again.
 */
export const ALERT_CONDITIONS = [
  "dark",
  "wedged",
  "crash-looping",
  "doctor-fail",
  "replaced",
  "spend-warning",
  "spend-ceiling",
  "needs-input",
  "container-down",
] as const;

/** The conditions that report something to act on rather than something wrong. */
export const INFORMATIONAL_CONDITIONS: readonly AlertCondition[] = ["needs-input"];

/** One named condition. */
export type AlertCondition = (typeof ALERT_CONDITIONS)[number];

/** Which way an edge went. Every raise has a matching clear (#515 §3). */
export type AlertState = "raised" | "cleared";

/**
 * Doctor's overall verdict, as the edge rule reads it. Three words, not four:
 * the report's per-check `warn` is a console's business, and `unknown` — a run
 * that timed out or crashed — neither raises nor clears, because "we could not
 * ask" is not an answer either way (#515 §10).
 */
export type DoctorVerdict = "ok" | "fail" | "unknown";

/** One pipeline's report-borne conditions, with a line each for `detail`. */
export type PipelineAlertFacts = {
  /** What the payload's `pipeline` field says, e.g. `acme-site/sentry`. */
  pipeline: string;
  wedged: boolean;
  /** Why, in one line — `no pass for 17 min`. Read on both edges. */
  wedgedDetail: string;
  crashLooping: boolean;
  crashLoopDetail: string;
  /** The report names at least one warning limit this pipeline's spend has reached (#991). */
  spendWarning: boolean;
  /** Which, in one line — `API spend $6.00 of $5.00 over 24h`. */
  spendWarningDetail: string;
  /** A spend ceiling holds this pipeline's admission (#991). */
  spendCeiling: boolean;
  /** Which, and when it should lift — `… held until about 2026-05-05T21:00:00.000Z`. */
  spendCeilingDetail: string;
  /**
   * The units waiting for an answer (#1142), as the cell's `paused` block
   * reports them. Absent when the report does not say, which neither raises
   * nor clears `needs-input`.
   */
  paused?: { count: number; newestAskedAt: string | null };
};

/** What the report says about one tenant's own container (#1319). */
export type ContainerAlertFacts = {
  /** The tenant's `owner/repo`, or its folder when it has none. */
  tenant: string;
  /**
   * Why the container cannot be used, null when it can be, or when the tenant
   * has none, and `unknown` when nobody has said, which neither raises nor clears.
   */
  outage: ContainerOutage | null | "unknown";
};

/**
 * The last report a reader holds, projected onto what the rule reads. A
 * projection rather than the `DeploymentReport` itself, so this file stays
 * indifferent to every section of that report it has no opinion about — and so
 * a caller with a differently-shaped source (a local install's file, a relay's
 * stored report) has one small mapping to write rather than a schema to meet.
 */
export type ReportAlertFacts = {
  /** When the report was taken — the `since` a report-borne raise carries. */
  at: string;
  doctor: DoctorVerdict;
  /** The failing checks, named, for a `doctor-fail` body's `detail`. */
  doctorDetail: string;
  /** Every pipeline the report describes. One absent from it is not wedged. */
  pipelines: PipelineAlertFacts[];
  /** Every tenant the report describes. One absent from it has no container to be down. */
  containers: ContainerAlertFacts[];
};

/** The connection half of one deployment's facts: the relay's two clocks. */
export type ConnectionAlertFacts = {
  fingerprint: string;
  /** What the deployment calls itself; the subject of every alert's `text`. */
  name: string;
  /**
   * Where the relay holds it (#507 §1), or **null for a reader with no relay**
   * — a companion watching a local install, which has no darkness to observe
   * and no link to be replaced (#524 §3). Null evaluates the report-borne
   * conditions and nothing else.
   */
  connection: RelayConnectionState | null;
  /**
   * Silence since the last heartbeat, in ms — the clock
   * {@link ALERT_DARK_AFTER_MS} is measured against. Null while there is a live
   * socket, and null for a link nothing has ever been heard from.
   */
  quietForMs: number | null;
  /** When that silence started, ISO 8601 — the `since` on a dark raise. */
  quietSince: string | null;
  /** A newer link shares this dark link's name (#505 §5). */
  maybeReplaced: boolean;
};

/** Everything the rule reads about one deployment. */
export type DeploymentAlertFacts = ConnectionAlertFacts & {
  report: ReportAlertFacts | null;
};

/**
 * One entry of the caller's last-notified state — what `alerts.json` holds per
 * (deployment, condition) on the relay, and what the companion keeps in memory.
 * `at` is when the send was **attempted**, which is what the console's "last
 * alert" line reads (#515 §13).
 */
export type NotifiedAlert = {
  state: AlertState;
  at: string;
  /** The `since` that went out with it, kept so a console can date the edge. */
  since: string;
};

/** One deployment's notified state, keyed by {@link alertKeyOf}. */
export type NotifiedAlerts = Record<string, NotifiedAlert>;

/**
 * The key a notified state is recorded under. `wedged`, `crash-looping` and
 * the two spend conditions are per pipeline and so carry one, and
 * `container-down` carries its tenant; the other three are per deployment and
 * carry neither.
 * A colon is safe as the separator because no condition contains one.
 */
export function alertKeyOf(condition: AlertCondition, subject?: string | null): string {
  return subject === undefined || subject === null ? condition : `${condition}:${subject}`;
}

/** One edge the caller should send, and record after attempting. */
export type AlertEdge = {
  /** {@link alertKeyOf} for this condition and pipeline. */
  key: string;
  condition: AlertCondition;
  state: AlertState;
  /** Set on the per-pipeline conditions only (#515 §9). */
  pipeline: string | null;
  /** Set on `container-down` only. */
  tenant: string | null;
  since: string;
  detail: string;
};

type Observation =
  | { state: "raised"; since: string; detail: string }
  | { state: "cleared"; detail: string }
  | { state: "silent" };

const SILENT: Observation = { state: "silent" };

const PIPELINE_CONDITIONS = [
  "wedged",
  "crash-looping",
  "spend-warning",
  "spend-ceiling",
  "needs-input",
] as const;

const TENANT_CONDITIONS = ["container-down"] as const;

const isAboutTenant = (condition: AlertCondition): boolean =>
  TENANT_CONDITIONS.some((candidate) => candidate === condition);

/**
 * **The edge rule.** Everything that has crossed a condition boundary since the
 * caller last notified, as a list of messages to send — empty on the ordinary
 * pass where nothing moved, which is almost every pass.
 *
 * An unchanged observation produces nothing, so a relay restart re-evaluates
 * the whole fleet and stays quiet about the parts of it that are still true
 * (#515 §5). A clear for a condition that was never raised produces nothing
 * either: the first thing an operator hears about a deployment is never that it
 * has stopped doing something they were never told it was doing.
 */
export function alertEdges(input: {
  facts: DeploymentAlertFacts;
  notified: NotifiedAlerts;
  now: string;
  darkAfterMs?: number;
}): AlertEdge[] {
  const { facts, notified } = input;
  const edges: AlertEdge[] = [];

  const consider = (
    condition: AlertCondition,
    subject: string | null,
    observation: Observation,
  ): void => {
    if (observation.state === "silent") return;
    const key = alertKeyOf(condition, subject);
    const last = notified[key];
    if (
      last !== undefined &&
      last.state === observation.state &&
      !(condition === "needs-input" && anotherUnitPaused(last, observation))
    ) {
      return;
    }
    if (last === undefined && observation.state === "cleared") return;
    edges.push({
      key,
      condition,
      state: observation.state,
      pipeline: isAboutTenant(condition) ? null : subject,
      tenant: isAboutTenant(condition) ? subject : null,
      since: observation.state === "raised" ? observation.since : input.now,
      detail: observation.detail,
    });
  };

  consider("dark", null, darkness(facts, input.darkAfterMs ?? ALERT_DARK_AFTER_MS));
  consider("replaced", null, replacement(facts));

  if (facts.connection === "dark" || facts.connection === "unseen") return edges;
  const report = facts.report;
  if (report === null) return edges;

  consider("doctor-fail", null, doctorFailure(report));
  for (const pipeline of report.pipelines) {
    consider("wedged", pipeline.pipeline, wedging(pipeline, report.at));
    consider("crash-looping", pipeline.pipeline, crashLooping(pipeline, report.at));
    consider("spend-warning", pipeline.pipeline, spendWarning(pipeline, report.at));
    consider("spend-ceiling", pipeline.pipeline, spendCeiling(pipeline, report.at));
    consider("needs-input", pipeline.pipeline, needsInput(pipeline));
  }
  for (const { tenant, outage } of report.containers) {
    consider("container-down", tenant, containerDown(outage, input.now));
  }
  const pipelines = report.pipelines.map(({ pipeline }) => pipeline);
  const tenants = report.containers.map(({ tenant }) => tenant);
  for (const key of Object.keys(notified)) {
    const gone = departed(key, PIPELINE_CONDITIONS, pipelines);
    if (gone !== null) {
      consider(gone.condition, gone.subject, {
        state: "cleared",
        detail: "the pipeline is no longer in the report",
      });
    }
    const left = departed(key, TENANT_CONDITIONS, tenants);
    if (left !== null) {
      consider(left.condition, left.subject, {
        state: "cleared",
        detail: "the tenant is no longer in the report",
      });
    }
  }

  return edges;
}

function darkness(facts: ConnectionAlertFacts, darkAfterMs: number): Observation {
  if (facts.connection === null || facts.connection === "unseen") return SILENT;
  if (facts.connection === "connected") return { state: "cleared", detail: "connected" };
  if (facts.quietForMs === null || facts.quietForMs < darkAfterMs) return SILENT;
  return {
    state: "raised",
    since: facts.quietSince ?? "",
    detail: `unreachable for ${coarseDurationOf(facts.quietForMs)}`,
  };
}

function replacement(facts: ConnectionAlertFacts): Observation {
  if (facts.connection === null || facts.connection === "unseen") return SILENT;
  if (!facts.maybeReplaced) {
    return { state: "cleared", detail: "no newer link shares this name" };
  }
  return {
    state: "raised",
    since: facts.quietSince ?? "",
    detail: "a newer link shares this name",
  };
}

function doctorFailure(report: ReportAlertFacts): Observation {
  if (report.doctor === "unknown") return SILENT;
  return report.doctor === "fail"
    ? { state: "raised", since: report.at, detail: report.doctorDetail }
    : { state: "cleared", detail: report.doctorDetail };
}

function wedging(pipeline: PipelineAlertFacts, at: string): Observation {
  return pipeline.wedged
    ? { state: "raised", since: at, detail: pipeline.wedgedDetail }
    : { state: "cleared", detail: pipeline.wedgedDetail };
}

function crashLooping(pipeline: PipelineAlertFacts, at: string): Observation {
  return pipeline.crashLooping
    ? { state: "raised", since: at, detail: pipeline.crashLoopDetail }
    : { state: "cleared", detail: pipeline.crashLoopDetail };
}

function spendWarning(pipeline: PipelineAlertFacts, at: string): Observation {
  return pipeline.spendWarning
    ? { state: "raised", since: at, detail: pipeline.spendWarningDetail }
    : { state: "cleared", detail: pipeline.spendWarningDetail };
}

function spendCeiling(pipeline: PipelineAlertFacts, at: string): Observation {
  return pipeline.spendCeiling
    ? { state: "raised", since: at, detail: pipeline.spendCeilingDetail }
    : { state: "cleared", detail: pipeline.spendCeilingDetail };
}

function needsInput(pipeline: PipelineAlertFacts): Observation {
  const paused = pipeline.paused;
  if (paused === undefined) return SILENT;
  if (paused.count === 0 || paused.newestAskedAt === null) {
    return { state: "cleared", detail: "no unit waits for an answer" };
  }
  return {
    state: "raised",
    since: paused.newestAskedAt,
    detail:
      paused.count === 1
        ? "1 unit waits for an answer"
        : `${paused.count} units wait for an answer`,
  };
}

function containerDown(outage: ContainerAlertFacts["outage"], now: string): Observation {
  if (outage === "unknown") return SILENT;
  if (outage === null) return { state: "cleared", detail: "" };
  const downForMs = Date.parse(now) - Date.parse(outage.since);
  if (!(downForMs >= ALERT_CONTAINER_AFTER_MS)) return SILENT;
  return { state: "raised", since: outage.since, detail: `${outage.problem} ${outage.fix}` };
}

/**
 * When the next container that is down now becomes an alert, in ms since the
 * epoch, or null when none will. For a reader that hears nothing in between.
 */
export function nextContainerAlertAt(report: ReportAlertFacts | null, now: string): number | null {
  const due = (report?.containers ?? []).flatMap(({ outage }) =>
    outage === null || outage === "unknown"
      ? []
      : [Date.parse(outage.since) + ALERT_CONTAINER_AFTER_MS],
  );
  const ahead = due.filter((at) => at > Date.parse(now));
  return ahead.length === 0 ? null : Math.min(...ahead);
}

function anotherUnitPaused(last: NotifiedAlert, observation: Observation): boolean {
  return (
    observation.state === "raised" &&
    observation.since !== "" &&
    Date.parse(observation.since) > Date.parse(last.since)
  );
}

function departed(
  key: string,
  conditions: readonly AlertCondition[],
  present: readonly string[],
): { condition: AlertCondition; subject: string } | null {
  for (const condition of conditions) {
    const prefix = `${condition}:`;
    if (!key.startsWith(prefix)) continue;
    const subject = key.slice(prefix.length);
    return present.includes(subject) ? null : { condition, subject };
  }
  return null;
}

function coarseDurationOf(ms: number): string {
  const minutes = Math.max(Math.floor(ms / 60_000), 1);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/**
 * The webhook body and the SSE `alert` event's data, which are the same object
 * by decision (#524 §1): two sinks of one edge rule, so a chat channel and a
 * desktop notification say the same sentence.
 *
 * `text` is what a generic incoming webhook renders without being taught
 * anything — the field name every such product already reads, chosen so the
 * zero-integration case works. A real integration reads the fields beside it.
 */
export type AlertMessage = {
  schema: number;
  kind: "alert";
  condition: AlertCondition;
  state: AlertState;
  deployment: { name: string; keyFingerprint: string };
  /** Only on the per-pipeline conditions. */
  pipeline?: string;
  /** Only on `container-down`: the tenant's `owner/repo`. */
  tenant?: string;
  since: string;
  detail: string;
  text: string;
  /** Deep link to the deployment's page on the console. */
  url: string;
};

/**
 * What the **Send test alert** button posts (#515 §13). A separate `kind` so
 * nothing downstream mistakes a test for an incident, and fleet-wide because
 * the question it answers is about the webhook, not about any deployment.
 */
export type AlertTestMessage = {
  schema: number;
  kind: "test";
  /** The address that pressed the button. */
  by: string;
  at: string;
  text: string;
  /** The console's own origin — where the operator just came from. */
  url: string;
};

/** Anything the relay hands a sink. */
export type AlertBody = AlertMessage | AlertTestMessage;

/** One edge as a body, ready for a webhook and for the stream (#515 §9). */
export function alertMessage(input: {
  edge: AlertEdge;
  deployment: { name: string; fingerprint: string };
  consoleOrigin: string;
}): AlertMessage {
  const { edge, deployment } = input;
  return {
    schema: ALERT_SCHEMA,
    kind: "alert",
    condition: edge.condition,
    state: edge.state,
    deployment: { name: deployment.name, keyFingerprint: deployment.fingerprint },
    ...(edge.pipeline !== null ? { pipeline: edge.pipeline } : {}),
    ...(edge.tenant !== null ? { tenant: edge.tenant } : {}),
    since: edge.since,
    detail: edge.detail,
    text: alertText({ name: deployment.name, edge }),
    url: alertUrl(input.consoleOrigin, deployment.fingerprint),
  };
}

/** The test body. */
export function alertTestMessage(input: {
  by: string;
  at: string;
  consoleOrigin: string;
}): AlertTestMessage {
  return {
    schema: ALERT_SCHEMA,
    kind: "test",
    by: input.by,
    at: input.at,
    text: `Phoebe relay test alert, sent by ${input.by}. Alerting is configured.`,
    url: `${trimSlash(input.consoleOrigin)}/`,
  };
}

/**
 * The one-line sentence, in the shape #515 §9's example fixes:
 * `acme-site: pipeline sentry wedged (no pass for 17 min)`. A clear is the
 * same sentence with `no longer` in it, so the two read as one thread on a
 * notification the OS folds by tag (#524 §5).
 */
export function alertText(input: { name: string; edge: AlertEdge }): string {
  const { edge } = input;
  const subject =
    edge.tenant !== null
      ? `tenant ${edge.tenant} `
      : edge.pipeline !== null
        ? `pipeline ${leafOf(edge.pipeline)} `
        : "";
  const word = CONDITION_WORD[edge.condition];
  const verdict = edge.state === "raised" ? word : `no longer ${word}`;
  const why = edge.detail === "" ? "" : ` (${edge.detail})`;
  return `${input.name}: ${subject}${verdict}${why}`;
}

/** The deployment page a body deep-links to (#515 §9). */
export function alertUrl(consoleOrigin: string, fingerprint: string): string {
  return `${trimSlash(consoleOrigin)}/#/d/${fingerprint}`;
}

const CONDITION_WORD: Record<AlertCondition, string> = {
  dark: "dark",
  wedged: "wedged",
  "crash-looping": "crash-looping",
  "doctor-fail": "failing doctor's checks",
  replaced: "probably replaced",
  "spend-warning": "past a spend warning limit",
  "spend-ceiling": "held by a spend ceiling",
  "needs-input": "waiting for an answer",
  "container-down": "waiting for its container",
};

function leafOf(pipeline: string): string {
  const slash = pipeline.lastIndexOf("/");
  return slash === -1 ? pipeline : pipeline.slice(slash + 1);
}

function trimSlash(origin: string): string {
  return origin.endsWith("/") ? origin.slice(0, -1) : origin;
}

/**
 * The most recent alert the relay attempted for one deployment — the console's
 * "last alert: dark raised 3 h ago" line (#515 §13). One entry, not a list: an
 * alert history stays rejected, and this is the deployment's current edge
 * bookkeeping read out loud rather than a log.
 */
export type LastAlert = {
  condition: AlertCondition;
  state: AlertState;
  /** Set when the condition was a pipeline's. */
  pipeline: string | null;
  /** When the send was attempted, ISO 8601. The console renders the age. */
  at: string;
};

/**
 * What the connection panel shows about alerting (#515 §13). Fleet-wide,
 * because alerting is configured on the relay and not per deployment: one
 * `webhook` flag for the whole panel, and one `last` entry per deployment.
 *
 * `webhook: false` is not "alerting is off" — the relay still evaluates every
 * edge and still emits the `alert` event; what is absent is the webhook (#524
 * §1). The panel's wording is the console's business; the fact is this.
 */
export type RelayAlertFacts = {
  webhook: boolean;
  /** Keyed by the deployment's fingerprint. Absent means nothing yet. */
  last: Record<string, LastAlert>;
};
