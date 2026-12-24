import type { WorkKindGitHub } from "../work-kinds/definition.ts";

/** The most text one unit tool hands back: 32 KiB, measured in UTF-8 bytes. */
export const UNIT_TOOL_TEXT_CAP_BYTES = 32 * 1024;

/** Deadline for a tool that only reads. */
export const UNIT_TOOL_READ_TIMEOUT_MS = 30_000;

/** Deadline for a tool that fetches a check log. */
export const UNIT_TOOL_LOG_TIMEOUT_MS = 60_000;

/** Deadline for a tool that writes to GitHub. */
export const UNIT_TOOL_WRITE_TIMEOUT_MS = 45_000;

/** The longest deadline a tool may ask for: the CLIs give up on a call after 60 s. */
export const UNIT_TOOL_MAX_TIMEOUT_MS = 60_000;

/** A plain JSON Schema fragment, as MCP's `inputSchema` carries it. */
export type JsonSchema = {
  readonly type?: "object" | "string" | "number" | "integer" | "boolean" | "array" | "null";
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly enum?: readonly unknown[];
  readonly additionalProperties?: boolean;
  readonly [keyword: string]: unknown;
};

/** The tool's `inputSchema`: MCP requires an object at the top level. */
export type UnitToolInputSchema = JsonSchema & { readonly type: "object" };

/** The GitHub object a unit tool is bound to, fixed by the engine per run. */
export type UnitToolTarget = { readonly objectType: "issue" | "pr"; readonly id: number };

/**
 * What the engine tells a tool handler about the run that called it. Every
 * field is bound server-side from the running unit, never read from the
 * agent's arguments.
 */
export type UnitToolContext = {
  /** `owner/name` of the tenant's repository. */
  readonly repo: string;
  readonly pipeline: string;
  readonly kind: string;
  /** The unit's `ref`. */
  readonly ref: string;
  /** The unit's GitHub target, or `null` for a unit that declares none. */
  readonly target: UnitToolTarget | null;
  /** The engine's environment, credentials included: a handler runs in the engine, not the agent. */
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** The GitHub helpers a kind's `run` has on `ctx.github`, with a fresh cycle cache per agent run. */
  readonly github: WorkKindGitHub;
  /** Fires at the tool's deadline or when the unit's run ends. */
  readonly signal: AbortSignal;
  /** Log a line under the unit's prefix. */
  log(message: string): void;
};

/**
 * What a handler returns to end its call by pausing the unit on a question for
 * a person, as `ask_human` does. It works only where `ask_human` is offered: a
 * pausable kind, on a provider that can resume a session. Anywhere else the
 * call fails and the agent reads why.
 */
export type UnitToolPause = {
  readonly pause: {
    /** The question, written for a person. */
    readonly question: string;
    /** What the person needs to know to answer. */
    readonly context?: string;
    /** Up to five answers to pick from. */
    readonly choices?: readonly string[];
    /** Whether an answer outside the choices is accepted. Defaults to true. */
    readonly allowFreeform?: boolean;
    /**
     * Anything the kind's `onAnswer` needs back, kept with the paused unit
     * across a restart. It must be plain JSON, or the call fails.
     */
    readonly data?: unknown;
  };
};

/** Whether a handler's return value asks to pause the unit. */
export function isUnitToolPause(result: unknown): result is UnitToolPause {
  if (typeof result !== "object" || result === null) return false;
  const pause = (result as Partial<UnitToolPause>).pause;
  return typeof pause === "object" && pause !== null;
}

/**
 * One unit tool: an MCP tool the engine serves to a single agent run, bound to
 * that run's unit. A custom kind registers its own through `mcpTools` on its
 * definition or on `ctx.agent.run`, with no schema library: `inputSchema` is
 * plain JSON Schema and `handler` gets the arguments already checked against it.
 */
export type UnitToolDefinition = {
  /** Lowercase letters, digits and `_`, starting with a letter. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: UnitToolInputSchema;
  /** The handler's deadline in ms, at most 60 000. Defaults to the 45 s write deadline. */
  readonly timeoutMs?: number;
  /**
   * The text the agent reads back. A thrown error reaches the agent as a
   * failed call carrying the error's message. Text over 32 KiB is cut. A
   * {@link UnitToolPause} pauses the unit instead.
   */
  handler(
    args: Record<string, unknown>,
    ctx: UnitToolContext,
  ): string | UnitToolPause | Promise<string | UnitToolPause>;
};

/**
 * Thrown by a handler that turns a call away on a guardrail rather than
 * failing at it. The server logs it as a refusal, and the agent reads the
 * message as the reason.
 */
export class UnitToolRefusal extends Error {
  override readonly name = "UnitToolRefusal";
}

/**
 * A built-in tool may also cut its text from the head, keeping the tail, as a
 * log wants. One that `endsRun` locks the run's token once it succeeds, so the
 * agent can make no further call, and tells the session's owner to stop the run.
 */
export type ServedUnitTool = UnitToolDefinition & {
  readonly truncate?: "head" | "tail";
  readonly endsRun?: true;
};

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const TRUNCATION_NOTE = (dropped: number, where: "start" | "end"): string =>
  `[phoebe: ${dropped} bytes cut from the ${where} to fit the ${UNIT_TOOL_TEXT_CAP_BYTES}-byte limit]`;

/**
 * Cut `text` to the 32 KiB cap. `head` keeps the start, the default for any
 * read. `tail` keeps the end, for a log whose failure sits at the bottom.
 */
