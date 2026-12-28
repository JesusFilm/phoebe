import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { NoticeEvent, ResolvedNotice } from "./config-schema.ts";
import type { UnitTarget } from "./github-client.ts";
import type { PausedQuestion } from "./paused-unit.ts";

/** The version of the body every notice carries as `v`. */
export const NOTICE_VERSION = 1;

/** How long one try waits for the receiver to answer. */
export const NOTICE_TRY_TIMEOUT_MS = 10_000;

/** The wait before each further try, so a notice gets one more try than this has entries. */
export const NOTICE_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000];

/** How long an engine that is stopping waits for the notices it has in flight. */
export const NOTICE_CLOSE_GRACE_MS = 5_000;

const LATE_TIMER_MS = 250;

/** The issue or pull request a notice is about. */
export type NoticeUnit = {
  type: UnitTarget["objectType"];
  number: number;
  /** `null` when GitHub could not be read. */
  title: string | null;
  url: string;
  author: string | null;
  assignees: readonly string[];
};

/** The question a `paused` notice carries. `id` is what the answer channels take. */
export type NoticeQuestion = {
  id: string;
  text: string;
  context: string | null;
  choices: readonly string[];
  allowFreeform: boolean;
};

/** What a notice says beyond which unit it is about: the question, or the reason. */
export type NoticeMessage =
  | { event: "paused"; question: NoticeQuestion }
  | { event: Exclude<NoticeEvent, "paused">; reason: string };

/** The JSON a notice sends, version 1. */
export type NoticeBody = {
  v: typeof NOTICE_VERSION;
  event: NoticeEvent;
  deliveryId: string;
  at: string;
  repo: string;
  kind: string;
  ref: string;
  unit: NoticeUnit | null;
  commentUrl: string | null;
  test?: true;
} & NoticeMessage;

/** One unit that started waiting for a person, as the engine reports it. */
export type NoticeAsk = {
  kind: string;
  ref: string;
  target: UnitTarget | null;
  commentUrl: string | null;
} & NoticeMessage;

/** The question of a paused unit, as a notice carries it. */
export function noticeQuestion(question: PausedQuestion): NoticeQuestion {
  const { id, question: text, context, choices, allowFreeform } = question;
  return { id, text, context, choices, allowFreeform };
}

