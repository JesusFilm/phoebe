import { describe, expect, test } from "vite-plus/test";
import {
  ALERT_CONTAINER_AFTER_MS,
  ALERT_DARK_AFTER_MS,
  ALERT_SCHEMA,
  alertEdges,
  alertKeyOf,
  alertMessage,
  alertTestMessage,
  alertText,
  nextContainerAlertAt,
  type AlertEdge,
  type ContainerAlertFacts,
  type DeploymentAlertFacts,
  type NotifiedAlerts,
  type PipelineAlertFacts,
  type ReportAlertFacts,
} from "./alerts.ts";

const NOW = "2026-09-18T12:00:00.000Z";
const QUIET_SINCE = "2026-09-18T11:52:00.000Z";

function pipeline(overrides: Partial<PipelineAlertFacts> = {}): PipelineAlertFacts {
  return {
    pipeline: "acme-site/sentry",
    wedged: false,
    wedgedDetail: "a pass completed 2 min ago",
    crashLooping: false,
    crashLoopDetail: "no self-death since boot",
    spendWarning: false,
    spendWarningDetail: "",
    spendCeiling: false,
    spendCeilingDetail: "",
    ...overrides,
  };
}

function report(overrides: Partial<ReportAlertFacts> = {}): ReportAlertFacts {
  return {
    at: "2026-09-18T11:59:00.000Z",
    doctor: "ok",
    doctorDetail: "every check passed",
    pipelines: [pipeline()],
    containers: [],
    ...overrides,
  };
}

function facts(overrides: Partial<DeploymentAlertFacts> = {}): DeploymentAlertFacts {
  return {
    fingerprint: "fp-widget",
    name: "acme-site",
    connection: "connected",
    quietForMs: null,
    quietSince: null,
    maybeReplaced: false,
    report: report(),
    ...overrides,
  };
}

function edges(
  overrides: Partial<DeploymentAlertFacts>,
  notified: NotifiedAlerts = {},
): AlertEdge[] {
  return alertEdges({ facts: facts(overrides), notified, now: NOW });
}

function notified(key: string, state: "raised" | "cleared"): NotifiedAlerts {
  return { [key]: { state, at: "2026-09-18T11:00:00.000Z", since: QUIET_SINCE } };
}

describe("a quiet fleet stays quiet", () => {
  test("a connected deployment with a clean report crosses nothing", () => {
    expect(edges({})).toEqual([]);
  });

  test("an unseen link is silent on every condition", () => {
    expect(
      edges({
        connection: "unseen",
        quietForMs: 10 * ALERT_DARK_AFTER_MS,
        quietSince: QUIET_SINCE,
        report: null,
      }),
    ).toEqual([]);
  });

  test("a reader with no relay evaluates the report and nothing else", () => {
    const sent = edges({
      connection: null,
      quietForMs: 10 * ALERT_DARK_AFTER_MS,
      quietSince: QUIET_SINCE,
      maybeReplaced: true,
      report: report({ doctor: "fail", doctorDetail: "clone, github-token" }),
    });

    expect(sent.map((edge) => edge.condition)).toEqual(["doctor-fail"]);
  });
});

describe("dark waits five minutes", () => {
  test("silence inside the debounce says nothing, though the console says dark", () => {
    expect(
      edges({
        connection: "dark",
        quietForMs: ALERT_DARK_AFTER_MS - 1,
        quietSince: QUIET_SINCE,
      }),
    ).toEqual([]);
  });

  test("five minutes unheard raises, dated from the last heartbeat", () => {
    const sent = edges({
      connection: "dark",
      quietForMs: ALERT_DARK_AFTER_MS,
      quietSince: QUIET_SINCE,
    });

    expect(sent).toEqual([
      {
        key: "dark",
        condition: "dark",
        state: "raised",
        pipeline: null,
        tenant: null,
        since: QUIET_SINCE,
        detail: "unreachable for 5 min",
      },
    ]);
  });

  test("the next connection clears it, dated now", () => {
    const sent = edges({ connection: "connected" }, notified("dark", "raised"));

    expect(sent).toEqual([
      {
        key: "dark",
        condition: "dark",
        state: "cleared",
        pipeline: null,
        tenant: null,
        since: NOW,
        detail: "connected",
      },
    ]);
  });

  test("a deployment that was never dark is never told it has stopped being dark", () => {
    expect(edges({ connection: "connected" })).toEqual([]);
  });

  test("a still-dark deployment after a restart sends nothing twice", () => {
    expect(
      edges(
        { connection: "dark", quietForMs: 9 * ALERT_DARK_AFTER_MS, quietSince: QUIET_SINCE },
        notified("dark", "raised"),
      ),
    ).toEqual([]);
  });
});

