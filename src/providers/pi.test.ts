import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { subtractPriorUsage } from "../paused-unit.ts";
import { localExecution } from "../local-backend.ts";
import { runAgent, type RunAgentOptions } from "./run-agent.ts";
import { CLI_DRIVERS, PROVIDERS } from "./providers.ts";
import { piSessionStore } from "./session-store.ts";
import type { AgentChild, AgentEvent, McpServer, SpawnAgent } from "./types.ts";
import { costBasisFor, meterPiUsage } from "./usage.ts";

function recorded(name: string): string[] {
  return readFileSync(join(import.meta.dirname, "fixtures", `${name}.jsonl`), "utf8")
    .trimEnd()
    .split("\n");
}

const FIRST_RUN = recorded("pi-first-run");
const SECOND_RUN = recorded("pi-second-run");
const MODEL = "anthropic/claude-sonnet-5-6";
const TOKEN = "unit-token-value";

const phoebe: McpServer = {
  name: "phoebe",
  transport: "http",
  url: "http://127.0.0.1:4321/mcp",
  bearerTokenEnvVar: "PHOEBE_MCP_TOKEN",
};

const assistantEnd = (message: Record<string, unknown>): string =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", ...message } });

const REFUSED = assistantEnd({ content: [], stopReason: "error", errorMessage: "401 bad key" });

type Spawned = {
  args: readonly string[];
  env: Record<string, string>;
  stdin: string[];
  stdinEnded: boolean;
  files: Record<string, string>;
};

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-pi-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakePi(
  lines: readonly string[],
  opts: {
    exitCode?: number;
    staysUp?: boolean;
    during?: (env: Record<string, string>) => void;
  } = {},
): { spawn: SpawnAgent; spawned: Spawned[] } {
  const spawned: Spawned[] = [];
  const spawn: SpawnAgent = (file, args, { env }) => {
    expect(file).toBe("pi");
    const configDir = env["PI_CODING_AGENT_DIR"]!;
    const run: Spawned = {
      args,
      env,
      stdin: [],
      stdinEnded: false,
      files: Object.fromEntries(
        readdirSync(configDir).map((name) => [name, readFileSync(join(configDir, name), "utf8")]),
      ),
    };
    spawned.push(run);
    let emit: (chunk: string) => void = () => {};
    let close: (code: number | null) => void = () => {};
    queueMicrotask(() => {
      opts.during?.(env);
      for (const line of lines) emit(`${line}\n`);
      if (opts.staysUp !== true) close(opts.exitCode ?? 0);
    });
    return {
      stdout: { on: (_event, listener) => (emit = listener) },
      stderr: { on: () => {} },
      stdin: {
        write: (data: string) => run.stdin.push(data),
        end: () => (run.stdinEnded = true),
      },
      on: (event: string, listener: (value: never) => void) => {
        if (event === "close") close = listener as (code: number | null) => void;
      },
      kill: () => {
        close(143);
        return true;
      },
    } as AgentChild;
  };
  return { spawn, spawned };
}

