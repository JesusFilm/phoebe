import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { SESSION_USAGE_TIMEOUT_MS, superviseAgent } from "./agent-process.ts";
import type { SessionUsage, SessionUsageRequest } from "./types.ts";
import { asObject, numberOrNull, parseObject, stringOrNull, type Json } from "./usage.ts";

/** Set on every OpenCode process, so that it stays on the version the image installed. */
export const OPENCODE_ENV = { OPENCODE_DISABLE_AUTOUPDATE: "1" } as const;

const SESSION_LOOKUP_VARIABLES = ["PATH", "HOME", "XDG_DATA_HOME", "OPENCODE_DB"] as const;

const SUBAGENT_TOOL = "task";

function sessionLookupEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const found: Record<string, string> = { ...OPENCODE_ENV };
  for (const name of SESSION_LOOKUP_VARIABLES) {
    const value = env[name];
    if (value !== undefined) found[name] = value;
  }
  return found;
}

function objectsIn(value: unknown): Json[] {
  if (!Array.isArray(value)) return [];
  return value.map(asObject).filter((entry) => entry !== null);
}

/**
 * The usage in what `opencode export` prints, or null when that is not a
 * session. The totals in `info` cover every model call of the session, and each
 * assistant message is one call. OpenCode's `input` leaves out cached tokens
 * and its `output` leaves out reasoning.
 *
 * A subagent runs in a session of its own, whose calls are in neither the
 * totals nor the messages, so a session that started one is incomplete.
 */
export function parseOpencodeExport(text: string): SessionUsage | null {
  const exported = parseObject(text.trim());
  const info = asObject(exported?.["info"]);
  const tokens = asObject(info?.["tokens"]);
  const cache = asObject(tokens?.["cache"]);
  const inputTokens = numberOrNull(tokens?.["input"]);
  const outputTokens = numberOrNull(tokens?.["output"]);
  const reasoningTokens = numberOrNull(tokens?.["reasoning"]);
  const cacheReadTokens = numberOrNull(cache?.["read"]);
  const cacheWriteTokens = numberOrNull(cache?.["write"]);
  const costUsd = numberOrNull(info?.["cost"]);
  if (
    !Array.isArray(exported?.["messages"]) ||
    inputTokens === null ||
    outputTokens === null ||
    reasoningTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null ||
    costUsd === null
  ) {
    return null;
  }
  const messages = objectsIn(exported["messages"]);
  const calls = messages.flatMap((message) => {
    const call = asObject(message["info"]);
    return call?.["role"] === "assistant" ? [call] : [];
  });
  const startedSubagent = messages
    .flatMap((message) => objectsIn(message["parts"]))
    .some((part) => part["type"] === "tool" && part["tool"] === SUBAGENT_TOOL);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    turns: calls.length,
    reportedModels: [...new Set(calls.flatMap((call) => stringOrNull(call["modelID"]) ?? []))],
    usageComplete: !startedSubagent,
  };
}

function lastLineOf(text: string): string {
  return stripVTControlCharacters(text).trim().split("\n").at(-1)?.trim() ?? "";
}

/**
 * Reads a session's usage from `opencode export <session id>`, which makes no
 * model call and gets no key. It runs outside the worktree, where it would load
 * the repository's own OpenCode plugins, and it prints to a file, because
 * OpenCode 1.19.6 exits before a pipe has taken a long session.
 */
export async function readOpencodeSessionUsage(
  request: SessionUsageRequest,
): Promise<SessionUsage> {
  const lines: string[] = [];
  let stderr = "";
  const command = superviseAgent(
    {
      cwd: tmpdir(),
      ...(request.spawn !== undefined ? { spawn: request.spawn } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    },
    {
      file: "opencode",
      args: ["export", request.sessionId],
      env: sessionLookupEnv(request.env),
      stdout: "file",
      onStart: (child) => child.end(),
      onLine: (line) => lines.push(line),
      onStderr: (text) => {
        stderr += text;
      },
      result: (code) => ({
        exitCode: code ?? 1,
        resultText: lines.join("\n"),
        sessionId: request.sessionId,
      }),
      cleanup: () => {},
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    command.stop();
  }, SESSION_USAGE_TIMEOUT_MS);
  const { exitCode, resultText } = await command.done.finally(() => clearTimeout(timer));
  if (timedOut) {
    throw new Error(`opencode export took more than ${SESSION_USAGE_TIMEOUT_MS / 1000} seconds`);
  }
  if (request.signal?.aborted) throw new Error("opencode export was stopped");
  if (exitCode !== 0) {
    throw new Error(`opencode export exited with status ${exitCode}: ${lastLineOf(stderr)}`);
  }
  const usage = parseOpencodeExport(resultText);
  if (usage === null) throw new Error("opencode export did not print a session");
  return usage;
}
