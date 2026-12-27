import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { DeploymentReport } from "../src/contracts/deployment.ts";
import type { HistoryPage, HistoryQuery } from "../src/contracts/history.ts";
import { parseHistoryQuery, queryHistory, type HistorySource } from "../src/history.ts";
import type { ObserveAsk } from "./observe.ts";
import type { WakeAsk } from "./wake.ts";
import type { PausedAnswerAsk, PausedCancelAsk } from "./paused.ts";
import type { PausedListResponse, PausedVerbResponse } from "../src/contracts/remote-protocol.ts";
import { CODE_LIFETIME_MS, createPendingCodes, hashCode } from "./pairing-codes.ts";
import {
  byOf,
  createRemoteApi,
  landingLine,
  MAX_BODY_BYTES,
  MAX_STREAMS,
  PAIR_REJECTION_BUDGET,
  parseConfigSet,
  STREAM_KEEPALIVE_MS,
  type RemoteApi,
  type RemoteVerbs,
} from "./remote-api.ts";
import { createSessions } from "./remote-sessions.ts";

const dirs: string[] = [];
const apis: RemoteApi[] = [];
afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse("2026-10-16T12:00:00.000Z");

function report(stamp = "a"): DeploymentReport {
  return {
    schema: 1,
    identity: { name: "acme/widget", arm: "solo", deploymentId: "dep_X" },
    updatedAt: stamp,
  } as unknown as DeploymentReport;
}

type Harness = {
  base: string;
  api: RemoteApi;
  url: string;
  clock: { now: number };
  reports: { current: DeploymentReport | null; listeners: Set<() => void> };
  logged: string[];
  pending: ReturnType<typeof createPendingCodes>;
  sessions: ReturnType<typeof createSessions>;
  calls: Record<string, unknown[]>;
};

async function harness(
  opts: {
    verbs?: RemoteVerbs;
    keepAliveMs?: number;
    maxStreams?: number;
    history?: (query: HistoryQuery) => HistoryPage;
    paused?: () => PausedListResponse;
  } = {},
): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "phoebe-api-"));
  dirs.push(base);
  const clock = { now: T0 };
  const reports = {
    current: report() as DeploymentReport | null,
    listeners: new Set<() => void>(),
  };
  const logged: string[] = [];
  const pending = createPendingCodes();
  const sessions = createSessions(base);
  const calls: Record<string, unknown[]> = {};
  const api = createRemoteApi({
    descriptor: () => ({
      deploymentId: "dep_X",
      name: "acme/widget",
      protocol: 1,
      version: "0.15.0",
      arm: "host",
      mcp: "/mcp",
    }),
    sessions,
    pending,
    report: () => ({ report: reports.current, builtAt: "2026-10-16T11:59:00.000Z" }),
    onReport: (listener) => {
      reports.listeners.add(listener);
      return () => reports.listeners.delete(listener);
    },
    verbs: opts.verbs ?? {},
    ...(opts.history !== undefined ? { history: opts.history } : {}),
    ...(opts.paused !== undefined ? { paused: opts.paused } : {}),
    now: () => clock.now,
    log: (line) => logged.push(line),
    newId: () => "req_1",
    ...(opts.keepAliveMs !== undefined ? { keepAliveMs: opts.keepAliveMs } : {}),
    ...(opts.maxStreams !== undefined ? { maxStreams: opts.maxStreams } : {}),
  });
  apis.push(api);
  const { where } = await api.listen({ arm: "host", port: 0 });
  expect(where).toMatch(/^0\.0\.0\.0:\d+$/);
  const url = `http://127.0.0.1:${where.split(":")[1]}`;
  return { base, api, url, clock, reports, logged, pending, sessions, calls };
}

function mint(h: Harness, code: string, scopes: ("read" | "operate")[] = ["read"]): void {
  h.pending.add(
    {
      nonce: `n-${code}`,
      hash: hashCode(code),
      scopes,
      expiresAt: new Date(h.clock.now + CODE_LIFETIME_MS).toISOString(),
    },
    h.clock.now,
  );
}

async function pair(
  h: Harness,
  code: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${h.url}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      code,
      client: { label: "Mike's MacBook", deviceType: "desktop", os: "macOS 15" },
      ...extra,
    }),
  });
}

async function paired(
  h: Harness,
  scopes: ("read" | "operate")[] = ["read"],
  label = "Mike's MacBook",
): Promise<string> {
  const code = `${scopes.length}AAA-BBBB-CCC${label.length % 10}`
    .replace(/[^0-9A-Z-]/g, "")
    .slice(0, 14);
  const normalized = code.replace(/-/g, "").padEnd(12, "A").slice(0, 12);
  mint(h, normalized, scopes);
  const response = await fetch(`${h.url}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: normalized,
      client: { label, deviceType: "desktop", os: "macOS 15" },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { token: string };
  return body.token;
}

const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

describe("the open surface", () => {
  test("the descriptor, no-store", async () => {
    const h = await harness();
    const response = await fetch(`${h.url}/.well-known/phoebe/deployment`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      deploymentId: "dep_X",
      name: "acme/widget",
      protocol: 1,
      version: "0.15.0",
      arm: "host",
      mcp: "/mcp",
    });
  });

  test("GET / is one plain line at 200; /pair and anything else off /api are the same line at 404", async () => {
    const h = await harness();
    const root = await fetch(`${h.url}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toContain("text/plain");
    expect(await root.text()).toBe(`${landingLine("acme/widget")}\n`);
    const pairPage = await fetch(`${h.url}/pair`);
    expect(pairPage.status).toBe(404);
    expect(await pairPage.text()).toContain("Phoebe companion");
    expect((await fetch(`${h.url}/index.html`)).status).toBe(404);
    expect((await fetch(`${h.url}/api/nothing`, { headers: auth("x") })).status).toBe(404);
  });
});

describe("the bearer gate", () => {
  test("missing, malformed, unknown and expired each answer 401 with the reason and the challenge", async () => {
    const h = await harness();
    for (const headers of [{}, { authorization: "Basic abc" }, auth("not-a-token")]) {
      const response = await fetch(`${h.url}/api/report`, { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ error: "unauthenticated", reason: "unknown" });
    }
    const token = await paired(h);
    h.clock.now += 31 * 24 * 60 * 60 * 1000;
    const expired = await fetch(`${h.url}/api/report`, { headers: auth(token) });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "unauthenticated", reason: "expired" });
  });

  test("the right token on the wrong scope is 403 naming what it needs", async () => {
    const h = await harness();
    const token = await paired(h, ["read"]);
    const response = await fetch(`${h.url}/api/sessions`, { headers: auth(token) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden", needs: "operate" });
  });

  test("no cookie is ever read", async () => {
    const h = await harness();
    const token = await paired(h);
    const response = await fetch(`${h.url}/api/report`, {
      headers: { cookie: `session=${token}` },
    });
    expect(response.status).toBe(401);
  });
});

