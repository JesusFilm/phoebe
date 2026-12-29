import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  AGENT_KILL_GRACE_MS,
  SESSION_USAGE_TIMEOUT_MS,
  spawnWithStdoutInFile,
} from "./agent-process.ts";
import { parseOpencodeExport, readOpencodeSessionUsage } from "./opencode-export.ts";
import type { AgentChild, SpawnAgent } from "./types.ts";

const call = (modelID: string, parts: readonly unknown[] = []) => ({
  info: { role: "assistant", modelID, providerID: "anthropic" },
  parts,
});
const EXPORT = {
  info: {
    id: "ses_1",
    cost: 0.0304824,
    tokens: { input: 8, output: 139, reasoning: 0, cache: { read: 21289, write: 10779 } },
  },
  messages: [
    { info: { role: "user" }, parts: [] },
    call("claude-sonnet-5-6", [{ type: "tool", tool: "phoebe_phoebe_ping" }]),
    call("claude-sonnet-5-6", [{ type: "tool", tool: "write" }]),
    call("claude-sonnet-5-6", [{ type: "text", text: "pong-7391" }]),
  ],
};
const USAGE = {
  inputTokens: 8,
  outputTokens: 139,
  reasoningTokens: 0,
  cacheReadTokens: 21289,
  cacheWriteTokens: 10779,
  costUsd: 0.0304824,
  turns: 3,
  reportedModels: ["claude-sonnet-5-6"],
  usageComplete: true,
};

function command(opts: { stdout?: string; stderr?: string; code?: number; hangs?: boolean }) {
  const spawned: { file: string; args: readonly string[]; cwd: string; env: object }[] = [];
  const signals: string[] = [];
  let stdinClosed = false;
  const spawn: SpawnAgent = (file, args, { cwd, env }) => {
    spawned.push({ file, args, cwd, env });
    const events = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    setImmediate(() => {
      stdout.emit("data", opts.stdout ?? "");
      stderr.emit("data", opts.stderr ?? "Exporting session: ses_1\n");
      if (!opts.hangs) events.emit("close", opts.code ?? 0);
    });
    return Object.assign(events, {
      stdout,
      stderr,
      stdin: {
        write: () => {},
        end: () => {
          stdinClosed = true;
        },
      },
      kill: (signal: NodeJS.Signals = "SIGTERM") => {
        signals.push(signal);
        if (signal === "SIGKILL") events.emit("close", null);
        return true;
      },
    }) satisfies AgentChild;
  };
  return { spawn, spawned, signals, stdinClosed: () => stdinClosed };
}

describe("parseOpencodeExport", () => {
  test("reads the session's totals, its model calls and their models", () => {
    expect(parseOpencodeExport(`${JSON.stringify(EXPORT, null, 2)}\n`)).toEqual(USAGE);
  });

  test("a session that started a subagent is incomplete, whose calls it leaves out", () => {
    const messages = [
      ...EXPORT.messages,
      call("claude-haiku-5-5", [{ type: "tool", tool: "task" }]),
    ];
    expect(parseOpencodeExport(JSON.stringify({ ...EXPORT, messages }))).toMatchObject({
      turns: 4,
      reportedModels: ["claude-sonnet-5-6", "claude-haiku-5-5"],
      usageComplete: false,
    });
  });

  test.each([
    ["nothing", ""],
    ["a cut-off export", JSON.stringify(EXPORT).slice(0, -20)],
    ["no totals", JSON.stringify({ ...EXPORT, info: { id: "ses_1" } })],
    ["no messages", JSON.stringify({ info: EXPORT.info })],
    [
      "a total that is not a number",
      JSON.stringify({ ...EXPORT, info: { ...EXPORT.info, cost: "1" } }),
    ],
  ])("%s is not a session", (_what, text) => {
    expect(parseOpencodeExport(text)).toBeNull();
  });
});

describe("readOpencodeSessionUsage", () => {
  test("runs the export outside the worktree with stdin closed, what finds the session and no key", async () => {
    const exporter = command({ stdout: JSON.stringify(EXPORT) });
    const usage = await readOpencodeSessionUsage({
      sessionId: "ses_1",
      env: {
        PATH: "/bin",
        HOME: "/home/phoebe",
        OPENCODE_DB: "/data/opencode.db",
        ANTHROPIC_API_KEY: "sk-one",
        PHOEBE_MCP_TOKEN: "unit-token",
      },
      spawn: exporter.spawn,
    });
    expect(usage).toEqual(USAGE);
    expect(exporter.stdinClosed()).toBe(true);
    expect(exporter.spawned).toEqual([
      {
        file: "opencode",
        args: ["export", "ses_1"],
        cwd: tmpdir(),
        env: {
          PATH: "/bin",
          HOME: "/home/phoebe",
          OPENCODE_DB: "/data/opencode.db",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
        },
      },
    ]);
  });

  test("a failed export rejects with its status and its error", async () => {
    const { spawn } = command({
      code: 1,
      stderr: "Exporting session: ses_1\n\u001B[91mError: \u001B[0mSession not found: ses_1\n",
    });
    await expect(readOpencodeSessionUsage({ sessionId: "ses_1", env: {}, spawn })).rejects.toThrow(
      "opencode export exited with status 1: Error: Session not found: ses_1",
    );
  });

  test("output that is not a session rejects", async () => {
    const { spawn } = command({ stdout: "Not JSON" });
    await expect(readOpencodeSessionUsage({ sessionId: "ses_1", env: {}, spawn })).rejects.toThrow(
      "did not print a session",
    );
  });

  test("an export past 10 seconds is killed, and what it printed is not used", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const exporter = command({ stdout: JSON.stringify(EXPORT), hangs: true });
    const reading = readOpencodeSessionUsage({
      sessionId: "ses_1",
      env: {},
      spawn: exporter.spawn,
    });
    const refused = expect(reading).rejects.toThrow("took more than 10 seconds");
    await vi.advanceTimersByTimeAsync(SESSION_USAGE_TIMEOUT_MS - 1);
    expect(exporter.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exporter.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(AGENT_KILL_GRACE_MS);
    expect(exporter.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await refused;
  });

  test("a unit that runs out of budget stops the export", async () => {
    const exporter = command({ hangs: true });
    const budget = new AbortController();
    const spawn: SpawnAgent = (...args) => {
      const child = exporter.spawn(...args);
      return Object.assign(child, {
        kill: () => (child as unknown as EventEmitter).emit("close", null),
      });
    };
    const reading = readOpencodeSessionUsage({
      sessionId: "ses_1",
      env: {},
      spawn,
      signal: budget.signal,
    });
    budget.abort();
    await expect(reading).rejects.toThrow("was stopped");
  });
});

describe("spawnWithStdoutInFile", () => {
  const closed = (child: AgentChild): Promise<number | null> =>
    new Promise((resolve) => child.on("close", resolve));

  test("delivers all of a long output from a command that exits without waiting for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-stdout-test-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv("TMPDIR", dir);
    onTestFinished(() => void vi.unstubAllEnvs());
    const script = `process.stdout.write("é".repeat(2_000_000)); process.exit(3);`;
    const child = spawnWithStdoutInFile(process.execPath, ["-e", script], { cwd: dir, env: {} });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk.toString()));
    child.stdin.end();
    expect(await closed(child)).toBe(3);
    expect(text.length).toBe(2_000_000);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a command that is not there is reported as an error", async () => {
    const child = spawnWithStdoutInFile("phoebe-no-such-command", [], { cwd: tmpdir(), env: {} });
    const error = await new Promise<Error>((resolve) => child.on("error", resolve));
    expect(error.message).toContain("ENOENT");
  });
});
