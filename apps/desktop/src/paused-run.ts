import type { PausedListResponse, PausedVerbResponse } from "phoebe-agent/contracts";
import {
  runCompose,
  type CommandRunner,
  type DeploymentCompose,
} from "../../../src/deployment-compose.ts";
import { BridgeRefusal } from "./channels.ts";
import { PHOEBE_SERVICE } from "./container-read.ts";

/** One ask of the paused-unit verbs, as the bridge carries it. */
export type PausedAsk =
  | { verb: "list" }
  | { verb: "answer"; questionId: string; text: string }
  | { verb: "cancel"; questionId: string };

const VERB_WORD = { list: "paused", answer: "answer", cancel: "cancel-paused" } as const;

/**
 * The compose args for one ask. The id and the answer follow `--`, so an
 * answer that starts with a dash is still an answer. `-T` because there is no
 * TTY behind a window.
 */
export function pausedExecArgs(ask: PausedAsk): string[] {
  const args = ["exec", "-T", PHOEBE_SERVICE, "phoebe", VERB_WORD[ask.verb], "--json"];
  if (ask.verb === "answer") args.push("--", ask.questionId, ask.text);
  if (ask.verb === "cancel") args.push("--", ask.questionId);
  return args;
}

/**
 * Exec `phoebe paused --json` and read the list it printed. Null when the
 * container's phoebe-agent is too old to know the verb.
 */
export async function readContainerPaused(opts: {
  deployment: DeploymentCompose;
  runner?: CommandRunner;
}): Promise<PausedListResponse | null> {
  const body = await execJson({ ...opts, ask: { verb: "list" } });
  if (body === TOO_OLD) return null;
  if (!isPausedList(body)) throw unknown("the container printed JSON that is not a paused list");
  return body;
}

/**
 * Exec `phoebe answer` or `phoebe cancel-paused` with `--json`. The verb exits
 * 1 on a conflict, a refusal or an unavailable pipeline and still prints its
 * answer, so the exit code is not read: the JSON is the answer. Null when the
 * container's phoebe-agent is too old to know the verb.
 */
export async function runContainerPausedVerb(opts: {
  deployment: DeploymentCompose;
  ask: Exclude<PausedAsk, { verb: "list" }>;
  runner?: CommandRunner;
}): Promise<PausedVerbResponse | null> {
  const body = await execJson(opts);
  if (body === TOO_OLD) return null;
  if (!isVerbResponse(body)) {
    throw unknown("the container printed JSON that is not a paused-unit answer");
  }
  return body;
}

const TOO_OLD = Symbol("too-old");

const UNKNOWN_VERB = /Unknown command `(paused|answer|cancel-paused)`/;

async function execJson(opts: {
  deployment: DeploymentCompose;
  ask: PausedAsk;
  runner?: CommandRunner;
}): Promise<unknown> {
  let result;
  try {
    result = await runCompose({
      deployment: opts.deployment,
      args: pausedExecArgs(opts.ask),
      ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    });
  } catch (error) {
    throw unknown(firstLine(error instanceof Error ? error.message : String(error)));
  }
  const parsed = parseJson(result.stdout);
  if (parsed !== undefined) return parsed;
  if (UNKNOWN_VERB.test(`${result.stderr}\n${result.stdout}`)) return TOO_OLD;
  if (result.code === 0) throw unknown("the container did not print its answer as JSON");
  throw unknown(firstLine(result.stderr || result.stdout));
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPausedList(body: unknown): body is PausedListResponse {
  return (
    isObject(body) &&
    Array.isArray(body["paused"]) &&
    body["paused"].every(
      (row) =>
        isObject(row) &&
        typeof row["questionId"] === "string" &&
        typeof row["question"] === "string" &&
        Array.isArray(row["choices"]),
    )
  );
}

function isVerbResponse(body: unknown): body is PausedVerbResponse {
  return (
    isObject(body) &&
    typeof body["outcome"] === "string" &&
    typeof body["questionId"] === "string" &&
    typeof body["detail"] === "string"
  );
}

function unknown(message: string): BridgeRefusal {
  return new BridgeRefusal({ code: "unknown", message });
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  const said = line.replace(/^\[phoebe\]\s*/, "");
  return said.length > 0 ? said : "the container did not say why";
}
