import { randomUUID } from "node:crypto";
import type { ProviderName } from "./config-schema.ts";
import type { ParentChannel } from "./slot-client.ts";

/** The engine asks the bootstrapper for a per-run proxy token. */
export const PROXY_MINT = "phoebe:proxy:mint";
/** The bootstrapper answers a mint with the token and the proxy's base URL. */
export const PROXY_GRANT = "phoebe:proxy:grant";
/** The bootstrapper could not mint: the engine runs the agent without the proxy. */
export const PROXY_REFUSED = "phoebe:proxy:refused";
/** The run is over: the token stops working at once. */
export const PROXY_REVOKE = "phoebe:proxy:revoke";

/** The upstream API family a proxied run reaches, and the path prefix it is served under. */
export type ProxyRoute = "anthropic" | "openai";

export const PROXY_ROUTES: readonly ProxyRoute[] = ["anthropic", "openai"];

/** The header the proxy puts the real credential in: `x-api-key` as is, `authorization` as a bearer. */
export type ProxyAuthHeader = "x-api-key" | "authorization";

export const PROXY_AUTH_HEADERS: readonly ProxyAuthHeader[] = ["x-api-key", "authorization"];

/** Everything the bootstrapper needs to forward one run's model calls. */
export type ProxyMintRequest = {
  readonly provider: ProviderName;
  /** The work unit the token is scoped to, as the engine names it in its logs. */
  readonly unit: string;
  readonly route: ProxyRoute;
  readonly header: ProxyAuthHeader;
  /** The real credential. It never leaves the bootstrapper again except as an upstream header. */
  readonly credential: string;
  /** The upstream base URL, `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` style. */
  readonly upstream: string;
};

/** What a run gets instead of the real credential. */
export type ProxyGrant = {
  /** The per-run token the agent presents as its key. */
  readonly token: string;
  /** `http://127.0.0.1:<port>`, without a route prefix. */
  readonly baseUrl: string;
};

export type ProxyClient = {
  /** A grant, or null when the bootstrapper refused or did not answer in time. */
  mint(request: ProxyMintRequest): Promise<ProxyGrant | null>;
  /** Stop the token working. Fire and forget: the bootstrapper also revokes on exit. */
  revoke(token: string): void;
};

const DEFAULT_MINT_TIMEOUT_MS = 10_000;
const LATE_GRANT_WINDOW_MS = 120_000;

function recordOf(message: unknown): Record<string, unknown> | null {
  return typeof message === "object" && message !== null
    ? (message as Record<string, unknown>)
    : null;
}

/**
 * The engine's half of the credential proxy, or null with no channel: an
 * engine nobody supervises has no proxy to mint from. Requests carry an id,
 * so units running side by side each get their own answer.
 */
export function createProxyClient(
  proc: ParentChannel,
  deps?: { timeoutMs?: number; newId?: () => string },
): ProxyClient | null {
  if (
    typeof proc.send !== "function" ||
    typeof proc.on !== "function" ||
    typeof proc.off !== "function" ||
    proc.connected === false
  )
    return null;
  const send = proc.send.bind(proc);
  const newId = deps?.newId ?? randomUUID;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_MINT_TIMEOUT_MS;
  const revokeToken = (token: string): void => {
    try {
      send({ type: PROXY_REVOKE, token }, () => {});
    } catch {}
  };
  return {
    mint(request) {
      const id = newId();
      return new Promise<ProxyGrant | null>((resolve) => {
        const settle = (grant: ProxyGrant | null): void => {
          clearTimeout(timer);
          proc.off?.("message", onMessage);
          proc.off?.("disconnect", onDisconnect);
          resolve(grant);
        };
        const onMessage = (message: unknown): void => {
          const record = recordOf(message);
          if (record === null || record["id"] !== id) return;
          if (record["type"] === PROXY_REFUSED) {
            settle(null);
            return;
          }
          if (record["type"] !== PROXY_GRANT) return;
          const { token, baseUrl } = record;
          settle(
            typeof token === "string" && typeof baseUrl === "string" ? { token, baseUrl } : null,
          );
        };
        const onDisconnect = (): void => settle(null);
        const reclaimLate = (): void => {
          const onLate = (message: unknown): void => {
            const record = recordOf(message);
            if (record === null || record["id"] !== id || record["type"] !== PROXY_GRANT) return;
            stopLate();
            if (typeof record["token"] === "string") revokeToken(record["token"]);
          };
          const stopLate = (): void => {
            clearTimeout(lateTimer);
            proc.off?.("message", onLate);
            proc.off?.("disconnect", stopLate);
          };
          const lateTimer = setTimeout(stopLate, LATE_GRANT_WINDOW_MS);
          lateTimer.unref?.();
          proc.on?.("message", onLate);
          proc.on?.("disconnect", stopLate);
        };
        const timer = setTimeout(() => {
          settle(null);
          reclaimLate();
        }, timeoutMs);
        timer.unref?.();
        proc.on?.("message", onMessage);
        proc.on?.("disconnect", onDisconnect);
        try {
          send({ type: PROXY_MINT, id, request }, (error) => {
            if (error) settle(null);
          });
        } catch {
          settle(null);
        }
      });
    },
    revoke: revokeToken,
  };
}
