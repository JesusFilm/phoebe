import type { ProviderName } from "../config-schema.ts";
import { perProvider, type AgentProvider } from "../contracts/agent-providers.ts";
import type { AgentRunUsage } from "../contracts/unit-record.ts";
import { AGENT_KILL_GRACE_MS, superviseAgent, type AgentProcess } from "./agent-process.ts";
import { bearerToken } from "./mcp-injection.ts";
import type { SessionStore } from "./session-store.ts";
import { redactTokens, streamRedactor, type StreamRedactor } from "./token-redaction.ts";
import type {
  AgentResumeRequest,
  AgentRun,
  AgentRunRequest,
  AgentRunResult,
  McpServer,
  Provider,
  ProviderCapabilities,
  UsageSource,
} from "./types.ts";
import { PROVIDER_LOGIN_COMMANDS } from "./login-files.ts";
import {
  announcedToolCall,
  asObject,
  noUsage,
  parseObject,
  stringOrNull,
  type Json,
} from "./usage.ts";

const PROTOCOL_VERSION = 1;
const METHOD_NOT_FOUND = -32601;
const AUTH_REQUIRED = -32000;

const PROVIDER_FACTS = perProvider((provider) => provider);

/** What the driver needs to know about one agent that speaks ACP over stdio. */
export type AcpAgent = {
  readonly name: ProviderName;
  /** The arguments that make its command serve ACP on stdin and stdout. */
  readonly args: readonly string[];
  /** Added to every run's env. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * The ACP auth method to sign in with before a session opens. Leave it out
   * for an agent that signs in by itself.
   */
  readonly authMethod?: string;
  /**
   * How a message starts when the agent reports an error as text and still ends
   * its turn normally. A turn whose last message starts this way is a failed run.
   */
  readonly errorPrefix?: string;
  /** Sent as `_meta` on `session/new`. A reopened session is not sent it again. */
  readonly sessionMeta?: Readonly<Json>;
  /** The title of the one tool the agent calls every MCP tool through, if it has one. */
  readonly mcpCaller?: string;
};

type TurnOutcome = Pick<AgentRunResult, "exitCode" | "resultText">;

class AcpError extends Error {
  readonly code: number | null;
  constructor(code: number | null, message: string) {
    super(message);
    this.name = "AcpError";
    this.code = code;
  }
}

type Update = { readonly sessionId: string | null; readonly update: Json };

type AcpHandlers = {
  readonly onUpdate: (update: Update) => void;
  readonly answer: (method: string, params: Json) => Json | null;
};

class AcpConnection {
  readonly #child: AgentProcess;
  readonly #handlers: AcpHandlers;
  readonly #pending = new Map<
    number,
    { resolve: (result: Json) => void; reject: (error: Error) => void }
  >();
  #lastId = 0;
  #closed: Error | null = null;

  constructor(child: AgentProcess, handlers: AcpHandlers) {
    this.#child = child;
    this.#handlers = handlers;
  }

  request(method: string, params: Json): Promise<Json> {
    if (this.#closed !== null) return Promise.reject(this.#closed);
    const id = ++this.#lastId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    this.#send({ method, params });
  }

  receive(message: Json): void {
    const method = stringOrNull(message["method"]);
    const id = message["id"];
    if (method === null) {
      if (typeof id === "number") this.#settle(id, message);
      return;
    }
    const params = asObject(message["params"]) ?? {};
    if (id !== undefined && id !== null) {
      const result = this.#handlers.answer(method, params);
      this.#send(
        result === null
          ? { id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } }
          : { id, result },
      );
    } else if (method === "session/update") {
      const update = asObject(params["update"]);
      if (update !== null) {
        this.#handlers.onUpdate({ sessionId: stringOrNull(params["sessionId"]), update });
      }
    }
  }

  close(error: Error): void {
    this.#closed = error;
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }

  #settle(id: number, message: Json): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    const error = asObject(message["error"]);
    if (error === null) return pending.resolve(asObject(message["result"]) ?? {});
    const code = error["code"];
    pending.reject(
      new AcpError(
        typeof code === "number" ? code : null,
        stringOrNull(error["message"]) ?? "an error with no message",
      ),
    );
  }

  #send(message: Json): void {
    this.#child.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
}

type ConfigOption = {
  readonly id: string;
  readonly category: string | null;
  readonly currentValue: string | null;
  readonly values: readonly string[];
};

function optionValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((entry) => {
    const option = asObject(entry);
    if (option === null) return [];
    if (Array.isArray(option["options"])) return optionValues(option["options"]);
    const value = stringOrNull(option["value"]);
    return value === null ? [] : [value];
  });
}

function configOptionsOf(result: Json): ConfigOption[] {
  const options = result["configOptions"];
  if (!Array.isArray(options)) return [];
  return options.flatMap((entry) => {
    const option = asObject(entry);
    const id = option === null ? null : stringOrNull(option["id"]);
    if (option === null || id === null) return [];
    return [
      {
        id,
        category: stringOrNull(option["category"]),
        currentValue: stringOrNull(option["currentValue"]),
        values: optionValues(option["options"]),
      },
    ];
  });
}

function offered(values: readonly string[]): string {
  return `It offers: ${values.join(", ") || "none"}.`;
}

function authMethodsOf(initialized: Json): string[] {
  const methods = initialized["authMethods"];
  if (!Array.isArray(methods)) return [];
  return methods.flatMap((entry) => stringOrNull(asObject(entry)?.["id"]) ?? []);
}

function permissionAnswer(params: Json): { result: Json; allowed: boolean } {
  const options = Array.isArray(params["options"]) ? params["options"].map(asObject) : [];
  for (const kind of ["allow_always", "allow_once"]) {
    const optionId = stringOrNull(
      options.find((option) => option?.["kind"] === kind)?.["optionId"],
    );
    if (optionId !== null) {
      return { result: { outcome: { outcome: "selected", optionId } }, allowed: true };
    }
  }
  return { result: { outcome: { outcome: "cancelled" } }, allowed: false };
}

type StagedServers = { readonly entries: Json[]; readonly tokens: readonly string[] };

