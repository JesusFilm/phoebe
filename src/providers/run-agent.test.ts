import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vite-plus/test";
import { AGENT_KILL_GRACE_MS, AGENT_STOP_MAX_MS, cliProvider } from "./cli-runner.ts";
import { McpSetupError, runAgent } from "./run-agent.ts";
import type { AgentChild, AgentRunRequest, Provider, SpawnAgent } from "./types.ts";
import { PROVIDERS } from "./providers.ts";
import { meterClaudeUsage } from "./usage.ts";

type Listener = (...args: never[]) => void;

function makeFakeChild(): {
  child: AgentChild;
  written: string[];
  ended: () => boolean;
  emitStdout: (data: string) => void;
  emitStderr: (data: string) => void;
  close: (code: number | null) => void;
  signals: NodeJS.Signals[];
} {
  const listeners = new Map<string, Listener[]>();
  const on = (key: string, listener: Listener): void => {
    listeners.set(key, [...(listeners.get(key) ?? []), listener]);
  };
  const emit = (key: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(key) ?? []) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  };
  const written: string[] = [];
  const signals: NodeJS.Signals[] = [];
  let stdinEnded = false;
  const child: AgentChild = {
    stdout: { on: (event, l) => on(`stdout:${event}`, l as Listener) },
    stderr: { on: (event, l) => on(`stderr:${event}`, l as Listener) },
    stdin: {
      write: (data: string) => written.push(data),
      end: () => {
        stdinEnded = true;
      },
    },
    on: (event: string, l: Listener) => on(`child:${event}`, l),
    kill: (signal) => {
      signals.push(signal ?? "SIGTERM");
      return true;
    },
  };
  return {
    child,
    written,
    ended: () => stdinEnded,
    emitStdout: (data) => emit("stdout:data", Buffer.from(data)),
    emitStderr: (data) => emit("stderr:data", Buffer.from(data)),
    close: (code) => emit("child:close", code),
    signals,
  };
}

