import type { ProviderName } from "../config-schema.ts";
import {
  OTHER_TOOL_CALLS,
  TOOL_CALL_NAMES_MAX,
  type AgentRunUsage,
  type CostBasis,
} from "../contracts/unit-record.ts";
import type { UsageMeter } from "./types.ts";

/** A run nobody metered: every figure unknown, and so not complete. */
export function noUsage(): AgentRunUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
    turns: null,
    providerDurationMs: null,
    stopReason: null,
    reportedModels: [],
    usageComplete: false,
    toolCalls: {},
  };
}

/** What a resumed run repeats when its figures are its own: nothing, and that is certain. */
export function nothingRepeated(): AgentRunUsage {
  return { ...noUsage(), usageComplete: true };
}

/** Whether an ACP turn ended by itself, so every model call it made has finished. */
export function turnEnded(stopReason: string | null): boolean {
  return stopReason !== null && stopReason !== "cancelled";
}

/**
 * Count one tool call by name. The first {@link TOOL_CALL_NAMES_MAX} names
 * seen keep a key each, and every later name counts under `other`, so a run
 * that calls a hundred distinct MCP tools still writes a bounded record.
 */
export function countToolCall(counts: Record<string, number>, name: string): void {
  const bump = (key: string): void => {
    const current = Object.hasOwn(counts, key) ? (counts[key] ?? 0) : 0;
    Object.defineProperty(counts, key, {
      value: current + 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };
  if (Object.hasOwn(counts, name)) return bump(name);
  const named = Object.keys(counts).filter((key) => key !== OTHER_TOOL_CALLS).length;
  bump(named < TOOL_CALL_NAMES_MAX ? name : OTHER_TOOL_CALLS);
}

/** A JSON object nobody has checked the fields of. */
export type Json = Record<string, unknown>;

/** One line as a JSON object, or null when it is anything else. */
export function parseObject(line: string): Json | null {
  if (!line.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    return null;
  }
}

/** The value when it is a plain object, else null. */
export function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

/** The value when it is a finite number, else null. */
export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The value when it is a string with something in it, else null. */
export function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function sumField(rows: readonly Json[], field: string): number | null {
  let total: number | null = null;
  for (const row of rows) {
    const value = numberOrNull(row[field]);
    if (value !== null) total = (total ?? 0) + value;
  }
  return total;
}

function claudeStopReason(result: Json): string | null {
  const subtype = stringOrNull(result["subtype"]);
  if (subtype !== null && subtype !== "success") return subtype;
  return stringOrNull(result["stop_reason"]) ?? subtype;
}

/**
 * Claude Code's meter. The accounting comes from the terminal `result` line:
 * `modelUsage` and `total_cost_usd`, not `usage`, which counts the main loop
 * alone and leaves subagents out.
 *
 * A run killed before that line keeps what its `assistant` lines said. Several
 * lines share one `message.id` and repeat its usage, so they count once per
 * id. Their output count is a placeholder taken when the message opened, so
 * output, cost and turns stay unknown; input and cache tokens are a lower
 * bound.
 */
export function meterClaudeUsage(): UsageMeter {
  const toolCalls: Record<string, number> = {};
  const toolIds = new Set<string>();
  const messages = new Map<string, Json>();
  const models: string[] = [];
  let result: Json | null = null;

  const noteModel = (model: unknown): void => {
    if (typeof model === "string" && model !== "" && !models.includes(model)) models.push(model);
  };

  return {
    observe(line) {
      const obj = parseObject(line);
      if (obj === null) return;
      if (obj["type"] === "result") {
        result = obj;
        return;
      }
      if (obj["type"] !== "assistant") return;
      const message = asObject(obj["message"]);
      if (message === null) return;
      noteModel(message["model"]);
      const id = stringOrNull(message["id"]);
      const usage = asObject(message["usage"]);
      if (id !== null && usage !== null) messages.set(id, usage);
      const content = message["content"];
      if (!Array.isArray(content)) return;
      for (const block of content) {
        const tool = asObject(block);
        if (tool?.["type"] !== "tool_use") continue;
        const name = stringOrNull(tool["name"]);
        if (name === null) continue;
        const toolId = stringOrNull(tool["id"]);
        if (toolId !== null) {
          if (toolIds.has(toolId)) continue;
          toolIds.add(toolId);
        }
        countToolCall(toolCalls, name);
      }
    },

    read() {
      const tools = { ...toolCalls };
      if (result === null) {
        const rows = [...messages.values()];
        return {
          ...noUsage(),
          inputTokens: sumField(rows, "input_tokens"),
          cacheReadTokens: sumField(rows, "cache_read_input_tokens"),
          cacheWriteTokens: sumField(rows, "cache_creation_input_tokens"),
          reportedModels: [...models],
          toolCalls: tools,
        };
      }
      const modelUsage = asObject(result["modelUsage"]);
      const rows: Json[] = [];
      for (const row of Object.values(modelUsage ?? {})) {
        const usage = asObject(row);
        if (usage !== null) rows.push(usage);
      }
      const reported = modelUsage === null ? [] : Object.keys(modelUsage);
      return {
        inputTokens: sumField(rows, "inputTokens"),
        outputTokens: sumField(rows, "outputTokens"),
        cacheReadTokens: sumField(rows, "cacheReadInputTokens"),
        cacheWriteTokens: sumField(rows, "cacheCreationInputTokens"),
        reasoningTokens: sumField(rows, "thinkingTokens"),
        costUsd: numberOrNull(result["total_cost_usd"]),
        turns: numberOrNull(result["num_turns"]),
        providerDurationMs: numberOrNull(result["duration_ms"]),
        stopReason: claudeStopReason(result),
        reportedModels: reported.length > 0 ? reported : [...models],
        usageComplete: true,
        toolCalls: tools,
      };
    },
  };
}

/**
 * What a provider's cost figure is, read from the credential Phoebe put in its
 * agent's environment (`buildAgentEnv`), never from what the CLI says about
 * itself. Claude reports a list-price figure on every auth mode, so the basis
 * is the only thing that marks a subscription's figure as an estimate.
 *
 * Claude's own precedence decides: a bearer token or an API key is billed per
 * token; a subscription token, or no credential at all (the on-disk login,
 * docs/claude-subscription-auth.md Approach B), is a plan. Pi, OpenCode and
 * Antigravity sign in with a key and nothing else. Grok uses its login file
 * over a key, so its caller says whether the file is there. A provider that
 * reports no cost has no basis.
 */
export function costBasisFor(
  provider: ProviderName,
  agentEnv: Readonly<Record<string, string>>,
  hasLoginFile = false,
): CostBasis | null {
  if (provider === "pi" || provider === "opencode" || provider === "antigravity") return "api";
  const set = (key: string): boolean => (agentEnv[key] ?? "") !== "";
  if (provider === "grok") {
    return set("XAI_API_KEY") && !hasLoginFile ? "api" : "subscription-estimate";
  }
  if (provider !== "claude") return null;
  if (set("ANTHROPIC_AUTH_TOKEN") || set("ANTHROPIC_API_KEY")) return "api";
  return "subscription-estimate";
}

function cursorToolName(toolCall: Json): string | null {
  const fn = asObject(toolCall["function"]);
  if (fn !== null) return stringOrNull(fn["name"]);
  const key = Object.keys(toolCall)[0];
  if (key === undefined) return null;
  return stringOrNull(key.endsWith("ToolCall") ? key.slice(0, -"ToolCall".length) : key);
}

/**
 * Cursor's meter. Cursor writes a `type:"usage"` line after each model call
 * and may repeat the run's total as `usage` on its terminal `result` line,
 * which also carries `duration_ms`. Its `inputTokens` is already uncached. It
 * reports no cost and no stop reason beyond `subtype`, and names its model only
 * on the `init` line, by display name.
 *
 * The total on `result` wins when it is there; otherwise the per-call lines
 * are summed. A run killed before `result` keeps those per-call lines, less
 * any call still in flight. Turns are the model calls counted.
 *
 * Tool calls come from the top-level `tool_call` lines, once per `call_id`.
 * Cursor's `assistant` lines are not read for tools, so nothing counts twice.
 */
export function meterCursorUsage(): UsageMeter {
  const toolCalls: Record<string, number> = {};
  const callIds = new Set<string>();
  const modelCalls = new Map<string, Json>();
  let anonymousCalls = 0;
  let model: string | null = null;
  let result: Json | null = null;

  return {
    observe(line) {
      const obj = parseObject(line);
      if (obj === null) return;
      const type = obj["type"];
      if (type === "system" && obj["subtype"] === "init") {
        model = stringOrNull(obj["model"]) ?? model;
      } else if (type === "usage") {
        const usage = asObject(obj["usage"]);
        if (usage === null) return;
        const id = stringOrNull(obj["model_call_id"]) ?? `anonymous:${anonymousCalls++}`;
        modelCalls.set(id, usage);
      } else if (type === "result") {
        result = obj;
      } else if (type === "tool_call") {
        const toolCall = asObject(obj["tool_call"]);
        if (toolCall === null) return;
        const name = cursorToolName(toolCall);
        if (name === null) return;
        const callId = stringOrNull(obj["call_id"]);
        if (callId === null) {
          if (obj["subtype"] !== "started") return;
        } else {
          if (callIds.has(callId)) return;
          callIds.add(callId);
        }
        countToolCall(toolCalls, name);
      }
    },

    read() {
      const total = result === null ? null : asObject(result["usage"]);
      const rows = total !== null ? [total] : [...modelCalls.values()];
      return {
        ...noUsage(),
        inputTokens: sumField(rows, "inputTokens"),
        outputTokens: sumField(rows, "outputTokens"),
        cacheReadTokens: sumField(rows, "cacheReadTokens"),
        cacheWriteTokens: sumField(rows, "cacheWriteTokens"),
        reasoningTokens: sumField(rows, "reasoningTokens"),
        turns: modelCalls.size > 0 ? modelCalls.size : null,
        providerDurationMs: result === null ? null : numberOrNull(result["duration_ms"]),
        stopReason: result === null ? null : stringOrNull(result["subtype"]),
        reportedModels: model === null ? [] : [model],
        usageComplete: result !== null,
        toolCalls: { ...toolCalls },
      };
    },
  };
}

const CODEX_TOOL_ITEMS = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "collab_tool_call",
  "todo_list",
]);