async function runPi(agent: { spawn: SpawnAgent }, overrides: Partial<RunAgentOptions> = {}) {
  const events: AgentEvent[] = [];
  const log: string[] = [];
  const meter = meterPiUsage();
  const result = await runAgent({
    provider: PROVIDERS.pi,
    model: MODEL,
    prompt: "do the thing",
    cwd: "/w",
    env: { PATH: "/bin", ANTHROPIC_API_KEY: "key-value", PHOEBE_MCP_TOKEN: TOKEN },
    mcpServers: [phoebe],
    spawn: agent.spawn,
    log: (line) => log.push(line),
    meter,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return { result, events, log, usage: meter.read() };
}

const flagValue = (args: readonly string[], flag: string): string | undefined =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

describe("a run on the recorded stream", () => {
  test("reports the session id, the last message's text and one call for each tool", async () => {
    const { result, events, log } = await runPi(fakePi(FIRST_RUN));
    const sessionId = (JSON.parse(FIRST_RUN[0]!) as { id: string }).id;

    expect(result).toEqual({ exitCode: 0, resultText: "done", sessionId });
    expect(events[0]).toEqual({ type: "session", sessionId });
    expect(events.filter((event) => event.type === "tool_call")).toEqual([
      { type: "tool_call", name: "mcp__phoebe__phoebe_ping", args: "" },
      { type: "tool_call", name: "write", args: "hello-pi.txt" },
    ]);
    expect(events.filter((event) => event.type === "text")).toEqual([
      { type: "text", text: "done" },
    ]);
    expect(log).toEqual([
      "[pi] mcp__phoebe__phoebe_ping:",
      "[pi] write: hello-pi.txt",
      "[pi] done",
    ]);
  });

  test("adds up the usage of its three assistant messages", async () => {
    const { usage } = await runPi(fakePi(FIRST_RUN));
    expect(usage).toEqual({
      inputTokens: 8,
      outputTokens: 119,
      cacheReadTokens: 5043,
      cacheWriteTokens: 2645,
      reasoningTokens: 0,
      costUsd: expect.closeTo(0.0083228, 10) as number,
      turns: 3,
      providerDurationMs: null,
      stopReason: "stop",
      reportedModels: ["claude-sonnet-5-6"],
      usageComplete: true,
      toolCalls: { mcp__phoebe__phoebe_ping: 1, write: 1 },
    });
  });

  test("a resumed run reports the same session and meters its own message alone", async () => {
    const { result, usage } = await runPi(fakePi(SECOND_RUN), { resumeSessionId: "<session-id>" });
    expect(result).toEqual({ exitCode: 0, resultText: "pong-7391", sessionId: "<session-id>" });
    expect(usage).toMatchObject({ inputTokens: 4, outputTokens: 7, turns: 1, usageComplete: true });
    const prior = { ...usage, inputTokens: 300, turns: 9, costUsd: 0.5 };
    expect(subtractPriorUsage(usage, PROVIDERS.pi.repeatedOnResume!(prior, "stream"))).toEqual(
      usage,
    );
  });

  test("cut off before agent_settled, it keeps what arrived as incomplete usage", async () => {
    const firstMessage = FIRST_RUN.findIndex((line) => line.startsWith('{"type":"turn_end"')) + 1;
    const { usage } = await runPi(fakePi(FIRST_RUN.slice(0, firstMessage), { exitCode: 143 }));
    expect(usage).toMatchObject({
      inputTokens: 4,
      outputTokens: 39,
      costUsd: 0.006638,
      turns: 1,
      stopReason: "toolUse",
      usageComplete: false,
    });
  });
});

describe("the command", () => {
  test("runs one prompt in JSON mode without the repository's project files, stdin closed", async () => {
    const agent = fakePi(FIRST_RUN);
    await runPi(agent);
    const { args, stdin, stdinEnded } = agent.spawned[0]!;
    expect(args).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-approve",
      "--model",
      MODEL,
      "--",
      "do the thing",
    ]);
    expect(stdin).toEqual([]);
    expect(stdinEnded).toBe(true);
  });

  test("takes an effort as --thinking", async () => {
    const agent = fakePi(FIRST_RUN);
    await runPi(agent, { effort: "high" });
    expect(flagValue(agent.spawned[0]!.args, "--thinking")).toBe("high");
  });

  test("names the session on a resumed run, before the prompt", async () => {
    const agent = fakePi(SECOND_RUN);
    await runPi(agent, { resumeSessionId: "sess-1" });
    const { args } = agent.spawned[0]!;
    expect(flagValue(args, "--session")).toBe("sess-1");
    expect(args.indexOf("--session")).toBeLessThan(args.indexOf("--"));
  });

  test("a prompt that opens with a dash or an @ is still the prompt", () => {
    const promptArgs = (prompt: string) =>
      CLI_DRIVERS.pi.buildCommand({ cwd: "/w", prompt, model: MODEL }).argv.slice(-2);
    expect(promptArgs("- a list")).toEqual(["--", "- a list"]);
    expect(promptArgs("@octo asked")).toEqual(["--", "\n@octo asked"]);
  });

  test("a prompt too large for one argument is refused, and leaves no config folder", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("phoebe-mcp-pi-"));
    const agent = fakePi(FIRST_RUN);
    await expect(runPi(agent, { prompt: "x".repeat(121 * 1024) })).rejects.toThrow(/Pi prompt is/);
    expect(agent.spawned).toEqual([]);
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith("phoebe-mcp-pi-"));
    expect(after).toEqual(before);
  });
});

