import { describe, expect, test } from "vite-plus/test";
import { AGENT_PROVIDERS } from "../contracts/agent-providers.ts";
import type { ProviderName } from "../config-schema.ts";
import type { CliDriver } from "./cli-runner.ts";
import { CLI_DRIVERS, PROVIDERS } from "./providers.ts";

test("each CLI driver spawns the command the provider table names", () => {
  const drivers: Partial<Record<ProviderName, CliDriver>> = CLI_DRIVERS;
  for (const { name, command } of AGENT_PROVIDERS) {
    const driver = drivers[name];
    if (driver === undefined) continue;
    expect(driver.buildCommand({ cwd: "/w", prompt: "p", model: "m" }).argv[0], name).toBe(command);
  }
});

describe("cursor provider", () => {
  test("builds a print-mode argv with the prompt as the final argument", () => {
    const cmd = CLI_DRIVERS.cursor.buildCommand({
      cwd: "/w",
      prompt: "do the thing",
      model: "composer-x",
    });
    expect(cmd.argv[0]).toBe("agent");
    expect(cmd.argv).toContain("--print");
    expect(cmd.argv).toContain("--force");
    expect(cmd.argv.slice(-1)[0]).toBe("do the thing");
    const modelIdx = cmd.argv.indexOf("--model");
    expect(cmd.argv[modelIdx + 1]).toBe("composer-x");
    expect(cmd.stdin).toBeUndefined();
  });

  test("rejects prompts too large for a single argv argument", () => {
    const huge = "x".repeat(121 * 1024);
    expect(() => CLI_DRIVERS.cursor.buildCommand({ cwd: "/w", prompt: huge, model: "m" })).toThrow(
      /bytes/,
    );
  });

  test("parses cursor top-level tool_call events", () => {
    const line = JSON.stringify({
      type: "tool_call",
      subtype: "started",
      tool_call: { readToolCall: { args: { path: "src/a.ts" } } },
    });
    expect(CLI_DRIVERS.cursor.parseStreamLine(line)).toEqual([
      { type: "tool_call", name: "Read", args: "src/a.ts" },
    ]);
  });

  test("parses shell tool_call function arguments", () => {
    const line = JSON.stringify({
      type: "tool_call",
      subtype: "started",
      tool_call: { function: { name: "shell", arguments: JSON.stringify({ command: "vp test" }) } },
    });
    expect(CLI_DRIVERS.cursor.parseStreamLine(line)).toEqual([
      { type: "tool_call", name: "Bash", args: "vp test" },
    ]);
  });
});

describe("claude provider", () => {
  test("delivers the prompt on stdin, not argv", () => {
    const cmd = CLI_DRIVERS.claude.buildCommand({
      cwd: "/w",
      prompt: "big prompt",
      model: "claude-m",
    });
    expect(cmd.argv[0]).toBe("claude");
    expect(cmd.argv).toContain("--dangerously-skip-permissions");
    expect(cmd.argv.slice(-2)).toEqual(["-p", "-"]);
    expect(cmd.argv).not.toContain("big prompt");
    expect(cmd.stdin).toBe("big prompt");
    const modelIdx = cmd.argv.indexOf("--model");
    expect(cmd.argv[modelIdx + 1]).toBe("claude-m");
  });

  test("passes no --effort flag when none is configured", () => {
    const cmd = CLI_DRIVERS.claude.buildCommand({ cwd: "/w", prompt: "p", model: "claude-m" });
    expect(cmd.argv).not.toContain("--effort");
  });

  test("passes the configured effort level through", () => {
    const cmd = CLI_DRIVERS.claude.buildCommand({
      cwd: "/w",
      prompt: "p",
      model: "claude-m",
      effort: "low",
    });
    const effortIdx = cmd.argv.indexOf("--effort");
    expect(cmd.argv[effortIdx + 1]).toBe("low");
    expect(cmd.argv.slice(-2)).toEqual(["-p", "-"]);
  });

  test("parses assistant text and allowlisted tool_use blocks", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "working…" },
          { type: "tool_use", name: "Bash", input: { command: "vp check" } },
          { type: "tool_use", name: "SecretTool", input: { x: "ignored" } },
        ],
      },
    });
    expect(CLI_DRIVERS.claude.parseStreamLine(line)).toEqual([
      { type: "text", text: "working…" },
      { type: "tool_call", name: "Bash", args: "vp check" },
    ]);
  });

  test("parses the terminal result event", () => {
    const line = JSON.stringify({ type: "result", result: "done" });
    expect(CLI_DRIVERS.claude.parseStreamLine(line)).toEqual([{ type: "result", result: "done" }]);
  });

  test("ignores non-JSON lines", () => {
    expect(CLI_DRIVERS.claude.parseStreamLine("plain text")).toEqual([]);
    expect(CLI_DRIVERS.claude.parseStreamLine("{not json")).toEqual([]);
  });
});