/**
 * Codex's meter. `codex exec --json` reports usage only on `turn.completed`,
 * as the thread's running total, so the last one stands. Its `input_tokens`
 * counts cached tokens too; they are subtracted so `inputTokens` means uncached
 * input here as it does for Claude and Cursor. Codex reports no cost, duration,
 * turn count or model.
 *
 * A turn that failed, or a run killed mid-turn, writes no `turn.completed`, so
 * nothing about its tokens survives: its usage is `null` and incomplete.
 *
 * Tool calls are the tool items, once per item id, counted under the item type
 * or, for an MCP call, the tool's own name.
 */
export function meterCodexUsage(): UsageMeter {
  const toolCalls: Record<string, number> = {};
  const itemIds = new Set<string>();
  let usage: Json | null = null;
  let stopReason: string | null = null;

  return {
    observe(line) {
      const obj = parseObject(line);
      if (obj === null) return;
      const type = obj["type"];
      if (type === "turn.completed") {
        usage = asObject(obj["usage"]);
        stopReason = "completed";
      } else if (type === "turn.failed") {
        stopReason = "failed";
      } else if (type === "item.started" || type === "item.updated" || type === "item.completed") {
        const item = asObject(obj["item"]);
        const itemType = item === null ? null : stringOrNull(item["type"]);
        if (item === null || itemType === null || !CODEX_TOOL_ITEMS.has(itemType)) return;
        const id = stringOrNull(item["id"]);
        if (id === null) {
          if (type !== "item.completed") return;
        } else {
          if (itemIds.has(id)) return;
          itemIds.add(id);
        }
        const name =
          itemType === "mcp_tool_call" ? (stringOrNull(item["tool"]) ?? itemType) : itemType;
        countToolCall(toolCalls, name);
      }
    },

    read() {
      if (usage === null) return { ...noUsage(), stopReason, toolCalls: { ...toolCalls } };
      const input = numberOrNull(usage["input_tokens"]);
      const cached = numberOrNull(usage["cached_input_tokens"]);
      return {
        ...noUsage(),
        inputTokens: input === null ? null : Math.max(input - (cached ?? 0), 0),
        outputTokens: numberOrNull(usage["output_tokens"]),
        cacheReadTokens: cached,
        cacheWriteTokens: numberOrNull(usage["cache_write_input_tokens"]),
        reasoningTokens: numberOrNull(usage["reasoning_output_tokens"]),
        stopReason,
        usageComplete: true,
        toolCalls: { ...toolCalls },
      };
    },
  };
}

