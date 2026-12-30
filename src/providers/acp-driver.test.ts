import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { subtractPriorUsage } from "../paused-unit.ts";
import { acpProvider } from "./acp-driver.ts";
import { PROVIDERS } from "./providers.ts";
import { runAgent, type RunAgentOptions } from "./run-agent.ts";
import { SESSION_ID, type AcpScript } from "./scripted-acp-agent.ts";
import type { AgentEvent, AgentRunRequest, SpawnAgent } from "./types.ts";
import { meterAcpUsage } from "./usage.ts";

const MODEL = "anthropic/claude-sonnet-5-6";
const TOKEN = "unit-token-7391";
const AGENT = join(import.meta.dirname, "scripted-acp-agent.ts");

const modelOption = (currentValue: string, options: readonly unknown[]) => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue,
  options,
});
const MODELS = [
  { value: "opencode/big-pickle", name: "OpenCode/Big Pickle" },
  { value: MODEL, name: "Anthropic/Claude Sonnet 5.6" },
];
const MODE = {
  id: "mode",
  category: "mode",
  type: "select",
  currentValue: "build",
  options: [{ value: "build" }, { value: "plan" }],
};
const EFFORT = {
  id: "effort",
  category: "thought_level",
  type: "select",
  currentValue: "low",
  options: ["low", "medium", "high", "xhigh", "max", "default"].map((value) => ({ value })),
};
const OPTIONS = [modelOption("opencode/big-pickle", MODELS), MODE];
const OPTIONS_AFTER = [modelOption(MODEL, MODELS), EFFORT, MODE];

const chunk = (text: string, messageId = "msg_1") => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: { type: "text", text },
});
const cost = (amount: number, currency = "USD") => ({
  sessionUpdate: "usage_update",
  used: 10332,
  size: 200000,
  cost: { amount, currency },
});
const toolCall = (toolCallId: string, title: string) => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title,
  kind: "other",
  status: "pending",
  rawInput: {},
});
const RECORDED_UPDATES = [
  toolCall("call-1", "phoebe_phoebe_ping"),
  {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "completed",
    title: "phoebe_phoebe_ping",
  },
  { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
  toolCall("call-2", "bash"),
  { sessionUpdate: "tool_call_update", toolCallId: "call-2", status: "in_progress", title: "pwd" },
  { sessionUpdate: "tool_call_update", toolCallId: "call-2", status: "completed", title: "pwd" },
  chunk("do"),
  chunk("ne"),
  cost(0.1),
  cost(0.25),
  cost(9, "EUR"),
];
const RECORDED_RESULT = {
  stopReason: "end_turn",
  usage: {
    inputTokens: 92,
    outputTokens: 12,
    totalTokens: 10354,
    thoughtTokens: 10,
    cachedReadTokens: 10240,
  },
};

type Received = {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number };
  signal?: string;
};

function harness(script: Omit<AcpScript, "log"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-acp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "received.jsonl");
  const spawned: { file: string; args: readonly string[]; env: Record<string, string> }[] = [];
  const spawn: SpawnAgent = (file, args, { cwd, env }) => {
    spawned.push({ file, args, env });
    const full: AcpScript = {
      log,
      options: OPTIONS,
      optionsAfter: OPTIONS_AFTER,
      updates: RECORDED_UPDATES,
      prompt: RECORDED_RESULT,
      ...script,
    };
    return nodeSpawn(process.execPath, [AGENT, JSON.stringify(full)], {
      cwd,
      env: { ...env, PATH: process.env["PATH"] },
      stdio: ["pipe", "pipe", "pipe"],
    });
  };
  const events: AgentEvent[] = [];
  const lines: string[] = [];
  const meter = PROVIDERS.opencode.meterUsage();
  const received = (): Received[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Received)
      : [];
  return {
    spawned,
    events,
    lines,
    meter,
    received,
    methods: () => received().flatMap(({ method }) => (method === undefined ? [] : [method])),
    paramsOf: (method: string) =>
      received()
        .filter((message) => message.method === method)
        .map(({ params }) => params),
    request: {
      prompt: "the prompt",
      model: MODEL,
      cwd: dir,
      env: {},
      spawn,
      meter,
      onEvent: (event) => events.push(event),
      onStderr: (text) => lines.push(text),
    } satisfies AgentRunRequest,
    run: (overrides: Partial<RunAgentOptions> = {}) =>
      runAgent({
        provider: PROVIDERS.opencode,
        prompt: "the prompt",
        model: MODEL,
        cwd: dir,
        env: { PHOEBE_MCP_TOKEN: TOKEN },
        spawn,
        meter,
        log: (line) => lines.push(line),
        onEvent: (event) => events.push(event),
        ...overrides,
      }),
  };
}

