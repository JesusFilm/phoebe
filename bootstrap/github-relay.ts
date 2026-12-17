import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WakeTarget } from "../src/contracts/remote-protocol.ts";
import {
  GITHUB_RELAY_DEFAULTS,
  isWorkKindName,
  readGithubRelayLeniently,
  type ResolvedGithubRelay,
  type WorkKindName,
} from "../src/config-schema.ts";
import type { WakeRouter } from "./wake.ts";

/** How long the relay client waits before redialling: doubling from the first to the cap. */
export const RELAY_BACKOFF = Object.freeze({ initialMs: 1_000, maxMs: 60_000 });

/**
 * A stream that sends nothing for this long is treated as dropped and
 * redialled. A relay sends a keepalive well inside it.
 */
export const RELAY_IDLE_TIMEOUT_MS = 120_000;

const REJECTION_LOG_GAP_MS = 60_000;

/** Which built-in kinds each GitHub event wakes. A custom kind wakes on every event. */
export const KINDS_BY_EVENT: ReadonlyMap<string, readonly WorkKindName[]> = new Map([
  ["issues", ["issues", "research"]],
  ["issue_comment", ["issues", "research", "reviews"]],
  ["pull_request", ["conflicts", "checks", "reviews"]],
  ["pull_request_review", ["reviews"]],
  ["pull_request_review_comment", ["reviews"]],
  ["check_suite", ["checks"]],
  ["workflow_run", ["checks"]],
]);

/** Whether a verified `event` should wake a pipeline that schedules `kind`. */
export function eventWakesKind(event: string, kind: string): boolean {
  if (!isWorkKindName(kind)) return true;
  return KINDS_BY_EVENT.get(event)?.includes(kind) ?? false;
}

/** One webhook delivery as the relay carried it: lower-cased headers, and the body's bytes. */
export type Delivery = { headers: Readonly<Record<string, string>>; body: Buffer };

const SMEE_META_KEYS = new Set(["body", "query", "timestamp"]);

function stringHeaders(source: Record<string, unknown>, skip: ReadonlySet<string>) {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (skip.has(key) || typeof value !== "string") continue;
    headers[key.toLowerCase()] = value;
  }
  return headers;
}

/**
 * Read one SSE `data` payload as a delivery, or null when it is not one (a
 * keepalive, a `ready` event). Two envelopes: the byte-exact
 * `{ headers, rawBodyBase64 }`, tried first, and Smee.io's flat one, whose
 * headers sit beside a parsed `body` that is signed as `JSON.stringify(body)`.
 */
export function parseEnvelope(data: string): Delivery | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record["rawBodyBase64"] === "string") {
    const headers = record["headers"];
    return {
      headers:
        typeof headers === "object" && headers !== null && !Array.isArray(headers)
          ? stringHeaders(headers as Record<string, unknown>, new Set())
          : {},
      body: Buffer.from(record["rawBodyBase64"], "base64"),
    };
  }
  if (!Object.hasOwn(record, "body")) return null;
  return {
    headers: stringHeaders(record, SMEE_META_KEYS),
    body: Buffer.from(JSON.stringify(record["body"]) ?? "", "utf8"),
  };
}

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;

/** Whether `header` is GitHub's `X-Hub-Signature-256` for `body` under `secret`, compared in constant time. */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (secret.length === 0 || header === undefined) return false;
  const match = SIGNATURE.exec(header.trim());
  if (match === null) return false;
  const given = Buffer.from(match[1] as string, "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The two facts a verified delivery is routed on, and nothing else of it:
 * `X-GitHub-Event` and `repository.full_name`. Null when either is missing.
 */
export function routingFacts(delivery: Delivery): { event: string; repo: string } | null {
  const event = delivery.headers["x-github-event"];
  if (event === undefined || event.length === 0) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(delivery.body.toString("utf8"));
  } catch {
    return null;
  }
  const repository = (payload as { repository?: unknown } | null)?.repository;
  const repo = (repository as { full_name?: unknown } | null | undefined)?.full_name;
  if (typeof repo !== "string" || repo.length === 0) return null;
  return { event, repo };
}

/**
 * Wake every running pipeline on `repo` that schedules a kind `event` wakes.
 * Each wake is a `webhook` wake, so the router's debounce and floor coalesce
 * a burst. Returns the targets asked.
 */
export function routeEvent(
  router: Pick<WakeRouter, "running" | "request">,
  event: string,
  repo: string,
): WakeTarget[] {
  const wanted = repo.toLowerCase();
  const targets = router
    .running()
    .filter(
      (pipeline) =>
        pipeline.repo?.toLowerCase() === wanted &&
        pipeline.kinds.some((kind) => eventWakesKind(event, kind)),
    )
    .map(({ tenant, pipeline }) => ({ tenant, pipeline }));
  for (const target of targets) router.request({ ...target, source: "webhook" });
  return targets;
}

/** One dispatched Server-Sent Event. */
export type SseEvent = { event: string; data: string };