function stageServers(servers: readonly McpServer[], env: AgentRunRequest["env"]): StagedServers {
  const entries: Json[] = [];
  const tokens: string[] = [];
  for (const server of servers) {
    if (server.transport !== "http") {
      throw new Error(`MCP server "${server.name}" is not served over HTTP, which ACP runs need.`);
    }
    const token = bearerToken(server, { env });
    if (token !== null) tokens.push(token);
    entries.push({
      type: "http",
      name: server.name,
      url: server.url,
      headers: token === null ? [] : [{ name: "Authorization", value: `Bearer ${token}` }],
    });
  }
  return { entries, tokens };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class AcpTurn {
  sessionId: string | null = null;
  outcome: TurnOutcome | null = null;

  readonly #provider: AgentProvider;
  readonly #agent: AcpAgent;
  readonly #request: AgentRunRequest;
  readonly #servers: Json[];
  readonly #redact: (text: string) => string;
  readonly #textStream: StreamRedactor;
  readonly #say: (text: string) => void;
  readonly #connection: AcpConnection;
  readonly #toolCallIds = new Set<string>();
  #prompting = false;
  #cancelled = false;
  #text = "";
  #lastMessage = "";
  #messageId: string | null = null;

  constructor(opts: {
    provider: AgentProvider;
    agent: AcpAgent;
    request: AgentRunRequest;
    servers: StagedServers;
    child: AgentProcess;
    say: (text: string) => void;
  }) {
    this.#provider = opts.provider;
    this.#agent = opts.agent;
    this.#request = opts.request;
    this.#servers = opts.servers.entries;
    this.#redact = (text) => redactTokens(opts.servers.tokens, text);
    this.#textStream = streamRedactor(opts.servers.tokens);
    this.#say = opts.say;
    this.#connection = new AcpConnection(opts.child, {
      onUpdate: (update) => this.#onUpdate(update),
      answer: (method, params) => this.#answer(method, params),
    });
  }

  async run(resumeSessionId: string | null): Promise<void> {
    try {
      const stopReason = await this.#converse(resumeSessionId);
      if (stopReason === "end_turn" && this.#endedOnError()) {
        throw new Error(
          `${this.#provider.label} ended its turn on an error: ${this.#lastMessage.trim()}`,
        );
      }
      this.#finish(
        stopReason === "end_turn"
          ? { exitCode: 0, resultText: this.#text }
          : {
              exitCode: 1,
              resultText: `${this.#provider.label} ended its turn with the stop reason ${stopReason ?? "(none given)"}.`,
            },
      );
    } catch (error) {
      this.#finish({ exitCode: 1, resultText: this.#explain(error) });
    }
  }

  #endedOnError(): boolean {
    const { errorPrefix } = this.#agent;
    return errorPrefix !== undefined && this.#lastMessage.trimStart().startsWith(errorPrefix);
  }

  receive(line: string): void {
    const message = parseObject(line.trim());
    if (message === null) return;
    const about = stringOrNull(asObject(message["params"])?.["sessionId"]);
    if (this.#prompting && (about === null || about === this.sessionId)) {
      this.#meter(message, line.trim());
    }
    this.#connection.receive(message);
  }

  cancel(): void {
    if (this.outcome !== null) return;
    this.#cancelled = true;
    if (this.sessionId !== null) {
      this.#connection.notify("session/cancel", { sessionId: this.sessionId });
    }
    this.#connection.close(new Error(`${this.#provider.label} was stopped before its turn ended.`));
  }

  exited(code: number | null): TurnOutcome {
    const how = code === null ? "was killed" : `exited with status ${code}`;
    const error = new Error(`${this.#provider.label} ${how} before it finished its turn.`);
    if (this.outcome === null) this.#finish({ exitCode: code || 1, resultText: error.message });
    this.#connection.close(error);
    return this.outcome ?? { exitCode: 1, resultText: error.message };
  }

  #meter(message: Json, line: string): void {
    const result = asObject(message["result"]);
    const answeredLate = this.#cancelled && stringOrNull(result?.["stopReason"]) !== null;
    this.#request.meter?.observe(
      this.#redact(
        answeredLate
          ? JSON.stringify({ ...message, result: { ...result, stopReason: "cancelled" } })
          : line,
      ),
    );
  }

  #finish(outcome: TurnOutcome): void {
    if (this.outcome !== null) return;
    const resultText = this.#redact(outcome.resultText);
    this.outcome = { exitCode: outcome.exitCode, resultText };
    this.#flushText();
    if (outcome.exitCode !== 0) this.#say(resultText);
    this.#request.onEvent?.({ type: "result", result: resultText });
  }

  #emitText(text: string): void {
    if (text !== "") this.#request.onEvent?.({ type: "text", text, partial: true });
  }

  #flushText(): void {
    this.#emitText(this.#textStream.flush());
  }

  #keySource(): string {
    return `Its key is read from ${this.#request.keyVariable ?? this.#provider.keyVariable}.`;
  }

  #explain(error: unknown): string {
    if (error instanceof AcpError && error.code === AUTH_REQUIRED) {
      const login = PROVIDER_LOGIN_COMMANDS[this.#provider.name];
      return (
        `${this.#provider.label} could not sign in (${error.message}). ${this.#keySource()}` +
        (login === undefined ? "" : ` To sign in without a key, run \`${login}\` in the container.`)
      );
    }
    return errorText(error);
  }

  async #converse(resumeSessionId: string | null): Promise<string | null> {
    const { capabilities, authMethods } = await this.#initialize();
    await this.#signIn(authMethods);
    const opened = await this.#openSession(capabilities, resumeSessionId);
    const options = await this.#setModel(configOptionsOf(opened));
    await this.#setEffort(options);
    this.#prompting = true;
    const result = await this.#connection.request("session/prompt", {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text: this.#request.prompt }],
    });
    return stringOrNull(result["stopReason"]);
  }

  async #initialize(): Promise<{ capabilities: Json; authMethods: string[] }> {
    const { label } = this.#provider;
    const result = await this.#connection.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "phoebe", version: "1" },
    });
    if (result["protocolVersion"] !== PROTOCOL_VERSION) {
      throw new Error(
        `${label} speaks ACP version ${String(result["protocolVersion"])}, and Phoebe speaks version ${PROTOCOL_VERSION}.`,
      );
    }
    const capabilities = asObject(result["agentCapabilities"]) ?? {};
    const mcp = asObject(capabilities["mcpCapabilities"]);
    if (this.#servers.length > 0 && mcp?.["http"] !== true) {
      throw new Error(
        `${label} does not take MCP servers over HTTP, so this run would have no unit tools.`,
      );
    }
    return { capabilities, authMethods: authMethodsOf(result) };
  }

  async #signIn(authMethods: readonly string[]): Promise<void> {
    const { label } = this.#provider;
    const methodId = this.#agent.authMethod;
    if (methodId === undefined) return;
    if (!authMethods.includes(methodId)) {
      throw new Error(
        `${label} does not offer the sign-in method ${methodId}. ${offered(authMethods)} ${this.#keySource()}`,
      );
    }
    try {
      await this.#connection.request("authenticate", { methodId });
    } catch (error) {
      if (!(error instanceof AcpError)) throw error;
      throw new Error(
        `${label} could not sign in with ${methodId} (${error.message}). ${this.#keySource()}`,
      );
    }
  }

  async #openSession(capabilities: Json, resumeSessionId: string | null): Promise<Json> {
    const params = { cwd: this.#request.cwd, mcpServers: this.#servers };
    if (resumeSessionId === null) {
      const { sessionMeta } = this.#agent;
      const opened = await this.#connection.request("session/new", {
        ...params,
        ...(sessionMeta === undefined ? {} : { _meta: sessionMeta }),
      });
      const sessionId = stringOrNull(opened["sessionId"]);
      if (sessionId === null)
        throw new Error(`${this.#provider.label} opened a session with no id.`);
      this.#sessionOpened(sessionId);
      return opened;
    }
    const session = asObject(capabilities["sessionCapabilities"]);
    const method =
      asObject(session?.["resume"]) !== null
        ? "session/resume"
        : capabilities["loadSession"] === true
          ? "session/load"
          : null;
    if (method === null) throw new Error(`${this.#provider.label} cannot reopen a session.`);
    const opened = await this.#connection.request(method, {
      sessionId: resumeSessionId,
      ...params,
    });
    this.#sessionOpened(resumeSessionId);
    return opened;
  }

  #sessionOpened(sessionId: string): void {
    this.sessionId = sessionId;
    this.#request.onEvent?.({ type: "session", sessionId });
  }

  async #setModel(options: readonly ConfigOption[]): Promise<ConfigOption[]> {
    const { label } = this.#provider;
    const { model } = this.#request;
    const option = options.find(({ category }) => category === "model");
    if (option === undefined) {
      throw new Error(`${label} offers no choice of model, so it cannot be set to ${model}.`);
    }
    if (!option.values.includes(model)) {
      throw new Error(`${label} does not offer the model ${model}. ${offered(option.values)}`);
    }
    const after = await this.#setOption(option, model);
    const current = after.find(({ category }) => category === "model")?.currentValue ?? model;
    if (current !== model) {
      throw new Error(`${label} stayed on the model ${current} when asked for ${model}.`);
    }
    return after;
  }

  async #setEffort(options: readonly ConfigOption[]): Promise<void> {
    const { label } = this.#provider;
    const { effort, model } = this.#request;
    if (effort === undefined) return;
    const option = options.find(({ category }) => category === "thought_level");
    if (option === undefined) {
      this.#say(`${label} offers no effort setting for ${model}, so ${effort} is not applied.`);
      return;
    }
    if (!option.values.includes(effort)) {
      throw new Error(
        `${label} does not offer the effort ${effort} for ${model}. ${offered(option.values)}`,
      );
    }
    await this.#setOption(option, effort);
  }

  async #setOption(option: ConfigOption, value: string): Promise<ConfigOption[]> {
    try {
      return configOptionsOf(
        await this.#connection.request("session/set_config_option", {
          sessionId: this.sessionId,
          configId: option.id,
          value,
        }),
      );
    } catch (error) {
      if (!(error instanceof AcpError) || error.code === AUTH_REQUIRED) throw error;
      throw new Error(
        `${this.#provider.label} refused ${option.id} ${value} (${error.message}). ${offered(option.values)}`,
      );
    }
  }

  #answer(method: string, params: Json): Json | null {
    if (method !== "session/request_permission") return null;
    if (this.#cancelled) return { outcome: { outcome: "cancelled" } };
    const { result, allowed } = permissionAnswer(params);
    if (!allowed) {
      const title = stringOrNull(asObject(params["toolCall"])?.["title"]) ?? "a tool call";
      this.#say(`${this.#provider.label} asked for approval of ${title} with no way to allow it.`);
    }
    return result;
  }

  #onUpdate({ sessionId, update }: Update): void {
    if (!this.#prompting || sessionId !== this.sessionId) return;
    const call = announcedToolCall(update, this.#agent.mcpCaller);
    if (call !== null) {
      if (this.#toolCallIds.has(call.id)) return;
      this.#toolCallIds.add(call.id);
      const args = stringOrNull(asObject(update["rawInput"])?.["command"]) ?? "";
      this.#flushText();
      this.#request.onEvent?.({
        type: "tool_call",
        name: this.#redact(call.name),
        args: this.#redact(args),
      });
      return;
    }
    if (update["sessionUpdate"] !== "agent_message_chunk") return;
    const text = stringOrNull(asObject(update["content"])?.["text"]);
    if (text === null) return;
    const messageId = stringOrNull(update["messageId"]);
    if (messageId !== this.#messageId) {
      if (this.#text !== "") this.#text += "\n\n";
      this.#lastMessage = "";
    }
    this.#messageId = messageId;
    this.#text += text;
    this.#lastMessage += text;
    this.#emitText(this.#textStream.push(text));
  }
}

