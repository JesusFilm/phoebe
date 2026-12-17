import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vite-plus/test";

import type { ProxyMintRequest } from "../src/credential-proxy-client.ts";
import { createCredentialProxy, upstreamUrl, type CredentialProxy } from "./credential-proxy.ts";

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

const REAL_KEY = "real-upstream-credential";

let closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.reverse()) await close();
  closers = [];
});

async function upstream(
  answer: (seen: Seen) => { status?: number; body: string; hang?: boolean } = () => ({
    body: '{"ok":true}',
  }),
): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const record = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      seen.push(record);
      const reply = answer(record);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      if (reply.hang) {
        res.write(reply.body);
        return;
      }
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function proxyWith(held: (owner: string) => boolean = () => false): Promise<CredentialProxy> {
  const proxy = createCredentialProxy({ held });
  await proxy.listen();
  closers.push(() => proxy.close());
  return proxy;
}

function claudeRequest(upstreamBase: string): ProxyMintRequest {
  return {
    provider: "claude",
    unit: "issue 7",
    route: "anthropic",
    header: "x-api-key",
    credential: REAL_KEY,
    upstream: upstreamBase,
  };
}

function codexRequest(upstreamBase: string): ProxyMintRequest {
  return {
    provider: "codex",
    unit: "issue 8",
    route: "openai",
    header: "authorization",
    credential: REAL_KEY,
    upstream: `${upstreamBase}/v1`,
  };
}