/** A streaming `text/event-stream` parser: push decoded text, get each event as it completes. */
export function createSseParser(onEvent: (event: SseEvent) => void): {
  push: (text: string) => void;
} {
  let buffer = "";
  let data: string[] = [];
  let name = "";
  const line = (text: string): void => {
    if (text === "") {
      if (data.length > 0)
        onEvent({ event: name === "" ? "message" : name, data: data.join("\n") });
      data = [];
      name = "";
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") name = value;
  };
  return {
    push(text) {
      buffer += text;
      for (;;) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (match === null) return;
        if (match[0] === "\r" && match.index === buffer.length - 1) return;
        line(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    },
  };
}

/** Where the relay client stands. `waiting` is the backoff between two dials. */
export type RelayState = "connecting" | "connected" | "waiting";

/** What the relay client last recorded, for `phoebe doctor`. Never holds the URL or the secret. */
export type RelayStatus = {
  state: RelayState;
  /** When the client entered {@link RelayStatus.state}. */
  since: string;
  /** Dials that have failed since the last good connection. */
  failures: number;
  /** When the next dial is due, while waiting. */
  retryAt: string | null;
  /** Why the last connection ended or failed. */
  lastError: string | null;
  /** Deliveries whose signature verified. */
  accepted: number;
  /** Deliveries dropped for a missing or mismatched signature. */
  rejected: number;
  lastDeliveryAt: string | null;
  lastRejectedAt: string | null;
};

/** The relay's status file, beside the wake drop. */
export function relayStatusPath(dataBase: string): string {
  return join(dataBase, "state", "wake-relay.json");
}

/** Replace the status file atomically. */
export function writeRelayStatus(path: string, status: RelayStatus): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`);
  renameSync(tmp, path);
}

/** The status file, or null when there is none or it does not parse. */
export function readRelayStatus(path: string): RelayStatus | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as RelayStatus;
    return typeof parsed === "object" && parsed !== null && typeof parsed.state === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** A pending redial or idle deadline. */
export type RelayTimer = { cancel: () => void };

export type GithubRelayDeps = {
  url: string;
  secret: string;
  router: Pick<WakeRouter, "running" | "request">;
  fetchFn?: typeof fetch;
  now?: () => number;
  setTimer?: (ms: number, fn: () => void) => RelayTimer;
  onStatus?: (status: RelayStatus) => void;
  log?: (line: string) => void;
  idleTimeoutMs?: number;
};

export type GithubRelay = {
  status: () => RelayStatus;
  /** Close the stream and cancel any redial. */
  stop: () => void;
};

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
}

/** The delay before the redial that follows `failures` failed dials. */
export function backoffMs(failures: number): number {
  return Math.min(RELAY_BACKOFF.maxMs, RELAY_BACKOFF.initialMs * 2 ** Math.max(0, failures - 1));
}

/**
 * Dial the relay and keep dialling. Runs beside the pipelines and blocks
 * nothing: a pass waits on `pollIntervalMs` as it always did, and a delivery
 * only shortens that wait.
 */
export function startGithubRelay(deps: GithubRelayDeps): GithubRelay {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const idleTimeoutMs = deps.idleTimeoutMs ?? RELAY_IDLE_TIMEOUT_MS;
  const setTimer =
    deps.setTimer ??
    ((ms: number, fn: () => void): RelayTimer => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return { cancel: () => clearTimeout(handle) };
    });
  const iso = (): string => new Date(now()).toISOString();

  let status: RelayStatus = {
    state: "connecting",
    since: iso(),
    failures: 0,
    retryAt: null,
    lastError: null,
    accepted: 0,
    rejected: 0,
    lastDeliveryAt: null,
    lastRejectedAt: null,
  };
  let stopped = false;
  let controller: AbortController | null = null;
  let redial: RelayTimer | null = null;
  let lastRejectionLog = -Infinity;

  const publish = (patch: Partial<RelayStatus>): void => {
    const moved = patch.state !== undefined && patch.state !== status.state;
    status = { ...status, ...patch, ...(moved ? { since: iso() } : {}) };
    try {
      deps.onStatus?.(status);
    } catch {}
  };

  const deliver = (data: string): void => {
    const delivery = parseEnvelope(data);
    if (delivery === null) return;
    if (!verifySignature(deps.secret, delivery.body, delivery.headers["x-hub-signature-256"])) {
      publish({ rejected: status.rejected + 1, lastRejectedAt: iso() });
      if (now() - lastRejectionLog >= REJECTION_LOG_GAP_MS) {
        lastRejectionLog = now();
        log(
          `[phoebe] boot: dropped a relayed GitHub delivery with a missing or wrong ` +
            `X-Hub-Signature-256 (${status.rejected} so far). Does the webhook's secret match ` +
            `the one in the root .env?`,
        );
      }
      return;
    }
    publish({ accepted: status.accepted + 1, lastDeliveryAt: iso() });
    const facts = routingFacts(delivery);
    if (facts !== null) routeEvent(deps.router, facts.event, facts.repo);
  };

  const fail = (reason: string): void => {
    if (stopped) return;
    const failures = status.failures + 1;
    const delay = backoffMs(failures);
    publish({
      state: "waiting",
      failures,
      lastError: reason,
      retryAt: new Date(now() + delay).toISOString(),
    });
    if (failures === 1) {
      log(
        `[phoebe] boot: the GitHub webhook relay stream dropped — ${reason}. Redialling with ` +
          `backoff; pollIntervalMs paces every pipeline meanwhile.`,
      );
    }
    redial = setTimer(delay, () => {
      redial = null;
      void dial();
    });
  };

  const dial = async (): Promise<void> => {
    if (stopped) return;
    const abort = new AbortController();
    controller = abort;
    let idleReason: string | null = null;
    const idle: { timer: RelayTimer | null } = { timer: null };
    const armIdle = (): void => {
      idle.timer?.cancel();
      idle.timer = setTimer(idleTimeoutMs, () => {
        idleReason = `nothing arrived for ${Math.round(idleTimeoutMs / 1000)} s`;
        abort.abort();
      });
    };
    publish({ state: "connecting", retryAt: null });
    try {
      const response = await fetchFn(deps.url, {
        headers: { accept: "text/event-stream", "cache-control": "no-cache" },
        redirect: "error",
        signal: abort.signal,
      });
      if (!response.ok || response.body === null) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`the relay answered HTTP ${response.status}`);
      }
      const reconnected = status.failures > 0;
      publish({ state: "connected", failures: 0, lastError: null });
      if (reconnected) log("[phoebe] boot: the GitHub webhook relay stream is back.");
      const parser = createSseParser((event) => deliver(event.data));
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      armIdle();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle();
        parser.push(decoder.decode(value, { stream: true }));
      }
      throw new Error("the relay closed the stream");
    } catch (error) {
      fail(idleReason ?? describe(error));
    } finally {
      idle.timer?.cancel();
      if (controller === abort) controller = null;
    }
  };

  void dial();

  return {
    status: () => status,
    stop() {
      stopped = true;
      redial?.cancel();
      redial = null;
      controller?.abort();
    },
  };
}