describe("a dark deployment's report-borne conditions freeze", () => {
  test("no clear goes out while it is dark, however clean the stale report reads", () => {
    expect(
      edges(
        {
          connection: "dark",
          quietForMs: ALERT_DARK_AFTER_MS,
          quietSince: QUIET_SINCE,
          report: report(),
        },
        {
          ...notified("dark", "raised"),
          ...notified(alertKeyOf("wedged", "acme-site/sentry"), "raised"),
        },
      ),
    ).toEqual([]);
  });

  test("and they are re-evaluated the moment a fresh report arrives", () => {
    const sent = edges(
      { connection: "connected", report: report() },
      notified(alertKeyOf("wedged", "acme-site/sentry"), "raised"),
    );

    expect(sent).toEqual([
      {
        key: "wedged:acme-site/sentry",
        condition: "wedged",
        state: "cleared",
        pipeline: "acme-site/sentry",
        tenant: null,
        since: NOW,
        detail: "a pass completed 2 min ago",
      },
    ]);
  });

  test("a deployment the relay holds no report for says nothing about a report", () => {
    expect(edges({ connection: "connected", report: null })).toEqual([]);
  });
});

describe("the conditions a report carries", () => {
  test("wedged and crash-looping are per pipeline and name it", () => {
    const sent = edges({
      report: report({
        pipelines: [
          pipeline({ wedged: true, wedgedDetail: "no pass for 17 min" }),
          pipeline({
            pipeline: "acme-site/work",
            crashLooping: true,
            crashLoopDetail: "4 self-deaths in 3 min",
          }),
        ],
      }),
    });

    expect(sent.map((edge) => [edge.condition, edge.pipeline, edge.detail])).toEqual([
      ["wedged", "acme-site/sentry", "no pass for 17 min"],
      ["crash-looping", "acme-site/work", "4 self-deaths in 3 min"],
    ]);
  });

  test("doctor-fail is one condition per deployment and names the failing checks", () => {
    const sent = edges({
      report: report({ doctor: "fail", doctorDetail: "clone, github-token" }),
    });

    expect(sent).toEqual([
      {
        key: "doctor-fail",
        condition: "doctor-fail",
        state: "raised",
        pipeline: null,
        tenant: null,
        since: "2026-09-18T11:59:00.000Z",
        detail: "clone, github-token",
      },
    ]);
  });

  test("a report that stays failing with different checks sends nothing", () => {
    expect(
      edges(
        { report: report({ doctor: "fail", doctorDetail: "clone" }) },
        notified("doctor-fail", "raised"),
      ),
    ).toEqual([]);
  });

  test("an unknown verdict neither raises nor clears", () => {
    expect(edges({ report: report({ doctor: "unknown", doctorDetail: "timed out" }) })).toEqual([]);
    expect(
      edges(
        { report: report({ doctor: "unknown", doctorDetail: "timed out" }) },
        notified("doctor-fail", "raised"),
      ),
    ).toEqual([]);
  });

  test("a pipeline that has left the report is no longer wedged", () => {
    const sent = edges(
      { report: report({ pipelines: [] }) },
      notified(alertKeyOf("crash-looping", "acme-site/gone"), "raised"),
    );

    expect(sent).toEqual([
      {
        key: "crash-looping:acme-site/gone",
        condition: "crash-looping",
        state: "cleared",
        pipeline: "acme-site/gone",
        tenant: null,
        since: NOW,
        detail: "the pipeline is no longer in the report",
      },
    ]);
  });
});