export function capToolText(text: string, keep: "head" | "tail" = "head"): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= UNIT_TOOL_TEXT_CAP_BYTES) return text;
  const room = UNIT_TOOL_TEXT_CAP_BYTES - 128;
  const dropped = bytes.length - room;
  if (keep === "tail") {
    const kept = bytes
      .subarray(bytes.length - room)
      .toString("utf8")
      .replace(/^\uFFFD+/, "");
    return `${TRUNCATION_NOTE(dropped, "start")}\n${kept}`;
  }
  const kept = bytes
    .subarray(0, room)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  return `${kept}\n${TRUNCATION_NOTE(dropped, "end")}`;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, type: JsonSchema["type"]): boolean {
  if (type === undefined) return true;
  const actual = typeOf(value);
  if (type === "number") return actual === "number" || actual === "integer";
  return actual === type;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

function checkValue(value: unknown, schema: JsonSchema, at: string, problems: string[]): void {
  if (!matchesType(value, schema.type)) {
    problems.push(`${at} must be ${schema.type} (got ${typeOf(value)})`);
    return;
  }
  if (schema.enum !== undefined && !schema.enum.some((allowed) => sameJson(allowed, value))) {
    problems.push(`${at} must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, i) => checkValue(item, schema.items!, `${at}[${i}]`, problems));
  }
  if (typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key) || record[key] === undefined)
        problems.push(`${at}.${key} is required`);
    }
    for (const [key, item] of Object.entries(record)) {
      const property =
        schema.properties !== undefined && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : undefined;
      if (property !== undefined) checkValue(item, property, `${at}.${key}`, problems);
      else if (schema.additionalProperties === false) {
        problems.push(`${at}.${key} is not a known argument`);
      }
    }
  }
}

/**
 * Check a call's arguments against the tool's schema: `type`, `required`,
 * `properties`, `items`, `enum` and `additionalProperties: false`. Returns
 * the problems found, empty when the arguments pass. Keywords outside that
 * set are not enforced.
 */
export function checkToolArguments(
  args: unknown,
  schema: UnitToolInputSchema,
  at = "arguments",
): string[] {
  const problems: string[] = [];
  checkValue(args ?? {}, schema, at, problems);
  return problems;
}

/**
 * Validate custom unit tools where they enter the engine, so a bad definition
 * fails at boot or at the `ctx.agent.run` call rather than mid-run. `reserved`
 * names the tools a custom tool may not shadow.
 */
export function validateUnitTools(
  candidate: unknown,
  at: string,
  reserved: readonly string[] = [],
): readonly UnitToolDefinition[] {
  if (!Array.isArray(candidate)) {
    throw new Error(`${at}: \`mcpTools\` must be an array of tool definitions.`);
  }
  const seen = new Set<string>();
  for (const [i, tool] of candidate.entries()) {
    const where = `${at}: mcpTools[${i}]`;
    if (typeof tool !== "object" || tool === null) {
      throw new Error(`${where} must be an object.`);
    }
    const t = tool as Record<string, unknown>;
    const name = t["name"];
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
      throw new Error(
        `${where}.name must be lowercase letters, digits and _ starting with a letter (got ${JSON.stringify(name)}).`,
      );
    }
    if (seen.has(name) || reserved.includes(name)) {
      throw new Error(`${where}.name "${name}" is already taken by another unit tool.`);
    }
    seen.add(name);
    if (typeof t["description"] !== "string" || t["description"].trim() === "") {
      throw new Error(`${where}.description must be a non-empty string.`);
    }
    const schema = t["inputSchema"] as Record<string, unknown> | undefined;
    if (typeof schema !== "object" || schema === null || schema["type"] !== "object") {
      throw new Error(`${where}.inputSchema must be a JSON Schema object with type "object".`);
    }
    if (typeof t["handler"] !== "function") {
      throw new Error(`${where}.handler must be a function.`);
    }
    const timeout = t["timeoutMs"];
    if (
      timeout !== undefined &&
      (typeof timeout !== "number" ||
        !Number.isInteger(timeout) ||
        timeout <= 0 ||
        timeout > UNIT_TOOL_MAX_TIMEOUT_MS)
    ) {
      throw new Error(
        `${where}.timeoutMs must be a whole number of ms from 1 to ${UNIT_TOOL_MAX_TIMEOUT_MS}.`,
      );
    }
  }
  return candidate as readonly UnitToolDefinition[];
}

const SECRET_KEY_RE = /token|secret|password|passwd|authorization|api[_-]?key|credential/i;
const SECRET_VALUE_RE =
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/g;
const LOGGED_VALUE_MAX = 120;

function redactValue(key: string, value: unknown): unknown {
  if (SECRET_KEY_RE.test(key)) return "[redacted]";
  if (typeof value === "string") {
    const scrubbed = value.replace(SECRET_VALUE_RE, "[redacted]");
    return scrubbed.length > LOGGED_VALUE_MAX
      ? `${scrubbed.slice(0, LOGGED_VALUE_MAX)}…(${scrubbed.length} chars)`
      : scrubbed;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue("", item));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactValue(k, v)]),
    );
  }
  return value;
}

/**
 * A call's arguments as one log-safe line: values under secret-looking keys
 * and token-shaped strings are replaced with `[redacted]`, and long strings
 * are shortened.
 */
export function redactToolArguments(args: unknown): string {
  return JSON.stringify(redactValue("", args ?? {}));
}
