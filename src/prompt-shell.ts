import { inShell, type StartProcess } from "./execution-backend.ts";

/** How long a terminated prompt command has between SIGTERM and SIGKILL. */
export const PROMPT_SHELL_KILL_GRACE_MS = 2_000;

/** Thrown when a prompt command outlives its timeout and is terminated. */
export class PromptShellTimeoutError extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`Prompt command timed out after ${timeoutMs}ms: ${command}`);
    this.name = "PromptShellTimeoutError";
  }
}

/**
 * Run one prompt `!` command in a shell and resolve with its stdout.
 *
 * An interrupt reaches everything the command started. When `signal` aborts or
 * `timeoutMs` passes, all of it gets SIGTERM, then SIGKILL once `killGraceMs`
 * is up, whether or not the shell has exited, since a descendant may still
 * hold on. The promise rejects when the shell exits or at the SIGKILL,
 * whichever comes first, so a command that ignores SIGTERM cannot hold up the
 * caller's cleanup. It rejects with the abort reason on an interrupt, with
 * `PromptShellTimeoutError` on the timeout, and with an error naming the exit
 * code when the command fails. stderr goes to this process's stderr. `prelude`
 * is shell lines to run ahead of `command`, which no error repeats.
 */
export function runPromptShell(opts: {
  start: StartProcess;
  command: string;
  prelude?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  killGraceMs?: number;
}): Promise<string> {
  const { command, signal } = opts;
  const killGraceMs = opts.killGraceMs ?? PROMPT_SHELL_KILL_GRACE_MS;
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise<string>((resolve, reject) => {
    const child = opts.start({
      ...inShell(`${opts.prelude ?? ""}${command}`),
      cwd: opts.cwd,
      env: opts.env,
      stdin: "none",
      stderr: "engine",
      sigterm: "tree",
    });
    const chunks: Buffer[] = [];
    let settled = false;
    let failure: unknown = null;

    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      outcome();
    };

    const terminate = (error: unknown): void => {
      if (settled || failure !== null) return;
      failure = error;
      child.kill("SIGTERM");
      const escalation = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(error));
      }, killGraceMs);
      escalation.unref();
    };

    const onAbort = (): void => terminate(signal?.reason);
    const timer = setTimeout(
      () => terminate(new PromptShellTimeoutError(command, opts.timeoutMs)),
      opts.timeoutMs,
    );
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    child.on("error", (error) => finish(() => reject(failure ?? error)));
    child.on("exit", () => {
      if (failure !== null) finish(() => reject(failure));
    });
    child.on("close", (code, killedBy) => {
      finish(() => {
        if (failure !== null) reject(failure);
        else if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
        else
          reject(
            new Error(
              `Prompt command failed with ${code === null ? `signal ${killedBy}` : `exit ${code}`}: ${command}`,
            ),
          );
      });
    });
  });
}