describe("runAgent", () => {
  test("spawns the provider command with the given cwd and env, pipes stdin, maps exit code", async () => {
    const fake = makeFakeChild();
    let spawned: {
      file: string;
      args: readonly string[];
      cwd: string;
      env: Record<string, string>;
    } | null = null;
    const spawn: SpawnAgent = (file, args, opts) => {
      spawned = { file, args, ...opts };
      queueMicrotask(() => {
        fake.emitStdout(`${JSON.stringify({ type: "result", result: "finished" })}\n`);
        fake.close(0);
      });
      return fake.child;
    };

    const result = await runAgent({
      provider: PROVIDERS.claude,
      model: "claude-m",
      prompt: "the prompt",
      cwd: "/work/tree",
      env: { PATH: "/bin", CI: "true" },
      spawn,
      log: () => {},
    });

    expect(spawned!.file).toBe("claude");
    expect(spawned!.cwd).toBe("/work/tree");
    expect(spawned!.env).toEqual({ PATH: "/bin", CI: "true" });
    expect(fake.written.join("")).toBe("the prompt");
    expect(fake.ended()).toBe(true);
    expect(result).toEqual({ exitCode: 0, resultText: "finished", sessionId: null });
  });

  test("keeps the last result across chunk-split lines and maps failure exit codes", async () => {
    const fake = makeFakeChild();
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        const line = JSON.stringify({ type: "result", result: "partial answer" });
        fake.emitStdout(line.slice(0, 10));
        fake.emitStdout(`${line.slice(10)}\n`);
        fake.close(3);
      });
      return fake.child;
    };

    const result = await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: () => {},
    });

    expect(result).toEqual({ exitCode: 3, resultText: "partial answer", sessionId: null });
  });

  test("with a tenant and no unit, the line is the pipeline bracket then the provider", async () => {
    const fake = makeFakeChild();
    const claudeTextLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Reading file" }] },
    });
    const claudeToolLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
    });
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        fake.emitStdout(`${claudeTextLine}\n`);
        fake.emitStdout(`${claudeToolLine}\n`);
        fake.close(0);
      });
      return fake.child;
    };
    const logged: string[] = [];
    await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: (line) => logged.push(line),
      deployment: "phoebe",
      tenant: "JesusFilm/phoebe",
      pipeline: "work",
    });
    expect(logged).toEqual([
      "[phoebe:JesusFilm/phoebe:work][claude] Reading file",
      "[phoebe:JesusFilm/phoebe:work][claude] Bash: ls",
    ]);
  });

  test("with a unit, its bracket sits between the pipeline's and the provider's", async () => {
    const fake = makeFakeChild();
    const claudeTextLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Reading file" }] },
    });
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        fake.emitStdout(`${claudeTextLine}\n`);
        fake.emitStderr("cli warning\n");
        fake.close(0);
      });
      return fake.child;
    };
    const logged: string[] = [];
    await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: (line) => logged.push(line),
      deployment: "phoebe",
      tenant: "JesusFilm/phoebe",
      pipeline: "work",
      unit: "issues issue:88",
    });
    expect(logged).toEqual([
      "[phoebe:JesusFilm/phoebe:work][issues issue:88][claude] Reading file",
      "[phoebe:JesusFilm/phoebe:work][issues issue:88][claude:stderr] cli warning",
    ]);
  });

  test("with a tenant alone, the bracket defaults the deployment and the pipeline", async () => {
    const fake = makeFakeChild();
    const claudeTextLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Reading file" }] },
    });
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        fake.emitStdout(`${claudeTextLine}\n`);
        fake.emitStderr("cli warning\n");
        fake.close(0);
      });
      return fake.child;
    };
    const logged: string[] = [];
    await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: (line) => logged.push(line),
      tenant: "JesusFilm/phoebe",
    });
    expect(logged).toEqual([
      "[JesusFilm/phoebe:JesusFilm/phoebe:work][claude] Reading file",
      "[JesusFilm/phoebe:JesusFilm/phoebe:work][claude:stderr] cli warning",
    ]);
  });

  test("prefixes every physical line of multi-line text and stderr (#686)", async () => {
    const fake = makeFakeChild();
    const textLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "one\ntwo" }] },
    });
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        fake.emitStdout(`${textLine}\n`);
        fake.emitStderr("warn a\nwarn b\n");
        fake.close(0);
      });
      return fake.child;
    };
    const logged: string[] = [];
    await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: (line) => logged.push(line),
      deployment: "fleet",
      tenant: "acme/widget",
      pipeline: "work",
    });
    expect(logged).toEqual([
      "[fleet:acme/widget:work][claude] one",
      "[fleet:acme/widget:work][claude] two",
      "[fleet:acme/widget:work][claude:stderr] warn a",
      "[fleet:acme/widget:work][claude:stderr] warn b",
    ]);
  });

  test("without tenant, log brackets use bare provider name", async () => {
    const fake = makeFakeChild();
    const claudeTextLine = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Reading file" }] },
    });
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => {
        fake.emitStdout(`${claudeTextLine}\n`);
        fake.close(0);
      });
      return fake.child;
    };
    const logged: string[] = [];
    await runAgent({
      provider: PROVIDERS.claude,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: (line) => logged.push(line),
    });
    expect(logged).toEqual(["[claude] Reading file"]);
  });

  test("null exit code (signal kill) maps to failure", async () => {
    const fake = makeFakeChild();
    const spawn: SpawnAgent = () => {
      queueMicrotask(() => fake.close(null));
      return fake.child;
    };
    const result = await runAgent({
      provider: PROVIDERS.codex,
      model: "m",
      prompt: "p",
      cwd: "/w",
      env: {},
      spawn,
      log: () => {},
    });
    expect(result.exitCode).toBe(1);
  });
});

type Spawned = { file: string; args: readonly string[]; env: Record<string, string> };

function spawnReplying(lines: readonly object[], fake = makeFakeChild()) {
  const spawned: Spawned[] = [];
  const spawn: SpawnAgent = (file, args, opts) => {
    spawned.push({ file, args, env: opts.env });
    queueMicrotask(() => {
      for (const line of lines) fake.emitStdout(`${JSON.stringify(line)}\n`);
      fake.close(0);
    });
    return fake.child;
  };
  return { spawn, spawned, fake };
}

