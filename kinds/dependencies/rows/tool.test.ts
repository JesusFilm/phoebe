import { tmpdir } from "node:os";
import { describe, expect, test } from "vite-plus/test";
import type { UnitCommand } from "../../../src/execution-backend.ts";
import { startLocalProcess } from "../../../src/local-backend.ts";
import { createToolRunner } from "./tool.ts";

const run = createToolRunner({ env: process.env });

describe("createToolRunner", () => {
  test("returns stdout from a non-zero exit, as an audit that found something exits", async () => {
    const result = await run(
      process.execPath,
      ["-e", "process.stdout.write('{\"advisories\":{}}'); process.exit(1)"],
      tmpdir(),
    );
    expect(result).toEqual({ ok: true, code: 1, stdout: '{"advisories":{}}' });
  });

  test("reports a command that is not installed as missing", async () => {
    const result = await run("phoebe-no-such-tool", ["--version"], tmpdir());
    expect(result).toEqual({
      ok: false,
      missing: true,
      problem: "phoebe-no-such-tool is not installed",
    });
  });

  test("a failure with nothing on stdout carries stderr's last line", async () => {
    const result = await run(
      process.execPath,
      ["-e", "console.error('first'); console.error('ERR_PNPM_NO_LOCKFILE'); process.exit(2)"],
      tmpdir(),
    );
    expect(result).toEqual({
      ok: false,
      missing: false,
      problem: expect.stringMatching(/exited 2: ERR_PNPM_NO_LOCKFILE$/),
    });
  });

  test("turns off corepack's download prompt", async () => {
    const result = await run(
      process.execPath,
      ["-e", "process.stdout.write(process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT)"],
      tmpdir(),
    );
    expect(result).toEqual({ ok: true, code: 0, stdout: "0" });
  });

  test("kills a run past its deadline", async () => {
    const quick = createToolRunner({ env: process.env, timeoutMs: 100 });
    const result = await quick(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], tmpdir());
    expect(result).toEqual({
      ok: false,
      missing: false,
      problem: expect.stringMatching(/killed by SIGTERM$/),
    });
  });

  test("starts each command with the start it was given", async () => {
    const started: UnitCommand[] = [];
    const inUnit = createToolRunner({
      env: { PATH: process.env["PATH"] },
      start: (command) => {
        started.push(command);
        return startLocalProcess(command);
      },
    });
    expect(await inUnit("sh", ["-c", "echo hi"], tmpdir())).toMatchObject({ stdout: "hi\n" });
    expect(started).toMatchObject([{ file: "sh", args: ["-c", "echo hi"], cwd: tmpdir() }]);
  });

  test("a run that is aborted is stopped, and one that is already aborted never starts", async () => {
    const controller = new AbortController();
    const signals: (string | undefined)[] = [];
    let starts = 0;
    const stoppable = createToolRunner({
      env: process.env,
      signal: controller.signal,
      start: (command) => {
        starts += 1;
        const child = startLocalProcess(command);
        return {
          ...child,
          kill: (signal) => {
            signals.push(signal);
            return child.kill(signal);
          },
        };
      },
    });
    const aborted = {
      ok: false,
      missing: false,
      problem: "sleep 10 failed: The operation was aborted",
    };
    const running = stoppable("sleep", ["10"], tmpdir());
    controller.abort();
    expect(await running).toEqual(aborted);
    expect(signals).toEqual(["SIGTERM"]);
    expect(await stoppable("sleep", ["10"], tmpdir())).toEqual(aborted);
    expect(starts).toBe(1);
  });
});
