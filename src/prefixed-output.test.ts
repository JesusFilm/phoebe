import { describe, expect, test } from "vite-plus/test";
import { startLocalProcess } from "./local-backend.ts";
import { outputLines, prefixedWriter, runCommandPrefixed } from "./prefixed-output.ts";

describe("outputLines", () => {
  test("splits on newlines and drops the blanks", () => {
    expect(outputLines("first\n\nsecond\n")).toEqual(["first", "second"]);
  });

  test("strips the carriage return git writes when it thinks it has a terminal", () => {
    expect(outputLines("Switched to branch\r\nAlready up to date\r\n")).toEqual([
      "Switched to branch",
      "Already up to date",
    ]);
  });

  test("no output is no lines, not one empty one", () => {
    expect(outputLines("")).toEqual([]);
    expect(outputLines("   \n\t\n")).toEqual([]);
  });
});

describe("prefixedWriter", () => {
  test("stamps every line it is given", () => {
    const written: string[] = [];
    const write = prefixedWriter("[fleet:acme/widget:work][issues issue:88]", (line) =>
      written.push(line),
    );
    write("Installing dependencies");
    expect(written).toEqual(["[fleet:acme/widget:work][issues issue:88] Installing dependencies"]);
  });
});

describe("runCommandPrefixed", () => {
  async function capture(command: string): Promise<{ lines: string[]; error: Error | null }> {
    const lines: string[] = [];
    let error: Error | null = null;
    try {
      await runCommandPrefixed({
        start: startLocalProcess,
        command,
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 30_000,
        echo: (line) => lines.push(`[unit] ${line}`),
      });
    } catch (thrown) {
      error = thrown as Error;
    }
    return { lines, error };
  }

  test("both streams reach the caller, and every line is stamped", async () => {
    const { lines, error } = await capture("echo to-stdout; echo to-stderr 1>&2");

    expect(error).toBeNull();
    expect(lines).toContain("[unit] to-stdout");
    expect(lines).toContain("[unit] to-stderr");
    expect(lines.every((line) => line.startsWith("[unit] "))).toBe(true);
  });

  test("a line split across two writes arrives whole, not halved", async () => {
    const { lines } = await capture(`printf 'one-'; sleep 0.05; printf 'line\n'`);

    expect(lines).toEqual(["[unit] one-line"]);
  });

  test("output written before a failure is not lost with it", async () => {
    const { lines, error } = await capture("echo made-it-this-far; exit 3");

    expect(lines).toEqual(["[unit] made-it-this-far"]);
    expect(error?.message).toContain("exit 3");
  });

  test("a non-zero exit rejects, naming the command", async () => {
    const { error } = await capture("exit 1");

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("exit 1");
  });

  test("a command that exits while a background process holds the pipe still settles", async () => {
    const { lines, error } = await capture("sleep 5 & echo parent-done");

    expect(error).toBeNull();
    expect(lines).toContain("[unit] parent-done");
  });

  test("a command that outlives its budget is killed and rejected", async () => {
    const lines: string[] = [];
    await expect(
      runCommandPrefixed({
        start: startLocalProcess,
        command: "sleep 30",
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 50,
        echo: (line) => lines.push(line),
      }),
    ).rejects.toThrow(/timed out/);
  });

  test("what a command that outlives its budget started is killed with it", async () => {
    const lines: string[] = [];
    await expect(
      runCommandPrefixed({
        start: startLocalProcess,
        command: "sleep 30 & echo $!; wait",
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 500,
        echo: (line) => lines.push(line),
      }),
    ).rejects.toThrow(/timed out/);
    const started = Number(lines[0]);
    expect(started).toBeGreaterThan(0);
    await expect
      .poll(
        () => {
          try {
            return process.kill(started, 0);
          } catch {
            return false;
          }
        },
        { timeout: 5_000 },
      )
      .toBe(false);
  });
});