describe("the config folder", () => {
  test("holds one mcp.json with the run's servers, and the token in no file, argument or log line", async () => {
    const agent = fakePi(FIRST_RUN);
    const { log } = await runPi(agent, {
      mcpServers: [phoebe, { name: "local", transport: "stdio", command: "serve", args: ["-x"] }],
    });
    const { files, args, env } = agent.spawned[0]!;
    expect(Object.keys(files)).toEqual(["mcp.json"]);
    expect(JSON.parse(files["mcp.json"]!)).toEqual({
      mcpServers: {
        phoebe: {
          url: "http://127.0.0.1:4321/mcp",
          headers: { Authorization: "Bearer ${PHOEBE_MCP_TOKEN}" },
          exposure: "direct",
        },
        local: { command: "serve", args: ["-x"], env: {}, exposure: "direct" },
      },
    });
    expect(env["PHOEBE_MCP_TOKEN"]).toBe(TOKEN);
    expect(files["mcp.json"]).not.toContain(TOKEN);
    expect(args.join(" ")).not.toContain(TOKEN);
    expect(log.join("\n")).not.toContain(TOKEN);
  });

  test("is new for each run and gone after it, with whatever Pi wrote there", async () => {
    const agent = fakePi(FIRST_RUN, {
      during: (env) => writeFileSync(join(env["PI_CODING_AGENT_DIR"]!, "auth.json"), "{}"),
    });
    await runPi(agent);
    await runPi(agent);
    const dirs = agent.spawned.map(({ env }) => env["PI_CODING_AGENT_DIR"]!);
    expect(new Set(dirs).size).toBe(2);
    expect(dirs.map((dir) => existsSync(dir))).toEqual([false, false]);
  });

  test("is gone after a run that was stopped", async () => {
    const stopper = new AbortController();
    const agent = fakePi(FIRST_RUN.slice(0, 5), { staysUp: true });
    const running = runPi(agent, { signal: stopper.signal });
    await vi.waitUntil(() => agent.spawned.length > 0);
    const dir = agent.spawned[0]!.env["PI_CODING_AGENT_DIR"]!;
    expect(existsSync(dir)).toBe(true);
    stopper.abort();
    expect((await running).result.exitCode).toBe(143);
    expect(existsSync(dir)).toBe(false);
  });

  test("a run with no MCP servers gets its own folder too", async () => {
    const agent = fakePi(FIRST_RUN);
    await runPi(agent, { mcpServers: [] });
    const { files, env } = agent.spawned[0]!;
    expect(JSON.parse(files["mcp.json"]!)).toEqual({ mcpServers: {} });
    expect(existsSync(env["PI_CODING_AGENT_DIR"]!)).toBe(false);
  });
});

describe("sessions", () => {
  test("a resumed run finds the session a first run left in the engine's folder", async () => {
    const dir = join(scratch(), "sessions", "pi");
    const env = {
      ANTHROPIC_API_KEY: "k",
      PHOEBE_MCP_TOKEN: TOKEN,
      ...(await piSessionStore(dir, {}, localExecution())),
    };
    const first = fakePi(FIRST_RUN, {
      during: (runEnv) =>
        writeFileSync(join(runEnv["PI_CODING_AGENT_SESSION_DIR"]!, "t_sess-1.jsonl"), "saved"),
    });
    await runPi(first, { env });

    let found: string[] = [];
    const second = fakePi(SECOND_RUN, {
      during: (runEnv) => (found = readdirSync(runEnv["PI_CODING_AGENT_SESSION_DIR"]!)),
    });
    await runPi(second, { env, resumeSessionId: "sess-1" });
    expect(second.spawned[0]!.env["PI_CODING_AGENT_SESSION_DIR"]).toBe(dir);
    expect(found).toEqual(["t_sess-1.jsonl"]);
  });

  test("a run the engine keeps no session for writes it in the folder that is removed", async () => {
    const agent = fakePi(FIRST_RUN);
    await runPi(agent);
    const { env } = agent.spawned[0]!;
    expect(env["PI_CODING_AGENT_SESSION_DIR"]).toBe(join(env["PI_CODING_AGENT_DIR"]!, "sessions"));
  });
});

describe("how a run ends", () => {
  test("a last message that is an error fails the run and logs why, even on exit 0", async () => {
    const { result, log } = await runPi(fakePi([FIRST_RUN[0]!, REFUSED], { exitCode: 0 }));
    expect(result).toMatchObject({ exitCode: 1, resultText: "" });
    expect(log).toEqual(["[pi:stderr] 401 bad key"]);
  });

  test("an error Pi retried past does not fail the run", async () => {
    const { result } = await runPi(
      fakePi([
        REFUSED,
        assistantEnd({ content: [{ type: "text", text: "ok" }], stopReason: "stop" }),
      ]),
    );
    expect(result).toMatchObject({ exitCode: 0, resultText: "ok" });
  });

  test("the process's own exit code stands, and text that is not JSON is passed over", async () => {
    const lines = [FIRST_RUN[0]!, "No API key found for anthropic.", "{not json"];
    const { result } = await runPi(fakePi(lines, { exitCode: 3 }));
    expect(result.exitCode).toBe(3);
  });
});

test("the declared capabilities", () => {
  expect(PROVIDERS.pi.capabilities).toEqual({
    mcpInjection: "temp-home",
    sessionResume: true,
    credentialProxy: false,
    effortFlag: true,
  });
});

test("Pi's cost is billed spend", () => {
  expect(costBasisFor("pi", { ANTHROPIC_API_KEY: "k" })).toBe("api");
});