function recordingProvider(overrides: Partial<Provider["capabilities"]>): {
  provider: Provider;
  requests: AgentRunRequest[];
} {
  const requests: AgentRunRequest[] = [];
  const provider: Provider = {
    name: "claude",
    capabilities: {
      mcpInjection: "strict",
      sessionResume: false,
      credentialProxy: false,
      effortFlag: false,
      ...overrides,
    },
    startRun: (request) => {
      requests.push(request);
      return { done: Promise.resolve({ exitCode: 0, resultText: "", sessionId: null }), stop() {} };
    },
    meterUsage: meterClaudeUsage,
  };
  return { provider, requests };
}

const base = { model: "m", prompt: "p", cwd: "/w", env: {}, log: () => {} };

describe("runAgent sessions", () => {
  test("reports the session id Claude announces on its init line", async () => {
    const { spawn } = spawnReplying([
      { type: "system", subtype: "init", session_id: "sess-1" },
      { type: "result", result: "ok" },
    ]);
    const events: unknown[] = [];
    const result = await runAgent({
      ...base,
      provider: PROVIDERS.claude,
      spawn,
      onEvent: (event) => events.push(event),
    });
    expect(result).toEqual({ exitCode: 0, resultText: "ok", sessionId: "sess-1" });
    expect(events).toContainEqual({ type: "session", sessionId: "sess-1" });
  });

  test("reports the thread id Codex announces as the session id", async () => {
    const { spawn } = spawnReplying([{ type: "thread.started", thread_id: "thread-9" }]);
    const result = await runAgent({ ...base, provider: PROVIDERS.codex, spawn });
    expect(result.sessionId).toBe("thread-9");
  });

  test("a resumed Claude run passes --resume and the answer on stdin", async () => {
    const { spawn, spawned, fake } = spawnReplying([]);
    await runAgent({
      ...base,
      provider: PROVIDERS.claude,
      prompt: "the answer",
      resumeSessionId: "sess-1",
      spawn,
    });
    const args = spawned[0]!.args;
    expect(args[args.indexOf("--resume") + 1]).toBe("sess-1");
    expect(args.slice(-2)).toEqual(["-p", "-"]);
    expect(fake.written.join("")).toBe("the answer");
  });

  test("a resumed Codex run resumes the thread in the run's worktree", async () => {
    const { spawn, spawned, fake } = spawnReplying([]);
    await runAgent({
      ...base,
      provider: PROVIDERS.codex,
      cwd: "/work/tree",
      prompt: "the answer",
      resumeSessionId: "thread-9",
      spawn,
    });
    expect(spawned[0]!.args.slice(-5)).toEqual(["--cd", "/work/tree", "resume", "thread-9", "-"]);
    expect(fake.written.join("")).toBe("the answer");
  });

  test("refuses to resume on a provider without sessionResume", async () => {
    const { spawn, spawned } = spawnReplying([]);
    await expect(
      runAgent({ ...base, provider: PROVIDERS.cursor, resumeSessionId: "chat-1", spawn }),
    ).rejects.toThrow(/cannot resume/);
    expect(spawned).toEqual([]);
  });
});

describe("runAgent capability gating", () => {
  test("hands effort only to a provider whose effortFlag is set", async () => {
    const without = recordingProvider({ effortFlag: false });
    await runAgent({ ...base, provider: without.provider, effort: "high" });
    expect(without.requests[0]!.effort).toBeUndefined();

    const withFlag = recordingProvider({ effortFlag: true });
    await runAgent({ ...base, provider: withFlag.provider, effort: "high" });
    expect(withFlag.requests[0]!.effort).toBe("high");
  });

  test("refuses MCP servers on a provider whose mcpInjection is none", async () => {
    const { provider, requests } = recordingProvider({ mcpInjection: "none" });
    await expect(
      runAgent({
        ...base,
        provider,
        mcpServers: [{ name: "phoebe", transport: "http", url: "http://127.0.0.1:1/mcp" }],
      }),
    ).rejects.toThrow(/cannot take MCP servers/);
    expect(requests).toEqual([]);
  });

  test("hands MCP servers through to the runner", async () => {
    const { provider, requests } = recordingProvider({ mcpInjection: "acp" });
    const mcpServers = [
      { name: "phoebe", transport: "http", url: "http://127.0.0.1:1/mcp" },
    ] as const;
    await runAgent({ ...base, provider, mcpServers });
    expect(requests[0]!.mcpServers).toEqual(mcpServers);
  });
});