describe("POST /api/pair", () => {
  test("a good code answers the token once, with scopes from the mint, and stores a row", async () => {
    const h = await harness();
    mint(h, "ABCDEFGHJK12", ["read", "operate"]);
    const response = await pair(
      h,
      "abcd-efgh-jk12",
      {},
      { "tailscale-user-login": "mike@example.com" },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      token: expect.any(String),
      expiresAt: new Date(T0 + 30 * 24 * 60 * 60 * 1000).toISOString(),
      scopes: ["read", "operate"],
      deploymentId: "dep_X",
    });
    const rows = h.sessions.list(new Date(T0));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label: "Mike's MacBook",
      deviceType: "desktop",
      os: "macOS 15",
      pairedAs: "mike@example.com",
      scopes: ["read", "operate"],
    });
    expect(h.logged.join("\n")).not.toContain(body["token"] as string);
  });

  test("unknown, spent and expired are one answer, and each ticks the budget", async () => {
    const h = await harness();
    mint(h, "ABCDEFGHJK12");
    expect((await pair(h, "ABCDEFGHJK12")).status).toBe(200);
    const spent = await pair(h, "ABCDEFGHJK12");
    expect(spent.status).toBe(400);
    expect(await spent.json()).toEqual({ error: "code-rejected" });
    const unknown = await pair(h, "ZZZZZZZZZZZZ");
    expect(await unknown.json()).toEqual({ error: "code-rejected" });
    expect(h.api.rejections().count).toBe(2);
    mint(h, "AAAAAAAAAAAA");
    h.clock.now += CODE_LIFETIME_MS;
    const expired = await pair(h, "AAAAAAAAAAAA");
    expect(await expired.json()).toEqual({ error: "code-rejected" });
    expect(h.api.rejections().count).toBe(1);
  });

  test("a client that says it is an agent is recorded as one, and an unknown type is refused", async () => {
    const h = await harness();
    mint(h, "ABCDEFGHJK12");
    const client = (deviceType: string) => ({ client: { label: "lap", deviceType, os: "" } });
    expect((await pair(h, "ABCDEFGHJK12", client("toaster"))).status).toBe(400);
    expect((await pair(h, "ABCDEFGHJK12", client("agent"))).status).toBe(200);
    expect(h.sessions.list(new Date(T0))[0]).toMatchObject({ label: "lap", deviceType: "agent" });
  });

  test("a malformed body is its own 400 and ticks nothing", async () => {
    const h = await harness();
    const response = await fetch(`${h.url}/api/pair`, { method: "POST", body: "{}" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-request" });
    expect(h.api.rejections().count).toBe(0);
  });

  test("ten rejections in a minute put the lid on for 60 s, even for a good code", async () => {
    const h = await harness();
    for (let i = 0; i < PAIR_REJECTION_BUDGET; i++) await pair(h, "ZZZZZZZZZZZZ");
    expect(h.api.rejections().exhausted).toBe(true);
    mint(h, "ABCDEFGHJK12");
    const refused = await pair(h, "ABCDEFGHJK12");
    expect(refused.status).toBe(429);
    h.clock.now += 60_001;
    expect((await pair(h, "ABCDEFGHJK12")).status).toBe(200);
    expect(h.api.rejections().exhausted).toBe(false);
  });
});