/** Why a configured relay cannot start, or null when it can. Never echoes the values. */
export function relaySettingsProblem(
  relay: ResolvedGithubRelay,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const secret = env[relay.secretEnv] ?? "";
  const raw = env[relay.urlEnv] ?? "";
  if (raw.length === 0) return `${relay.urlEnv} is not set in the root .env`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${relay.urlEnv} is not a URL`;
  }
  if (url.protocol !== "https:") return `${relay.urlEnv} must be an https:// URL`;
  if (secret.length === 0) return `${relay.secretEnv} is not set in the root .env`;
  return null;
}

/**
 * The variables that carry the relay's URL and secret: the defaults, and
 * whatever the root config names instead. Scrubbed from every child's env.
 */
export function relayEnvKeys(rootConfig: unknown): string[] {
  const relay = readGithubRelayLeniently(rootConfig);
  return [
    ...new Set([
      GITHUB_RELAY_DEFAULTS.urlEnv,
      GITHUB_RELAY_DEFAULTS.secretEnv,
      ...(relay === null ? [] : [relay.urlEnv, relay.secretEnv]),
    ]),
  ];
}

/**
 * Start the relay the root config's `wake.githubRelay` asks for, or say why
 * not and start nothing. Clears a status file a previous boot left whenever
 * no relay starts, so doctor never reads a stream that is gone.
 */
export function startConfiguredRelay(opts: {
  rootConfig: unknown;
  env: Readonly<Record<string, string | undefined>>;
  dataBase: string;
  router: Pick<WakeRouter, "running" | "request">;
  log: (line: string) => void;
  start?: (deps: GithubRelayDeps) => GithubRelay;
}): GithubRelay | null {
  const path = relayStatusPath(opts.dataBase);
  const relay = readGithubRelayLeniently(opts.rootConfig);
  const problem = relay === null ? null : relaySettingsProblem(relay, opts.env);
  if (relay === null || problem !== null) {
    rmSync(path, { force: true });
    if (problem !== null) {
      opts.log(
        `[phoebe] boot: wake.githubRelay is configured but ${problem}, so no relay is dialled. ` +
          `pollIntervalMs paces every pipeline.`,
      );
    }
    return null;
  }
  const url = opts.env[relay.urlEnv] as string;
  opts.log(
    `[phoebe] boot: dialling the GitHub webhook relay at ${new URL(url).host} (outbound only).`,
  );
  return (opts.start ?? startGithubRelay)({
    url,
    secret: opts.env[relay.secretEnv] as string,
    router: opts.router,
    log: opts.log,
    onStatus: (status) => {
      try {
        writeRelayStatus(path, status);
      } catch (error) {
        opts.log(`[phoebe] boot: could not record the relay's state — ${describe(error)}.`);
      }
    },
  });
}
