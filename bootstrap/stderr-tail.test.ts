import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createOutputTap } from "./output-tap.ts";
import { spawnEngineChild } from "./spawn-engine.mjs";
import {
  createStderrTail,
  fastExitCause,
  normalizeSummary,
  OVERSIZED_LINE,
  STDERR_SUMMARY_MAX,
  stderrSummary,
} from "./stderr-tail.ts";

const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

function quietTap() {
  const sink = () => new PassThrough() as unknown as NodeJS.WriteStream;
  return createOutputTap({ streams: { stdout: sink(), stderr: sink() } });
}

describe("the stderr tail", () => {
  test("keeps stderr only, the last 40 lines", () => {
    const tail = createStderrTail();
    const source = quietTap().source(tail.observer);
    source.write("stdout", "not this\n");
    for (let i = 0; i < 50; i += 1) source.write("stderr", `line ${i}\n`);
    expect(tail.lines()).toHaveLength(40);
    expect(tail.lines()[0]).toBe("line 10");
    expect(tail.lines().at(-1)).toBe("line 49");
    expect(tail.lines()).not.toContain("not this");
  });

  test("holds at most 8 KiB, replacing a line that alone is longer", () => {
    const tail = createStderrTail();
    tail.observer.line?.("stderr", "first");
    tail.observer.line?.("stderr", "é".repeat(5_000));
    expect(tail.lines()).toEqual(["first", OVERSIZED_LINE]);
    for (let i = 0; i < 100; i += 1) tail.observer.line?.("stderr", "x".repeat(200));
    const total = tail.lines().reduce((sum, line) => sum + Buffer.byteLength(line, "utf8"), 0);
    expect(total).toBeLessThanOrEqual(8 * 1024);
  });

  test("drops a line cut by the tap and its continuation, so no secret fragment is kept", () => {
    const tail = createStderrTail();
    tail.observer.line?.("stderr", "before");
    tail.observer.line?.("stderr", "abc", true);
    tail.observer.line?.("stderr", "def-secret-tail", false);
    tail.observer.line?.("stderr", "after");
    expect(tail.lines()).toEqual(["before", OVERSIZED_LINE, "after"]);
  });

  test("keeps no text of a line the tap cut at its partial cap", () => {
    const sink = () => new PassThrough() as unknown as NodeJS.WriteStream;
    const tap = createOutputTap({
      streams: { stdout: sink(), stderr: sink() },
      maxPartialBytes: 16,
    });
    const tail = createStderrTail();
    const source = tap.source(tail.observer);
    source.write("stderr", "before\n");
    source.write("stderr", `${"x".repeat(10)}abcdefghijkl`);
    source.write("stderr", "mnopqrstuvwxyz012345\nafter\n");
    expect(tail.lines()).toEqual(["before", OVERSIZED_LINE, "after"]);
  });

  test("drops its buffer and keeps nothing more once the child is past the healthy window", async () => {
    vi.useFakeTimers();
    const tail = createStderrTail({ keepMs: 60_000 });
    tail.observer.line?.("stderr", "early warning");
    vi.advanceTimersByTime(60_000);
    expect(tail.lines()).toEqual([]);
    tail.observer.line?.("stderr", "late");
    expect(tail.lines()).toEqual([]);
    await tail.settled();
  });

  test("settled waits for the streams to close, and no longer than the grace", async () => {
    vi.useFakeTimers();
    const closing = createStderrTail({ graceMs: 2_000 });
    let closed = false;
    void closing.settled().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(closed).toBe(false);
    closing.observer.end?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(true);

    const held = createStderrTail({ graceMs: 2_000 });
    let gaveUp = false;
    void held.settled().then(() => (gaveUp = true));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(gaveUp).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(gaveUp).toBe(true);
  });
});