/**
 * Pi's meter. Pi reports usage on each assistant `message_end` and no total for
 * the run, so the messages are added up. `cost.total` is Pi's own figure, from
 * its price list. A resumed run's stream holds that run's messages alone.
 *
 * `agent_settled` is the line after which nothing more happens; `agent_end` can
 * be followed by a retry. A run killed before `agent_settled` keeps the
 * messages that ended.
 */
export function meterPiUsage(): UsageMeter {
  const toolCalls: Record<string, number> = {};
  const callIds = new Set<string>();
  const usages: Json[] = [];
  const costs: Json[] = [];
  const models: string[] = [];
  let turns = 0;
  let stopReason: string | null = null;
  let settled = false;

  return {
    observe(line) {
      const obj = parseObject(line);
      if (obj === null) return;
      const type = obj["type"];
      if (type === "agent_settled") {
        settled = true;
      } else if (type === "tool_execution_start") {
        const name = stringOrNull(obj["toolName"]);
        if (name === null) return;
        const id = stringOrNull(obj["toolCallId"]);
        if (id !== null) {
          if (callIds.has(id)) return;
          callIds.add(id);
        }
        countToolCall(toolCalls, name);
      } else if (type === "message_end") {
        const message = asObject(obj["message"]);
        if (message?.["role"] !== "assistant") return;
        turns += 1;
        stopReason = stringOrNull(message["stopReason"]);
        const model = stringOrNull(message["model"]);
        if (model !== null && !models.includes(model)) models.push(model);
        const usage = asObject(message["usage"]);
        if (usage === null) return;
        usages.push(usage);
        const cost = asObject(usage["cost"]);
        if (cost !== null) costs.push(cost);
      }
    },

    read() {
      return {
        ...noUsage(),
        inputTokens: sumField(usages, "input"),
        outputTokens: sumField(usages, "output"),
        cacheReadTokens: sumField(usages, "cacheRead"),
        cacheWriteTokens: sumField(usages, "cacheWrite"),
        reasoningTokens: sumField(usages, "reasoning"),
        costUsd: sumField(costs, "total"),
        turns: turns > 0 ? turns : null,
        stopReason,
        reportedModels: [...models],
        usageComplete: settled,
        toolCalls: { ...toolCalls },
      };
    },
  };
}

