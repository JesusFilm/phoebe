import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { describeExecutionBackend } from "./execution-backend-suite.ts";
import { inShell, type UnitProcess } from "./execution-backend.ts";
import { createLocalBackend, startLocalProcess } from "./local-backend.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "phoebe-local-backend-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const closed = (child: UnitProcess): Promise<number | null> =>
  new Promise((resolve) => child.on("close", resolve));

describeExecutionBackend("local", { childInOwnSession: "escapes" }, () => ({
  backend: createLocalBackend(),
  cwd: tempDir(),
}));

describe("closing a unit on the local backend", () => {
  test("lets an agent that is being stopped finish saving its session", async () => {
    const execution = await createLocalBackend().openUnit({
      unit: { kind: "issues", id: "issue:7" },
      workspace: "scratch",
    });
    const child = execution.start({
      ...inShell(
        "trap 'sleep 0.2; echo saved; exit 0' TERM; echo up; while :; do sleep 0.05; done",
      ),
      cwd: tempDir(),
      env: { PATH: process.env["PATH"] },
    });
    let output = "";
    const up = new Promise<void>((resolve) =>
      child.stdout.on("data", (chunk) => {
        output += chunk.toString();
        resolve();
      }),
    );
    await up;
    const exit = closed(child);
    child.kill("SIGTERM");
    await execution.close();
    expect(await exit).toBe(0);
    expect(output).toBe("up\nsaved\n");
  });
});

describe("a local process with its stdout in a file", () => {
  function inTempDir(): string {
    const dir = tempDir();
    vi.stubEnv("TMPDIR", dir);
    onTestFinished(() => void vi.unstubAllEnvs());
    return dir;
  }

  test("delivers all of a long output from a command that exits without waiting for it", async () => {
    const dir = inTempDir();
    const script = `process.stdout.write("é".repeat(2_000_000)); process.exit(3);`;
    const child = startLocalProcess({
      file: process.execPath,
      args: ["-e", script],
      cwd: dir,
      env: {},
      stdout: "file",
    });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk.toString()));
    child.stdin.end();
    expect(await closed(child)).toBe(3);
    expect(text.length).toBe(2_000_000);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("leaves no file behind when the command is not there", async () => {
    const dir = inTempDir();
    const child = startLocalProcess({
      file: "phoebe-no-such-command",
      args: [],
      cwd: dir,
      env: {},
      stdout: "file",
    });
    const error = await new Promise<Error>((resolve) => child.on("error", resolve));
    expect(error.message).toContain("ENOENT");
    expect(readdirSync(dir)).toEqual([]);
  });
});
