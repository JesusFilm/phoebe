import { describe, expect, test } from "vite-plus/test";
import {
  createProxyClient,
  PROXY_GRANT,
  PROXY_MINT,
  PROXY_REFUSED,
  PROXY_REVOKE,
  type ProxyMintRequest,
} from "./credential-proxy-client.ts";
import type { ParentChannel } from "./slot-client.ts";

function mockChannel(): ParentChannel & {
  sent: unknown[];
  emit: (message: unknown) => void;
  emitDisconnect: () => void;
  listenerCount: () => number;
} {
  const sent: unknown[] = [];
  const byEvent: Record<string, Set<(message: unknown) => void>> = {
    message: new Set(),
    disconnect: new Set(),
  };
  return {
    connected: true,
    send: (message) => sent.push(message),
    on: (event, listener) => byEvent[event]?.add(listener),
    off: (event, listener) => byEvent[event]?.delete(listener),
    sent,
    emit: (message) => byEvent.message!.forEach((l) => l(message)),
    emitDisconnect: () => byEvent.disconnect!.forEach((l) => l(undefined)),
    listenerCount: () => byEvent.message!.size + byEvent.disconnect!.size,
  };
}

const REQUEST: ProxyMintRequest = {
  provider: "claude",
  unit: "issue 7",
  route: "anthropic",
  header: "x-api-key",
  credential: "real-key",
  upstream: "https://api.anthropic.com",
};

function counter(): () => string {
  let n = 0;
  return () => `mint-${++n}`;
}

describe("createProxyClient", () => {
  test("is null with no channel to the bootstrapper", () => {
    expect(createProxyClient({})).toBeNull();
    expect(createProxyClient({ connected: false, send: () => {} })).toBeNull();
  });

  test("sends the mint and resolves with the grant answered to its id", async () => {
    const channel = mockChannel();
    const client = createProxyClient(channel, { newId: counter() })!;

    const minted = client.mint(REQUEST);
    expect(channel.sent).toEqual([{ type: PROXY_MINT, id: "mint-1", request: REQUEST }]);
    channel.emit({ type: PROXY_GRANT, id: "other", token: "wrong", baseUrl: "http://x" });
    channel.emit({ type: PROXY_GRANT, id: "mint-1", token: "tok", baseUrl: "http://127.0.0.1:9" });

    await expect(minted).resolves.toEqual({ token: "tok", baseUrl: "http://127.0.0.1:9" });
    expect(channel.listenerCount()).toBe(0);
  });

  test("answers two runs side by side by id", async () => {
    const channel = mockChannel();
    const client = createProxyClient(channel, { newId: counter() })!;

    const first = client.mint(REQUEST);
    const second = client.mint({ ...REQUEST, unit: "issue 8" });
    channel.emit({ type: PROXY_GRANT, id: "mint-2", token: "two", baseUrl: "http://b" });
    channel.emit({ type: PROXY_GRANT, id: "mint-1", token: "one", baseUrl: "http://a" });

    await expect(first).resolves.toMatchObject({ token: "one" });
    await expect(second).resolves.toMatchObject({ token: "two" });
  });

  test("resolves null when the bootstrapper refuses", async () => {
    const channel = mockChannel();
    const client = createProxyClient(channel, { newId: counter() })!;

    const minted = client.mint(REQUEST);
    channel.emit({ type: PROXY_REFUSED, id: "mint-1", reason: "not listening" });

    await expect(minted).resolves.toBeNull();
  });

  test("resolves null when the channel drops or nothing answers in time", async () => {
    const channel = mockChannel();
    const client = createProxyClient(channel, { newId: counter(), timeoutMs: 5 })!;

    const dropped = client.mint(REQUEST);
    channel.emitDisconnect();
    await expect(dropped).resolves.toBeNull();

    await expect(client.mint(REQUEST)).resolves.toBeNull();
    expect(channel.listenerCount()).toBe(2);
  });

  test("revokes a grant that arrives after the mint timed out", async () => {
    const channel = mockChannel();
    const client = createProxyClient(channel, { newId: counter(), timeoutMs: 5 })!;

    await expect(client.mint(REQUEST)).resolves.toBeNull();
    channel.sent.length = 0;
    channel.emit({ type: PROXY_GRANT, id: "mint-1", token: "late", baseUrl: "http://127.0.0.1:1" });

    expect(channel.sent).toEqual([{ type: PROXY_REVOKE, token: "late" }]);
    expect(channel.listenerCount()).toBe(0);
  });

  test("resolves null when the send itself fails", async () => {
    const channel = mockChannel();
    channel.send = (_message, callback) => callback?.(new Error("channel closed"));
    const client = createProxyClient(channel, { newId: counter() })!;

    await expect(client.mint(REQUEST)).resolves.toBeNull();
  });

  test("revoke tells the bootstrapper the token is done", () => {
    const channel = mockChannel();
    const client = createProxyClient(channel)!;

    client.revoke("tok");

    expect(channel.sent).toEqual([{ type: PROXY_REVOKE, token: "tok" }]);
  });
});
