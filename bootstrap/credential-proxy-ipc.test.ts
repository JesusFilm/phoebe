import { describe, expect, test } from "vite-plus/test";
import {
  PROXY_GRANT,
  PROXY_MINT,
  PROXY_REFUSED,
  PROXY_REVOKE,
  type ProxyMintRequest,
} from "../src/credential-proxy-client.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import type { CredentialProxy } from "./credential-proxy.ts";
import { attachCredentialProxy, parseMintRequest } from "./credential-proxy-ipc.ts";

const REQUEST: ProxyMintRequest = {
  provider: "codex",
  unit: "issue 7",
  route: "openai",
  header: "authorization",
  credential: "real-key",
  upstream: "https://api.openai.com/v1",
};

function fakeChild(): BrokerChild & {
  message: (m: unknown) => void;
  exit: () => void;
  sent: unknown[];
} {
  const listeners: Record<string, Array<(m: unknown) => void>> = { message: [], exit: [] };
  const sent: unknown[] = [];
  return {
    on: (event: string, listener: (m: unknown) => void) => {
      listeners[event]?.push(listener);
    },
    send: (message, callback) => {
      sent.push(message);
      callback?.(null);
    },
    message: (m) => listeners["message"]!.forEach((l) => l(m)),
    exit: () => listeners["exit"]!.forEach((l) => l(undefined)),
    sent,
  } as BrokerChild & { message: (m: unknown) => void; exit: () => void; sent: unknown[] };
}

function fakeProxy(listening = true): CredentialProxy & {
  minted: Array<{ owner: string; request: ProxyMintRequest }>;
  revoked: Array<{ owner: string; token: string }>;
  revokedOwners: string[];
} {
  const minted: Array<{ owner: string; request: ProxyMintRequest }> = [];
  const revoked: Array<{ owner: string; token: string }> = [];
  const revokedOwners: string[] = [];
  return {
    listen: async () => 9,
    baseUrl: () => (listening ? "http://127.0.0.1:9" : null),
    mint(owner, request) {
      minted.push({ owner, request });
      return { token: `tok-${minted.length}`, baseUrl: "http://127.0.0.1:9" };
    },
    revoke(owner, token) {
      revoked.push({ owner, token });
      return true;
    },
    revokeOwner(owner) {
      revokedOwners.push(owner);
      return 0;
    },
    live: () => minted.length,
    close: async () => {},
    minted,
    revoked,
    revokedOwners,
  };
}

describe("attachCredentialProxy", () => {
  test("mints under the child's pipeline id and answers with the grant", () => {
    const child = fakeChild();
    const proxy = fakeProxy();
    attachCredentialProxy({ owner: "acme/web#default", child, proxy });

    child.message({ type: PROXY_MINT, id: "m1", request: REQUEST });

    expect(proxy.minted).toEqual([{ owner: "acme/web#default", request: REQUEST }]);
    expect(child.sent).toEqual([
      { type: PROXY_GRANT, id: "m1", token: "tok-1", baseUrl: "http://127.0.0.1:9" },
    ]);
  });

  test("refuses a malformed request without minting", () => {
    const child = fakeChild();
    const proxy = fakeProxy();
    const lines: string[] = [];
    attachCredentialProxy({ owner: "acme/web#default", child, proxy, log: (l) => lines.push(l) });

    child.message({ type: PROXY_MINT, id: "m1", request: { ...REQUEST, route: "elsewhere" } });

    expect(proxy.minted).toEqual([]);
    expect(child.sent).toEqual([
      { type: PROXY_REFUSED, id: "m1", reason: "the mint request was malformed" },
    ]);
    expect(lines.join("\n")).not.toContain("real-key");
  });

  test("refuses while the proxy is not listening", () => {
    const child = fakeChild();
    const proxy = fakeProxy(false);
    attachCredentialProxy({ owner: "acme/web#default", child, proxy });

    child.message({ type: PROXY_MINT, id: "m1", request: REQUEST });

    expect(proxy.minted).toEqual([]);
    expect(child.sent).toMatchObject([{ type: PROXY_REFUSED, id: "m1" }]);
  });

  test("revokes a grant the child never received", () => {
    const child = fakeChild();
    child.send = (_message, callback) => callback?.(new Error("channel closed"));
    const proxy = fakeProxy();
    attachCredentialProxy({ owner: "acme/web#default", child, proxy });

    child.message({ type: PROXY_MINT, id: "m1", request: REQUEST });

    expect(proxy.revoked).toEqual([{ owner: "acme/web#default", token: "tok-1" }]);
  });

  test("a revoke names the child's own pipeline, and its exit revokes everything it held", () => {
    const child = fakeChild();
    const proxy = fakeProxy();
    attachCredentialProxy({ owner: "acme/web#default", child, proxy });

    child.message({ type: PROXY_REVOKE, token: "tok-1" });
    child.exit();

    expect(proxy.revoked).toEqual([{ owner: "acme/web#default", token: "tok-1" }]);
    expect(proxy.revokedOwners).toEqual(["acme/web#default"]);
  });
});

describe("parseMintRequest", () => {
  test("takes a well-formed request", () => {
    expect(parseMintRequest(REQUEST)).toEqual(REQUEST);
  });

  test.each([
    ["an unknown provider", { provider: "gemini" }],
    ["an unknown header", { header: "cookie" }],
    ["a blank credential", { credential: " " }],
    ["a credential with a control character", { credential: "abc\rdef" }],
    ["a non-http upstream", { upstream: "file:///etc/passwd" }],
    ["an unparseable upstream", { upstream: "not a url" }],
    ["a missing unit", { unit: undefined }],
  ])("refuses %s", (_label, override) => {
    expect(parseMintRequest({ ...REQUEST, ...override })).toBeNull();
  });
});
