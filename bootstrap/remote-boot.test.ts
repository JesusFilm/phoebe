import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { DEPLOYMENT_ID_RE } from "./deployment-id.ts";
import type { DeploymentState } from "./deployment-state.ts";
import type { DropWatcherDeps } from "./file-drop.ts";
import { createPendingCodes, hashCode } from "./pairing-codes.ts";
import { runPairMcpInContainer } from "../src/pair.ts";
import { deploymentReportPath } from "./deployment-report.ts";
import { createRemoteApi, type RemoteApi } from "./remote-api.ts";
import { parseRevokeAsk, prepareRemote } from "./remote-boot.ts";
import { createSessions, sessionsPath } from "./remote-sessions.ts";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-remote-boot-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeApi(): RemoteApi & { closedStreams: string[]; listened: unknown[] } {
  const closedStreams: string[] = [];
  const listened: unknown[] = [];
  return {
    closedStreams,
    listened,
    handle: () => {},
    listen: async (target) => {
      listened.push(target);
      return { where: "fake" };
    },
    close: async () => {},
    closeStreams: (id) => closedStreams.push(id),
    streams: () => 0,
    rejections: () => ({ count: 0, exhausted: false }),
  };
}

function fakeState(): DeploymentState & { noted: unknown[] } {
  const noted: unknown[] = [];
  return {
    noted,
    noteRemote: (status) => noted.push(status),
    latest: () => null,
    noteEngine: () => {},
    noteReconcile: () => {},
    noteSpawn: () => {},
    noteDraining: () => {},
    noteExit: () => {},
    noteEngineReport: () => {},
    noteDoctor: () => {},
    noteSecrets: () => {},
    notePipelines: () => {},
    noteHolds: () => {},
    noteWake: () => {},
    refreshHistory: () => {},
    publish: () => {},
  };
}

const base = (): Parameters<typeof prepareRemote>[0] => ({
  rootConfig: {},
  dataBase: tmp(),
  name: "acme/widget",
  arm: "solo",
  host: "linux",
  version: "0.15.0",
});