describe("the two spend conditions (#991)", () => {
  const warned = pipeline({
    spendWarning: true,
    spendWarningDetail: "API spend $6.00 of $5.00 over 24h",
  });
  const held = pipeline({
    spendCeiling: true,
    spendCeilingDetail: "API spend $11.00 of $10.00 over 24h, held until about 2026-09-18T21:00Z",
  });

  test("a warning limit crossed raises spend-warning once, per pipeline", () => {
    const sent = edges({ report: report({ pipelines: [warned] }) });
    expect(sent).toEqual([
      {
        key: "spend-warning:acme-site/sentry",
        condition: "spend-warning",
        state: "raised",
        pipeline: "acme-site/sentry",
        tenant: null,
        since: "2026-09-18T11:59:00.000Z",
        detail: "API spend $6.00 of $5.00 over 24h",
      },
    ]);
    const later = pipeline({
      spendWarning: true,
      spendWarningDetail: "API spend $7.50 of $5.00 over 24h",
    });
    expect(
      edges(
        { report: report({ pipelines: [later] }) },
        notified("spend-warning:acme-site/sentry", "raised"),
      ),
    ).toEqual([]);
  });

  test("a ceiling holding raises spend-ceiling, and its lifting clears it", () => {
    expect(edges({ report: report({ pipelines: [held] }) }).map((edge) => edge.key)).toEqual([
      "spend-ceiling:acme-site/sentry",
    ]);
    const lifted = edges(
      { report: report({ pipelines: [pipeline()] }) },
      notified("spend-ceiling:acme-site/sentry", "raised"),
    );
    expect(lifted.map((edge) => [edge.condition, edge.state])).toEqual([
      ["spend-ceiling", "cleared"],
    ]);
  });

  test("the sentence says which, and what it reached", () => {
    const [edge] = edges({ report: report({ pipelines: [held] }) });
    const body = alertMessage({
      edge: edge!,
      deployment: { name: "acme-site", fingerprint: "fp-widget" },
      consoleOrigin: "https://relay.example",
    });
    expect(body.text).toBe(
      "acme-site: pipeline sentry held by a spend ceiling " +
        "(API spend $11.00 of $10.00 over 24h, held until about 2026-09-18T21:00Z)",
    );
  });

  test("a pipeline that has left the report is no longer past its limits", () => {
    const sent = edges(
      { report: report({ pipelines: [] }) },
      notified(alertKeyOf("spend-ceiling", "acme-site/gone"), "raised"),
    );
    expect(sent.map((edge) => [edge.key, edge.state])).toEqual([
      ["spend-ceiling:acme-site/gone", "cleared"],
    ]);
  });
});

