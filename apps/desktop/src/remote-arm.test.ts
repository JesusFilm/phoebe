import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { RemoteAlertEvent, RemoteRecord, RemoteReportEvent } from "phoebe-agent/contracts";
import { createCompanionAlerts } from "./alerting.ts";
import { createRemoteArm, originOf, osLabel } from "./remote-arm.ts";
import { createRemoteStore } from "./remotes.ts";
import { REMOTES_FILE } from "./remotes.ts";
import type { SafeStorageLike } from "./vault.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const KEYRING: SafeStorageLike = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (plain) => Buffer.from(plain, "utf8"),
  decryptStringAsync: async (cipher) => ({
    shouldReEncrypt: false,
    result: cipher.toString("utf8"),
  }),
};

const URL_ = "https://phoebe.tail1.ts.net";
const DESCRIPTOR = {
  deploymentId: "dep_A",
  name: "acme/widget",
  protocol: 1,
  version: "0.15.0",
  arm: "sidecar",
};

type Call = { path: string; method: string; headers: Record<string, string>; body: unknown };

async function harness(
  opts: {
    descriptor?: { status: number; body?: unknown } | Error;
    pair?: { status: number; body?: unknown };
    answers?: Record<string, { status: number; body?: unknown }>;
    tailscale?: { running: boolean; detail: string } | null;
    userDataDir?: string;
    heard?: object;
    clock?: { now: number; timers: { run: () => void; ms: number }[] };
  } = {},
) {
  const userDataDir = opts.userDataDir ?? mkdtempSync(join(tmpdir(), "phoebe-arm-"));
  dirs.push(userDataDir);
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.slice(URL_.length);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({
      path,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const answer =
      path === "/.well-known/phoebe/deployment"
        ? (opts.descriptor ?? { status: 200, body: DESCRIPTOR })
        : path === "/api/pair"
          ? (opts.pair ?? {
              status: 200,
              body: {
                token: "the-bearer",
                expiresAt: "2026-11-15T00:00:00.000Z",
                scopes: ["read"],
                deploymentId: "dep_A",
              },
            })
          : path === "/api/session" && (init?.method ?? "GET") === "GET"
            ? {
                status: 200,
                body: { id: "sess_1", label: "x", scopes: ["read"], issuedAt: "", expiresAt: "" },
              }
            : path === "/api/events"
              ? { status: 503 }
              : (opts.answers?.[`${init?.method ?? "GET"} ${path}`] ?? { status: 204 });
    if (answer instanceof Error) throw answer;
    if (path === "/api/events" && opts.heard !== undefined) {
      const frame = `event: report\ndata: ${JSON.stringify(opts.heard)}\n\n`;
      return new Response(
        new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode(frame)) }),
      );
    }
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
    });
  }) as typeof fetch;
  const changed: RemoteRecord[][] = [];
  const reports: RemoteReportEvent[] = [];
  const alertsOut: RemoteAlertEvent[] = [];
  const now = () => opts.clock?.now ?? 1_700_000_000_000;
  const arm = await createRemoteArm({
    userDataDir,
    safeStorage: KEYRING,
    fetchFn,
    alerts: createCompanionAlerts({ clock: () => new Date(now()) }),
    emit: {
      changed: (records) => changed.push(records),
      report: (event) => reports.push(event),
      alert: (event) => alertsOut.push(event),
    },
    tailscaleStatus: async () => opts.tailscale ?? { running: true, detail: "Running" },
    os: "macOS",
    now,
    setTimer: (run, ms) => opts.clock?.timers.push({ run, ms }) ?? {},
    clearTimer: () => {},
  });
  const store = createRemoteStore({ path: join(userDataDir, REMOTES_FILE) });
  return { arm, calls, changed, reports, alertsOut, store, userDataDir };
}

test("a container that stays down becomes an alert with nothing new heard (#1319)", async () => {
  const start = 1_700_000_000_000;
  const since = new Date(start).toISOString();
  const outage = { reason: "not-answering", problem: "Down.", fix: "Start it.", since };
  const tenant = { id: "/w", path: "/w", slug: "acme/widget", container: outage };
  const clock = { now: start + 60_000, timers: [] as { run: () => void; ms: number }[] };
  const dueIn = 4 * 60_000 + 1;
  const h = await harness({ clock, heard: { schema: 1, fleet: { cells: [], tenants: [tenant] } } });
  await h.arm.pair({ url: URL_, code: "x", label: "l" });
  await expect.poll(() => clock.timers.some(({ ms }) => ms === dueIn)).toBe(true);
  expect(h.alertsOut).toEqual([]);

  clock.now += dueIn;
  clock.timers.findLast(({ ms }) => ms === dueIn)!.run();
  expect(h.alertsOut.map(({ alert }) => [alert.condition, alert.state, alert.tenant])).toEqual([
    ["container-down", "raised", "acme/widget"],
  ]);
});

