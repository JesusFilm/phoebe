import { afterEach, describe, expect, test } from "vite-plus/test";
import { stubKindGitHub } from "../github-stub.ts";
import { startMcpServer, type McpHost } from "./server.ts";
import { UnitToolRefusal, type ServedUnitTool, type UnitToolContext } from "./unit-tool.ts";

const context = {
  repo: "acme/widgets",
  pipeline: "work",
  kind: "issues",
  ref: "issue:7",
  target: { objectType: "issue", id: 7 },
  env: {},
  github: stubKindGitHub(),
} as const;

let host: McpHost | null = null;

afterEach(async () => {
  await host?.close();
  host = null;
});

async function post(
  url: string,
  token: string | null,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text === "" ? null : JSON.parse(text) };
}

function call(id: number, name: string, args: unknown = {}) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

async function open(tools: readonly ServedUnitTool[]) {
  host = await startMcpServer();
  const lines: string[] = [];
  const session = host.openSession({ tools, context, log: (line) => lines.push(line) });
  return { host, session, lines };
}

const echo: ServedUnitTool = {
  name: "echo",
  description: "Echo the text and the bound target.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  handler: (args, ctx: UnitToolContext) =>
    `${String(args["text"])} for ${ctx.repo} ${ctx.target?.objectType} #${ctx.target?.id}`,
};

describe("the engine MCP server", () => {
  test("listens on 127.0.0.1 on an OS-chosen port", async () => {
    const { host } = await open([]);
    expect(host.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(host.url).not.toMatch(/:0\//);
  });

  test("answers initialize, tools/list and tools/call for a live token", async () => {
    const { session } = await open([echo]);
    const init = await post(session.url, session.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t" } },
    });
    expect(init.status).toBe(200);
    expect(init.json).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "phoebe" },
      },
    });

    const initialized = await post(session.url, session.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(initialized.status).toBe(202);

    const list = await post(session.url, session.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(list.json).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [{ name: "echo", description: echo.description, inputSchema: echo.inputSchema }],
      },
    });

    const result = await post(session.url, session.token, call(3, "echo", { text: "hi" }));
    expect(result.json).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: "hi for acme/widgets issue #7" }] },
    });
  });

  test("an unknown protocol version gets the newest one this server speaks", async () => {
    const { session } = await open([]);
    const init = await post(session.url, session.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(init.json).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
  });

  test("rejects a missing, unknown or revoked token with 401", async () => {
    const { session } = await open([echo]);
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(session.url, null, list)).status).toBe(401);
    expect((await post(session.url, "not-a-token", list)).status).toBe(401);
    expect((await post(session.url, session.token, list)).status).toBe(200);
    session.close();
    expect((await post(session.url, session.token, list)).status).toBe(401);
  });

  test("each token sees only its own session's tools and target", async () => {
    host = await startMcpServer();
    const a = host.openSession({ tools: [echo], context, log: () => {} });
    const b = host.openSession({
      tools: [echo],
      context: { ...context, target: { objectType: "pr", id: 99 } },
      log: () => {},
    });
    const fromA = await post(a.url, a.token, call(1, "echo", { text: "x", target: 5 }));
    const fromB = await post(b.url, b.token, call(1, "echo", { text: "x" }));
    expect(JSON.stringify(fromA.json)).toContain("issue #7");
    expect(JSON.stringify(fromB.json)).toContain("pr #99");
  });

  test("refuses other paths, methods and foreign origins", async () => {
    const { session } = await open([]);
    const base = session.url.replace(/\/mcp$/, "");
    expect((await fetch(`${base}/other`, { method: "POST" })).status).toBe(404);
    const get = await fetch(session.url, { headers: { authorization: `Bearer ${session.token}` } });
    expect(get.status).toBe(405);
    const foreign = await fetch(session.url, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}`, origin: "https://evil.example" },
      body: "{}",
    });
    expect(foreign.status).toBe(403);
  });

  test("an unknown tool or method is a JSON-RPC error", async () => {
    const { session } = await open([]);
    expect((await post(session.url, session.token, call(1, "nope"))).json).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      (await post(session.url, session.token, { jsonrpc: "2.0", id: 2, method: "x/y" })).json,
    ).toMatchObject({ error: { code: -32601 } });
  });

  test("invalid arguments come back as a tool error without running the handler", async () => {
    let ran = false;
    const { session, lines } = await open([
      {
        ...echo,
        handler: () => {
          ran = true;
          return "";
        },
      },
    ]);
    const result = await post(session.url, session.token, call(1, "echo", { text: 3 }));
    expect(result.json).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: expect.stringMatching(/arguments\.text must be string/) }],
      },
    });
    expect(ran).toBe(false);
    expect(lines.some((line) => line.includes("refused"))).toBe(true);
  });

  test("a handler error reaches the agent as text, with token-shaped values redacted", async () => {
    const { session, lines } = await open([
      {
        ...echo,
        handler: () => {
          throw new Error("gh failed with ghp_abcdefghijklmnopqrstuvwxyz0123"); // gitleaks:allow
        },
      },
    ]);
    const result = await post(session.url, session.token, call(1, "echo", { text: "t" }));
    const text = (result.json as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    expect(text).toMatch(/^echo failed: gh failed with \[redacted\]$/);
    expect(lines.join("\n")).not.toContain("ghp_");
  });

  test("a guardrail refusal is logged and answered as a refusal, not a failure", async () => {
    const { session, lines } = await open([
      {
        ...echo,
        handler: () => {
          throw new UnitToolRefusal('"processing" is one of Phoebe\'s control labels');
        },
      },
    ]);
    const result = await post(session.url, session.token, call(1, "echo", { text: "t" }));
    expect(result.json).toMatchObject({
      result: {
        isError: true,
        content: [{ text: `echo refused: "processing" is one of Phoebe's control labels` }],
      },
    });
    expect(lines.at(-1)).toBe(`[mcp] echo refused: "processing" is one of Phoebe's control labels`);
  });

  test("a handler past its deadline fails the call and sees its signal abort", async () => {
    let aborted = false;
    const { session } = await open([
      {
        ...echo,
        timeoutMs: 50,
        handler: (_args, ctx) =>
          new Promise<string>((resolve) => {
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
              resolve("late");
            });
          }),
      },
    ]);
    const result = await post(session.url, session.token, call(1, "echo", { text: "t" }));
    expect(result.json).toMatchObject({
      result: { isError: true, content: [{ text: "echo failed: timed out after 0s" }] },
    });
    expect(aborted).toBe(true);
  });

  test("caps a large result at 32 KiB, from the tail when the tool asks", async () => {
    const { session } = await open([
      { ...echo, truncate: "tail", handler: () => `${"a".repeat(100_000)}TAIL` },
    ]);
    const result = await post(session.url, session.token, call(1, "echo", { text: "t" }));
    const text = (result.json as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024);
    expect(text.endsWith("TAIL")).toBe(true);
  });

  test("logs each call with its arguments redacted", async () => {
    const { session, lines } = await open([echo]);
    await post(session.url, session.token, call(1, "echo", { text: "hi", token: "secret" }));
    expect(lines[0]).toBe('[mcp] echo {"text":"hi","token":"[redacted]"}');
    expect(lines[1]).toMatch(/^\[mcp\] echo ok \(\d+ bytes, \d+ms\)$/);
  });
});

