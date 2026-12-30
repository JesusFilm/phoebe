import type { StartProcess } from "../../../src/execution-backend.ts";
import { startLocalProcess } from "../../../src/local-backend.ts";
import type { RunTool, ToolOutput } from "./row.ts";

/** Five minutes: an audit is one registry round trip, a listing none. */
export const TOOL_TIMEOUT_MS = 5 * 60_000;

export type ToolRunnerOptions = {
  env: NodeJS.ProcessEnv;
  /** Starts each command where the unit's processes run. Defaults to the engine's own container. */
  start?: StartProcess;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * A `RunTool` that starts the command through the unit's execution. Corepack's
 * download prompt is turned off, since nobody is there to answer it: a project
 * that pins its manager in `packageManager` gets that version fetched rather
 * than a hung run.
 */
export function createToolRunner(opts: ToolRunnerOptions): RunTool {
  const { signal, start = startLocalProcess, timeoutMs = TOOL_TIMEOUT_MS } = opts;
  const env = { ...opts.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
  return (command, args, cwd) =>
    new Promise<ToolOutput>((resolve) => {
      const shown = `${command} ${args.join(" ")}`;
      const aborted: ToolOutput = {
        ok: false,
        missing: false,
        problem: `${shown} failed: The operation was aborted`,
      };
      if (signal?.aborted === true) return resolve(aborted);

      const child = start({ file: command, args, cwd, env, stdin: "none" });
      const stop = (): void => void child.kill("SIGTERM");
      const deadline = setTimeout(stop, timeoutMs);
      const onAbort = (): void => {
        stop();
        resolve(aborted);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = (output: ToolOutput): void => {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
        resolve(output);
      };

      const stdout: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-2_000);
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        settle(
          error.code === "ENOENT"
            ? { ok: false, missing: true, problem: `${command} is not installed` }
            : { ok: false, missing: false, problem: `${shown} failed: ${error.message}` },
        );
      });
      child.on("close", (code, killedBy) => {
        if (code === null) {
          settle({ ok: false, missing: false, problem: `${shown} was killed by ${killedBy}` });
          return;
        }
        const out = Buffer.concat(stdout).toString("utf8");
        if (code !== 0 && out.trim().length === 0) {
          const last = stderr.trim().split("\n").pop();
          settle({
            ok: false,
            missing: false,
            problem: `${shown} exited ${code}${last ? `: ${last}` : ""}`,
          });
          return;
        }
        settle({ ok: true, code, stdout: out });
      });
    });
}