describe("a real engine child's stderr", () => {
  function script(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-stderr-tail-test-"));
    temps.push(dir);
    const entry = join(dir, "child.mjs");
    writeFileSync(entry, body);
    return entry;
  }

  function run(entry: string, graceMs: number) {
    const tail = createStderrTail({ graceMs });
    const started = Date.now();
    return new Promise<{ lines: readonly string[]; code: number | null; ms: number }>((resolve) => {
      spawnEngineChild(entry, [], {
        output: quietTap().source(tail.observer),
        onExit: (code: number | null) => {
          void tail
            .settled()
            .then(() => resolve({ lines: tail.lines(), code, ms: Date.now() - started }));
        },
      });
    });
  }

  test("an uncaught throw keeps its last line", async () => {
    const entry = script(`process.stdout.write("chatter\\n");\nthrow new Error("final words");\n`);
    const { lines, code } = await run(entry, 5_000);
    expect(code).toBe(1);
    expect(lines.some((line) => line.includes("Error: final words"))).toBe(true);
    expect(lines.at(-1)).toMatch(/^Node\.js v/);
    expect(lines).not.toContain("chatter");
    expect(stderrSummary(lines)).toBe("Error: final words");
  }, 20_000);

  test("a grandchild holding stderr open cannot hold the exit past the grace", async () => {
    const entry = script(
      [
        `import { spawn } from "node:child_process";`,
        `spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();`,
        `process.stderr.write("[phoebe] the config would not load\\n", () => process.exit(3));`,
      ].join("\n"),
    );
    const { lines, code, ms } = await run(entry, 300);
    expect(code).toBe(3);
    expect(lines).toEqual(["[phoebe] the config would not load"]);
    expect(ms).toBeLessThan(5_000);
  }, 20_000);
});

describe("the summary line", () => {
  test("prefers the last [phoebe] line", () => {
    expect(
      stderrSummary(["[phoebe] first", "Error: x", "    at f (a.ts:1:1)", "[phoebe] second"]),
    ).toBe("[phoebe] second");
  });

  test("reads past a Node uncaught-exception footer to the error header", () => {
    const lines = [
      "/app/src/cli.ts:12",
      '    throw new Error("cannot read config");',
      "    ^",
      "",
      "Error: cannot read config",
      "    at main (/app/src/cli.ts:12:11)",
      "    at node:internal/main:1:1",
      "",
      "Node.js v26.14.0",
    ];
    expect(stderrSummary(lines)).toBe("Error: cannot read config");
  });

  test("an error with properties after its frames still names the header", () => {
    const lines = [
      "Error: ENOENT: no such file",
      "    at open (node:fs:1:1) {",
      "  code: 'ENOENT'",
      "}",
      "",
      "Node.js v26.14.0",
    ];
    expect(stderrSummary(lines)).toBe("Error: ENOENT: no such file");
  });

  test("with no frames, the last line that is not a footer or a caret", () => {
    expect(stderrSummary(["something broke", "    ^", "Node.js v26.0.0"])).toBe("something broke");
    expect(stderrSummary(["Node.js v26.0.0"])).toBe("Node.js v26.0.0");
  });

  test("nothing but whitespace is no summary", () => {
    expect(stderrSummary([])).toBeNull();
    expect(stderrSummary(["", "   "])).toBeNull();
  });

  test("is capped", () => {
    const summary = stderrSummary(["x".repeat(1_000)])!;
    expect(summary.length).toBe(STDERR_SUMMARY_MAX);
  });
});

describe("the fingerprint", () => {
  test("the same fault with different SHAs, times, durations and numbers groups together", () => {
    expect(
      normalizeSummary(
        "[phoebe] engine 3f2a9c1 timed out after 12s at 2026-12-15T02:00:01Z (pid 4411)",
      ),
    ).toBe(
      normalizeSummary(
        "[phoebe] engine 9be04d7aa1 timed out after 305ms at 2026-12-16T09:13:44.120Z (pid 7)",
      ),
    );
  });

  test("different messages stay apart", () => {
    expect(normalizeSummary("Error: cannot read config")).not.toBe(
      normalizeSummary("Error: GH_TOKEN is not set"),
    );
  });
});

describe("a fast exit's cause", () => {
  const redact = (text: string): string => text.replaceAll("hunter2-secret", "[redacted]");

  test("redacts before it summarizes, joins the tail, and fingerprints the summary", () => {
    const cause = fastExitCause(
      ["warming up", "Error: login hunter2-secret refused after 3 tries"],
      redact,
    );
    expect(cause).toEqual({
      summary: "Error: login [redacted] refused after 3 tries",
      stderr: "warming up\nError: login [redacted] refused after 3 tries",
      fingerprint: ["fast-exit", "Error: login [redacted] refused after <n> tries"],
    });
  });

  test("an empty stderr says so in the fingerprint and carries no tail", () => {
    expect(fastExitCause(["", " "], redact)).toEqual({
      summary: null,
      stderr: null,
      fingerprint: ["fast-exit", "no-stderr"],
    });
  });
});
