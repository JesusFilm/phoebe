import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CellPaused, DeploymentReport } from "../src/contracts/deployment.ts";
import type {
  PausedListResponse,
  PausedUnitRow,
  PausedVerbResponse,
  WakeResponse,
} from "../src/contracts/remote-protocol.ts";
import { CONFIG_DEFAULTS } from "../src/config-schema.ts";
import { parseDurationMs } from "../src/duration.ts";
import { derivePaths } from "../src/paths.ts";
import { listPausedStates, type PausedUnitState } from "../src/paused-unit.ts";
import {
  PAUSED_VERB,
  parsePausedVerbReply,
  type PausedVerbAsk,
  type PausedVerbRequestMessage,
  type PausedVerbResult,
} from "../src/paused-verbs.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import { watchDrop, type DropWatcher } from "./file-drop.ts";
import type { SupervisedPipeline } from "./pipelines.ts";
import type { WakeAsk } from "./wake.ts";

/** How long a pipeline gets to answer an ask before the asker is told it did not. */
export const PAUSED_VERB_REPLY_MS = 30_000;

/** Where `phoebe paused`, `phoebe answer` and `phoebe cancel-paused` ask, and where the answer lands. */
export function pausedDropDir(dataBase: string): string {
  return join(dataBase, "state", "paused");
}
export function pausedAckDir(dataBase: string): string {
  return join(dataBase, "state", "paused-ack");
}

/** One ask to answer a paused unit. `by` is who answered: the session's name, or `shell`. */
export type PausedAnswerAsk = { questionId: string; text: string; by: string };

/** One ask to cancel a paused unit. */
export type PausedCancelAsk = { questionId: string; by: string };

export type PausedRouter = {
  /** A pipeline's child spawned: asks for its paused units go here now. Call once per spawn. */
  attach: (pipeline: SupervisedPipeline, child: BrokerChild) => void;
  /** Every unit waiting for an answer, across tenants and pipelines, oldest question first. */
  list: () => PausedListResponse;
  /** Answer one, then wake its pipeline. Never rejects. */
  answer: (ask: PausedAnswerAsk) => Promise<PausedVerbResponse>;
  /** Cancel one. Never rejects. */
  cancel: (ask: PausedCancelAsk) => Promise<PausedVerbResponse>;
};

type Place = { id: string; tenant: string; pipeline: string; stateDir: string };

type Entry = { pipeline: SupervisedPipeline; child: BrokerChild | null };

type Pending = {
  resolve: (result: PausedVerbResult) => void;
  timer: { cancel: () => void };
  child: BrokerChild;
};

