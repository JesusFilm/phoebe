import {
  PROXY_AUTH_HEADERS,
  PROXY_GRANT,
  PROXY_MINT,
  PROXY_REFUSED,
  PROXY_REVOKE,
  PROXY_ROUTES,
  type ProxyMintRequest,
} from "../src/credential-proxy-client.ts";
import { PROVIDER_NAMES } from "../src/config-schema.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import type { CredentialProxy } from "./credential-proxy.ts";

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** The mint request a message carries, or null when any field is off. */
export function parseMintRequest(value: unknown): ProxyMintRequest | null {
  const record = recordOf(value);
  if (record === null) return null;
  const { provider, unit, route, header, credential, upstream } = record;
  if (typeof provider !== "string" || !(PROVIDER_NAMES as readonly string[]).includes(provider))
    return null;
  if (typeof route !== "string" || !(PROXY_ROUTES as readonly string[]).includes(route))
    return null;
  if (typeof header !== "string" || !(PROXY_AUTH_HEADERS as readonly string[]).includes(header))
    return null;
  if (typeof unit !== "string") return null;
  if (typeof credential !== "string" || credential.trim().length === 0) return null;
  if (!/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(credential.trim())) return null;
  if (typeof upstream !== "string" || !isHttpUrl(upstream)) return null;
  return { provider, unit, route, header, credential, upstream } as ProxyMintRequest;
}

/**
 * Wire one engine child to the credential proxy under its pipeline id. The
 * child mints a token before each agent run and revokes it when the run ends;
 * the child's exit revokes whatever it still held, so a killed engine leaves
 * no live token behind. A child can revoke only its own tokens.
 */
export function attachCredentialProxy(opts: {
  owner: string;
  child: BrokerChild;
  proxy: CredentialProxy;
  log?: (line: string) => void;
}): void {
  const { owner, child, proxy } = opts;
  const log = opts.log ?? (() => {});

  child.on("message", (message) => {
    const record = recordOf(message);
    if (record === null) return;
    if (record["type"] === PROXY_REVOKE) {
      if (typeof record["token"] === "string") proxy.revoke(owner, record["token"]);
      return;
    }
    if (record["type"] !== PROXY_MINT) return;
    const id = record["id"];
    if (typeof id !== "string") return;
    const request = parseMintRequest(record["request"]);
    const refuse = (reason: string): void => {
      log(`[phoebe] boot: credential proxy refused a run for ${owner} — ${reason}.`);
      try {
        child.send?.({ type: PROXY_REFUSED, id, reason }, () => {});
      } catch {}
    };
    if (request === null) {
      refuse("the mint request was malformed");
      return;
    }
    if (proxy.baseUrl() === null) {
      refuse("the proxy is not listening");
      return;
    }
    const grant = proxy.mint(owner, request);
    try {
      child.send?.({ type: PROXY_GRANT, id, ...grant }, (error) => {
        if (error) proxy.revoke(owner, grant.token);
      });
    } catch {
      proxy.revoke(owner, grant.token);
    }
  });
  child.on("exit", () => {
    proxy.revokeOwner(owner);
  });
}