describe("runAgent credential proxy launch", () => {
  const proxy = { baseUrl: "http://127.0.0.1:4100", token: "phoebe-proxy-run-token" };

  test("a proxied Claude run gets the token as its key and the loopback base URL", async () => {
    const { spawn, spawned } = spawnReplying([]);
    await runAgent({
      ...base,
      provider: PROVIDERS.claude,
      env: { PATH: "/bin" },
      credentialProxy: { ...proxy, keyVar: "CLAUDE_CODE_OAUTH_TOKEN" },
      spawn,
    });
    expect(spawned[0]!.env).toEqual({
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:4100/anthropic",
      CLAUDE_CODE_OAUTH_TOKEN: "phoebe-proxy-run-token",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  });

  test("a proxied Codex run gets a generated model provider pointed at the proxy", async () => {
    const { spawn, spawned } = spawnReplying([]);
    await runAgent({
      ...base,
      provider: PROVIDERS.codex,
      env: { PATH: "/bin" },
      credentialProxy: { ...proxy, keyVar: "CODEX_API_KEY" },
      resumeSessionId: "thread-9",
      spawn,
    });
    const { args, env } = spawned[0]!;
    expect(env).toMatchObject({
      CODEX_API_KEY: "phoebe-proxy-run-token",
      NO_PROXY: "127.0.0.1,localhost",
    });
    expect(args.slice(0, 9)).toEqual([
      "exec",
      "-c",
      'model_providers.phoebe={name="phoebe",base_url="http://127.0.0.1:4100/openai/v1",wire_api="responses",env_key="CODEX_API_KEY"}',
      "-c",
      'model_provider="phoebe"',
      "-c",
      "features.plugins=false",
      "-c",
      "analytics.enabled=false",
    ]);
    expect(args.slice(-3)).toEqual(["resume", "thread-9", "-"]);
  });

  test("an unproxied run spawns with its env as given", async () => {
    const { spawn, spawned } = spawnReplying([]);
    await runAgent({ ...base, provider: PROVIDERS.codex, env: { CODEX_API_KEY: "k" }, spawn });
    expect(spawned[0]!.env).toEqual({ CODEX_API_KEY: "k" });
    expect(spawned[0]!.args).not.toContain("-c");
  });

  test("refuses the proxy on a provider whose credentialProxy is not set", async () => {
    const { spawn, spawned } = spawnReplying([]);
    await expect(
      runAgent({
        ...base,
        provider: PROVIDERS.cursor,
        credentialProxy: { ...proxy, keyVar: "CURSOR_API_KEY" },
        spawn,
      }),
    ).rejects.toThrow(/credential proxy/);
    expect(spawned).toEqual([]);
  });

  test("a provider must declare credentialProxy exactly when it has the wiring", () => {
    expect(() =>
      cliProvider({
        name: "cursor",
        capabilities: {
          mcpInjection: "temp-home",
          sessionResume: false,
          credentialProxy: true,
          effortFlag: false,
        },
        driver: { buildCommand: () => ({ argv: ["agent"] }), parseStreamLine: () => [] },
        meterUsage: meterClaudeUsage,
      }),
    ).toThrow(/credentialProxy/);
  });
});

describe("CLI runner lifecycle", () => {
  test("stop sends SIGTERM, then SIGKILL once the grace runs out", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeChild();
      const run = PROVIDERS.claude.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env: {},
        spawn: () => fake.child,
      });
      run.stop();
      run.stop();
      expect(fake.signals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(AGENT_KILL_GRACE_MS);
      expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
      fake.close(null);
      expect((await run.done).exitCode).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a SIGKILLed child whose output never closes is given up on once the stop bound runs out", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeChild();
      const run = PROVIDERS.claude.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env: {},
        spawn: () => fake.child,
      });
      let settled = false;
      void run.done.then(() => {
        settled = true;
      });
      fake.emitStdout(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "s-1" })}\n`,
      );
      run.stop();
      vi.advanceTimersByTime(AGENT_KILL_GRACE_MS);
      expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
      vi.advanceTimersByTime(AGENT_STOP_MAX_MS - AGENT_KILL_GRACE_MS - 1);
      await Promise.resolve();
      expect(settled).toBe(false);
      vi.advanceTimersByTime(1);
      expect(await run.done).toEqual({ exitCode: 1, resultText: "", sessionId: "s-1" });
      fake.close(0);
      expect(await run.done).toEqual({ exitCode: 1, resultText: "", sessionId: "s-1" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a child that exits within the grace is not killed again", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeChild();
      const run = PROVIDERS.codex.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env: {},
        spawn: () => fake.child,
      });
      run.stop();
      fake.close(143);
      vi.advanceTimersByTime(AGENT_KILL_GRACE_MS);
      expect(fake.signals).toEqual(["SIGTERM"]);
      run.stop();
      expect(fake.signals).toEqual(["SIGTERM"]);
      expect(await run.done).toEqual({ exitCode: 143, resultText: "", sessionId: null });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an aborted signal stops the run", async () => {
    const fake = makeFakeChild();
    const controller = new AbortController();
    const run = PROVIDERS.claude.startRun({
      prompt: "p",
      model: "m",
      cwd: "/w",
      env: {},
      signal: controller.signal,
      spawn: () => fake.child,
    });
    controller.abort();
    expect(fake.signals).toEqual(["SIGTERM"]);
    fake.close(null);
    await run.done;
  });

  test("a CLI driver with no MCP injection refuses MCP servers rather than drop them", () => {
    const spawned: string[] = [];
    const provider = cliProvider({
      name: "claude",
      capabilities: {
        mcpInjection: "strict",
        sessionResume: false,
        credentialProxy: false,
        effortFlag: false,
      },
      driver: { buildCommand: () => ({ argv: ["claude"] }), parseStreamLine: () => [] },
      meterUsage: meterClaudeUsage,
    });
    expect(() =>
      provider.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env: {},
        mcpServers: [{ name: "phoebe", transport: "http", url: "http://127.0.0.1:1/mcp" }],
        spawn: (file) => {
          spawned.push(file);
          return makeFakeChild().child;
        },
      }),
    ).toThrow(/cannot inject MCP servers/);
    expect(spawned).toEqual([]);
  });

  test("a provider must declare sessionResume exactly when its driver can resume", () => {
    expect(() =>
      cliProvider({
        name: "cursor",
        capabilities: {
          mcpInjection: "temp-home",
          sessionResume: true,
          credentialProxy: false,
          effortFlag: false,
        },
        driver: { buildCommand: () => ({ argv: ["agent"] }), parseStreamLine: () => [] },
        meterUsage: meterClaudeUsage,
      }),
    ).toThrow(/sessionResume/);
  });
});

describe("per-run MCP injection", () => {
  const phoebe = [
    {
      name: "phoebe",
      transport: "http",
      url: "http://127.0.0.1:4321/mcp",
      bearerTokenEnvVar: "PHOEBE_MCP_TOKEN",
    },
  ] as const;
  const env = { PHOEBE_MCP_TOKEN: "tok-1" };

  function spawnCapturing(lines: readonly object[], read: (spawned: Spawned) => unknown) {
    const fake = makeFakeChild();
    const captured: unknown[] = [];
    const spawned: Spawned[] = [];
    const spawn: SpawnAgent = (file, args, opts) => {
      const entry = { file, args, env: opts.env };
      spawned.push(entry);
      captured.push(read(entry));
      queueMicrotask(() => {
        for (const line of lines) fake.emitStdout(`${JSON.stringify(line)}\n`);
        fake.close(0);
      });
      return fake.child;
    };
    return { spawn, spawned, captured, fake };
  }

  const connected = {
    type: "system",
    subtype: "init",
    session_id: "s",
    mcp_servers: [{ name: "phoebe", status: "connected" }],
  };

  test("claude gets --strict-mcp-config and a private config file carrying the token", async () => {
    const { spawn, spawned, captured } = spawnCapturing([connected], ({ args }) => {
      const file = args[args.indexOf("--mcp-config") + 1]!;
      return { file, config: JSON.parse(readFileSync(file, "utf8")), mode: statSync(file).mode };
    });
    await runAgent({ ...base, env, provider: PROVIDERS.claude, mcpServers: phoebe, spawn });
    const args = spawned[0]!.args;
    expect(args).toContain("--strict-mcp-config");
    expect(args.indexOf("--mcp-config")).toBeLessThan(args.indexOf("-p"));
    const { file, config, mode } = captured[0] as {
      file: string;
      config: unknown;
      mode: number;
    };
    expect(config).toEqual({
      mcpServers: {
        phoebe: {
          type: "http",
          url: "http://127.0.0.1:4321/mcp",
          headers: { Authorization: "Bearer tok-1" },
        },
      },
    });
    expect(mode & 0o077).toBe(0);
    expect(spawned[0]!.env).toMatchObject({ MCP_TIMEOUT: "30000", MCP_TOOL_TIMEOUT: "60000" });
    expect(existsSync(file)).toBe(false);
  });

  test("a resumed claude run keeps the strict MCP flags", async () => {
    const { spawn, spawned } = spawnCapturing([connected], () => null);
    await runAgent({
      ...base,
      env,
      provider: PROVIDERS.claude,
      mcpServers: phoebe,
      resumeSessionId: "s",
      spawn,
    });
    const args = spawned[0]!.args;
    expect(args.indexOf("--strict-mcp-config")).toBeLessThan(args.indexOf("--resume"));
  });

  test("claude is stopped and the run fails as setup when phoebe does not connect", async () => {
    const { spawn, fake } = spawnCapturing(
      [{ ...connected, mcp_servers: [{ name: "phoebe", status: "failed" }] }],
      () => null,
    );
    const error = await runAgent({
      ...base,
      env,
      provider: PROVIDERS.claude,
      mcpServers: phoebe,
      spawn,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpSetupError);
    expect((error as Error).message).toMatch(/"phoebe" did not connect.*failed/);
    expect(fake.signals).toEqual(["SIGTERM"]);
  });

  test("an init that leaves phoebe out counts as a failed connection", async () => {
    const { spawn } = spawnCapturing([{ ...connected, mcp_servers: [] }], () => null);
    await expect(
      runAgent({ ...base, env, provider: PROVIDERS.claude, mcpServers: phoebe, spawn }),
    ).rejects.toThrow(/not listed/);
  });

  test("codex ignores user config and requires the phoebe server", async () => {
    const { spawn, spawned } = spawnCapturing([], () => null);
    await runAgent({
      ...base,
      env,
      provider: PROVIDERS.codex,
      mcpServers: phoebe,
      resumeSessionId: "t",
      spawn,
    });
    const args = spawned[0]!.args;
    expect(args).toContain("--ignore-user-config");
    expect(args).not.toContain("--trust");
    const overrides = args.filter((_, i) => args[i - 1] === "-c");
    expect(overrides).toEqual([
      'mcp_servers.phoebe.url="http://127.0.0.1:4321/mcp"',
      'mcp_servers.phoebe.bearer_token_env_var="PHOEBE_MCP_TOKEN"',
      "mcp_servers.phoebe.required=true",
      "mcp_servers.phoebe.startup_timeout_sec=30",
      "mcp_servers.phoebe.tool_timeout_sec=60",
    ]);
    expect(args.indexOf("--ignore-user-config")).toBeLessThan(args.indexOf("resume"));
    expect(spawned[0]!.env["PHOEBE_MCP_TOKEN"]).toBe("tok-1");
  });

  test("cursor runs under a temp HOME holding .cursor/mcp.json and links the real HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-home-"));
    const repo = mkdtempSync(join(tmpdir(), "phoebe-repo-"));
    try {
      writeFileSync(join(home, ".gitconfig"), "[user]\n");
      mkdirSync(join(home, ".cursor"));
      writeFileSync(join(home, ".cursor", "cli-config.json"), "{}");
      writeFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers":{"mine":{}}}');
      mkdirSync(join(repo, ".cursor"));
      writeFileSync(join(repo, ".cursor", "mcp.json"), "{}");
      const stderr: string[] = [];
      const { spawn, spawned, captured } = spawnCapturing([], ({ env: runEnv }) => {
        const tempHome = runEnv["HOME"]!;
        return {
          tempHome,
          mcp: JSON.parse(readFileSync(join(tempHome, ".cursor", "mcp.json"), "utf8")),
          gitconfig: readFileSync(join(tempHome, ".gitconfig"), "utf8"),
          cliConfig: existsSync(join(tempHome, ".cursor", "cli-config.json")),
        };
      });
      await runAgent({
        ...base,
        cwd: repo,
        env: { ...env, HOME: home },
        provider: PROVIDERS.cursor,
        mcpServers: phoebe,
        spawn,
        log: (line) => stderr.push(line),
      });
      const seen = captured[0] as {
        tempHome: string;
        mcp: unknown;
        gitconfig: string;
        cliConfig: boolean;
      };
      expect(seen.tempHome).not.toBe(home);
      expect(seen.mcp).toEqual({
        mcpServers: {
          phoebe: { url: "http://127.0.0.1:4321/mcp", headers: { Authorization: "Bearer tok-1" } },
        },
      });
      expect(seen.gitconfig).toBe("[user]\n");
      expect(seen.cliConfig).toBe(true);
      expect(spawned[0]!.args).not.toContain("--strict-mcp-config");
      expect(stderr.join("\n")).toMatch(/own \.cursor\/mcp\.json/);
      expect(existsSync(seen.tempHome)).toBe(false);
      expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toContain("mine");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test.each([".cursor", "missing/../.cursor"])(
    "cursor runs in a repository whose .cursor links to %s",
    async (target) => {
      const repo = mkdtempSync(join(tmpdir(), "phoebe-repo-"));
      try {
        symlinkSync(target, join(repo, ".cursor"));
        const { spawn, spawned } = spawnCapturing([], () => null);
        const stderr: string[] = [];
        await runAgent({
          ...base,
          cwd: repo,
          env,
          provider: PROVIDERS.cursor,
          mcpServers: phoebe,
          spawn,
          log: (line) => stderr.push(line),
        });
        expect(spawned).toHaveLength(1);
        expect(stderr.join("\n")).not.toMatch(/own \.cursor\/mcp\.json/);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );

  test.each(["stop", "abort"])(
    "a run cancelled by %s while it is being staged spawns nothing",
    async (how) => {
      const controller = new AbortController();
      const spawned: string[] = [];
      const run = PROVIDERS.claude.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env,
        mcpServers: phoebe,
        signal: controller.signal,
        spawn: (file) => {
          spawned.push(file);
          return makeFakeChild().child;
        },
      });
      if (how === "stop") run.stop();
      else controller.abort();
      expect(await run.done).toEqual({ exitCode: 1, resultText: "", sessionId: null });
      expect(spawned).toEqual([]);
    },
  );

  test("a server naming a token the run's env lacks spawns nothing", async () => {
    const spawned: string[] = [];
    await expect(
      PROVIDERS.claude.startRun({
        prompt: "p",
        model: "m",
        cwd: "/w",
        env: {},
        mcpServers: phoebe,
        spawn: (file) => {
          spawned.push(file);
          return makeFakeChild().child;
        },
      }).done,
    ).rejects.toThrow(/PHOEBE_MCP_TOKEN/);
    expect(spawned).toEqual([]);
  });
});