describe("the reads", () => {
  test("GET /api/report answers the report and its build time, null before the first write", async () => {
    const h = await harness();
    const token = await paired(h);
    const response = await fetch(`${h.url}/api/report`, { headers: auth(token) });
    expect(await response.json()).toEqual({
      report: report(),
      builtAt: "2026-10-16T11:59:00.000Z",
    });
    h.reports.current = null;
    const again = (await (await fetch(`${h.url}/api/report`, { headers: auth(token) })).json()) as {
      report: unknown;
    };
    expect(again.report).toBeNull();
  });

  test("GET /api/history answers the query's page for the filters in the query string", async () => {
    const base = mkdtempSync(join(tmpdir(), "phoebe-api-history-"));
    dirs.push(base);
    mkdirSync(join(base, "work"));
    const line = (id: string, startedAt: string, outcome: string): string =>
      `${JSON.stringify({
        v: 1,
        tenant: "acme/widget",
        pipeline: "work",
        unit: { kind: "issues", id },
        outcome,
        quarantined: false,
        detail: null,
        startedAt,
        settledAt: null,
        durationMs: null,
        runBudgetMs: null,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: null,
        branch: null,
        headSha: null,
        prNumber: null,
        engineCommit: null,
        agentRuns: [],
      })}\n`;
    writeFileSync(
      join(base, "work", "units.jsonl"),
      line("1", "2026-10-16T10:00:00.000Z", "failed") +
        line("2", "2026-10-16T11:00:00.000Z", "completed") +
        line("3", "2026-10-16T11:30:00.000Z", "failed"),
    );
    const sources: HistorySource[] = [{ cell: "/etc/phoebe#work", dir: join(base, "work") }];
    const h = await harness({ history: (query) => queryHistory(sources, query) });
    const token = await paired(h, ["read"]);

    const response = await fetch(
      `${h.url}/api/history?outcome=failed&cell=${encodeURIComponent("/etc/phoebe#work")}&limit=1`,
      { headers: auth(token) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const page = (await response.json()) as HistoryPage;
    expect(page).toEqual(
      queryHistory(
        sources,
        parseHistoryQuery({ outcome: "failed", cell: "/etc/phoebe#work", limit: "1" }),
      ),
    );
    expect(page.records.map((record) => record.unit.id)).toEqual(["3"]);
    expect(page.summary.units).toBe(2);
    expect(page.retained).toEqual({ "/etc/phoebe#work": "2026-10-16T10:00:00.000Z" });

    const next = (await (
      await fetch(
        `${h.url}/api/history?outcome=failed&limit=1&before=${encodeURIComponent(page.nextBefore!)}`,
        { headers: auth(token) },
      )
    ).json()) as HistoryPage;
    expect(next.records.map((record) => record.unit.id)).toEqual(["1"]);
    expect(next.nextBefore).toBeNull();
  });

  test("GET /api/history refuses a session without read, a bad filter, and is 404 where no history is served", async () => {
    const h = await harness({ history: (query) => queryHistory([], query) });
    expect((await fetch(`${h.url}/api/history`)).status).toBe(401);
    const operateOnly = await paired(h, ["operate"]);
    const forbidden = await fetch(`${h.url}/api/history`, { headers: auth(operateOnly) });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden", needs: "read" });

    const token = await paired(h, ["read"], "Reader");
    const bad = await fetch(`${h.url}/api/history?outcome=skipped`, { headers: auth(token) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("bad-request");
    expect(
      (await fetch(`${h.url}/api/history`, { method: "POST", headers: auth(token) })).status,
    ).toBe(405);

    const old = await harness();
    const oldToken = await paired(old, ["read"]);
    const missing = await fetch(`${old.url}/api/history`, { headers: auth(oldToken) });
    expect(missing.status).toBe(404);
  });

  test("GET /api/session is this session's own facts", async () => {
    const h = await harness();
    const token = await paired(h, ["read"], "laptop");
    const body = await (await fetch(`${h.url}/api/session`, { headers: auth(token) })).json();
    expect(body).toEqual({
      id: expect.any(String),
      label: "laptop",
      scopes: ["read"],
      issuedAt: expect.any(String),
      expiresAt: expect.any(String),
    });
  });
});

describe("the stream", () => {
  async function openStream(
    h: Harness,
    token: string,
  ): Promise<{ response: Response; read: () => Promise<string>; stop: () => void }> {
    const controller = new AbortController();
    const response = await fetch(`${h.url}/api/events`, {
      headers: auth(token),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    return {
      response,
      read: async () => {
        const { value } = await reader.read();
        return decoder.decode(value);
      },
      stop: () => controller.abort(),
    };
  }

  test("opens with the latest report, pushes each change, and comments on the keepalive", async () => {
    const h = await harness({ keepAliveMs: 30 });
    const token = await paired(h);
    const stream = await openStream(h, token);
    expect(stream.response.headers.get("content-type")).toContain("text/event-stream");
    let seen = "";
    while (!seen.includes('"updatedAt":"a"')) seen += await stream.read();
    expect(seen).toContain(": connected");
    expect(seen).toContain("event: report");
    h.reports.current = report("b");
    for (const listener of h.reports.listeners) listener();
    while (!seen.includes('"updatedAt":"b"')) seen += await stream.read();
    while (!seen.includes(": keepalive")) seen += await stream.read();
    expect(STREAM_KEEPALIVE_MS).toBe(25_000);
    stream.stop();
  });

  test("the seventeenth stream is 503, and a revoke closes a session's streams", async () => {
    const h = await harness({ maxStreams: 2 });
    const token = await paired(h);
    const a = await openStream(h, token);
    const b = await openStream(h, token);
    await a.read();
    await b.read();
    expect(h.api.streams()).toBe(2);
    const third = await fetch(`${h.url}/api/events`, { headers: auth(token) });
    expect(third.status).toBe(503);
    expect(MAX_STREAMS).toBe(16);
    h.api.closeStreams(h.sessions.list(new Date(T0))[0]!.id);
    await expect(a.read()).resolves.toBe("");
    expect(h.api.streams()).toBe(0);
    a.stop();
    b.stop();
  });

  test("signing out closes the stream and the next request is 401 unknown", async () => {
    const h = await harness();
    const token = await paired(h);
    const stream = await openStream(h, token);
    await stream.read();
    const out = await fetch(`${h.url}/api/session`, { method: "DELETE", headers: auth(token) });
    expect(out.status).toBe(204);
    await expect(stream.read()).resolves.toBe("");
    const again = await fetch(`${h.url}/api/session`, { method: "DELETE", headers: auth(token) });
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual({ error: "unauthenticated", reason: "unknown" });
    stream.stop();
  });
});

describe("sessions over the API", () => {
  test("list carries every row without the hash and names the caller; revoke is 204; self is 409", async () => {
    const h = await harness();
    const operator = await paired(h, ["read", "operate"], "operator");
    const reader = await paired(h, ["read"], "reader");
    const list = (await (
      await fetch(`${h.url}/api/sessions`, { headers: auth(operator) })
    ).json()) as { sessions: Array<Record<string, unknown>>; self: string };
    expect(list.sessions).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain("tokenHash");
    const me = list.sessions.find((row) => row["label"] === "operator")!;
    const other = list.sessions.find((row) => row["label"] === "reader")!;
    const myId = String(me["id"]);
    const otherId = String(other["id"]);
    expect(list.self).toBe(myId);
    const self = await fetch(`${h.url}/api/sessions/${myId}`, {
      method: "DELETE",
      headers: auth(operator),
    });
    expect(self.status).toBe(409);
    expect(await self.json()).toEqual({ error: "revoke-self" });
    const gone = await fetch(`${h.url}/api/sessions/${otherId}`, {
      method: "DELETE",
      headers: auth(operator),
    });
    expect(gone.status).toBe(204);
    expect((await fetch(`${h.url}/api/report`, { headers: auth(reader) })).status).toBe(401);
    expect(
      (await fetch(`${h.url}/api/sessions/nope`, { method: "DELETE", headers: auth(operator) }))
        .status,
    ).toBe(404);
    expect(
      (await fetch(`${h.url}/api/sessions/x`, { method: "DELETE", headers: auth(reader) })).status,
    ).toBe(401);
  });
});

describe("the operate handlers", () => {
  test("config-set: the receipt comes back, `by` is stamped from the session, a body with `by` is 400", async () => {
    const edits: unknown[] = [];
    const h = await harness({
      verbs: {
        configSet: async (edit) => {
          edits.push(edit);
          return {
            id: edit.id,
            state: "written",
            file: "phoebe.config.ts",
            path: edit.path,
            value: edit.value,
            fingerprint: "sha256:next",
            at: "now",
            by: edit.by!,
          };
        },
      },
    });
    const token = await paired(h, ["read", "operate"], "Ops laptop");
    const ok = await fetch(`${h.url}/api/config-set`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ id: "e1", path: "disabled", value: true, fingerprint: "sha256:abc" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      receipt: { state: "written", by: "device:Ops laptop" },
    });
    expect(edits).toEqual([
      {
        id: "e1",
        path: "disabled",
        value: true,
        fingerprint: "sha256:abc",
        by: "device:Ops laptop",
      },
    ]);
    const withBy = await fetch(`${h.url}/api/config-set`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({
        id: "e2",
        path: "disabled",
        value: true,
        fingerprint: "x",
        by: "someone",
      }),
    });
    expect(withBy.status).toBe(400);
    const blind = await fetch(`${h.url}/api/config-set`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ path: "disabled", value: true }),
    });
    expect(blind.status).toBe(400);
  });

  test("config-set with pairedAs: `by` is the login; a refused receipt is still 200; no pen is a refusal", async () => {
    const h = await harness({
      verbs: {
        configSet: async (edit) => ({
          id: edit.id,
          state: "refused",
          file: "phoebe.config.ts",
          path: edit.path,
          reason: "not-editable",
          why: "closed",
          instruction: "edit by hand",
          at: "now",
          by: edit.by!,
        }),
      },
    });
    mint(h, "ABCDEFGHJK12", ["read", "operate"]);
    const response = await pair(
      h,
      "ABCDEFGHJK12",
      {},
      { "tailscale-user-login": "mike@example.com" },
    );
    const { token } = (await response.json()) as { token: string };
    const refused = await fetch(`${h.url}/api/config-set`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ id: "e1", path: "remote.port", value: 1, fingerprint: "x" }),
    });
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({
      receipt: { state: "refused", reason: "not-editable", by: "mike@example.com" },
    });

    const noPen = await harness();
    const t2 = await paired(noPen, ["read", "operate"]);
    const answer = await fetch(`${noPen.url}/api/config-set`, {
      method: "POST",
      headers: auth(t2),
      body: JSON.stringify({ id: "e1", path: "disabled", value: true, fingerprint: "x" }),
    });
    expect(await answer.json()).toMatchObject({
      receipt: { state: "refused", reason: "unwritable" },
    });
  });

  test("doctor-run answers the runner's word within the moment", async () => {
    const asked: string[] = [];
    const h = await harness({
      verbs: {
        doctorRun: (by) => {
          asked.push(by);
          return { outcome: "started" };
        },
      },
    });
    const token = await paired(h, ["read", "operate"], "lap");
    const response = await fetch(`${h.url}/api/doctor-run`, {
      method: "POST",
      headers: auth(token),
    });
    expect(await response.json()).toEqual({ outcome: "started" });
    expect(asked).toEqual(["device:lap"]);
    const none = await harness();
    const t2 = await paired(none, ["read", "operate"]);
    expect(
      await (
        await fetch(`${none.url}/api/doctor-run`, { method: "POST", headers: auth(t2) })
      ).json(),
    ).toEqual({ outcome: "refused", detail: "this deployment runs no doctor" });
  });

  test("secrets: the value reaches the verb and nothing else; the receipt comes back", async () => {
    const seen: unknown[] = [];
    const h = await harness({
      verbs: {
        secretSet: async (request) => {
          seen.push(request);
          return {
            outcome: "written",
            tenant: request.tenant,
            key: request.key,
            editId: request.id,
            detail: "wrote it",
          };
        },
      },
    });
    const token = await paired(h, ["read", "operate"], "lap");
    const response = await fetch(`${h.url}/api/secrets`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({
        tenant: "acme/widget",
        key: "ANTHROPIC_API_KEY",
        value: "sk-very-secret",
      }),
    });
    expect(await response.json()).toEqual({
      outcome: "written",
      tenant: "acme/widget",
      key: "ANTHROPIC_API_KEY",
      editId: "req_1",
      detail: "wrote it",
    });
    expect(seen).toEqual([
      {
        id: "req_1",
        tenant: "acme/widget",
        key: "ANTHROPIC_API_KEY",
        value: "sk-very-secret",
        by: "device:lap",
      },
    ]);
    expect(h.logged.join("\n")).not.toContain("sk-very-secret");
    const clear = await fetch(`${h.url}/api/secrets`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ tenant: "acme/widget", key: "ANTHROPIC_API_KEY", value: null }),
    });
    expect(clear.status).toBe(200);
    const bad = await fetch(`${h.url}/api/secrets`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ tenant: "acme/widget", key: "K", value: 7 }),
    });
    expect(bad.status).toBe(400);
  });

  test("a read session gets 403 on every operate route", async () => {
    const h = await harness();
    const token = await paired(h, ["read"]);
    for (const path of [
      "/api/config-set",
      "/api/doctor-run",
      "/api/secrets",
      "/api/observe",
      "/api/wake",
      "/api/paused/q1/answer",
      "/api/paused/q1/cancel",
    ]) {
      const response = await fetch(`${h.url}${path}`, {
        method: "POST",
        headers: auth(token),
        body: "{}",
      });
      expect(response.status).toBe(403);
    }
  });
});

