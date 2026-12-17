import { randomBytes } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import type { ProxyGrant, ProxyMintRequest, ProxyRoute } from "../src/credential-proxy-client.ts";

/**
 * The upstream paths a proxied run may reach, after its route prefix. Every
 * other path answers 404 without touching the upstream.
 */
export const PROXY_ALLOWED_PATHS: Readonly<Record<ProxyRoute, readonly string[]>> = {
  anthropic: ["/v1/messages", "/v1/models"],
  openai: ["/v1/responses", "/v1/models"],
};

/**
 * The part of an allowed path the upstream base URL already carries.
 * `OPENAI_BASE_URL` ends in `/v1` by convention; `ANTHROPIC_BASE_URL` does not.
 */
export const UPSTREAM_BASE_SUFFIX: Readonly<Record<ProxyRoute, string>> = {
  anthropic: "",
  openai: "/v1",
};

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const CLIENT_CREDENTIAL_HEADERS = new Set(["x-api-key", "authorization"]);

type Grant = ProxyMintRequest & {
  readonly owner: string;
  readonly inflight: Set<() => void>;
};

export type CredentialProxy = {
  /** Bind `127.0.0.1:0` and answer with the port the kernel gave. */
  listen(): Promise<number>;
  /** `http://127.0.0.1:<port>`, or null until `listen` has settled. */
  baseUrl(): string | null;
  /** A fresh token scoped to `owner` and this one request. */
  mint(owner: string, request: ProxyMintRequest): ProxyGrant;
  /** Revoke one of `owner`'s tokens, cutting any call still in flight on it. */
  revoke(owner: string, token: string): boolean;
  /** Revoke every token `owner` holds. Answers how many there were. */
  revokeOwner(owner: string): number;
  /** How many tokens are live. */
  live(): number;
  close(): Promise<void>;
};

export type UpstreamRequest = typeof httpRequest;

export type CredentialProxyDeps = {
  /** Whether a spend hold covers this pipeline right now. */
  held: (owner: string) => boolean;
  token?: () => string;
  http?: UpstreamRequest;
  https?: UpstreamRequest;
  log?: (line: string) => void;
};

function newToken(): string {
  return `phoebe-proxy-${randomBytes(32).toString("base64url")}`;
}

function presentedToken(headers: IncomingHttpHeaders): string | null {
  const apiKey = headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.length > 0) return apiKey;
  const authorization = headers["authorization"];
  if (typeof authorization !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match === null ? null : match[1]!;
}

function refuse(res: ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function forwardedHeaders(
  headers: IncomingHttpHeaders,
  skip: ReadonlySet<string>,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || skip.has(name)) continue;
    out[name] = value;
  }
  return out;
}

function routeOf(pathname: string): { route: ProxyRoute; path: string } | null {
  const match = /^\/(anthropic|openai)(\/.*)$/.exec(pathname);
  if (match === null) return null;
  return { route: match[1] as ProxyRoute, path: match[2]! };
}

/** The URL a proxied call goes to: the grant's upstream base, then the allowed path. */
export function upstreamUrl(
  upstream: string,
  route: ProxyRoute,
  path: string,
  search: string,
): URL {
  const suffix = UPSTREAM_BASE_SUFFIX[route];
  const rest = suffix !== "" && path.startsWith(suffix) ? path.slice(suffix.length) : path;
  return new URL(`${upstream.replace(/\/+$/, "")}${rest}${search}`);
}

/**
 * The bootstrapper's loopback credential proxy (#1137). It holds each run's
 * real provider credential in memory and hands the run a token instead. A
 * call is forwarded only when its token is live, its path is on the route's
 * allowlist, and no spend hold covers the pipeline that minted it. The token
 * is swapped for the real credential on the way out.
 */
