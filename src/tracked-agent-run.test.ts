import { spawn as nodeSpawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import type { AgentRunRecord, AgentRunUsage } from "./contracts/unit-record.ts";
import { SESSION_USAGE_MAX_MS } from "./providers/agent-process.ts";
import { PROVIDERS } from "./providers/providers.ts";
import { SESSION_ID, type AcpScript } from "./providers/scripted-acp-agent.ts";
import type { Provider, SpawnAgent } from "./providers/types.ts";
import { noUsage } from "./providers/usage.ts";
import { runTrackedAgent, type TrackedAgentOptions } from "./tracked-agent-run.ts";
import {
  agentRunRecord,
  sessionTotals,
  usageReadingMs,
  type AgentRunTrack,
} from "./unit-record.ts";

const MODEL = "anthropic/claude-sonnet-5-6";
const AGENT = join(import.meta.dirname, "providers", "scripted-acp-agent.ts");

const toolCall = (toolCallId: string, title: string) => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title,
});
const cost = (amount: number) => ({
  sessionUpdate: "usage_update",
  cost: { amount, currency: "USD" },
});

const RECORDED_TURN: Partial<AcpScript> = {
  updates: [
    toolCall("call-1", "phoebe_phoebe_ping"),
    toolCall("call-2", "write"),
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong-7391" } },
    cost(0.0304824),
  ],
  prompt: {
    stopReason: "end_turn",
    usage: {
      inputTokens: 2,
      outputTokens: 7,
      totalTokens: 10788,
      cachedReadTokens: 10668,
      cachedWriteTokens: 111,
    },
  },
};

type Totals = {
  input: number;
  output: number;
  reasoning: number;
  read: number;
  write: number;
  cost: number;
  calls: number;
};
const exportOf = ({ input, output, reasoning, read, write, cost, calls }: Totals): string =>
  JSON.stringify({
    info: { cost, tokens: { input, output, reasoning, cache: { read, write } } },
    messages: [
      { info: { role: "user" }, parts: [] },
      ...Array.from({ length: calls }, () => ({
        info: { role: "assistant", modelID: "claude-sonnet-5-6", providerID: "anthropic" },
        parts: [],
      })),
    ],
  });
const RECORDED_EXPORT = exportOf({
  input: 8,
  output: 139,
  reasoning: 0,
  read: 21289,
  write: 10779,
  cost: 0.0304824,
  calls: 3,
});

const FROM_STREAM = {
  inputTokens: 2,
  outputTokens: 7,
  cacheReadTokens: 10668,
  cacheWriteTokens: 111,
  usageComplete: false,
};