function scriptedChild(
  onPrompt: (
    reply: (body: Record<string, unknown>) => void,
    send: (message: Record<string, unknown>) => void,
  ) => void,
  onReceived: (message: Received) => void = () => {},
  indent = "",
): SpawnAgent {
  return () => {
    const stdout = new PassThrough();
    const child = new EventEmitter();
    const send = (message: Record<string, unknown>): void => {
      stdout.write(`${indent}${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    const close = (): void => void setImmediate(() => child.emit("close", 0));
    const stdin = new Writable({
      write(data, _encoding, done) {
        const message = JSON.parse(String(data)) as Received;
        onReceived(message);
        const reply = (body: Record<string, unknown>): void => send({ id: message.id, ...body });
        if (message.method === "initialize") reply({ result: { protocolVersion: 1 } });
        if (message.method === "session/new") {
          reply({ result: { sessionId: SESSION_ID, configOptions: OPTIONS_AFTER } });
        }
        if (message.method === "session/set_config_option") {
          reply({ result: { configOptions: OPTIONS_AFTER } });
        }
        if (message.method === "session/prompt") onPrompt(reply, send);
        done();
      },
      final(done) {
        close();
        done();
      },
    });
    return Object.assign(child, {
      stdin,
      stdout,
      stderr: new PassThrough(),
      kill: () => {
        close();
        return true;
      },
    });
  };
}

const UNIT_TOOLS = [
  {
    name: "phoebe",
    transport: "http",
    url: "http://127.0.0.1:4000/mcp",
    bearerTokenEnvVar: "PHOEBE_MCP_TOKEN",
  },
] as const;

describe("a recorded OpenCode turn", () => {
  test("reports the session, the message as its result, and each tool call under its first title", async () => {
    const agent = harness();
    const result = await agent.run({ mcpServers: UNIT_TOOLS });

    expect(result).toEqual({ exitCode: 0, resultText: "done", sessionId: SESSION_ID });
    expect(agent.spawned[0]).toMatchObject({ file: "opencode", args: ["acp"] });
    expect(agent.spawned[0]!.env["OPENCODE_DISABLE_AUTOUPDATE"]).toBe("1");
    expect(agent.events).toEqual([
      { type: "session", sessionId: SESSION_ID },
      { type: "tool_call", name: "phoebe_phoebe_ping", args: "" },
      { type: "tool_call", name: "bash", args: "" },
      { type: "text", text: "do", partial: true },
      { type: "text", text: "ne", partial: true },
      { type: "result", result: "done" },
    ]);
    expect(agent.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agent.paramsOf("initialize")[0]).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(agent.paramsOf("session/prompt")).toEqual([
      { sessionId: SESSION_ID, prompt: [{ type: "text", text: "the prompt" }] },
    ]);
  });

  test("a message sent in pieces is logged as one line", async () => {
    const agent = harness();
    await agent.run();
    expect(agent.lines).toContain("[opencode] done");
  });

  test("reads tokens off the prompt result and the cost off the last USD update", async () => {
    const agent = harness();
    await agent.run();
    expect(agent.meter.read()).toEqual({
      inputTokens: 92,
      outputTokens: 12,
      cacheReadTokens: 10240,
      cacheWriteTokens: null,
      reasoningTokens: 10,
      costUsd: 0.25,
      turns: null,
      providerDurationMs: null,
      stopReason: "end_turn",
      reportedModels: [],
      usageComplete: false,
      toolCalls: { phoebe_phoebe_ping: 1, bash: 1 },
    });
  });

  test("the usage of a turn that called no tool is complete", async () => {
    const agent = harness({ updates: [chunk("done"), cost(0.25)] });
    await agent.run();
    expect(agent.meter.read()).toMatchObject({ inputTokens: 92, usageComplete: true });
  });

  test("a provider can say that its prompt result covers a turn with tool calls", async () => {
    const agent = harness();
    const meter = meterAcpUsage({ resultCoversTurn: true });
    await agent.run({ meter });
    expect(meter.read()).toMatchObject({ toolCalls: { bash: 1 }, usageComplete: true });
  });

  test("messages with different ids are kept apart in the result", async () => {
    const agent = harness({
      updates: [chunk("Looking."), chunk("Fixed", "msg_2"), chunk("it.", "msg_2")],
    });
    expect((await agent.run()).resultText).toBe("Looking.\n\nFixedit.");
  });
});

describe("unit tools", () => {
  test("go on session/new over HTTP with the run's token, which no log line shows", async () => {
    const agent = harness({ stderr: `connecting with Bearer ${TOKEN}\n` });
    await agent.run({ mcpServers: UNIT_TOOLS });
    expect(agent.paramsOf("session/new")[0]).toMatchObject({
      mcpServers: [
        {
          type: "http",
          name: "phoebe",
          url: "http://127.0.0.1:4000/mcp",
          headers: [{ name: "Authorization", value: `Bearer ${TOKEN}` }],
        },
      ],
    });
    expect(agent.lines.join("\n")).toContain("connecting with Bearer [redacted]");
    expect(agent.lines.join("\n")).not.toContain(TOKEN);
  });

  test("the token is redacted from messages, tool calls, the result and the meter", async () => {
    const agent = harness({
      updates: [
        chunk(`key ${TOKEN.slice(0, 5)}`),
        chunk(`${TOKEN.slice(5)} and ${TOKEN.slice(0, 4)}`),
        { ...toolCall("call-1", `echo ${TOKEN}`), rawInput: { command: `echo ${TOKEN}` } },
      ],
    });
    const result = await agent.run({ mcpServers: UNIT_TOOLS });

    expect(result.resultText).toBe(`key [redacted] and ${TOKEN.slice(0, 4)}`);
    expect(agent.events).toContainEqual({
      type: "tool_call",
      name: "echo [redacted]",
      args: "echo [redacted]",
    });
    expect(agent.events.flatMap((event) => (event.type === "text" ? [event.text] : []))).toEqual([
      "key ",
      "[redacted] and ",
      TOKEN.slice(0, 4),
    ]);
    expect(agent.meter.read().toolCalls).toEqual({ "echo [redacted]": 1 });
    expect(JSON.stringify([agent.events, agent.lines])).not.toContain(TOKEN);
  });

  test("the token is redacted from a protocol error", async () => {
    const agent = harness({
      errors: { "session/prompt": { code: -32603, message: `bad header ${TOKEN}` } },
    });
    const result = await agent.run({ mcpServers: UNIT_TOOLS });
    expect(result.resultText).toBe("bad header [redacted]");
    expect(JSON.stringify([agent.events, agent.lines])).not.toContain(TOKEN);
  });

  test("an agent that takes no MCP over HTTP fails the run before any prompt", async () => {
    const agent = harness({ agentCapabilities: { loadSession: true } });
    const result = await agent.run({ mcpServers: UNIT_TOOLS });
    expect(result).toMatchObject({ exitCode: 1, sessionId: null });
    expect(result.resultText).toMatch(/does not take MCP servers over HTTP/);
    expect(agent.methods()).toEqual(["initialize"]);
  });

  test("a stdio server, or one whose token the env lacks, spawns nothing", async () => {
    const agent = harness();
    const stdio = [{ name: "local", transport: "stdio", command: "x" }] as const;
    await expect(agent.run({ mcpServers: stdio })).rejects.toThrow(/not served over HTTP/);
    await expect(agent.run({ mcpServers: UNIT_TOOLS, env: {} })).rejects.toThrow(
      /PHOEBE_MCP_TOKEN/,
    );
    expect(agent.spawned).toEqual([]);
  });
});

describe("signing in", () => {
  const METHOD = "gemini-api-key";
  const GEMINI = "gemini-3.1-pro";
  const geminiModel = modelOption(GEMINI, [{ value: GEMINI }]);
  const thinking = {
    id: "thought_level",
    category: "thought_level",
    currentValue: "low",
    options: [{ value: "low" }, { value: "high" }],
  };
  const recorded = {
    authMethods: ["oauth-personal", METHOD, "agent-platform"],
    options: [geminiModel, thinking, MODE],
    optionsAfter: [geminiModel, thinking, MODE],
  };
  const antigravity = { provider: PROVIDERS.antigravity, model: GEMINI };

  test("Antigravity is sent authenticate with its method before session/new, and completes", async () => {
    const agent = harness(recorded);
    const result = await agent.run({ ...antigravity, effort: "high", mcpServers: UNIT_TOOLS });

    expect(result).toEqual({ exitCode: 0, resultText: "done", sessionId: SESSION_ID });
    expect(agent.spawned[0]).toMatchObject({ file: "agy", args: ["acp"] });
    expect(agent.spawned[0]!.env["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("true");
    expect(agent.methods()).toEqual([
      "initialize",
      "authenticate",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agent.paramsOf("authenticate")).toEqual([{ methodId: METHOD }]);
    expect(agent.paramsOf("session/set_config_option")).toEqual([
      { sessionId: SESSION_ID, configId: "model", value: GEMINI },
      { sessionId: SESSION_ID, configId: "thought_level", value: "high" },
    ]);
  });

  test("a resumed run signs in before the call that reopens the session", async () => {
    const provider = acpProvider({
      name: "opencode",
      args: ["acp"],
      authMethod: METHOD,
      capabilities: {
        mcpInjection: "acp",
        sessionResume: true,
        credentialProxy: false,
        effortFlag: true,
      },
      meterUsage: meterAcpUsage,
      persistSessions: async () => ({}),
    });
    const agent = harness({ authMethods: [METHOD] });
    const result = await agent.run({ provider, resumeSessionId: SESSION_ID });
    expect(result.exitCode).toBe(0);
    expect(agent.methods().slice(0, 3)).toEqual(["initialize", "authenticate", "session/resume"]);
  });

  test("a provider that names no method sends no authenticate, whatever the agent offers", async () => {
    const agent = harness({ authMethods: [METHOD] });
    const result = await agent.run();
    expect(result.exitCode).toBe(1);
    expect(agent.methods()).toEqual(["initialize", "session/new"]);
  });

  test.each([{ authMethods: ["oauth-personal"] }, { authMethods: undefined }])(
    "an agent that does not offer the method fails the run before a session opens: %o",
    async (offers) => {
      const agent = harness({ ...recorded, ...offers });
      const result = await agent.run({ ...antigravity, keyVariable: "MY_GEMINI_KEY" });
      expect(result).toMatchObject({ exitCode: 1, sessionId: null });
      expect(result.resultText).toContain(METHOD);
      expect(result.resultText).toContain("MY_GEMINI_KEY");
      expect(agent.methods()).toEqual(["initialize"]);
    },
  );

  test.each([
    [-32602, "GEMINI_API_KEY is not set; pass an API key in _meta.apiKey"],
    [-32000, "Authentication required"],
  ])("an authenticate error %i fails the run before a session opens", async (code, message) => {
    const agent = harness({ ...recorded, errors: { authenticate: { code, message } } });
    const result = await agent.run({ ...antigravity, keyVariable: "MY_GEMINI_KEY" });
    expect(result).toMatchObject({ exitCode: 1, sessionId: null });
    expect(result.resultText).toContain(message);
    expect(result.resultText).toContain(METHOD);
    expect(result.resultText).toContain("MY_GEMINI_KEY");
    expect(agent.methods()).toEqual(["initialize", "authenticate"]);
  });
});

describe("an error the agent reports as text", () => {
  const GEMINI = "gemini-3.1-pro";
  const ERROR =
    "\n⚠ agent executor error: generating and executing: Error 400, API key not valid.\n";
  const script = {
    authMethods: ["gemini-api-key"],
    options: [modelOption(GEMINI, [{ value: GEMINI }])],
    optionsAfter: [modelOption(GEMINI, [{ value: GEMINI }])],
    prompt: { stopReason: "end_turn" },
  };
  const antigravity = { provider: PROVIDERS.antigravity, model: GEMINI };

  test("fails an Antigravity run that ends on it, though the turn ended normally", async () => {
    const agent = harness({ ...script, updates: [chunk("Looking."), chunk(ERROR, "msg_2")] });
    const result = await agent.run(antigravity);
    expect(result).toMatchObject({ exitCode: 1, sessionId: SESSION_ID });
    expect(result.resultText).toContain("Error 400, API key not valid.");
    expect(result.resultText).not.toContain("Looking.");
  });

  test("does not fail a run that carried on after it, or one that only quotes it", async () => {
    for (const last of ["Fixed it.", `The log says ${ERROR}`]) {
      const agent = harness({ ...script, updates: [chunk(ERROR), chunk(last, "msg_2")] });
      expect((await agent.run(antigravity)).exitCode).toBe(0);
    }
  });

  test("means nothing to a provider that names no such text", async () => {
    expect((await harness({ updates: [chunk(ERROR)] }).run()).exitCode).toBe(0);
  });
});

describe("the model and the effort", () => {
  test("are set in that order before the prompt", async () => {
    const agent = harness();
    await agent.run({ effort: "high" });
    expect(agent.methods().slice(-3)).toEqual([
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agent.paramsOf("session/set_config_option")).toEqual([
      { sessionId: SESSION_ID, configId: "model", value: MODEL },
      { sessionId: SESSION_ID, configId: "effort", value: "high" },
    ]);
  });

  test("a grouped list is read the same as a flat one", async () => {
    const grouped = MODELS.map((model, index) => ({
      group: `g${index}`,
      name: "a vendor",
      options: [model],
    }));
    const agent = harness({ options: [modelOption("opencode/big-pickle", grouped)] });
    expect((await agent.run()).exitCode).toBe(0);
  });

  test.each([
    ["not in the list", { options: [modelOption("opencode/big-pickle", [MODELS[0]])] }],
    [
      "refused by the agent",
      {
        errors: {
          "session/set_config_option": {
            code: -32602,
            message: `Invalid params: model not found: ${MODEL}`,
          },
        },
      },
    ],
  ])(
    "a model %s fails the run with what is offered, and nothing is prompted",
    async (_why, script) => {
      const agent = harness(script);
      const result = await agent.run();
      expect(result.exitCode).toBe(1);
      expect(result.resultText).toContain(MODEL);
      expect(result.resultText).toContain("It offers: opencode/big-pickle");
      expect(agent.methods()).not.toContain("session/prompt");
    },
  );

  test("an agent with no model option, or one that keeps its own model, is never prompted", async () => {
    for (const script of [{ options: [MODE] }, { optionsAfter: OPTIONS }]) {
      const agent = harness(script);
      expect((await agent.run()).exitCode).toBe(1);
      expect(agent.methods()).not.toContain("session/prompt");
    }
  });

  test("an effort the model has no option for is skipped with one log line", async () => {
    const agent = harness({ optionsAfter: [modelOption(MODEL, MODELS), MODE] });
    expect((await agent.run({ effort: "high" })).exitCode).toBe(0);
    expect(agent.lines.filter((line) => line.includes("effort"))).toHaveLength(1);
    expect(agent.paramsOf("session/set_config_option")).toHaveLength(1);
  });

  test("an effort the option does not list fails the run, listing the values", async () => {
    const agent = harness();
    const result = await agent.run({ effort: "ultra" });
    expect(result.exitCode).toBe(1);
    expect(result.resultText).toContain("low, medium, high, xhigh, max, default");
    expect(agent.methods()).not.toContain("session/prompt");
  });
});

describe("requests from the agent", () => {
  const permission = (...kinds: string[]) => ({
    method: "session/request_permission",
    params: {
      sessionId: SESSION_ID,
      toolCall: { toolCallId: "call-9", title: "rm" },
      options: kinds.map((kind) => ({ optionId: `id-${kind}`, name: kind, kind })),
    },
  });
  const answers = (agent: ReturnType<typeof harness>) =>
    agent.received().filter(({ method, signal }) => method === undefined && signal === undefined);

  test("an approval takes allow_always, else allow_once, else is cancelled and logged", async () => {
    const agent = harness({
      asks: [
        permission("allow_once", "allow_always", "reject_once"),
        permission("reject_once", "allow_once"),
        permission("reject_once"),
      ],
    });
    expect((await agent.run()).exitCode).toBe(0);
    expect(answers(agent).map(({ result }) => result)).toEqual([
      { outcome: { outcome: "selected", optionId: "id-allow_always" } },
      { outcome: { outcome: "selected", optionId: "id-allow_once" } },
      { outcome: { outcome: "cancelled" } },
    ]);
    expect(agent.lines.filter((line) => line.includes("approval of rm"))).toHaveLength(1);
  });

  test("a file, a terminal, a form or an unknown method is refused, and the run carries on", async () => {
    const methods = ["fs/read_text_file", "terminal/create", "elicitation/create", "x/y"];
    const agent = harness({ asks: methods.map((method) => ({ method, params: {} })) });
    expect((await agent.run()).exitCode).toBe(0);
    expect(answers(agent).map(({ error }) => error?.code)).toEqual(methods.map(() => -32601));
  });
});

describe("how a turn ends", () => {
  test.each(["refusal", "max_tokens"])("%s is a failed run that names it", async (stopReason) => {
    const agent = harness({ prompt: { stopReason }, updates: [chunk("no")] });
    const result = await agent.run();
    expect(result).toMatchObject({ exitCode: 1, sessionId: SESSION_ID });
    expect(result.resultText).toContain(stopReason);
    expect(agent.meter.read()).toMatchObject({ stopReason, usageComplete: true });
  });

  test("an error on the prompt is a failed run with its message", async () => {
    const agent = harness({
      errors: { "session/prompt": { code: -32603, message: "overloaded" } },
    });
    expect(await agent.run()).toMatchObject({ exitCode: 1, resultText: "overloaded" });
  });

  test("auth_required names the key variable the run uses, else the provider's own", async () => {
    const errors = { "session/new": { code: -32000, message: "Authentication required" } };
    const own = await harness({ errors }).run();
    expect(own.resultText).toContain("ANTHROPIC_API_KEY");
    const named = await harness({ errors }).run({ keyVariable: "MISTRAL_API_KEY" });
    expect(named.resultText).toContain("MISTRAL_API_KEY");
  });

  test("a process that exits first is a failed run with incomplete usage", async () => {
    const agent = harness({ prompt: "exit" });
    const result = await agent.run();
    expect(result).toMatchObject({ exitCode: 3, sessionId: SESSION_ID });
    expect(result.resultText).toMatch(/exited with status 3 before it finished/);
    expect(agent.meter.read()).toMatchObject({
      inputTokens: null,
      costUsd: 0.25,
      stopReason: null,
      usageComplete: false,
      toolCalls: { bash: 1 },
    });
  });

  test("an agent on another protocol version is not talked to", async () => {
    const agent = harness({ protocolVersion: 2 });
    expect((await agent.run()).resultText).toMatch(/speaks ACP version 2/);
    expect(agent.methods()).toEqual(["initialize"]);
  });
});

describe("stopping", () => {
  test("cancels the session with stdin still open, then ends the process, and a second stop does nothing", async () => {
    const agent = harness({ prompt: "hang" });
    const run = PROVIDERS.opencode.startRun({
      ...agent.request,
      onEvent: (event) => {
        if (event.type !== "text") return;
        run.stop();
        run.stop();
      },
    });
    const result = await run.done;
    run.stop();
    expect(result).toMatchObject({ exitCode: 1, sessionId: SESSION_ID });
    expect(agent.received().slice(-2)).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION_ID } },
      { signal: "SIGTERM" },
    ]);
    expect(agent.meter.read().usageComplete).toBe(false);
  });

  test("a run stopped before its prompt never sends one", async () => {
    const early = harness({ lingers: true });
    const stopper = new AbortController();
    const result = await early.run({
      signal: stopper.signal,
      onEvent: (event) => {
        if (event.type === "session") stopper.abort();
      },
    });
    expect(result).toMatchObject({ exitCode: 1, sessionId: SESSION_ID });
    expect(result.resultText).toMatch(/was stopped/);
    expect(early.methods()).toEqual(["initialize", "session/new", "session/cancel"]);

    const aborted = harness();
    expect((await aborted.run({ signal: AbortSignal.abort() })).exitCode).toBe(1);
    expect(aborted.methods()).toEqual([]);
  });

  test("a turn that ends well after it was stopped is still a failed run", async () => {
    const agent = harness();
    const run = PROVIDERS.opencode.startRun({
      ...agent.request,
      onEvent: (event) => {
        if (event.type === "tool_call") run.stop();
      },
    });
    expect((await run.done).exitCode).toBe(1);
  });

  test("a cancelled turn's usage is incomplete even when the agent answers it", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const agent = harness({ prompt: { stopReason: "cancelled", usage } });
    await agent.run();
    expect(agent.meter.read()).toMatchObject({ stopReason: "cancelled", usageComplete: false });
  });

  test("an answer that lands after a stop leaves the usage incomplete", async () => {
    const agent = harness();
    const run = PROVIDERS.opencode.startRun({
      ...agent.request,
      spawn: scriptedChild((reply) => {
        run.stop();
        reply({ result: RECORDED_RESULT });
      }),
    });
    await run.done;
    expect(agent.meter.read()).toMatchObject({
      inputTokens: 92,
      stopReason: "cancelled",
      usageComplete: false,
    });
  });

  test("an approval asked for after a stop is cancelled", async () => {
    const agent = harness();
    const sent: Received[] = [];
    const run = PROVIDERS.opencode.startRun({
      ...agent.request,
      spawn: scriptedChild(
        (_reply, send) => {
          run.stop();
          send({
            id: "ask-late",
            method: "session/request_permission",
            params: { options: [{ optionId: "yes", kind: "allow_always" }] },
          });
        },
        (message) => sent.push(message),
      ),
    });
    await run.done;
    expect(sent.find(({ id }) => id === "ask-late")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });

  test("lines with leading space are metered", async () => {
    const agent = harness();
    const run = PROVIDERS.opencode.startRun({
      ...agent.request,
      spawn: scriptedChild((reply) => reply({ result: RECORDED_RESULT }), undefined, "  "),
    });
    expect((await run.done).exitCode).toBe(0);
    expect(agent.meter.read()).toMatchObject({ inputTokens: 92, usageComplete: true });
  });

  test("an agent still alive after its turn is ended, and the turn still counts", async () => {
    const agent = harness({ lingers: true });
    const result = await agent.run();
    expect(result).toEqual({ exitCode: 0, resultText: "done", sessionId: SESSION_ID });
    expect(agent.received().slice(-2)).toEqual([{ signal: "stdin closed" }, { signal: "SIGTERM" }]);
    expect(agent.methods()).not.toContain("session/cancel");
  }, 15_000);
});

describe("resuming", () => {
  test("uses session/resume when it is advertised, with the servers, model and effort again", async () => {
    const agent = harness();
    const result = await agent.run({
      resumeSessionId: SESSION_ID,
      mcpServers: UNIT_TOOLS,
      effort: "high",
    });
    expect(result).toMatchObject({ exitCode: 0, sessionId: SESSION_ID });
    expect(agent.methods()).toEqual([
      "initialize",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agent.paramsOf("session/resume")[0]).toMatchObject({
      sessionId: SESSION_ID,
      mcpServers: [{ name: "phoebe", headers: [{ value: `Bearer ${TOKEN}` }] }],
    });
  });

  test("falls back to session/load, and the replayed history counts for nothing", async () => {
    const agent = harness({
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      replay: [toolCall("old-1", "bash"), chunk("an old answer", "msg_0"), cost(5)],
      updates: [chunk("new")],
    });
    const result = await agent.run({ resumeSessionId: SESSION_ID });
    expect(agent.methods()).toContain("session/load");
    expect(result.resultText).toBe("new");
    expect(agent.meter.read()).toMatchObject({ toolCalls: {}, costUsd: null });
  });

  test("a session that will not reopen leaves no session id, so the engine starts afresh", async () => {
    const errors = { "session/resume": { code: -32603, message: "no such session" } };
    for (const script of [{ errors }, { agentCapabilities: {} }]) {
      const result = await harness(script).run({ resumeSessionId: "ses_gone" });
      expect(result).toMatchObject({ exitCode: 1, sessionId: null });
    }
  });

  test("only the session's cost so far comes off a resumed run's usage", async () => {
    const agent = harness();
    await agent.run();
    const total = agent.meter.read();
    const prior = { ...total, inputTokens: 80, costUsd: 0.1 };
    const alone = subtractPriorUsage(total, PROVIDERS.opencode.repeatedOnResume!(prior, "stream"));
    expect(alone.inputTokens).toBe(92);
    expect(alone.costUsd).toBeCloseTo(0.15);
  });
});

describe("a recorded Grok turn", () => {
  const GROK = "grok-4.7";
  const grokModel = modelOption(GROK, [{ value: GROK }, { value: "grok-4.6" }]);
  const reasoning = {
    id: "reasoning_effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: ["minimal", "low", "medium", "high", "xhigh"].map((value) => ({ value })),
  };
  const recordedUsage = {
    inputTokens: 64877,
    outputTokens: 451,
    totalTokens: 65328,
    cachedReadTokens: 48640,
    cacheCreationTokens: 0,
    reasoningTokens: 379,
    modelCalls: 4,
    costUsdTicks: 595000000,
    numTurns: 4,
  };
  const promptResult = (usage: Record<string, unknown>) => ({
    stopReason: "end_turn",
    _meta: {
      totalTokens: 17730,
      modelId: GROK,
      inputTokens: 17695,
      outputTokens: 28,
      cachedReadTokens: 17280,
      reasoningTokens: 26,
      usage,
    },
  });
  const script = {
    authMethods: ["cached_token", "grok.com"],
    signedIn: true,
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {}, resume: {}, close: {} },
    },
    options: [grokModel, reasoning],
    optionsAfter: [grokModel, reasoning],
    updates: [
      {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "use_tool",
        rawInput: { tool_name: "phoebe__get_number", tool_input: {} },
      },
      chunk("done"),
    ],
    prompt: promptResult(recordedUsage),
  };
  const grokRun = async (
    changes: Omit<AcpScript, "log"> = {},
    overrides: Partial<RunAgentOptions> = {},
  ) => {
    const agent = harness({ ...script, ...changes });
    const meter = PROVIDERS.grok.meterUsage();
    const result = await agent.run({
      provider: PROVIDERS.grok,
      model: GROK,
      mcpServers: UNIT_TOOLS,
      meter,
      ...overrides,
    });
    return { agent, result, usage: meter.read() };
  };

  test("opens a session on the saved sign-in with no authenticate, and sends the AGENTS.md rule", async () => {
    const { agent, result } = await grokRun({}, { effort: "xhigh" });

    expect(result).toEqual({ exitCode: 0, resultText: "done", sessionId: SESSION_ID });
    expect(agent.spawned[0]).toMatchObject({
      file: "grok",
      args: ["agent", "--always-approve", "--no-leader", "stdio"],
    });
    expect(agent.spawned[0]!.env["GROK_DISABLE_AUTOUPDATER"]).toBe("1");
    expect(agent.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agent.paramsOf("session/new")[0]).toMatchObject({
      mcpServers: [{ name: "phoebe", headers: [{ value: `Bearer ${TOKEN}` }] }],
      _meta: { rules: expect.stringContaining("AGENTS.md") },
    });
    expect(agent.paramsOf("session/set_config_option")).toEqual([
      { sessionId: SESSION_ID, configId: "model", value: GROK },
      { sessionId: SESSION_ID, configId: "reasoning_effort", value: "xhigh" },
    ]);
  });

  test("other ACP providers send no _meta", async () => {
    const opencode = harness();
    await opencode.run();
    expect(opencode.paramsOf("session/new")[0]).not.toHaveProperty("_meta");

    const gemini = modelOption("gemini-3.1-pro", [{ value: "gemini-3.1-pro" }]);
    const antigravity = harness({
      authMethods: ["gemini-api-key"],
      options: [gemini],
      optionsAfter: [gemini],
    });
    await antigravity.run({ provider: PROVIDERS.antigravity, model: "gemini-3.1-pro" });
    expect(antigravity.paramsOf("session/new")[0]).not.toHaveProperty("_meta");
  });

  test("reads the whole turn's usage and its cost in dollars", async () => {
    const { usage } = await grokRun();
    expect(usage).toMatchObject({
      inputTokens: 16237,
      outputTokens: 451,
      cacheReadTokens: 48640,
      cacheWriteTokens: 0,
      reasoningTokens: 379,
      costUsd: 0.0595,
      stopReason: "end_turn",
      usageComplete: true,
    });
  });

  test("a cost Grok leaves out is unknown, and usage it calls incomplete is recorded so", async () => {
    const { costUsdTicks: _left, ...uncosted } = recordedUsage;
    const { usage } = await grokRun({
      prompt: promptResult({ ...uncosted, usageIsIncomplete: true }),
    });
    expect(usage).toMatchObject({ outputTokens: 451, costUsd: null, usageComplete: false });
  });

  test("uncached input never goes below zero", async () => {
    const { usage } = await grokRun({
      prompt: promptResult({ inputTokens: 5, cachedReadTokens: 9 }),
    });
    expect(usage).toMatchObject({ inputTokens: 0, cacheReadTokens: 9 });
  });

  test("an MCP call is reported and counted under the tool it calls", async () => {
    const { agent, usage } = await grokRun();
    expect(agent.events).toContainEqual({
      type: "tool_call",
      name: "phoebe__get_number",
      args: "",
    });
    expect(usage.toolCalls).toEqual({ phoebe__get_number: 1 });
  });

  test("another agent's tool of the same title keeps its title", async () => {
    const agent = harness({ updates: script.updates });
    const meter = PROVIDERS.opencode.meterUsage();
    await agent.run({ meter });
    expect(agent.events).toContainEqual({ type: "tool_call", name: "use_tool", args: "" });
    expect(meter.read().toolCalls).toEqual({ use_tool: 1 });
  });

  test("a resumed run records its own tokens and cost with nothing taken off", async () => {
    const { usage: prior } = await grokRun();
    const { agent, usage } = await grokRun({}, { resumeSessionId: SESSION_ID });
    expect(agent.methods().slice(0, 2)).toEqual(["initialize", "session/resume"]);
    expect(subtractPriorUsage(usage, PROVIDERS.grok.repeatedOnResume!(prior, "stream"))).toEqual(
      usage,
    );
  });

  test("with no sign-in saved, the run fails before any prompt", async () => {
    const { agent, result } = await grokRun({ signedIn: false });
    expect(result).toMatchObject({ exitCode: 1, sessionId: null });
    expect(result.resultText).toContain("Authentication required");
    expect(result.resultText).toContain("run `grok login --device-code` in the container");
    expect(agent.methods()).toEqual(["initialize", "session/new"]);
  });
});