describe("limits", () => {
  test("a body over 64 KiB is 413", async () => {
    const h = await harness();
    const token = await paired(h, ["read", "operate"]);
    const response = await fetch(`${h.url}/api/config-set`, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify({ path: "x".repeat(MAX_BODY_BYTES + 10) }),
    });
    expect(response.status).toBe(413);
    const big = await fetch(`${h.url}/api/pair`, {
      method: "POST",
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });
    expect(big.status).toBe(413);
  });

  test("the wrong method is 405", async () => {
    const h = await harness();
    expect((await fetch(`${h.url}/api/pair`)).status).toBe(405);
    expect((await fetch(`${h.url}/.well-known/phoebe/deployment`, { method: "POST" })).status).toBe(
      405,
    );
  });
});

describe("helpers", () => {
  test("byOf prefers the Tailscale login", () => {
    const row = {
      id: "1",
      scopes: ["read" as const],
      label: "lap",
      deviceType: "desktop" as const,
      os: "x",
      pairedAs: null,
      issuedAt: "",
      expiresAt: "",
      lastSeenAt: "",
    };
    expect(byOf(row)).toBe("device:lap");
    expect(byOf({ ...row, pairedAs: "me@x" })).toBe("me@x");
  });

  test("parseConfigSet takes literals and lists of strings, nothing else", () => {
    expect(parseConfigSet({ path: "a", value: ["x"], fingerprint: "f" }, () => "id")).toEqual({
      id: "id",
      path: "a",
      value: ["x"],
      fingerprint: "f",
    });
    expect(
      parseConfigSet({ path: "a", value: { nested: 1 }, fingerprint: "f" }, () => "id"),
    ).toBeNull();
    expect(parseConfigSet({ path: "a", value: 1 }, () => "id")).toBeNull();
  });
});

describe("the sidecar arm's socket", () => {
  test("listens on a Unix socket, mode 0660, replacing one an earlier process left", async () => {
    const { request } = await import("node:http");
    const { statSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "phoebe-sock-"));
    dirs.push(dir);
    const socketPath = join(dir, "api.sock");
    writeFileSync(socketPath, "stale");
    const api = createRemoteApi({
      descriptor: () => ({
        deploymentId: "dep_X",
        name: "acme/widget",
        protocol: 1,
        version: "0.15.0",
        arm: "sidecar",
      }),
      sessions: createSessions(dir),
      pending: createPendingCodes(),
      report: () => ({ report: null, builtAt: null }),
      onReport: () => () => {},
    });
    apis.push(api);
    const { where } = await api.listen({ arm: "sidecar", socketPath });
    expect(where).toBe(socketPath);
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        { socketPath, path: "/.well-known/phoebe/deployment", method: "GET" },
        (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString()));
          res.on("end", () => resolve(text));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(JSON.parse(body)).toMatchObject({ arm: "sidecar", deploymentId: "dep_X" });
  });
});