async function tracked(
  opts: {
    provider?: Provider;
    model?: string;
    script?: Partial<AcpScript>;
    printed?: string;
    exportCode?: number;
    priorUsage?: AgentRunUsage;
    run?: Partial<TrackedAgentOptions>;
    onPrompted?: () => void;
  } = {},
): Promise<{
  track: AgentRunTrack;
  record: AgentRunRecord;
  exports: { env: Record<string, string> }[];
  exitCode: number;
  notes: string[];
}> {
  const { provider = PROVIDERS.opencode, model = MODEL, priorUsage } = opts;
  const dir = mkdtempSync(join(tmpdir(), "phoebe-tracked-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const exports: { env: Record<string, string> }[] = [];
  const spawn: SpawnAgent = (_file, args, { cwd, env }) => {
    const spawnNode = (nodeArgs: string[]) =>
      nodeSpawn(process.execPath, nodeArgs, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    if (args[0] === "export") {
      exports.push({ env });
      const print = `process.stdout.write(process.argv[1]); process.exitCode = ${opts.exportCode ?? 0}`;
      return spawnNode(["-e", print, opts.printed ?? RECORDED_EXPORT]);
    }
    const options = [
      { id: "model", category: "model", currentValue: model, options: [{ value: model }] },
    ];
    const script = { log: join(dir, "log"), options, ...RECORDED_TURN, ...opts.script };
    return spawnNode([AGENT, JSON.stringify(script)]);
  };
  const track: AgentRunTrack = {
    startedAt: new Date(0),
    promptSha: "f00d",
    costBasis: "api",
    meter: provider.meterUsage(),
    endedAt: null,
    exitCode: null,
    ...(priorUsage !== undefined ? { priorUsage } : {}),
    ...(provider.repeatedOnResume !== undefined
      ? { repeatedOnResume: provider.repeatedOnResume }
      : {}),
  };
  const lines: string[] = [];
  const { exitCode } = await runTrackedAgent({
    track,
    now: () => new Date(1000),
    provider,
    model,
    prompt: "the prompt",
    cwd: dir,
    env: { OPENCODE_DB: "/data/opencode.db", ANTHROPIC_API_KEY: "sk-one" },
    spawn,
    log: (line) => lines.push(line),
    onEvent: (event) => {
      if (event.type === "tool_call") opts.onPrompted?.();
    },
    ...(priorUsage !== undefined ? { resumeSessionId: SESSION_ID } : {}),
    ...opts.run,
  });
  return {
    track,
    record: agentRunRecord(track, new Date(2000)),
    exports,
    exitCode,
    notes: lines.filter((line) => line.includes("usage as incomplete")),
  };
}

describe("an OpenCode run", () => {
  test("records the session export's totals, and the stream's stop reason and tool calls", async () => {
    const { record, exports, notes } = await tracked();
    expect(record).toMatchObject({
      exitCode: 0,
      inputTokens: 8,
      outputTokens: 139,
      reasoningTokens: 0,
      cacheReadTokens: 21289,
      cacheWriteTokens: 10779,
      costUsd: 0.0304824,
      costBasis: "api",
      turns: 3,
      reportedModels: ["claude-sonnet-5-6"],
      stopReason: "end_turn",
      toolCalls: { phoebe_phoebe_ping: 1, write: 1 },
      usageComplete: true,
    });
    expect(exports).toEqual([
      { env: { OPENCODE_DB: "/data/opencode.db", OPENCODE_DISABLE_AUTOUPDATE: "1" } },
    ]);
    expect(notes).toEqual([]);
  });

  test.each([
    ["fails", { exportCode: 1 }, /exited with status 1/],
    ["is cut off", { printed: RECORDED_EXPORT.slice(0, 80) }, /did not print a session/],
  ])("keeps what ACP sent when the export %s", async (_how, opts, reason) => {
    const { record, notes, exitCode } = await tracked(opts);
    expect(exitCode).toBe(0);
    expect(record).toMatchObject({ ...FROM_STREAM, costUsd: 0.0304824, turns: null });
    expect(notes).toEqual([expect.stringMatching(reason)]);
  });

  test("is incomplete with no export, even when it called no tool", async () => {
    const { record } = await tracked({ exportCode: 1, script: { updates: [cost(0.1)] } });
    expect(record).toMatchObject({ inputTokens: 2, usageComplete: false });
  });

  test("that opened no session has no export to read", async () => {
    const errors = { "session/new": { code: -32603, message: "no" } };
    const { record, exports, notes } = await tracked({ script: { errors } });
    expect(exports).toEqual([]);
    expect(record).toMatchObject({ exitCode: 1, inputTokens: null, usageComplete: false });
    expect(notes).toEqual([expect.stringContaining("reported no session")]);
  });

  test("whose process died in its turn is incomplete, with the calls that had finished", async () => {
    const { record } = await tracked({ script: { prompt: "exit" } });
    expect(record).toMatchObject({ exitCode: 3, inputTokens: 8, turns: 3, usageComplete: false });
  });

  test("killed by its budget records what the stream showed and runs no export", async () => {
    const budget = new AbortController();
    const { record, exports } = await tracked({
      script: { prompt: "hang" },
      run: { signal: budget.signal },
      onPrompted: () => budget.abort(),
    });
    expect(exports).toEqual([]);
    expect(record).toMatchObject({ inputTokens: null, turns: null, usageComplete: false });
  });

  test("stopped for a pause still reads its export, as a lower bound", async () => {
    const stopper = new AbortController();
    const { record, exports } = await tracked({
      script: { prompt: "hang" },
      run: { signal: new AbortController().signal, stop: stopper.signal },
      onPrompted: () => stopper.abort(),
    });
    expect(exports).toHaveLength(1);
    expect(record).toMatchObject({ inputTokens: 8, turns: 3, usageComplete: false });
  });
});

describe("a resumed OpenCode run", () => {
  const priorUsage: AgentRunUsage = {
    ...noUsage(),
    inputTokens: 13626,
    outputTokens: 78,
    reasoningTokens: 253,
    cacheReadTokens: 13312,
    cacheWriteTokens: 0,
    costUsd: 0.02,
    turns: 4,
    usageComplete: true,
  };
  const printed = exportOf({
    input: 14015,
    output: 107,
    reasoning: 340,
    read: 26624,
    write: 0,
    cost: 0.05,
    calls: 6,
  });

  test("records the export's totals less those the session had before it", async () => {
    const { track, record } = await tracked({ priorUsage, printed });
    expect(record).toMatchObject({
      inputTokens: 389,
      outputTokens: 29,
      reasoningTokens: 87,
      cacheReadTokens: 13312,
      cacheWriteTokens: 0,
      turns: 2,
      usageComplete: true,
    });
    expect(record.costUsd).toBeCloseTo(0.03);
    expect(sessionTotals(track)).toMatchObject({ inputTokens: 14015, turns: 6 });
  });

  test.each([
    ["were a lower bound", { ...priorUsage, usageComplete: false }],
    ["came from ACP, before Phoebe read the export", { ...priorUsage, turns: null }],
  ])("is incomplete when the earlier totals %s", async (_why, prior) => {
    const { record } = await tracked({ priorUsage: prior, printed });
    expect(record).toMatchObject({ inputTokens: 389, usageComplete: false });
  });

  test("that falls back keeps ACP's token counts and takes the earlier cost off its cost", async () => {
    const { record } = await tracked({ priorUsage, exportCode: 1 });
    expect(record).toMatchObject(FROM_STREAM);
    expect(record.costUsd).toBeCloseTo(0.0104824);
  });
});

test("a run after one that fell back takes off what is known of the session, not the fallback's counts alone", async () => {
  const totals = { output: 9, reasoning: 0, read: 0, write: 0 };
  const first = await tracked({
    printed: exportOf({ ...totals, input: 13626, cost: 0.02, calls: 4 }),
  });
  const second = await tracked({ priorUsage: sessionTotals(first.track), exportCode: 1 });
  expect(second.record).toMatchObject(FROM_STREAM);
  const known = sessionTotals(second.track);
  expect(known).toMatchObject({ inputTokens: 13628, turns: 4, usageComplete: false });
  expect(known.costUsd).toBeCloseTo(0.0304824);

  const third = await tracked({
    priorUsage: known,
    printed: exportOf({ ...totals, input: 14100, cost: 0.05, calls: 7 }),
  });
  expect(third.record).toMatchObject({ inputTokens: 472, turns: 3, usageComplete: false });
});

test("the time an export takes is told apart from the run's own", async () => {
  const { track, record } = await tracked();
  expect(record.durationMs).toBe(1000);
  const exited = { ...track, endedAt: new Date(1000), usageReadAt: new Date(1600) };
  expect(usageReadingMs(exited, new Date(9000))).toBe(600);
  const { usageReadAt: _settled, ...reading } = exited;
  expect(usageReadingMs(reading, new Date(1400))).toBe(400 + SESSION_USAGE_MAX_MS);
  expect(usageReadingMs({ ...reading, endedAt: null }, new Date(1400))).toBe(0);
  const { sessionUsage: _none, ...unread } = reading;
  expect(usageReadingMs(unread, new Date(1400))).toBe(0);
});

describe("a provider with no session record of its own", () => {
  test("an Antigravity run is incomplete once it has called a tool", async () => {
    const run = (script: Partial<AcpScript>) =>
      tracked({
        provider: PROVIDERS.antigravity,
        model: "gemini-3.1-pro",
        script: { authMethods: ["gemini-api-key"], ...script },
      });
    const [called, answered] = await Promise.all([run({}), run({ updates: [] })]);
    expect(called.record).toMatchObject(FROM_STREAM);
    expect(answered.record).toMatchObject({ inputTokens: 2, usageComplete: true });
    expect([...called.exports, ...called.notes]).toEqual([]);
  });

  test("a resumed Grok run records its own usage whole", async () => {
    const usage = { inputTokens: 30, cachedReadTokens: 10, outputTokens: 5 };
    const { record, exports } = await tracked({
      provider: PROVIDERS.grok,
      model: "grok-4.7",
      priorUsage: { ...noUsage(), inputTokens: 500, usageComplete: false },
      script: { prompt: { stopReason: "end_turn", _meta: { usage } } },
    });
    expect(record).toMatchObject({ inputTokens: 20, outputTokens: 5, usageComplete: true });
    expect(exports).toEqual([]);
  });
});
