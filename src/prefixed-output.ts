import { inShell, type StartProcess } from "./execution-backend.ts";

/**
 * The lines worth printing from a chunk of captured child output.
 *
 * Blank lines go: a stamped blank line is a prefix and nothing else, which is
 * noise in a shared stream rather than the spacing it was in a terminal. A
 * trailing `\r` goes with them — git writes CRLF when it thinks it is talking
 * to a terminal, and the stray carriage return would land mid-log.
 */
export function outputLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
}

/** A line sink that stamps `prefix` on everything written through it. */
export function prefixedWriter(
  prefix: string,
  write: (line: string) => void,
): (line: string) => void {
  return (line) => write(`${prefix} ${line}`);
}

/**
 * Run a shell command to completion, handing `echo` each line it prints on
 * either stream as it prints it.
 *
 * Async, unlike the git model's captured calls, and for one reason: this runs
 * the tenant's install command, which can take minutes. Buffering it until it
 * exits would leave an operator watching a hung install with nothing on screen,
 * which is exactly the case where the output matters most. The lines stay live;
 * only their attribution is new.
 *
 * Rejects on a non-zero exit, on a spawn failure, and on the timeout — the
 * contract the `execSync` call this replaced had, since a failed install must
 * still fail its unit. When `signal` aborts, the command and everything it
 * started is killed, and the promise rejects with the abort reason.
 */
export function runCommandPrefixed(opts: {
  start: StartProcess;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  echo: (line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { signal } = opts;
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    const child = opts.start({
      ...inShell(opts.command),
      cwd: opts.cwd,
      env: opts.env,
      stdin: "none",
    });

    const buffers = { stdout: "", stderr: "" };
    const take = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
      const pending = buffers[stream] + chunk.toString();
      const lines = pending.split("\n");
      buffers[stream] = lines.pop() ?? "";
      for (const line of lines) {
        for (const complete of outputLines(line)) opts.echo(complete);
      }
    };
    const flush = (): void => {
      for (const stream of ["stdout", "stderr"] as const) {
        for (const line of outputLines(buffers[stream])) opts.echo(line);
        buffers[stream] = "";
      }
    };

    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      flush();
      child.stdout.destroy();
      child.stderr.destroy();
      outcome();
    };

    const terminate = (error: unknown): void => {
      child.kill("SIGKILL");
      finish(() => reject(error));
    };
    const onAbort = (): void => terminate(signal?.reason);
    const timer = setTimeout(
      () => terminate(new Error(`Command timed out after ${opts.timeoutMs}ms: ${opts.command}`)),
      opts.timeoutMs,
    );
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => take("stdout", chunk));
    child.stderr.on("data", (chunk) => take("stderr", chunk));
    child.on("error", (error) => finish(() => reject(error)));

    const settleWithCode = (code: number | null): void =>
      finish(() =>
        code === 0
          ? resolve()
          : reject(new Error(`Command failed with exit ${code ?? 1}: ${opts.command}`)),
      );
    child.on("close", settleWithCode);
    child.on("exit", (code) => {
      const grace = setTimeout(() => settleWithCode(code), ORPHANED_PIPE_GRACE_MS);
      grace.unref?.();
    });
  });
}

const ORPHANED_PIPE_GRACE_MS = 1_000;