export type PausedRouterDeps = {
  dataBase: string;
  /** The report as last written: the cells whose paused units are listed. */
  report: () => DeploymentReport | null;
  /** Wake pipelines; an answer wakes its own with source `answer`. */
  wake: (ask: WakeAsk) => WakeResponse;
  /** Something on disk moved: the report should be built again. */
  onChange?: () => void;
  readPaused?: (stateDir: string, pipeline: string) => PausedUnitState[];
  replyWithinMs?: number;
  setTimer?: (ms: number, fn: () => void) => { cancel: () => void };
  newId?: () => string;
  log?: (line: string) => void;
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_MAX_PAUSE_AGE_MS = parseDurationMs(CONFIG_DEFAULTS.maxPauseAge) ?? 0;

/** The page on GitHub an issue or PR of `tenant` lives at. */
export function targetUrl(tenant: string, type: "issue" | "pr", number: number): string {
  return `https://github.com/${tenant}/${type === "pr" ? "pull" : "issues"}/${number}`;
}

/** One paused unit as the list shows it. */
export function pausedRowOf(tenant: string, state: PausedUnitState): PausedUnitRow {
  const target = state.target;
  return {
    questionId: state.question.id,
    tenant,
    pipeline: state.pipeline,
    kind: state.unit.kind,
    unit: state.unit.id,
    target:
      target === null
        ? null
        : {
            type: target.objectType,
            number: target.id,
            title: state.targetTitle ?? null,
            url: targetUrl(tenant, target.objectType, target.id),
          },
    question: state.question.question,
    ...(state.question.context !== null ? { context: state.question.context } : {}),
    choices: state.question.choices,
    allowFreeform: state.question.allowFreeform,
    askedAt: state.askedAt,
    expiresAt:
      state.expiresAt ??
      new Date(Date.parse(state.askedAt) + DEFAULT_MAX_PAUSE_AGE_MS).toISOString(),
    questionIndex: state.questionCount,
    maxQuestionsPerUnit: state.maxQuestionsPerUnit ?? CONFIG_DEFAULTS.maxQuestionsPerUnit,
  };
}

/** A cell's `paused` block: the units that still wait, not the ones answered and resuming. */
export function summarizePaused(states: readonly PausedUnitState[]): CellPaused {
  const asked = states
    .filter((state) => state.answer === null)
    .map((state) => state.askedAt)
    .sort();
  return {
    count: asked.length,
    oldestAskedAt: asked[0] ?? null,
    newestAskedAt: asked.at(-1) ?? null,
  };
}

/** A pipeline's paused units, or none when they cannot be read. */
export function readPausedQuietly(stateDir: string, pipeline: string): PausedUnitState[] {
  try {
    return listPausedStates(stateDir, pipeline);
  } catch {
    return [];
  }
}

export function createPausedRouter(deps: PausedRouterDeps): PausedRouter {
  const readPaused = deps.readPaused ?? readPausedQuietly;
  const replyWithinMs = deps.replyWithinMs ?? PAUSED_VERB_REPLY_MS;
  const log = deps.log ?? (() => {});
  const newId = deps.newId ?? (() => `pv_${Math.random().toString(36).slice(2, 12)}`);
  const setTimer =
    deps.setTimer ??
    ((ms: number, fn: () => void) => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return { cancel: () => clearTimeout(handle) };
    });
  const entries = new Map<string, Entry>();
  const pending = new Map<string, Pending>();

  const stateDirOf = (slug: string | null): string | null =>
    slug === null ? null : derivePaths(slug, deps.dataBase).stateDir;

  const places = (): Place[] => {
    const out: Place[] = [];
    const seen = new Set<string>();
    for (const cell of deps.report()?.fleet.cells ?? []) {
      const slug = cell.tenant.slug ?? entries.get(cell.id)?.pipeline.tenant.slug ?? null;
      const stateDir = stateDirOf(slug);
      if (slug === null || stateDir === null) continue;
      seen.add(cell.id);
      out.push({ id: cell.id, tenant: slug, pipeline: cell.pipeline, stateDir });
    }
    for (const [id, entry] of entries) {
      if (seen.has(id)) continue;
      const slug = entry.pipeline.tenant.slug;
      const stateDir = stateDirOf(slug);
      if (slug === null || stateDir === null) continue;
      out.push({ id, tenant: slug, pipeline: entry.pipeline.pipeline.name, stateDir });
    }
    return out;
  };

  const locate = (questionId: string): { place: Place; state: PausedUnitState } | null => {
    for (const place of places()) {
      const state = readPaused(place.stateDir, place.pipeline).find(
        (candidate) => candidate.question.id === questionId,
      );
      if (state !== undefined) return { place, state };
    }
    return null;
  };

  const settle = (requestId: string, result: PausedVerbResult): void => {
    const waiting = pending.get(requestId);
    if (waiting === undefined) return;
    pending.delete(requestId);
    waiting.timer.cancel();
    waiting.resolve(result);
  };

  const ask = (place: Place, verb: PausedVerbAsk): Promise<PausedVerbResult> => {
    const child = entries.get(place.id)?.child ?? null;
    const name = `${place.tenant}:${place.pipeline}`;
    if (child === null || child.send === undefined) {
      return Promise.resolve({
        outcome: "unavailable",
        detail: `${name} is not running, so its paused units cannot be changed now`,
      });
    }
    const send = child.send.bind(child);
    return new Promise((resolve) => {
      const requestId = newId();
      const timer = setTimer(replyWithinMs, () =>
        settle(requestId, {
          outcome: "unavailable",
          detail: `${name} did not answer within ${Math.round(replyWithinMs / 1000)} s`,
        }),
      );
      pending.set(requestId, { resolve, timer, child });
      const message: PausedVerbRequestMessage = { type: PAUSED_VERB, requestId, ask: verb };
      try {
        send(message, (error) => {
          if (error) {
            settle(requestId, {
              outcome: "unavailable",
              detail: `${name} could not be reached: ${describe(error)}`,
            });
          }
        });
      } catch (error) {
        settle(requestId, {
          outcome: "unavailable",
          detail: `${name} could not be reached: ${describe(error)}`,
        });
      }
    });
  };

  const changed = (): void => {
    try {
      deps.onChange?.();
    } catch {}
  };

  const run = async (
    questionId: string,
    verb: PausedVerbAsk,
  ): Promise<{ response: PausedVerbResponse; place: Place | null }> => {
    const found = locate(questionId);
    if (found === null) {
      return {
        place: null,
        response: {
          outcome: "not-found",
          questionId,
          detail: `no unit waits on question ${questionId}`,
        },
      };
    }
    const { place, state } = found;
    const where = { tenant: place.tenant, pipeline: place.pipeline };
    if (verb.verb === "answer" && state.answer !== null) {
      return {
        place,
        response: {
          outcome: "conflict",
          questionId,
          ...where,
          detail:
            `question ${questionId} was already answered` +
            `${state.answer.by !== null ? ` by ${state.answer.by}` : ""} at ${state.answer.answeredAt}`,
        },
      };
    }
    const result = await ask(place, verb);
    return { place, response: { ...result, questionId, ...where } };
  };

  return {
    attach(pipeline, child) {
      const entry: Entry = { pipeline, child };
      entries.set(pipeline.id, entry);
      child.on("message", (message) => {
        const reply = parsePausedVerbReply(message);
        if (reply === null) return;
        const waiting = pending.get(reply.requestId);
        if (waiting?.child !== child) return;
        settle(reply.requestId, reply.result);
      });
      child.on("exit", () => {
        if (entries.get(pipeline.id) === entry) entry.child = null;
        for (const [requestId, waiting] of pending) {
          if (waiting.child !== child) continue;
          settle(requestId, {
            outcome: "unavailable",
            detail: `${pipeline.pipeline.name} exited before it answered`,
          });
        }
      });
    },

    list() {
      const rows: PausedUnitRow[] = [];
      for (const place of places()) {
        for (const state of readPaused(place.stateDir, place.pipeline)) {
          if (state.answer !== null) continue;
          rows.push(pausedRowOf(place.tenant, state));
        }
      }
      rows.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
      return { paused: rows };
    },

    async answer(answer) {
      if (answer.text.trim() === "") {
        return { outcome: "refused", questionId: answer.questionId, detail: "the answer is empty" };
      }
      const { response, place } = await run(answer.questionId, {
        verb: "answer",
        questionId: answer.questionId,
        text: answer.text,
        by: answer.by,
      });
      const recorded =
        response.outcome === "answered" ||
        (response.outcome === "conflict" && response.winner !== undefined);
      if (place === null || !recorded) {
        log(
          `[phoebe] boot: ${answer.by} answered question ${answer.questionId} — ${response.outcome}.`,
        );
        return response;
      }
      changed();
      const wake = deps.wake({ tenant: place.tenant, pipeline: place.pipeline, source: "answer" });
      log(
        `[phoebe] boot: ${answer.by} answered question ${answer.questionId} on ` +
          `${place.tenant}:${place.pipeline} — ${response.outcome}; wake ${wake.outcome}.`,
      );
      return { ...response, wake };
    },

    async cancel(cancel) {
      const { response } = await run(cancel.questionId, {
        verb: "cancel",
        questionId: cancel.questionId,
        by: cancel.by,
      });
      if (response.outcome === "cancelled") changed();
      log(
        `[phoebe] boot: ${cancel.by} cancelled question ${cancel.questionId} — ${response.outcome}.`,
      );
      return response;
    },
  };
}