type AcpTurnReport = {
  readonly result: Json | null;
  readonly sessionCostUsd: number | null;
  readonly calledTools: boolean;
};

function meterAcpTurn(
  figuresOf: (report: AcpTurnReport) => Partial<AgentRunUsage>,
  mcpCaller?: string,
): UsageMeter {
  const toolCalls: Record<string, number> = {};
  const callIds = new Set<string>();
  let sessionCostUsd: number | null = null;
  let result: Json | null = null;

  return {
    observe(line) {
      const message = parseObject(line);
      if (message === null) return;
      const response = asObject(message["result"]);
      if (response !== null && stringOrNull(response["stopReason"]) !== null) {
        result = response;
        return;
      }
      const update = asObject(asObject(message["params"])?.["update"]);
      if (update === null) return;
      if (update["sessionUpdate"] === "usage_update") {
        const cost = asObject(update["cost"]);
        if (cost?.["currency"] === "USD") {
          sessionCostUsd = numberOrNull(cost["amount"]) ?? sessionCostUsd;
        }
        return;
      }
      const call = announcedToolCall(update, mcpCaller);
      if (call === null || callIds.has(call.id)) return;
      callIds.add(call.id);
      countToolCall(toolCalls, call.name);
    },

    read() {
      const stopReason = stringOrNull(result?.["stopReason"]);
      return {
        ...noUsage(),
        stopReason,
        usageComplete: turnEnded(stopReason),
        toolCalls: { ...toolCalls },
        ...figuresOf({ result, sessionCostUsd, calledTools: callIds.size > 0 }),
      };
    },
  };
}