describe("needs-input (#1142)", () => {
  const KEY = "needs-input:acme-site/sentry";
  const waiting = (count: number, newestAskedAt: string | null): PipelineAlertFacts =>
    pipeline({ paused: { count, newestAskedAt } });
  const sentWith = (since: string): NotifiedAlerts => ({
    [KEY]: { state: "raised", at: "2026-09-18T11:00:00.000Z", since },
  });

  test("a unit pausing raises it, dated from when the question was asked", () => {
    const sent = edges({
      report: report({ pipelines: [waiting(1, "2026-09-18T11:58:00.000Z")] }),
    });
    expect(sent).toEqual([
      {
        key: KEY,
        condition: "needs-input",
        state: "raised",
        pipeline: "acme-site/sentry",
        tenant: null,
        since: "2026-09-18T11:58:00.000Z",
        detail: "1 unit waits for an answer",
      },
    ]);
    const body = alertMessage({
      edge: sent[0]!,
      deployment: { name: "acme-site", fingerprint: "fp-widget" },
      consoleOrigin: "https://relay.example",
    });
    expect(body.text).toBe(
      "acme-site: pipeline sentry waiting for an answer (1 unit waits for an answer)",
    );
  });

  test("the same waiting units send nothing twice", () => {
    expect(
      edges(
        { report: report({ pipelines: [waiting(1, "2026-09-18T11:58:00.000Z")] }) },
        sentWith("2026-09-18T11:58:00.000Z"),
      ),
    ).toEqual([]);
  });

  test("another unit pausing while the first waits raises it again", () => {
    const sent = edges(
      { report: report({ pipelines: [waiting(2, "2026-09-18T11:59:30.000Z")] }) },
      sentWith("2026-09-18T11:58:00.000Z"),
    );
    expect(sent.map((edge) => [edge.state, edge.since, edge.detail])).toEqual([
      ["raised", "2026-09-18T11:59:30.000Z", "2 units wait for an answer"],
    ]);
  });

  test("the newest being answered while an older one waits is not news", () => {
    expect(
      edges(
        { report: report({ pipelines: [waiting(1, "2026-09-18T11:50:00.000Z")] }) },
        sentWith("2026-09-18T11:58:00.000Z"),
      ),
    ).toEqual([]);
  });

  test("the last answer clears it, and a report that does not say leaves it be", () => {
    expect(
      edges(
        { report: report({ pipelines: [waiting(0, null)] }) },
        sentWith("2026-09-18T11:58:00.000Z"),
      ).map((edge) => [edge.condition, edge.state]),
    ).toEqual([["needs-input", "cleared"]]);
    expect(edges({}, sentWith("2026-09-18T11:58:00.000Z"))).toEqual([]);
  });
});

describe("replaced", () => {
  test("a newer link on a dark link's name raises", () => {
    const sent = edges({
      connection: "dark",
      quietForMs: ALERT_DARK_AFTER_MS,
      quietSince: QUIET_SINCE,
      maybeReplaced: true,
    });

    expect(sent.map((edge) => edge.condition)).toEqual(["dark", "replaced"]);
  });

  test("the old deployment turning up again clears it", () => {
    const sent = edges({ connection: "connected" }, notified("replaced", "raised"));

    expect(sent).toEqual([
      {
        key: "replaced",
        condition: "replaced",
        state: "cleared",
        pipeline: null,
        tenant: null,
        since: NOW,
        detail: "no newer link shares this name",
      },
    ]);
  });
});

describe("a tenant's own container (#1319)", () => {
  const down = (since: string, tenant = "acme/widget"): ContainerAlertFacts => ({
    tenant,
    outage: { reason: "not-answering", problem: "It does not answer.", fix: "Start it.", since },
  });
  const FOUR_MIN_AGO = "2026-09-18T11:56:00.000Z";
  const FIVE_MIN_AGO = "2026-09-18T11:55:00.000Z";
  const of = (containers: ContainerAlertFacts[], told: NotifiedAlerts = {}): AlertEdge[] =>
    edges({ report: report({ containers }) }, told);
  const RAISED = notified("container-down:acme/widget", "raised");

  test("is an alert once it has been down for 5 minutes, and says why and what to do", () => {
    expect(of([down(FOUR_MIN_AGO)])).toEqual([]);
    const [edge, ...others] = of([down(FIVE_MIN_AGO)]);
    expect(others).toEqual([]);
    expect(edge).toMatchObject({
      key: "container-down:acme/widget",
      state: "raised",
      pipeline: null,
      tenant: "acme/widget",
      since: FIVE_MIN_AGO,
    });
    expect(alertText({ name: "acme-site", edge: edge! })).toBe(
      "acme-site: tenant acme/widget waiting for its container (It does not answer. Start it.)",
    );
  });

  test("each tenant has its own", () => {
    const sent = of([down(FIVE_MIN_AGO), down(FIVE_MIN_AGO, "acme/gadget")]);
    expect(sent.map(({ tenant }) => tenant)).toEqual(["acme/widget", "acme/gadget"]);
  });

  test("is not raised again while it is down, also for a new reason or a later start", () => {
    expect(of([down(FIVE_MIN_AGO)], RAISED)).toEqual([]);
    expect(of([down(FOUR_MIN_AGO)], RAISED)).toEqual([]);
  });

  test("clears when the container is back, or when the tenant is gone", () => {
    const [back] = of([{ tenant: "acme/widget", outage: null }], RAISED);
    expect(back).toMatchObject({ state: "cleared", tenant: "acme/widget" });
    expect(alertText({ name: "acme-site", edge: back! })).toBe(
      "acme-site: tenant acme/widget no longer waiting for its container",
    );
    expect(of([], RAISED)).toMatchObject([{ state: "cleared", tenant: "acme/widget" }]);
  });

  test("neither raises nor clears while no engine has said", () => {
    expect(of([{ tenant: "acme/widget", outage: "unknown" }], RAISED)).toEqual([]);
  });

  test("the next one is due 5 minutes after the first container that is not yet an alert", () => {
    const containers = [down(FIVE_MIN_AGO), down(FOUR_MIN_AGO, "a/b"), down(NOW, "a/c")];
    expect(nextContainerAlertAt(report({ containers }), NOW)).toBe(
      Date.parse(FOUR_MIN_AGO) + ALERT_CONTAINER_AFTER_MS,
    );
    expect(nextContainerAlertAt(report({ containers: [down(FIVE_MIN_AGO)] }), NOW)).toBeNull();
    expect(nextContainerAlertAt(null, NOW)).toBeNull();
  });
});