/** What `phoebe paused`, `phoebe answer` and `phoebe cancel-paused` drop. */
export type PausedDropAsk =
  | { verb: "list" }
  | { verb: "answer"; questionId: string; text: string }
  | { verb: "cancel"; questionId: string };

/** The drop file's ask, or null. */
export function parsePausedDropFile(raw: string): PausedDropAsk | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { verb, questionId, text } = parsed as Record<string, unknown>;
  if (verb === "list") return { verb };
  if (typeof questionId !== "string" || questionId.length === 0) return null;
  if (verb === "cancel") return { verb, questionId };
  if (verb === "answer" && typeof text === "string") return { verb, questionId, text };
  return null;
}

/** `POST /api/paused/:id/answer`'s body, checked: a `text` string and nothing else. */
export function parsePausedAnswerBody(body: unknown): { text: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "text")) return null;
  const text = record["text"];
  return typeof text === "string" ? { text } : null;
}

/**
 * Watch the paused drop. The ack is `ok` and the answer as JSON whatever the
 * outcome, so the shell prints the same answer the API returns.
 */
export function watchPausedDrop(opts: {
  dataBase: string;
  router: PausedRouter;
  log?: (line: string) => void;
  watch?: typeof watchDrop;
  mkdir?: (dir: string) => void;
}): DropWatcher {
  const dir = pausedDropDir(opts.dataBase);
  try {
    (opts.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true })))(dir);
  } catch (error) {
    opts.log?.(
      `[phoebe] boot: could not make ${dir} — ${describe(error)}. ` +
        "phoebe paused, answer and cancel-paused will go unanswered.",
    );
  }
  return (opts.watch ?? watchDrop)({
    dir,
    ackDir: pausedAckDir(opts.dataBase),
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    onFile: async ({ content }) => {
      const ask = parsePausedDropFile(content);
      if (ask === null) throw new Error("the drop file is not a paused-unit request");
      if (ask.verb === "list") return `ok ${JSON.stringify(opts.router.list())}`;
      const response =
        ask.verb === "answer"
          ? await opts.router.answer({ questionId: ask.questionId, text: ask.text, by: "shell" })
          : await opts.router.cancel({ questionId: ask.questionId, by: "shell" });
      return `ok ${JSON.stringify(response)}`;
    },
  });
}