describe("codex provider", () => {
  test("delivers the prompt on stdin with bypass flags", () => {
    const cmd = CLI_DRIVERS.codex.buildCommand({ cwd: "/w", prompt: "fix it", model: "gpt-m" });
    expect(cmd.argv.slice(0, 3)).toEqual(["codex", "exec", "--json"]);
    expect(cmd.argv).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(cmd.stdin).toBe("fix it");
    const modelIdx = cmd.argv.indexOf("-m");
    expect(cmd.argv[modelIdx + 1]).toBe("gpt-m");
  });

  test("maps agent_message completion to text + result", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "all done" },
    });
    expect(CLI_DRIVERS.codex.parseStreamLine(line)).toEqual([
      { type: "text", text: "all done" },
      { type: "result", result: "all done" },
    ]);
  });

  test("maps command_execution start to a Bash tool call", () => {
    const line = JSON.stringify({
      type: "item.started",
      item: { type: "command_execution", command: "vp test" },
    });
    expect(CLI_DRIVERS.codex.parseStreamLine(line)).toEqual([
      { type: "tool_call", name: "Bash", args: "vp test" },
    ]);
  });

  test("surfaces stdout error events as result events", () => {
    const line = JSON.stringify({ type: "error", error: { message: "rate limited" } });
    expect(CLI_DRIVERS.codex.parseStreamLine(line)).toEqual([
      { type: "result", result: "rate limited" },
    ]);
  });
});

describe("capabilities", () => {
  test("every built-in provider declares the settled capability table (#1132)", () => {
    expect(PROVIDERS.claude.capabilities).toEqual({
      mcpInjection: "strict",
      sessionResume: true,
      credentialProxy: true,
      effortFlag: true,
    });
    expect(PROVIDERS.codex.capabilities).toEqual({
      mcpInjection: "strict",
      sessionResume: true,
      credentialProxy: true,
      effortFlag: false,
    });
    expect(PROVIDERS.cursor.capabilities).toEqual({
      mcpInjection: "temp-home",
      sessionResume: false,
      credentialProxy: false,
      effortFlag: false,
    });
    expect(PROVIDERS.opencode.capabilities).toEqual({
      mcpInjection: "acp",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    });
    expect(PROVIDERS.antigravity.capabilities).toEqual({
      mcpInjection: "acp",
      sessionResume: false,
      credentialProxy: false,
      effortFlag: true,
    });
    expect(PROVIDERS.grok.capabilities).toEqual({
      mcpInjection: "acp",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    });
  });

  test("resumeRun is present exactly on the providers that declare sessionResume", () => {
    for (const provider of Object.values(PROVIDERS)) {
      expect(provider.resumeRun !== undefined).toBe(provider.capabilities.sessionResume);
    }
  });
});

describe("session events", () => {
  test("Claude's init line carries the session id", () => {
    const line = JSON.stringify({ type: "system", subtype: "init", session_id: "s-1" });
    expect(CLI_DRIVERS.claude.parseStreamLine(line)).toEqual([
      { type: "session", sessionId: "s-1" },
    ]);
  });

  test("Codex's thread.started line carries the session id", () => {
    const line = JSON.stringify({ type: "thread.started", thread_id: "t-1" });
    expect(CLI_DRIVERS.codex.parseStreamLine(line)).toEqual([
      { type: "session", sessionId: "t-1" },
    ]);
  });
});