describe("createCredentialProxy", () => {
  test("listens on loopback with a kernel-chosen port", async () => {
    const proxy = await proxyWith();
    expect(proxy.baseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test("swaps a Claude run's token for the real x-api-key and forwards the call", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));
    expect(grant.token).not.toContain(REAL_KEY);

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        "x-api-key": grant.token,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
        "content-type": "application/json",
      },
      body: '{"model":"haiku"}',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(up.seen).toHaveLength(1);
    const [seen] = up.seen;
    expect(seen!.url).toBe("/v1/messages?beta=true");
    expect(seen!.method).toBe("POST");
    expect(seen!.body).toBe('{"model":"haiku"}');
    expect(seen!.headers["x-api-key"]).toBe(REAL_KEY);
    expect(seen!.headers["authorization"]).toBeUndefined();
    expect(seen!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
  });

  test("an OAuth or auth-token credential goes upstream as a bearer", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", {
      ...claudeRequest(up.base),
      header: "authorization",
    });

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}` },
      body: "{}",
    });

    expect(res.status).toBe(200);
    expect(up.seen[0]!.headers["authorization"]).toBe(`Bearer ${REAL_KEY}`);
    expect(up.seen[0]!.headers["x-api-key"]).toBeUndefined();
  });

  test("forwards a Codex run under OPENAI_BASE_URL's /v1, as a bearer", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", codexRequest(up.base));

    const res = await fetch(`${grant.baseUrl}/openai/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}` },
      body: "{}",
    });

    expect(res.status).toBe(200);
    expect(up.seen[0]!.url).toBe("/v1/responses");
    expect(up.seen[0]!.headers["authorization"]).toBe(`Bearer ${REAL_KEY}`);
  });

  test("keeps a custom gateway base URL's own path", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(`${up.base}/gateway/anthropic/`));

    await fetch(`${grant.baseUrl}/anthropic/v1/models`, {
      headers: { "x-api-key": grant.token },
    });

    expect(up.seen[0]!.url).toBe("/gateway/anthropic/v1/models");
  });

  test("passes the upstream's status and body back unchanged", async () => {
    const up = await upstream(() => ({ status: 529, body: '{"type":"error"}' }));
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });

    expect(res.status).toBe(529);
    expect(await res.text()).toBe('{"type":"error"}');
  });

  test("answers 401 to a call with no token or an unknown one", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const base = proxy.baseUrl()!;

    const none = await fetch(`${base}/anthropic/v1/messages`, { method: "POST", body: "{}" });
    const unknown = await fetch(`${base}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "phoebe-proxy-not-minted" },
      body: "{}",
    });

    expect(none.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(((await unknown.json()) as { error: { type: string } }).error.type).toBe(
      "authentication_error",
    );
    expect(up.seen).toHaveLength(0);
  });

  test("answers 401 once a token is revoked", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));

    expect(proxy.revoke("acme/web#default", grant.token)).toBe(true);
    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });

    expect(res.status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });

  test("a token minted for one route does not open the other", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));

    const res = await fetch(`${grant.baseUrl}/openai/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}` },
      body: "{}",
    });

    expect(res.status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });

  test.each([
    "/anthropic/api/hello",
    "/anthropic/v1/messages/batches",
    "/anthropic/v1/complete",
    "/v1/messages",
    "/anthropic/v1/messages/../../admin",
  ])("refuses the disallowed path %s without reaching the upstream", async (path) => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));

    const res = await fetch(`${grant.baseUrl}${path}`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });

    expect(res.status).toBe(404);
    expect(up.seen).toHaveLength(0);
  });

  test("refuses a Codex run's call outside the OpenAI allowlist", async () => {
    const up = await upstream();
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", codexRequest(up.base));

    const res = await fetch(`${grant.baseUrl}/openai/v1/files`, {
      headers: { authorization: `Bearer ${grant.token}` },
    });

    expect(res.status).toBe(404);
    expect(up.seen).toHaveLength(0);
  });

  test("answers 403 while a spend hold covers the minting pipeline, and forwards once it lifts", async () => {
    const up = await upstream();
    const holds = new Set(["acme/web#default"]);
    const proxy = await proxyWith((owner) => holds.has(owner));
    const held = proxy.mint("acme/web#default", claudeRequest(up.base));
    const free = proxy.mint("acme/api#default", claudeRequest(up.base));

    const call = (token: string): Promise<Response> =>
      fetch(`${held.baseUrl}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": token },
        body: "{}",
      });

    const refused = await call(held.token);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(
      /spend hold/,
    );
    expect((await call(free.token)).status).toBe(200);
    expect(up.seen).toHaveLength(1);

    holds.clear();
    expect((await call(held.token)).status).toBe(200);
    expect(up.seen).toHaveLength(2);
  });

  test("a pipeline revokes only its own tokens", async () => {
    const proxy = await proxyWith();
    const mine = proxy.mint("acme/web#default", claudeRequest("http://127.0.0.1:1"));

    expect(proxy.revoke("acme/api#default", mine.token)).toBe(false);
    expect(proxy.live()).toBe(1);
  });

  test("revoking an owner drops every token it holds", async () => {
    const proxy = await proxyWith();
    proxy.mint("acme/web#default", claudeRequest("http://127.0.0.1:1"));
    proxy.mint("acme/web#default", codexRequest("http://127.0.0.1:1"));
    proxy.mint("acme/api#default", claudeRequest("http://127.0.0.1:1"));

    expect(proxy.revokeOwner("acme/web#default")).toBe(2);
    expect(proxy.live()).toBe(1);
  });

  test("revoking a token cuts a call still streaming on it", async () => {
    const up = await upstream(() => ({ body: "event: ping\n\n", hang: true }));
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();

    proxy.revoke("acme/web#default", grant.token);

    await expect(
      (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return "ended";
        }
      })(),
    ).rejects.toThrow();
  });

  test("survives a client that hangs up mid-stream, and keeps serving", async () => {
    const up = await upstream(() => ({ body: "event: ping\n\n", hang: true }));
    const proxy = await proxyWith();
    const grant = proxy.mint("acme/web#default", claudeRequest(up.base));
    const abort = new AbortController();

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
      signal: abort.signal,
    });
    await res.body!.getReader().read();
    abort.abort();

    const unknown = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, { method: "POST" });
    expect(unknown.status).toBe(401);
  });

  test("answers 502 when the upstream cannot be reached", async () => {
    const proxy = await proxyWith();
    const dead = await upstream();
    const deadBase = dead.base;
    await closers.pop()!();
    const grant = proxy.mint("acme/web#default", claudeRequest(deadBase));

    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });

    expect(res.status).toBe(502);
  });

  test("will not mint before it listens", () => {
    const proxy = createCredentialProxy({ held: () => false });
    expect(proxy.baseUrl()).toBeNull();
    expect(() => proxy.mint("acme/web#default", claudeRequest("http://127.0.0.1:1"))).toThrow(
      /not listening/,
    );
  });
});

describe("createCredentialProxy hardening", () => {
  test("answers 400 to a malformed request target and keeps serving", async () => {
    const proxy = await proxyWith();
    const port = Number(new URL(proxy.baseUrl()!).port);
    const { connect } = await import("node:net");
    const raw = await new Promise<string>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk.toString()));
      socket.on("close", () => resolve(data));
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400/);
    const after = await fetch(`${proxy.baseUrl()}/anthropic/v1/messages`);
    expect(after.status).toBe(401);
  });

  test("refuses a non-loopback plaintext upstream before attaching the credential", async () => {
    const proxy = await proxyWith();
    const grant = proxy.mint("pipe", claudeRequest("http://gateway.example.test"));
    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });
    expect(res.status).toBe(502);
  });

  test("answers 502 when the upstream request cannot be built", async () => {
    const proxy = createCredentialProxy({
      held: () => false,
      http: () => {
        throw new Error("ERR_INVALID_CHAR");
      },
    });
    await proxy.listen();
    closers.push(() => proxy.close());
    const grant = proxy.mint("pipe", claudeRequest("http://127.0.0.1:9"));
    const res = await fetch(`${grant.baseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": grant.token },
      body: "{}",
    });
    expect(res.status).toBe(502);
  });
});

describe("upstreamUrl", () => {
  test("joins an Anthropic base with the full path", () => {
    expect(upstreamUrl("https://api.anthropic.com", "anthropic", "/v1/messages", "").href).toBe(
      "https://api.anthropic.com/v1/messages",
    );
  });

  test("drops the /v1 an OpenAI base already carries", () => {
    expect(upstreamUrl("https://api.openai.com/v1/", "openai", "/v1/responses", "?x=1").href).toBe(
      "https://api.openai.com/v1/responses?x=1",
    );
  });
});