function runAcpTurn(
  agent: AcpAgent,
  request: AgentRunRequest,
  resumeSessionId: string | null,
): AgentRun {
  const provider = PROVIDER_FACTS[agent.name];
  const servers = stageServers(request.mcpServers ?? [], request.env);
  const stderr = streamRedactor(servers.tokens);
  const forwardStderr = (text: string): void => {
    if (text !== "") request.onStderr?.(text);
  };
  let turn: AcpTurn | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let exited = false;

  return superviseAgent(request, {
    file: provider.command,
    args: agent.args,
    env: { ...request.env, ...agent.env },
    onStart: (child) => {
      turn = new AcpTurn({
        provider,
        agent,
        request,
        servers,
        child,
        say: (text) => request.onStderr?.(`${redactTokens(servers.tokens, text)}\n`),
      });
      if (stopped) turn.cancel();
      void turn.run(resumeSessionId).then(() => {
        if (exited || stopped) return;
        child.end();
        exitTimer = setTimeout(() => child.stop(), AGENT_KILL_GRACE_MS);
      });
    },
    onLine: (line) => turn?.receive(line),
    onStderr: (text) => forwardStderr(stderr.push(text)),
    onStop: () => {
      stopped = true;
      turn?.cancel();
    },
    result: (code) => {
      const outcome = turn?.exited(code) ?? { exitCode: 1, resultText: "" };
      return { ...outcome, sessionId: turn?.sessionId ?? null };
    },
    cleanup: () => {
      exited = true;
      clearTimeout(exitTimer);
      forwardStderr(stderr.flush());
    },
  });
}