/** One of Phoebe's comments as a notice's reason: its words, without its hidden markers. */
export function noticeReason(comment: string): string {
  return comment.replace(/^<!--\s*phoebe-.*?-->[ \t]*$/gim, "").trim();
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/** Why no notice can be sent with this environment, or `null` when one can. Never holds the value. */
export function noticeUrlProblem(
  notice: Pick<ResolvedNotice, "urlEnv">,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const raw = env[notice.urlEnv];
  if (!isSet(raw)) return `${notice.urlEnv} is not set`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${notice.urlEnv} is not a URL`;
  }
  if (url.protocol !== "https:") return `${notice.urlEnv} is not an https URL`;
  if (url.username !== "" || url.password !== "") {
    return `${notice.urlEnv} has a username or password in it, which cannot be sent`;
  }
  return null;
}

/** The secret this tenant's notices are signed with, or `null` while none is set. */
export function noticeSecret(
  notice: Pick<ResolvedNotice, "secretEnv">,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const secret = env[notice.secretEnv];
  return isSet(secret) ? secret : null;
}

/** The `X-Phoebe-Signature-256` value for `body` under `secret`, in the scheme GitHub's webhooks use. */
export function signNotice(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** Where a notice goes, and how its tries are made. */
export type NoticePost = {
  url: string;
  secret: string | null;
  body: NoticeBody;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
};

/** How a notice ended: whether a `2xx` came back, the last status or error, and the tries it took. */
export type NoticeResult = { ok: boolean; outcome: string; tries: number };

type TryResult = { ok: boolean; retry: boolean; outcome: string };

function deadlineIgnoringBlockedLoop(ms: number): { signal: AbortSignal; disarm: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const arm = (): void => {
    const dueAt = performance.now() + ms;
    timer = setTimeout(() => {
      if (performance.now() - dueAt > LATE_TIMER_MS) arm();
      else controller.abort();
    }, ms);
  };
  arm();
  return { signal: controller.signal, disarm: () => clearTimeout(timer) };
}

function describeNetworkError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : null;
  const code = cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? `network error (${code})`
    : "network error";
}

async function tryOnce(
  url: string,
  init: RequestInit,
  opts: { timeoutMs: number; fetchFn: typeof fetch; stop: AbortSignal },
): Promise<TryResult> {
  const timeout = deadlineIgnoringBlockedLoop(opts.timeoutMs);
  try {
    const response = await opts.fetchFn(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.any([timeout.signal, opts.stop]),
    });
    response.body?.cancel().catch(() => {});
    const { status } = response;
    return {
      ok: status >= 200 && status < 300,
      retry: status === 429 || status >= 500,
      outcome: `HTTP ${status}`,
    };
  } catch (error) {
    if (opts.stop.aborted) return { ok: false, retry: false, outcome: "the engine stopped" };
    return {
      ok: false,
      retry: true,
      outcome: timeout.signal.aborted
        ? `no answer within ${opts.timeoutMs / 1_000} s`
        : describeNetworkError(error),
    };
  } finally {
    timeout.disarm();
  }
}

/**
 * Send one notice, retrying a network error, a timeout, a `429` or a `5xx`.
 * Every try carries the same body, and so the same delivery id. Never rejects,
 * and what it returns never holds any part of the URL.
 */
export async function postNotice(post: NoticePost): Promise<NoticeResult> {
  const { url, secret, body } = post;
  const retryDelaysMs = post.retryDelaysMs ?? NOTICE_RETRY_DELAYS_MS;
  const stop = post.signal ?? new AbortController().signal;
  const text = JSON.stringify(body);
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Phoebe-Event": body.event,
      "X-Phoebe-Delivery": body.deliveryId,
      ...(secret !== null ? { "X-Phoebe-Signature-256": signNotice(secret, text) } : {}),
    },
    body: text,
  };
  const opts = {
    timeoutMs: post.timeoutMs ?? NOTICE_TRY_TIMEOUT_MS,
    fetchFn: post.fetchFn ?? fetch,
    stop,
  };
  for (let tries = 1; ; tries++) {
    const { ok, retry, outcome } = await tryOnce(url, init, opts);
    const wait = retryDelaysMs[tries - 1];
    if (ok || !retry || wait === undefined) return { ok, outcome, tries };
    try {
      await delay(wait, undefined, { signal: stop });
    } catch {
      return { ok, outcome: `${outcome}, then the engine stopped`, tries };
    }
  }
}

/** What GitHub says about the issue or pull request a notice is about. */
export type NoticeUnitFacts = {
  title: string;
  url: string;
  author: string | null;
  assignees: readonly string[];
};

/** The parts of a sender a test replaces. */
export type NoticeTransport = Pick<NoticePost, "fetchFn" | "retryDelaysMs" | "timeoutMs"> & {
  closeGraceMs?: number;
};

/** What a tenant's notices need: its settings, its environment and a way to read a unit. */
export type NoticeSenderDeps = {
  notice: ResolvedNotice;
  env: Readonly<Record<string, string | undefined>>;
  repo: string;
  readUnit: (number: number, signal: AbortSignal) => Promise<NoticeUnitFacts>;
  now: () => Date;
  log: (line: string) => void;
  transport?: NoticeTransport;
};

/** Sends one tenant's notices beside the engine's work, never in front of it. */
export type NoticeSender = {
  /** Send a notice in the background. Returns at once, and never throws. */
  send: (ask: NoticeAsk) => void;
  /** Give the notices in flight a short grace, then drop the rest. */
  close: () => Promise<void>;
};

/**
 * The sender for one tenant's `notice` block, or `null` when its URL variable
 * holds nothing a notice can be sent to, which is logged once.
 */
export function createNoticeSender(deps: NoticeSenderDeps): NoticeSender | null {
  const { notice, env, repo, transport = {} } = deps;
  const problem = noticeUrlProblem(notice, env);
  if (problem !== null) {
    deps.log(`The config has a \`notice\` block but ${problem}, so no notice is sent.`);
    return null;
  }
  const url = env[notice.urlEnv]!;
  const { closeGraceMs = NOTICE_CLOSE_GRACE_MS, ...tries } = transport;
  const stop = new AbortController();
  const inFlight = new Set<Promise<void>>();

  const describeUnit = async (target: UnitTarget): Promise<NoticeUnit> => {
    const unit = { type: target.objectType, number: target.id };
    const timeout = deadlineIgnoringBlockedLoop(NOTICE_TRY_TIMEOUT_MS);
    try {
      const signal = AbortSignal.any([stop.signal, timeout.signal]);
      const { title, url: page, author, assignees } = await deps.readUnit(target.id, signal);
      return { ...unit, title, url: page, author, assignees };
    } catch {
      const path = target.objectType === "pr" ? "pull" : "issues";
      return {
        ...unit,
        title: null,
        url: `https://github.com/${repo}/${path}/${target.id}`,
        author: null,
        assignees: [],
      };
    } finally {
      timeout.disarm();
    }
  };

  const deliver = async (ask: NoticeAsk): Promise<void> => {
    const { kind, ref, target, commentUrl, ...message } = ask;
    const deliveryId = randomUUID();
    const at = deps.now().toISOString();
    const { event, ...said } = message;
    const result = await postNotice({
      url,
      secret: noticeSecret(notice, env),
      body: {
        v: NOTICE_VERSION,
        event,
        deliveryId,
        at,
        repo,
        kind,
        ref,
        unit: target === null ? null : await describeUnit(target),
        commentUrl,
        ...said,
      } as NoticeBody,
      signal: stop.signal,
      ...tries,
    });
    if (result.ok) return;
    deps.log(
      `Could not send the ${event} notice for ${kind} ${ref} — ${result.outcome} ` +
        `(${result.tries} ${result.tries === 1 ? "try" : "tries"}).`,
    );
  };

  return {
    send(ask) {
      if (!notice.events.includes(ask.event)) return;
      const sent = deliver(ask)
        .catch(() => deps.log(`Could not send the ${ask.event} notice for ${ask.kind} ${ask.ref}.`))
        .finally(() => inFlight.delete(sent));
      inFlight.add(sent);
    },
    async close() {
      const settled = Promise.all(inFlight);
      const grace = new AbortController();
      await Promise.race([
        settled,
        delay(closeGraceMs, undefined, { signal: grace.signal }).catch(() => {}),
      ]);
      grace.abort();
      stop.abort();
      await settled;
    },
  };
}

/** The sample `paused` notice `phoebe notice test` sends, marked `"test": true`. */
export function sampleNotice(repo: string, now: Date): NoticeBody {
  return {
    v: NOTICE_VERSION,
    event: "paused",
    deliveryId: randomUUID(),
    at: now.toISOString(),
    repo,
    kind: "issues",
    ref: "issue:0",
    unit: {
      type: "issue",
      number: 0,
      title: "A sample notice",
      url: `https://github.com/${repo}/issues`,
      author: null,
      assignees: [],
    },
    commentUrl: null,
    test: true,
    question: {
      id: "test",
      text: "Did this notice arrive?",
      context: "`phoebe notice test` sent it. No unit is waiting, so there is nothing to answer.",
      choices: ["Yes", "No"],
      allowFreeform: true,
    },
  };
}