describe("prepareRemote", () => {
  test("with no block: the identity carries a minted id, the section stays unconfigured", async () => {
    const options = base();
    const prepared = prepareRemote(options);
    expect(prepared.identity()).toEqual({
      name: "acme/widget",
      deploymentId: expect.stringMatching(DEPLOYMENT_ID_RE),
      arm: "solo",
      host: "linux",
    });
    expect(prepared.remote).toBeUndefined();
    const state = fakeState();
    await prepared.start(state, {});
    expect(state.noted).toEqual([]);
    expect(prepared.api()).toBeNull();
    expect(prepareRemote(options).identity().deploymentId).toBe(prepared.identity().deploymentId);
  });

  test("a block that will not validate is ignored with a warning", () => {
    const warned: string[] = [];
    const prepared = prepareRemote({
      ...base(),
      rootConfig: { remote: { tailscale: "nope" } },
      warn: (m) => warned.push(m),
    });
    expect(prepared.remote).toBeUndefined();
    expect(warned.join("\n")).toMatch(/ignoring the `remote` block/);
  });

  test("sidecar: listens on the socket, learns the URL from LocalAPI, publishes counts", async () => {
    const api = fakeApi();
    let status: string = JSON.stringify({ BackendState: "Starting", Self: { DNSName: "" } });
    const timers: Array<() => void> = [];
    const sessions = createSessions(tmp());
    const prepared = prepareRemote({
      ...base(),
      rootConfig: { remote: { tailscale: "sidecar" } },
      deps: {
        api: () => api,
        sessions,
        localApi: async () => ({ status: 200, body: status }),
        setInterval: (fn) => {
          timers.push(fn);
          return { clear: () => {} };
        },
        watchDrop: () => ({ scan: () => {}, stop: () => {} }),
      },
    });
    const state = fakeState();
    await prepared.start(state, {});
    expect(api.listened).toEqual([{ arm: "sidecar" }]);
    expect(state.noted.at(-1)).toMatchObject({
      configured: true,
      arm: "sidecar",
      url: null,
      sessions: { active: 0, expired: 0 },
      tampered: false,
    });

    status = JSON.stringify({ BackendState: "Running", Self: { DNSName: "phoebe.tail1.ts.net." } });
    sessions.issue(
      { scopes: ["read"], label: "x", deviceType: "desktop", os: "?", pairedAs: null },
      new Date(),
    );
    for (const tick of timers) tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.noted.at(-1)).toMatchObject({
      url: "https://phoebe.tail1.ts.net",
      sessions: { active: 1, expired: 0 },
    });
    await prepared.stop();
  });

  test("host: listens on loopback and reads the URL the host wrote", async () => {
    const api = fakeApi();
    let written: string | null = null;
    const timers: Array<() => void> = [];
    const prepared = prepareRemote({
      ...base(),
      rootConfig: { remote: { tailscale: "host", port: 9000 } },
      deps: {
        api: () => api,
        readHostUrl: () => written,
        setInterval: (fn) => {
          timers.push(fn);
          return { clear: () => {} };
        },
        watchDrop: () => ({ scan: () => {}, stop: () => {} }),
      },
    });
    const state = fakeState();
    await prepared.start(state, {});
    expect(api.listened).toEqual([{ arm: "host" }]);
    written = "https://beast.tail1.ts.net";
    for (const tick of timers) tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.noted.at(-1)).toMatchObject({ arm: "host", url: "https://beast.tail1.ts.net" });
    await prepared.stop();
  });

  test("the mint drop is root-only and feeds the pending map; the revoke drop writes the store", async () => {
    const api = fakeApi();
    const pending = createPendingCodes();
    const sessions = createSessions(tmp());
    const watchers: DropWatcherDeps[] = [];
    const prepared = prepareRemote({
      ...base(),
      rootConfig: { remote: { tailscale: "host" } },
      deps: {
        api: () => api,
        pending,
        sessions,
        readHostUrl: () => null,
        setInterval: () => ({ clear: () => {} }),
        watchDrop: (deps) => {
          watchers.push(deps);
          return { scan: () => {}, stop: () => {} };
        },
      },
    });
    const state = fakeState();
    await prepared.start(state, {});
    const [mint, revoke] = watchers;
    expect(mint!.requireUid).toBe(0);
    expect(revoke!.requireUid).toBeUndefined();

    const now = Date.now();
    const ack = mint!.onFile({
      name: "n1.json",
      uid: 0,
      content: JSON.stringify({
        nonce: "n1n1n1n1",
        hash: hashCode("ABCDEFGHJK12"),
        scopes: ["read"],
        expiresAt: new Date(now + 60_000).toISOString(),
      }),
    });
    expect(ack).toBe("ok");
    expect(pending.spend(hashCode("ABCDEFGHJK12"), now)).toEqual({ scopes: ["read"] });
    expect(() => mint!.onFile({ name: "n2.json", uid: 0, content: "garbage" })).toThrow(
      /not a pending code/,
    );

    const { row } = sessions.issue(
      { scopes: ["read"], label: "x", deviceType: "desktop", os: "?", pairedAs: null },
      new Date(now),
    );
    expect(
      revoke!.onFile({ name: "r1.json", uid: 10001, content: JSON.stringify({ id: row.id }) }),
    ).toBe("ok 1");
    expect(api.closedStreams).toEqual([row.id]);
    expect(sessions.list(new Date(now))).toEqual([]);
    expect(
      revoke!.onFile({ name: "r2.json", uid: 10001, content: JSON.stringify({ id: "nope" }) }),
    ).toBe("ok 0");
    expect(() => revoke!.onFile({ name: "r3.json", uid: 10001, content: "{}" })).toThrow(
      /not a revoke request/,
    );
    await prepared.stop();
  });

  test("phoebe pair --mcp makes an agent session a client can use until it is revoked (#1199)", async () => {
    const dataBase = tmp();
    const sessions = createSessions(dataBase);
    const watchers: DropWatcherDeps[] = [];
    const logged: string[] = [];
    let origin = "";
    const prepared = prepareRemote({
      ...base(),
      dataBase,
      rootConfig: { remote: { tailscale: "host" } },
      log: (line) => logged.push(line),
      deps: {
        api: (_verbs, _logs, descriptor) => {
          const api = createRemoteApi({
            descriptor,
            sessions,
            pending: createPendingCodes(),
            report: () => ({ report: null, builtAt: null }),
            onReport: () => () => {},
          });
          return {
            ...api,
            listen: async () => {
              const { where } = await api.listen({ arm: "host", port: 0 });
              origin = `http://127.0.0.1:${where.split(":")[1]}`;
              return { where };
            },
          };
        },
        sessions,
        readHostUrl: () => null,
        setInterval: () => ({ clear: () => {} }),
        watchDrop: (deps) => {
          watchers.push(deps);
          return { scan: () => {}, stop: () => {} };
        },
      },
    });
    const state = fakeState();
    await prepared.start(state, {});
    mkdirSync(join(dataBase, "state"), { recursive: true });
    writeFileSync(
      deploymentReportPath(dataBase),
      JSON.stringify({
        schema: 1,
        identity: { name: "acme/widget", arm: "solo", deploymentId: "dep_X" },
        remote: { configured: true, arm: "host", url: "https://beast.ts.net" },
      }),
    );

    const drops: string[] = [];
    const made = await runPairMcpInContainer(
      { operate: false, label: "laptop" },
      {
        cwd: "/",
        uid: 0,
        bootAlive: true,
        env: { PHOEBE_DATA_DIR: dataBase },
        ask: async (nonce, content) => {
          drops.push(content);
          const ack = await watchers[0]!.onFile({ name: `${nonce}.json`, uid: 0, content });
          return { kind: "ok", detail: ack.slice(3) };
        },
      },
    );
    const row = sessions.byId(made.sessionId)!;
    expect(row).toMatchObject({
      label: "laptop",
      deviceType: "agent",
      scopes: ["read"],
      expiresAt: made.expiresAt,
    });
    expect(Date.parse(row.expiresAt) - Date.parse(row.issuedAt)).toBe(30 * 24 * 60 * 60 * 1000);
    expect(state.noted.at(-1)).toMatchObject({ sessions: { active: 1, expired: 0 } });
    for (const kept of [...drops, ...logged, readFileSync(sessionsPath(dataBase), "utf8")]) {
      expect(kept).not.toContain(made.token);
    }

    const descriptor = (await (await fetch(`${origin}/.well-known/phoebe/deployment`)).json()) as {
      mcp: string;
    };
    expect(made.url).toBe(`https://beast.ts.net${descriptor.mcp}`);
    const list = () =>
      fetch(`${origin}${descriptor.mcp}`, {
        method: "POST",
        headers: made.serverEntry.mcpServers["phoebe"]!.headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const listed = (await (await list()).json()) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual([
      "get_report",
      "query_history",
      "list_paused",
    ]);
    await watchers[1]!.onFile({
      name: "r1.json",
      uid: 10001,
      content: JSON.stringify({ id: made.sessionId }),
    });
    expect((await list()).status).toBe(401);
    await prepared.stop();
  });

  test("push wakes every stream listener", () => {
    const prepared = prepareRemote(base());
    expect(() => prepared.push()).not.toThrow();
  });

  test("parseRevokeAsk reads the two shapes", () => {
    expect(parseRevokeAsk('{"all":true}')).toEqual({ all: true });
    expect(parseRevokeAsk('{"id":"abc"}')).toEqual({ all: false, id: "abc" });
    expect(parseRevokeAsk("nope")).toBeNull();
  });
});