describe("a tool that ends the run", () => {
  test("locks the token after it succeeds, tells the owner once, and refuses every later call", async () => {
    host = await startMcpServer();
    const endings: string[] = [];
    const lines: string[] = [];
    const ask: ServedUnitTool = {
      name: "ask",
      description: "Ask.",
      inputSchema: { type: "object" },
      endsRun: true,
      handler: () => "asked",
    };
    const session = host.openSession({
      tools: [ask, echo],
      context,
      log: (line) => lines.push(line),
      onRunEnding: () => endings.push("ending"),
    });

    const before = await post(session.url, session.token, call(1, "echo", { text: "a" }));
    expect(before.json).not.toMatchObject({ result: { isError: true } });
    expect(session.locked).toBe(false);

    const asked = await post(session.url, session.token, call(2, "ask"));
    expect(asked.json).toMatchObject({ result: { content: [{ text: "asked" }] } });
    expect(session.locked).toBe(true);

    for (const name of ["echo", "ask"]) {
      const after = await post(session.url, session.token, call(3, name, { text: "b" }));
      expect(after.json).toMatchObject({
        result: {
          isError: true,
          content: [{ text: expect.stringContaining("takes no more tool calls") }],
        },
      });
    }
    expect(endings).toEqual(["ending"]);
    expect(lines).toContain("[mcp] ask ended the run: no further tool calls are taken");
  });

  test("a handler that returns a pause ends the run once the pause is recorded", async () => {
    host = await startMcpServer();
    const endings: string[] = [];
    const paused: unknown[] = [];
    let refusal: string | null = "not here";
    const session = host.openSession({
      tools: [
        {
          name: "propose",
          description: "Propose.",
          inputSchema: { type: "object" },
          handler: () => ({ pause: { question: "Ship it?" } }),
        },
        echo,
      ],
      context,
      log: () => {},
      pause: async (pause, tool, ctx) => {
        if (refusal !== null) throw new UnitToolRefusal(refusal);
        paused.push({ pause, tool, ref: ctx.ref });
        return "recorded";
      },
      onRunEnding: () => endings.push("ending"),
    });

    const refused = await post(session.url, session.token, call(1, "propose"));
    expect(refused.json).toMatchObject({
      result: { isError: true, content: [{ text: "propose refused: not here" }] },
    });
    expect(session.locked).toBe(false);

    refusal = null;
    const [first, second] = await Promise.all([
      post(session.url, session.token, call(2, "propose")),
      post(session.url, session.token, call(3, "propose")),
    ]);
    const failed = [first, second].filter(
      ({ json }) => (json as { result: { isError?: boolean } }).result.isError === true,
    );
    expect(failed).toHaveLength(1);
    expect(paused).toEqual([{ pause: { question: "Ship it?" }, tool: "propose", ref: "issue:7" }]);
    expect(session.locked).toBe(true);
    expect(endings).toEqual(["ending"]);
  });

  test("a pause that comes back after the tool's deadline is not recorded", async () => {
    host = await startMcpServer();
    const paused: unknown[] = [];
    let answer = (): void => {};
    const session = host.openSession({
      tools: [
        {
          name: "slow",
          description: "Slow.",
          inputSchema: { type: "object" },
          timeoutMs: 5,
          handler: () =>
            new Promise((resolve) => {
              answer = () => resolve({ pause: { question: "Ship it?" } });
            }),
        },
      ],
      context,
      log: () => {},
      pause: async (pause) => {
        paused.push(pause);
        return "recorded";
      },
    });
    const late = await post(session.url, session.token, call(1, "slow"));
    expect(late.json).toMatchObject({ result: { isError: true } });
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(paused).toEqual([]);
    expect(session.locked).toBe(false);
  });

  test("a failed call does not lock the token", async () => {
    host = await startMcpServer();
    const session = host.openSession({
      tools: [
        {
          name: "ask",
          description: "Ask.",
          inputSchema: { type: "object" },
          endsRun: true,
          handler: () => {
            throw new Error("bad question");
          },
        },
      ],
      context,
      log: () => {},
    });
    await post(session.url, session.token, call(1, "ask"));
    expect(session.locked).toBe(false);
  });
});