describe("pair", () => {
  test("reads the descriptor, spends the code, stores the record, and never answers the bearer", async () => {
    const h = await harness();
    const result = await h.arm.pair({
      url: `${URL_}/pair`,
      code: "ABCD-EFGH-JK12",
      label: "Mike's MacBook",
    });
    expect(result.outcome).toBe("paired");
    expect(JSON.stringify(result)).not.toContain("the-bearer");
    expect(h.calls.slice(0, 2).map((call) => call.path)).toEqual([
      "/.well-known/phoebe/deployment",
      "/api/pair",
    ]);
    expect(h.calls[1]!.body).toEqual({
      code: "ABCD-EFGH-JK12",
      client: { label: "Mike's MacBook", deviceType: "desktop", os: "macOS" },
    });
    const stored = h.store.get("dep_A")!;
    expect(stored).toMatchObject({
      url: URL_,
      name: "acme/widget",
      label: "Mike's MacBook",
      arm: "sidecar",
      scopes: ["read"],
      sessionId: "sess_1",
    });
    expect(JSON.stringify(stored)).not.toContain("the-bearer");
    expect(h.changed.at(-1)?.map((record) => record.deploymentId)).toEqual(["dep_A"]);
  });

  test("the four failures, each its own word", async () => {
    const outcomeOf = async (
      opts: Parameters<typeof harness>[0],
      url: string = URL_,
    ): Promise<string> =>
      (await (await harness(opts)).arm.pair({ url, code: "x", label: "l" })).outcome;

    expect(await outcomeOf({ descriptor: new Error("ECONNREFUSED") })).toBe("unreachable");
    expect(
      await outcomeOf({
        descriptor: new Error("ECONNREFUSED"),
        tailscale: { running: false, detail: "Stopped" },
      }),
    ).toBe("tailscale-off");
    expect(await outcomeOf({ descriptor: { status: 200, body: { hello: "world" } } })).toBe(
      "not-phoebe",
    );
    expect(await outcomeOf({ descriptor: { status: 404 } })).toBe("not-phoebe");
    expect(
      await outcomeOf({ descriptor: { status: 200, body: { ...DESCRIPTOR, protocol: 2 } } }),
    ).toBe("protocol");
    expect(await outcomeOf({ pair: { status: 400, body: { error: "code-rejected" } } })).toBe(
      "code-rejected",
    );
    expect(await outcomeOf({}, "not a url")).toBe("unreachable");
  });

  test("pair again keeps the label, the last report and the notified map, and moves the bearer", async () => {
    const h = await harness();
    await h.arm.pair({ url: URL_, code: "x", label: "first label" });
    h.store.patch("dep_A", {
      lastReport: { schema: 1, receivedAt: "then", report: { schema: 1 } },
      notified: { "wedged:acme/work": { state: "raised", at: "then", since: "then" } },
      seeded: true,
    });
    const again = await h.arm.pair({ url: URL_, code: "y", label: "second label" });
    expect(again.outcome).toBe("paired");
    const stored = h.store.get("dep_A")!;
    expect(stored.label).toBe("first label");
    expect(stored.lastReport?.receivedAt).toBe("then");
    expect(stored.notified).toEqual({
      "wedged:acme/work": { state: "raised", at: "then", since: "then" },
    });
    expect(h.store.list()).toHaveLength(1);
  });

  test("pair again ends the old session with the old bearer, then moves to the new one", async () => {
    const h = await harness();
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    h.calls.length = 0;
    await h.arm.pair({ url: URL_, code: "y", label: "l" });
    const signOut = h.calls.find((c) => c.method === "DELETE" && c.path === "/api/session");
    expect(signOut).toBeDefined();
    expect(signOut!.headers["authorization"]).toBe("Bearer the-bearer");
    expect(h.calls.indexOf(signOut!)).toBeGreaterThan(
      h.calls.findIndex((c) => c.path === "/api/pair"),
    );
  });

  test("a failed pair again leaves the old session alone", async () => {
    const opts: Parameters<typeof harness>[0] = {};
    const h = await harness(opts);
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    h.calls.length = 0;
    opts.pair = { status: 400, body: { error: "bad-code" } };
    expect((await h.arm.pair({ url: URL_, code: "bad", label: "l" })).outcome).not.toBe("paired");
    expect(h.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(h.store.get("dep_A")).not.toBeNull();
  });
});

describe("requests with the bearer", () => {
  test("request adds the bearer in main; the window never sees it", async () => {
    const h = await harness({
      answers: { "POST /api/doctor-run": { status: 200, body: { outcome: "started" } } },
    });
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    const answer = await h.arm.request("dep_A", {
      method: "POST",
      path: "/api/doctor-run",
      body: {},
    });
    expect(answer).toEqual({ status: 200, body: { outcome: "started" } });
    expect(h.calls.at(-1)?.headers["authorization"]).toBe("Bearer the-bearer");
    await expect(h.arm.request("dep_nope", { method: "GET", path: "/api/report" })).rejects.toThrow(
      /not a remote/,
    );
  });

  test("a relaunch reads the bearer the pairing wrote down", async () => {
    const first = await harness();
    await first.arm.pair({ url: URL_, code: "x", label: "l" });
    first.arm.stop();

    const relaunched = await harness({ userDataDir: first.userDataDir });
    await relaunched.arm.request("dep_A", { method: "GET", path: "/api/report" });

    expect(relaunched.calls.at(-1)?.headers["authorization"]).toBe("Bearer the-bearer");
  });

  test("sessions and revoke map the deployment's answers", async () => {
    const rows = [
      {
        id: "sess_1",
        scopes: ["read"],
        label: "x",
        deviceType: "desktop",
        os: "?",
        pairedAs: null,
        issuedAt: "",
        expiresAt: "",
        lastSeenAt: "",
      },
    ];
    const h = await harness({
      answers: {
        "GET /api/sessions": { status: 200, body: { sessions: rows, self: "sess_1" } },
        "DELETE /api/sessions/sess_1": { status: 409, body: { error: "revoke-self" } },
        "DELETE /api/sessions/sess_2": { status: 204 },
        "DELETE /api/sessions/nope": { status: 404 },
      },
    });
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    expect(await h.arm.sessions("dep_A")).toEqual(rows);
    expect(await h.arm.revoke("dep_A", "sess_1")).toEqual({ outcome: "revoke-self" });
    expect(await h.arm.revoke("dep_A", "sess_2")).toEqual({ outcome: "revoked" });
    expect(await h.arm.revoke("dep_A", "nope")).toEqual({ outcome: "not-found" });
    const readOnly = await harness({
      answers: { "GET /api/sessions": { status: 403 }, "DELETE /api/sessions/s": { status: 403 } },
    });
    await readOnly.arm.pair({ url: URL_, code: "x", label: "l" });
    await expect(readOnly.arm.sessions("dep_A")).rejects.toThrow(/needs operate/);
    expect(await readOnly.arm.revoke("dep_A", "s")).toEqual({ outcome: "needs-operate" });
  });
});

describe("sign out and forget", () => {
  test("sign out deletes the session, then drops the record and the bearer", async () => {
    const h = await harness();
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    await h.arm.signOut("dep_A");
    expect(h.calls.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/api/session",
      headers: { authorization: "Bearer the-bearer" },
    });
    expect(h.store.list()).toEqual([]);
    expect(h.arm.list()).toEqual([]);
    await expect(h.arm.request("dep_A", { method: "GET", path: "/api/report" })).rejects.toThrow(
      /not a remote/,
    );
  });

  test("forget drops the record without a request", async () => {
    const h = await harness();
    await h.arm.pair({ url: URL_, code: "x", label: "l" });
    const before = h.calls.length;
    await h.arm.forget("dep_A");
    expect(h.calls.length).toBe(before);
    expect(h.store.list()).toEqual([]);
  });

  test("a forget while the logs are reading the bearer opens no stream", async () => {
    const h = await harness();
    await h.arm.pair({ url: URL_, code: "x", label: "l" });

    const following = h.arm.followLogs("dep_A");
    await h.arm.forget("dep_A");

    await expect(following).rejects.toThrow(/signed out of/);
    expect(h.calls.some((call) => call.path.startsWith("/api/logs"))).toBe(false);
  });
});

describe("helpers", () => {
  test("originOf trims a pairing link to the deployment's origin", () => {
    expect(originOf("https://x.ts.net/pair#code=AAAA")).toBe("https://x.ts.net");
    expect(originOf("https://x.ts.net:8443")).toBe("https://x.ts.net:8443");
    expect(originOf("ftp://x")).toBeNull();
    expect(originOf("nope")).toBeNull();
  });

  test("the tailscale check is cached for a minute", async () => {
    let asked = 0;
    const userDataDir = mkdtempSync(join(tmpdir(), "phoebe-arm-"));
    dirs.push(userDataDir);
    let now = 0;
    const arm = await createRemoteArm({
      userDataDir,
      safeStorage: KEYRING,
      fetchFn: fetch,
      alerts: createCompanionAlerts(),
      emit: { changed: () => {}, report: () => {}, alert: () => {} },
      tailscaleStatus: async () => {
        asked += 1;
        return { running: true, detail: "Running" };
      },
      now: () => now,
    });
    await arm.tailscale();
    await arm.tailscale();
    expect(asked).toBe(1);
    now += 61_000;
    await arm.tailscale();
    expect(asked).toBe(2);
    expect(osLabel("darwin")).toBe("macOS");
  });
});