function acpRepeatedOnResume(prior: AgentRunUsage, source: UsageSource): AgentRunUsage {
  if (source === "stream") {
    return { ...noUsage(), costUsd: prior.costUsd, usageComplete: prior.usageComplete };
  }
  const priorCoversSession = prior.turns !== null;
  return { ...prior, usageComplete: prior.usageComplete && priorCoversSession };
}

type AcpCapabilities = ProviderCapabilities & { mcpInjection: "acp"; credentialProxy: false };

type AcpSessions =
  | {
      capabilities: AcpCapabilities & { sessionResume: true };
      persistSessions: SessionStore;
      repeatedOnResume?: Provider["repeatedOnResume"];
    }
  | {
      capabilities: AcpCapabilities & { sessionResume: false };
      persistSessions?: never;
      repeatedOnResume?: never;
    };

/**
 * Wraps an {@link AcpAgent} as a {@link Provider}: one process, one session and
 * one prompt a run, over ACP version 1. The agent gets no file system, terminal
 * or form from Phoebe, every approval it asks for is given, and a failed run
 * carries its reason as `resultText`. In its stream, a resumed run's token counts
 * are its own and its `usage_update` carries the session's cost so far, so the
 * cost is all that {@link Provider.repeatedOnResume} takes off. Figures from
 * {@link Provider.readSessionUsage} cover the session, so all of the earlier
 * totals come off, and those count as incomplete unless they hold a number of
 * turns, which the stream never gives. A provider can give its own rule. An
 * agent whose sessions cannot be kept declares `sessionResume: false` and has no
 * session store.
 */
export function acpProvider(
  opts: AcpAgent & AcpSessions & Pick<Provider, "meterUsage" | "readSessionUsage">,
): Provider {
  const {
    capabilities,
    meterUsage,
    readSessionUsage,
    persistSessions,
    repeatedOnResume = acpRepeatedOnResume,
    ...agent
  } = opts;
  return {
    name: agent.name,
    capabilities,
    meterUsage,
    startRun: (request) => runAcpTurn(agent, request, null),
    ...(readSessionUsage === undefined ? {} : { readSessionUsage }),
    ...(persistSessions === undefined
      ? {}
      : {
          persistSessions,
          repeatedOnResume,
          resumeRun: (request: AgentResumeRequest) => runAcpTurn(agent, request, request.sessionId),
        }),
  };
}