/**
 * The meter for an agent on the Agent Client Protocol. The token counts and
 * the stop reason come from the `session/prompt` result, the only response
 * with a `stopReason`. The cost is the last `usage_update` in US dollars, and
 * it covers the session so far. The protocol has no field for turns, duration
 * or model.
 *
 * A turn that was cancelled reports on nothing the agent finished, so its usage
 * is incomplete, as it is for a run that ended with no prompt result. So is the
 * usage of a turn that called a tool, which takes more than one model call: the
 * protocol does not say whether the counts cover them all, and OpenCode's cover
 * only the last. `resultCoversTurn` is for an agent whose recorded runs show
 * that they do.
 *
 * Tool calls count once per `toolCallId`, under the title the agent first
 * announced. OpenCode later retitles a shell call with its command.
 *
 * The driver feeds it only what arrives after the prompt, so a history the
 * agent replays when it reopens a session is not counted again.
 */
export function meterAcpUsage({ resultCoversTurn = false } = {}): UsageMeter {
  return meterAcpTurn(({ result, sessionCostUsd, calledTools }) => {
    const usage = asObject(result?.["usage"]);
    return {
      inputTokens: numberOrNull(usage?.["inputTokens"]),
      outputTokens: numberOrNull(usage?.["outputTokens"]),
      cacheReadTokens: numberOrNull(usage?.["cachedReadTokens"]),
      cacheWriteTokens: numberOrNull(usage?.["cachedWriteTokens"]),
      reasoningTokens: numberOrNull(usage?.["thoughtTokens"]),
      costUsd: sessionCostUsd,
      ...(calledTools && !resultCoversTurn ? { usageComplete: false } : {}),
    };
  });
}

const GROK_TICKS_PER_USD = 10_000_000_000;

/**
 * Grok's meter, which differs from {@link meterAcpUsage} in where the figures
 * are. The turn's usage is in the prompt result's `_meta.usage`. The token
 * fields directly under `_meta` do not cover the whole turn, so they are not
 * read. `inputTokens` counts cached tokens too; they are subtracted so it means
 * uncached input here as it does for the other providers.
 *
 * Grok leaves `costUsdTicks` out when it does not know the whole cost, and sets
 * `usageIsIncomplete` when it may have missed a model call. Every figure covers
 * one prompt, so a resumed run repeats nothing of the earlier one.
 */
export function meterGrokUsage(): UsageMeter {
  return meterAcpTurn(({ result }) => {
    const usage = asObject(asObject(result?.["_meta"])?.["usage"]);
    const input = numberOrNull(usage?.["inputTokens"]);
    const cached = numberOrNull(usage?.["cachedReadTokens"]);
    const ticks = numberOrNull(usage?.["costUsdTicks"]);
    return {
      inputTokens: input === null ? null : Math.max(input - (cached ?? 0), 0),
      outputTokens: numberOrNull(usage?.["outputTokens"]),
      cacheReadTokens: cached,
      cacheWriteTokens: numberOrNull(usage?.["cacheCreationTokens"]),
      reasoningTokens: numberOrNull(usage?.["reasoningTokens"]),
      costUsd: ticks === null ? null : ticks / GROK_TICKS_PER_USD,
      ...(usage?.["usageIsIncomplete"] === true ? { usageComplete: false } : {}),
    };
  }, GROK_MCP_CALLER);
}

/**
 * The title Grok gives every MCP tool call. The tool it calls is named in the
 * call's `rawInput.tool_name`.
 */
export const GROK_MCP_CALLER = "use_tool";

/**
 * The tool call an ACP `tool_call` update announces, under the title it was
 * first given. `mcpCaller` is the title of the one tool an agent calls every MCP
 * tool through, and such a call goes under the name of the tool it calls.
 */
export function announcedToolCall(
  update: Json,
  mcpCaller?: string,
): { id: string; name: string } | null {
  if (update["sessionUpdate"] !== "tool_call") return null;
  const id = stringOrNull(update["toolCallId"]);
  const title = stringOrNull(update["title"]);
  if (id === null || title === null) return null;
  const called =
    title === mcpCaller ? stringOrNull(asObject(update["rawInput"])?.["tool_name"]) : null;
  return { id, name: called ?? title };
}