describe("the body both sinks carry", () => {
  const edge: AlertEdge = {
    key: "wedged:acme-site/sentry",
    condition: "wedged",
    state: "raised",
    pipeline: "acme-site/sentry",
    tenant: null,
    since: "2026-09-18T11:12:00.000Z",
    detail: "no pass for 17 min",
  };

  test("it is #515 §9's shape, text and deep link included", () => {
    expect(
      alertMessage({
        edge,
        deployment: { name: "acme-site", fingerprint: "fp-widget" },
        consoleOrigin: "https://relay.example",
      }),
    ).toEqual({
      schema: ALERT_SCHEMA,
      kind: "alert",
      condition: "wedged",
      state: "raised",
      deployment: { name: "acme-site", keyFingerprint: "fp-widget" },
      pipeline: "acme-site/sentry",
      since: "2026-09-18T11:12:00.000Z",
      detail: "no pass for 17 min",
      text: "acme-site: pipeline sentry wedged (no pass for 17 min)",
      url: "https://relay.example/#/d/fp-widget",
    });
  });

  test("a whole-deployment condition carries no pipeline field at all", () => {
    const body = alertMessage({
      edge: {
        key: "dark",
        condition: "dark",
        state: "raised",
        pipeline: null,
        tenant: null,
        since: QUIET_SINCE,
        detail: "unreachable for 5 min",
      },
      deployment: { name: "acme-site", fingerprint: "fp-widget" },
      consoleOrigin: "https://relay.example/",
    });

    expect("pipeline" in body).toBe(false);
    expect(body.text).toBe("acme-site: dark (unreachable for 5 min)");
    expect(body.url).toBe("https://relay.example/#/d/fp-widget");
  });

  test("a clear reads as the same sentence, negated", () => {
    const body = alertMessage({
      edge: { ...edge, state: "cleared", detail: "a pass completed" },
      deployment: { name: "acme-site", fingerprint: "fp-widget" },
      consoleOrigin: "https://relay.example",
    });

    expect(body.text).toBe("acme-site: pipeline sentry no longer wedged (a pass completed)");
  });

  test("the test body is its own kind, so nothing mistakes it for an incident", () => {
    const body = alertTestMessage({
      by: "ada@example.test",
      at: NOW,
      consoleOrigin: "https://relay.example",
    });

    expect(body.kind).toBe("test");
    expect(body.text).toContain("ada@example.test");
  });
});

describe("the key one notified state is recorded under", () => {
  test("a per-deployment condition is its own key", () => {
    expect(alertKeyOf("dark")).toBe("dark");
    expect(alertKeyOf("dark", null)).toBe("dark");
  });

  test("a per-pipeline condition carries the pipeline", () => {
    expect(alertKeyOf("wedged", "acme-site/sentry")).toBe("wedged:acme-site/sentry");
  });
});