export function createCredentialProxy(deps: CredentialProxyDeps): CredentialProxy {
  const grants = new Map<string, Grant>();
  const mintToken = deps.token ?? newToken;
  const sendHttp = deps.http ?? httpRequest;
  const sendHttps = deps.https ?? (httpsRequest as UpstreamRequest);
  const log = deps.log ?? (() => {});
  let port: number | null = null;

  const drop = (token: string): void => {
    const grant = grants.get(token);
    if (grant === undefined) return;
    grants.delete(token);
    for (const cut of grant.inflight) cut();
    grant.inflight.clear();
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const token = presentedToken(req.headers);
    const grant = token === null ? undefined : grants.get(token);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      refuse(
        res,
        400,
        "invalid_request_error",
        "Phoebe credential proxy: malformed request target",
      );
      req.resume();
      return;
    }
    const routed = routeOf(url.pathname);
    if (grant === undefined || (routed !== null && routed.route !== grant.route)) {
      refuse(res, 401, "authentication_error", "Phoebe credential proxy: unknown or revoked token");
      req.resume();
      return;
    }
    if (routed === null || !PROXY_ALLOWED_PATHS[routed.route].includes(routed.path)) {
      refuse(res, 404, "not_found_error", "Phoebe credential proxy: path not allowed");
      req.resume();
      return;
    }
    if (deps.held(grant.owner)) {
      refuse(
        res,
        403,
        "permission_error",
        "Phoebe credential proxy: a spend hold covers this pipeline",
      );
      req.resume();
      return;
    }

    let target: URL;
    try {
      target = upstreamUrl(grant.upstream, routed.route, routed.path, url.search);
    } catch {
      refuse(res, 502, "api_error", "Phoebe credential proxy: the upstream URL is not valid");
      req.resume();
      return;
    }
    if (target.protocol === "http:" && !LOOPBACK_HOSTS.has(target.hostname)) {
      refuse(
        res,
        502,
        "api_error",
        "Phoebe credential proxy: refusing to send a credential over plaintext http to a non-loopback upstream",
      );
      req.resume();
      return;
    }
    const headers = forwardedHeaders(req.headers, CLIENT_CREDENTIAL_HEADERS);
    headers[grant.header] =
      grant.header === "authorization" ? `Bearer ${grant.credential}` : grant.credential;

    const send = target.protocol === "https:" ? sendHttps : sendHttp;
    let upstream: ReturnType<UpstreamRequest>;
    try {
      upstream = send(target, { method: req.method ?? "GET", headers }, (answer) => {
        answer.on("error", () => res.destroy());
        res.writeHead(answer.statusCode ?? 502, forwardedHeaders(answer.headers, new Set()));
        answer.pipe(res);
      });
    } catch {
      refuse(res, 502, "api_error", "Phoebe credential proxy: the upstream request was not valid");
      req.resume();
      return;
    }
    const cut = (): void => {
      upstream.destroy();
      res.destroy();
    };
    grant.inflight.add(cut);
    res.on("close", () => {
      grant.inflight.delete(cut);
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.on("error", (error) => {
      if (res.destroyed) return;
      log(`[phoebe] credential proxy: upstream ${target.host} failed — ${error.message}`);
      refuse(res, 502, "api_error", "Phoebe credential proxy: the upstream did not answer");
    });
    req.on("error", () => upstream.destroy());
    res.on("error", () => upstream.destroy());
    req.pipe(upstream);
  };

  const server: Server = createServer(handle);
  server.on("clientError", (_error, socket) => socket.destroy());

  return {
    listen() {
      return new Promise<number>((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", onError);
          server.unref();
          port = (server.address() as AddressInfo).port;
          resolve(port);
        });
      });
    },
    baseUrl: () => (port === null ? null : `http://127.0.0.1:${port}`),
    mint(owner, request) {
      const base = port === null ? null : `http://127.0.0.1:${port}`;
      if (base === null) throw new Error("the credential proxy is not listening");
      const token = mintToken();
      grants.set(token, { ...request, owner, inflight: new Set() });
      return { token, baseUrl: base };
    },
    revoke(owner, token) {
      if (grants.get(token)?.owner !== owner) return false;
      drop(token);
      return true;
    },
    revokeOwner(owner) {
      let count = 0;
      for (const [token, grant] of grants) {
        if (grant.owner !== owner) continue;
        drop(token);
        count += 1;
      }
      return count;
    },
    live: () => grants.size,
    close() {
      for (const token of grants.keys()) drop(token);
      port = null;
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