describe("the console and the fleet over the API (map #690)", () => {
  function output(lines: string[]) {
    const listeners = new Set<(line: string) => void>();
    return {
      logs: {
        lines: () => [...lines],
        onLine: (listener: (line: string) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      print: (line: string) => {
        lines.push(line);
        for (const listener of listeners) listener(line);
      },
      listeners,
    };
  }

  async function openLogs(h: Harness, token: string, extraDeps: Record<string, unknown> = {}) {
    extraDeps;
    const controller = new AbortController();
    const response = await fetch(`${h.url}/api/logs`, {
      headers: auth(token),
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    return {
      response,
      read: async () => {
        const { value } = await reader!.read();
        return decoder.decode(value);
      },
      stop: () => controller.abort(),
    };
  }

  test("GET /api/logs opens with the backlog, then a line per line, and counts as a stream", async () => {
    const base = mkdtempSync(join(tmpdir(), "phoebe-api-"));
    dirs.push(base);
    const out = output([
      "[phoebe] boot: engine source local",
      "[acme:a/b:work] cycle: 1 candidate",
    ]);
    const sessions = createSessions(base);
    const pending = createPendingCodes();
    const clock = { now: T0 };
    const api = createRemoteApi({
      descriptor: () => ({
        deploymentId: "dep_X",
        name: "acme",
        protocol: 1,
        version: "0",
        arm: "host",
      }),
      sessions,
      pending,
      report: () => ({ report: null, builtAt: null }),
      onReport: () => () => {},
      logs: out.logs,
      now: () => clock.now,
      keepAliveMs: 30,
      maxStreams: 1,
    });
    apis.push(api);
    const { where } = await api.listen({ arm: "host", port: 0 });
    const h = {
      url: `http://127.0.0.1:${where.split(":")[1]}`,
      clock,
      pending,
      sessions,
      api,
    } as Harness;
    const token = await paired(h);
    const stream = await openLogs(h, token);
    expect(stream.response.headers.get("content-type")).toContain("text/event-stream");
    let seen = "";
    while (!seen.includes("event: backlog")) seen += await stream.read();
    expect(seen).toContain(
      `data: ${JSON.stringify({ lines: ["[phoebe] boot: engine source local", "[acme:a/b:work] cycle: 1 candidate"] })}`,
    );
    out.print("[acme:a/b:work] cycle: done");
    while (!seen.includes("cycle: done")) seen += await stream.read();
    expect(seen).toContain(
      `event: line\ndata: ${JSON.stringify({ line: "[acme:a/b:work] cycle: done" })}`,
    );
    while (!seen.includes(": keepalive")) seen += await stream.read();
    expect(api.streams()).toBe(1);
    expect((await fetch(`${h.url}/api/events`, { headers: auth(token) })).status).toBe(503);
    api.closeStreams(sessions.list(new Date(T0))[0]!.id);
    await expect(stream.read()).resolves.toBe("");
    expect(out.listeners.size).toBe(0);
    stream.stop();
  });

  test("GET /api/logs is read scope, and 404 on a deployment that keeps no output", async () => {
    const h = await harness();
    expect((await fetch(`${h.url}/api/logs`)).status).toBe(401);
    const token = await paired(h, ["read"]);
    const response = await fetch(`${h.url}/api/logs`, { headers: auth(token) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no-logs" });
  });

  test("fleet stop and start need operate, stamp `by` from the session, and answer the hold's own words", async () => {
    const asked: string[] = [];
    let held = false;
    const h = await harness({
      verbs: {
        fleetStop: (by) => {
          asked.push(`stop by ${by}`);
          if (held) return { outcome: "unchanged", detail: "already stopped" };
          held = true;
          return { outcome: "stopped" };
        },
        fleetStart: (by) => {
          asked.push(`start by ${by}`);
          held = false;
          return { outcome: "started" };
        },
      },
    });
    const reader = await paired(h, ["read"], "reader");
    expect(
      (await fetch(`${h.url}/api/fleet/stop`, { method: "POST", headers: auth(reader) })).status,
    ).toBe(403);
    const operator = await paired(h, ["read", "operate"], "operator");
    const stop = await fetch(`${h.url}/api/fleet/stop`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(await stop.json()).toEqual({ outcome: "stopped" });
    const again = await fetch(`${h.url}/api/fleet/stop`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(await again.json()).toEqual({ outcome: "unchanged", detail: "already stopped" });
    const start = await fetch(`${h.url}/api/fleet/start`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(await start.json()).toEqual({ outcome: "started" });
    expect(asked).toEqual([
      "stop by device:operator",
      "stop by device:operator",
      "start by device:operator",
    ]);
    const forged = await fetch(`${h.url}/api/fleet/stop`, {
      method: "POST",
      headers: { ...auth(operator), "content-type": "application/json" },
      body: JSON.stringify({ by: "someone else" }),
    });
    expect(forged.status).toBe(400);
    expect((await fetch(`${h.url}/api/fleet/start`, { headers: auth(operator) })).status).toBe(405);
    expect(h.logged.join("\n")).toContain("device:operator asked for fleet stop — stopped");
  });

  test("a deployment with no hold refuses the verb in its own words", async () => {
    const h = await harness();
    const operator = await paired(h, ["read", "operate"]);
    const response = await fetch(`${h.url}/api/fleet/stop`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(await response.json()).toEqual({
      outcome: "refused",
      detail: "this deployment takes no fleet stop over the API",
    });
  });
});

describe("POST /api/observe (#937)", () => {
  test("needs operate, stamps `by` from the session, and answers the handler's own words", async () => {
    const asked: ObserveAsk[] = [];
    const h = await harness({
      verbs: {
        observe: (ask) => {
          asked.push(ask);
          return ask.tenant === "acme/other"
            ? { outcome: "refused", detail: "acme/other does not declare the observer kind." }
            : { outcome: "started", tenant: "acme/widget", detail: "observer run started." };
        },
      },
    });
    const reader = await paired(h, ["read"], "reader");
    const denied = await fetch(`${h.url}/api/observe`, { method: "POST", headers: auth(reader) });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", needs: "operate" });
    expect(asked).toEqual([]);

    const operator = await paired(h, ["read", "operate"], "operator");
    const started = await fetch(`${h.url}/api/observe`, {
      method: "POST",
      headers: { ...auth(operator), "content-type": "application/json" },
      body: JSON.stringify({ lookback: "3d" }),
    });
    expect(await started.json()).toEqual({
      outcome: "started",
      tenant: "acme/widget",
      detail: "observer run started.",
    });
    const refused = await fetch(`${h.url}/api/observe`, {
      method: "POST",
      headers: { ...auth(operator), "content-type": "application/json" },
      body: JSON.stringify({ tenant: "acme/other" }),
    });
    expect(await refused.json()).toEqual({
      outcome: "refused",
      detail: "acme/other does not declare the observer kind.",
    });
    await fetch(`${h.url}/api/observe`, { method: "POST", headers: auth(operator) });
    expect(asked).toEqual([
      { tenant: null, lookback: "3d", by: "device:operator" },
      { tenant: "acme/other", lookback: null, by: "device:operator" },
      { tenant: null, lookback: null, by: "device:operator" },
    ]);
    expect(h.logged.join("\n")).toContain("device:operator asked for an observer run — refused");
  });

  test("a body with `by` or a field of the wrong type is 400, and GET is 405", async () => {
    const h = await harness({
      verbs: { observe: () => ({ outcome: "started", detail: "started" }) },
    });
    const operator = await paired(h, ["read", "operate"]);
    for (const body of [{ by: "someone else" }, { tenant: 7 }, { lookback: ["3d"] }, []]) {
      const response = await fetch(`${h.url}/api/observe`, {
        method: "POST",
        headers: { ...auth(operator), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect((await fetch(`${h.url}/api/observe`, { headers: auth(operator) })).status).toBe(405);
  });

  test("a deployment with no handler refuses in its own words", async () => {
    const h = await harness();
    const operator = await paired(h, ["read", "operate"]);
    const response = await fetch(`${h.url}/api/observe`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(await response.json()).toEqual({
      outcome: "refused",
      detail: "this deployment takes no observer runs over the API",
    });
  });
});

describe("POST /api/wake (#1133)", () => {
  test("needs operate, and answers woken, noop and refused with 200, 200 and 400", async () => {
    const asked: WakeAsk[] = [];
    const h = await harness({
      verbs: {
        wake: (ask) => {
          asked.push(ask);
          if (ask.tenant === "acme/nope") {
            return { outcome: "refused", targets: [], detail: "acme/nope is not a tenant here." };
          }
          if (ask.pipeline === "held") {
            return {
              outcome: "noop",
              targets: [{ tenant: "acme/widget", pipeline: "held" }],
              detail: "nothing was woken: acme/widget:held is disabled.",
            };
          }
          return {
            outcome: "woken",
            targets: [{ tenant: "acme/widget", pipeline: "work" }],
            detail: "woke acme/widget:work; each starts its next pass now.",
          };
        },
      },
    });
    const reader = await paired(h, ["read"], "reader");
    const denied = await fetch(`${h.url}/api/wake`, { method: "POST", headers: auth(reader) });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", needs: "operate" });
    expect(asked).toEqual([]);

    const operator = await paired(h, ["read", "operate"], "operator");
    const post = (body?: unknown) =>
      fetch(`${h.url}/api/wake`, {
        method: "POST",
        headers: { ...auth(operator), "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const woken = await post();
    expect(woken.status).toBe(200);
    expect(await woken.json()).toEqual({
      outcome: "woken",
      targets: [{ tenant: "acme/widget", pipeline: "work" }],
      detail: "woke acme/widget:work; each starts its next pass now.",
    });
    const noop = await post({ tenant: "acme/widget", pipeline: "held" });
    expect(noop.status).toBe(200);
    expect(((await noop.json()) as { outcome: string }).outcome).toBe("noop");
    const refused = await post({ tenant: "acme/nope" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      outcome: "refused",
      targets: [],
      detail: "acme/nope is not a tenant here.",
    });

    expect(asked).toEqual([
      { tenant: null, pipeline: null, source: "api" },
      { tenant: "acme/widget", pipeline: "held", source: "api" },
      { tenant: "acme/nope", pipeline: null, source: "api" },
    ]);
    expect(h.logged.join("\n")).toContain("device:operator asked for a wake — refused");
  });

  test("a body of the wrong shape is 400, and GET is 405", async () => {
    const h = await harness({
      verbs: { wake: () => ({ outcome: "woken", targets: [] }) },
    });
    const operator = await paired(h, ["read", "operate"]);
    for (const body of [{ by: "someone" }, { tenant: 7 }, { pipeline: [] }, [], "work"]) {
      const response = await fetch(`${h.url}/api/wake`, {
        method: "POST",
        headers: { ...auth(operator), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect((await fetch(`${h.url}/api/wake`, { headers: auth(operator) })).status).toBe(405);
  });

  test("a deployment with no handler refuses in its own words", async () => {
    const h = await harness();
    const operator = await paired(h, ["read", "operate"]);
    const response = await fetch(`${h.url}/api/wake`, { method: "POST", headers: auth(operator) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      outcome: "refused",
      targets: [],
      detail: "this deployment takes no wakes over the API",
    });
  });
});

describe("paused units (#1142)", () => {
  const LIST: PausedListResponse = {
    paused: [
      {
        questionId: "q1",
        tenant: "acme/widget",
        pipeline: "work",
        kind: "issues",
        unit: "issue:42",
        target: {
          type: "issue",
          number: 42,
          title: "Add the widget",
          url: "https://github.com/acme/widget/issues/42",
        },
        question: "REST or gRPC?",
        choices: ["REST", "gRPC"],
        allowFreeform: true,
        askedAt: "2026-10-16T11:00:00.000Z",
        expiresAt: "2026-10-23T11:00:00.000Z",
        questionIndex: 1,
        maxQuestionsPerUnit: 3,
      },
    ],
  };

  test("GET /api/paused needs only read, and is 404 on a deployment with no list", async () => {
    const h = await harness({ paused: () => LIST });
    const reader = await paired(h, ["read"]);
    const listed = await fetch(`${h.url}/api/paused`, { headers: auth(reader) });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual(LIST);
    expect(
      (await fetch(`${h.url}/api/paused`, { method: "POST", headers: auth(reader) })).status,
    ).toBe(405);
    expect((await fetch(`${h.url}/api/paused`)).status).toBe(401);

    const bare = await harness();
    const other = await paired(bare, ["read"]);
    expect((await fetch(`${bare.url}/api/paused`, { headers: auth(other) })).status).toBe(404);
  });

  function verbs(responses: Record<string, PausedVerbResponse>): {
    verbs: RemoteVerbs;
    answers: PausedAnswerAsk[];
    cancels: PausedCancelAsk[];
  } {
    const answers: PausedAnswerAsk[] = [];
    const cancels: PausedCancelAsk[] = [];
    return {
      answers,
      cancels,
      verbs: {
        pausedAnswer: async (ask) => {
          answers.push(ask);
          return responses[ask.questionId]!;
        },
        pausedCancel: async (ask) => {
          cancels.push(ask);
          return responses[ask.questionId]!;
        },
      },
    };
  }

  test("answering needs operate, and each outcome has its status: 200, 409, 404, 503", async () => {
    const answered: PausedVerbResponse = {
      outcome: "answered",
      questionId: "q1",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "answer to question q1 recorded and noted on issue #42",
      wake: { outcome: "woken", targets: [{ tenant: "acme/widget", pipeline: "work" }] },
    };
    const conflict: PausedVerbResponse = {
      outcome: "conflict",
      questionId: "q2",
      detail: "octo answered question q2 on issue #42 first",
      winner: {
        commentId: 9,
        url: "https://github.com/acme/widget/issues/42#issuecomment-9",
        author: "octo",
        createdAt: "2026-10-16T11:30:00.000Z",
        body: "REST.",
      },
    };
    const v = verbs({
      q1: answered,
      q2: conflict,
      q3: { outcome: "not-found", questionId: "q3", detail: "no unit waits on question q3" },
      q4: { outcome: "unavailable", questionId: "q4", detail: "acme/widget:work is not running" },
    });
    const h = await harness({ verbs: v.verbs });
    const reader = await paired(h, ["read"], "reader");
    const denied = await fetch(`${h.url}/api/paused/q1/answer`, {
      method: "POST",
      headers: auth(reader),
      body: JSON.stringify({ text: "REST" }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", needs: "operate" });
    expect(v.answers).toEqual([]);

    const operator = await paired(h, ["read", "operate"], "operator");
    const answer = (id: string, body: unknown) =>
      fetch(`${h.url}/api/paused/${id}/answer`, {
        method: "POST",
        headers: { ...auth(operator), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ok = await answer("q1", { text: "REST" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(answered);
    const lost = await answer("q2", { text: "gRPC" });
    expect(lost.status).toBe(409);
    expect(await lost.json()).toEqual(conflict);
    expect((await answer("q3", { text: "x" })).status).toBe(404);
    expect((await answer("q4", { text: "x" })).status).toBe(503);

    expect(v.answers).toEqual([
      { questionId: "q1", text: "REST", by: "device:operator" },
      { questionId: "q2", text: "gRPC", by: "device:operator" },
      { questionId: "q3", text: "x", by: "device:operator" },
      { questionId: "q4", text: "x", by: "device:operator" },
    ]);
    expect(h.logged.join("\n")).toContain("device:operator asked to answer question q2 — conflict");
  });

  test("an answer body without a text string is 400, and GET is 405", async () => {
    const v = verbs({});
    const h = await harness({ verbs: v.verbs });
    const operator = await paired(h, ["read", "operate"]);
    for (const body of [{}, { text: 7 }, { text: "x", by: "someone" }, [], "REST"]) {
      const response = await fetch(`${h.url}/api/paused/q1/answer`, {
        method: "POST",
        headers: { ...auth(operator), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect((await fetch(`${h.url}/api/paused/q1/answer`, { headers: auth(operator) })).status).toBe(
      405,
    );
    expect(v.answers).toEqual([]);
  });

  test("cancelling needs operate, takes an empty body, and decodes the question id", async () => {
    const v = verbs({
      "q 1": {
        outcome: "cancelled",
        questionId: "q 1",
        detail: "dropped the paused work on issues issue:42",
      },
    });
    const h = await harness({ verbs: v.verbs });
    const reader = await paired(h, ["read"], "reader");
    expect(
      (await fetch(`${h.url}/api/paused/q%201/cancel`, { method: "POST", headers: auth(reader) }))
        .status,
    ).toBe(403);
    const operator = await paired(h, ["read", "operate"], "operator");
    const cancelled = await fetch(`${h.url}/api/paused/q%201/cancel`, {
      method: "POST",
      headers: auth(operator),
    });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as PausedVerbResponse).outcome).toBe("cancelled");
    const withBody = await fetch(`${h.url}/api/paused/q%201/cancel`, {
      method: "POST",
      headers: auth(operator),
      body: JSON.stringify({ reason: "nope" }),
    });
    expect(withBody.status).toBe(400);
    expect(v.cancels).toEqual([{ questionId: "q 1", by: "device:operator" }]);
  });

  test("a deployment with no handler answers 503 in its own words", async () => {
    const h = await harness();
    const operator = await paired(h, ["read", "operate"]);
    const response = await fetch(`${h.url}/api/paused/q1/answer`, {
      method: "POST",
      headers: auth(operator),
      body: JSON.stringify({ text: "REST" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      outcome: "unavailable",
      questionId: "q1",
      detail: "this deployment takes no paused-unit answers over the API",
    });
  });
});

describe("MCP at /mcp (#1199)", () => {
  const READING = ["get_report", "query_history", "list_paused"];
  const CHANGING = ["answer_paused", "cancel_paused", "wake", "observe"];

  function agentToken(h: Harness, scopes: ("read" | "operate")[], label = "laptop"): string {
    return h.sessions.issue(
      { scopes, label, deviceType: "agent", os: "", pairedAs: null },
      new Date(h.clock.now),
    ).token;
  }

  function send(h: Harness, token: string, message: unknown): Promise<Response> {
    return fetch(`${h.url}/mcp`, {
      method: "POST",
      headers: {
        ...auth(token),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: typeof message === "string" ? message : JSON.stringify(message),
    });
  }

  async function rpc(h: Harness, token: string, method: string, params?: unknown) {
    const response = await send(h, token, { jsonrpc: "2.0", id: 1, method, params });
    expect(response.status).toBe(200);
    return (await response.json()) as { result: Record<string, unknown>; error?: unknown };
  }

  async function toolsOf(h: Harness, token: string) {
    const { result } = await rpc(h, token, "tools/list");
    return result["tools"] as { name: string; description: string }[];
  }

  async function call(h: Harness, token: string, name: string, args: unknown = {}) {
    const { result } = await rpc(h, token, "tools/call", { name, arguments: args });
    const { content, isError } = result as { content: [{ text: string }]; isError?: true };
    return { text: content[0].text, isError: isError === true };
  }

  test("answers initialize, notifications and tools/list, and lists by scope", async () => {
    const h = await harness();
    const reader = agentToken(h, ["read"]);
    const { result } = await rpc(h, reader, "initialize", { protocolVersion: "2025-06-18" });
    expect(result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "phoebe", version: "1" },
    });
    const noted = await send(h, reader, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(noted.status).toBe(202);
    expect(await noted.text()).toBe("");

    expect((await toolsOf(h, reader)).map((tool) => tool.name)).toEqual(READING);
    const operator = agentToken(h, ["read", "operate"]);
    const all = await toolsOf(h, operator);
    expect(all.map((tool) => tool.name)).toEqual([...READING, ...CHANGING]);
    const answer = all.find((tool) => tool.name === "answer_paused")!;
    expect(answer.description).toMatch(/Put it to them/);
    expect(answer.description).toMatch(/The answer must be theirs/);
  });

  test("takes the API's bearer: none, unknown, revoked and expired are each its 401", async () => {
    const h = await harness();
    const refused = async (headers: Record<string, string>, reason: string, method = "POST") => {
      const response = await fetch(`${h.url}/mcp`, { method, headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ error: "unauthenticated", reason });
    };
    await refused({}, "unknown");
    await refused({}, "unknown", "GET");
    await refused(auth("not-a-token"), "unknown");

    const revoked = agentToken(h, ["read"]);
    expect(await toolsOf(h, revoked)).toHaveLength(3);
    h.sessions.revoke(h.sessions.list(new Date(T0))[0]!.id, new Date(T0));
    await refused(auth(revoked), "unknown");

    const expired = agentToken(h, ["read"]);
    h.clock.now += 31 * 24 * 60 * 60 * 1000;
    await refused(auth(expired), "expired");
  });

  test("a companion's session works with its own scopes", async () => {
    const h = await harness();
    const reader = await paired(h, ["read"], "reader");
    expect((await toolsOf(h, reader)).map((tool) => tool.name)).toEqual(READING);
    const operator = await paired(h, ["read", "operate"], "operator");
    expect(await toolsOf(h, operator)).toHaveLength(7);
  });

  test("holds no stream open, and turns a bad body away", async () => {
    const h = await harness();
    const token = agentToken(h, ["read"]);
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(`${h.url}/mcp`, { method, headers: auth(token) });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
    expect((await send(h, token, "{nope")).status).toBe(400);
    expect((await send(h, token, "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(await (await send(h, token, "null")).json()).toMatchObject({ error: { code: -32600 } });
    expect(h.api.streams()).toBe(0);
  });

  test("a read session that calls a changing tool by name is refused and nothing runs", async () => {
    const ran: string[] = [];
    const h = await harness({
      verbs: {
        pausedAnswer: async ({ questionId }) => {
          ran.push("answer");
          return { outcome: "answered", questionId, detail: "" };
        },
        pausedCancel: async ({ questionId }) => {
          ran.push("cancel");
          return { outcome: "cancelled", questionId, detail: "" };
        },
        wake: () => {
          ran.push("wake");
          return { outcome: "woken", targets: [] };
        },
        observe: () => {
          ran.push("observe");
          return { outcome: "started", detail: "" };
        },
      },
    });
    const reader = agentToken(h, ["read"]);
    for (const name of CHANGING) {
      expect(await call(h, reader, name, { questionId: "q1", text: "REST" })).toEqual({
        text: `${name} refused: this session does not have \`operate\`.`,
        isError: true,
      });
    }
    expect(ran).toEqual([]);
  });

  test("a verb outside the seven is no tool", async () => {
    const h = await harness();
    const operator = agentToken(h, ["read", "operate"]);
    for (const name of ["config_set", "doctor_run", "fleet_stop", "get_unit", "toString"]) {
      const answer = await rpc(h, operator, "tools/call", { name, arguments: {} });
      expect(answer.error).toEqual({ code: -32602, message: `Unknown tool: ${name}` });
    }
  });

  test("get_report and list_paused return what their routes return, uncut", async () => {
    const list = {
      paused: [{ questionId: "q1", question: "x".repeat(40_000) }],
    } as unknown as PausedListResponse;
    const h = await harness({ paused: () => list });
    const token = agentToken(h, ["read"]);
    for (const [tool, path] of [
      ["get_report", "/api/report"],
      ["list_paused", "/api/paused"],
    ] as const) {
      const route = await (await fetch(`${h.url}${path}`, { headers: auth(token) })).json();
      const answer = await call(h, token, tool);
      expect(answer.isError).toBe(false);
      expect(JSON.parse(answer.text)).toEqual(route);
    }
  });

  test("query_history caps a page at 50 and its cursor reaches the rest", async () => {
    const base = mkdtempSync(join(tmpdir(), "phoebe-mcp-history-"));
    dirs.push(base);
    const line = (n: number): string =>
      JSON.stringify({
        v: 1,
        unit: { kind: "issues", id: `issue:${n}` },
        outcome: n % 2 === 0 ? "completed" : "failed",
        startedAt: new Date(T0 + n * 1000).toISOString(),
        agentRuns: [],
      });
    writeFileSync(
      join(base, "units.jsonl"),
      `${Array.from({ length: 60 }, (_, n) => line(n)).join("\n")}\n`,
    );
    const h = await harness({
      history: (query) => queryHistory([{ cell: "t#work", dir: base }], query),
    });
    const token = agentToken(h, ["read"]);
    const page = async (args: unknown) =>
      JSON.parse((await call(h, token, "query_history", args)).text) as HistoryPage;

    const first = await page({ limit: 200 });
    expect(first.records).toHaveLength(50);
    expect(first.summary.units).toBe(60);
    const second = await page({ limit: 200, before: first.nextBefore });
    expect(second.records).toHaveLength(10);
    expect(second.nextBefore).toBeNull();
    expect((await page({})).records).toHaveLength(50);
    expect((await page({ outcome: "failed", limit: 5 })).summary.units).toBe(30);

    const badDate = await call(h, token, "query_history", { since: "soon" });
    expect(badDate.isError).toBe(true);
    expect(badDate.text).toContain("`since` takes a date");
    const badArgument = await call(h, token, "query_history", { limit: "5" });
    expect(badArgument).toMatchObject({ isError: true });
    expect(badArgument.text).toContain("arguments.limit must be integer");
  });

  test("answer and cancel return the route's outcomes, stamped with the agent session", async () => {
    const answers: PausedAnswerAsk[] = [];
    const cancels: PausedCancelAsk[] = [];
    const winner = {
      commentId: 9,
      url: null,
      author: "octo",
      createdAt: "2026-10-16T11:30:00.000Z",
      body: "REST.",
    };
    const h = await harness({
      verbs: {
        pausedAnswer: async (ask) => {
          answers.push(ask);
          return answers.length === 1
            ? { outcome: "answered", questionId: ask.questionId, detail: "recorded" }
            : { outcome: "conflict", questionId: ask.questionId, detail: "octo first", winner };
        },
        pausedCancel: async (ask) => {
          cancels.push(ask);
          return { outcome: "unavailable", questionId: ask.questionId, detail: "not running" };
        },
      },
    });
    const agent = agentToken(h, ["read", "operate"]);
    const ask = { questionId: "q1", text: "REST" };
    const answered = await call(h, agent, "answer_paused", ask);
    expect(answered.isError).toBe(false);
    expect(JSON.parse(answered.text)).toMatchObject({ outcome: "answered" });
    const lost = await call(h, agent, "answer_paused", ask);
    expect(lost.isError).toBe(false);
    expect(JSON.parse(lost.text)).toMatchObject({ outcome: "conflict", winner });
    const cancelled = await call(h, agent, "cancel_paused", { questionId: "q1" });
    expect(JSON.parse(cancelled.text)).toMatchObject({ outcome: "unavailable" });
    expect(await call(h, agent, "answer_paused", { questionId: "q1" })).toMatchObject({
      isError: true,
    });

    const companion = await paired(h, ["read", "operate"], "operator");
    await call(h, companion, "answer_paused", ask);
    const stamped = { questionId: "q1", by: "device:laptop", agentSession: "laptop" };
    expect(answers).toEqual([
      { ...stamped, text: "REST" },
      { ...stamped, text: "REST" },
      { ...ask, by: "device:operator" },
    ]);
    expect(cancels).toEqual([stamped]);
  });

  test("wake and observe return the route's outcomes, refusals included", async () => {
    const wakes: WakeAsk[] = [];
    const observes: ObserveAsk[] = [];
    const h = await harness({
      verbs: {
        wake: (ask) => {
          wakes.push(ask);
          return ask.tenant === "acme/nope"
            ? { outcome: "refused", targets: [], detail: "not a tenant here" }
            : { outcome: "woken", targets: [{ tenant: "acme/widget", pipeline: "work" }] };
        },
        observe: (ask) => {
          observes.push(ask);
          return { outcome: "refused", detail: "already running" };
        },
      },
    });
    const token = agentToken(h, ["read", "operate"]);
    const woken = await call(h, token, "wake", { tenant: "acme/widget", pipeline: "work" });
    expect(JSON.parse(woken.text)).toMatchObject({ outcome: "woken" });
    const refused = await call(h, token, "wake", { tenant: "acme/nope" });
    expect(refused.isError).toBe(false);
    expect(JSON.parse(refused.text)).toMatchObject({ outcome: "refused" });
    const observed = await call(h, token, "observe", { lookback: "3d" });
    expect(JSON.parse(observed.text)).toEqual({ outcome: "refused", detail: "already running" });
    expect(wakes).toEqual([
      { tenant: "acme/widget", pipeline: "work", source: "api" },
      { tenant: "acme/nope", pipeline: null, source: "api" },
    ]);
    expect(observes).toEqual([{ tenant: null, lookback: "3d", by: "device:laptop" }]);
  });
});
