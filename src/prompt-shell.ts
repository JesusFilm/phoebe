import { spawn, type ChildProcess } from "node:child_process";

/** How long a terminated prompt command has between SIGTERM and SIGKILL. */
export const PROMPT_SHELL_KILL_GRACE_MS = 2_000;

/** Thrown when a prompt command outlives its timeout and is terminated. */
export class PromptShellTimeoutError extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`Prompt command timed out after ${timeoutMs}ms: ${command}`);
    this.name = "PromptShellTimeoutError";
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid === undefined) throw new Error("no pid");
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * Run one prompt `!` command in a shell and resolve with its stdout.
 *
 * The command runs in its own process group so an interrupt reaches everything
 * it started. When `signal` aborts or `timeoutMs` passes, the group gets
 * SIGTERM, then SIGKILL once `killGraceMs` is up, whether or not the shell
 * has exited, since a descendant may still hold on. The promise rejects when
 * the shell exits or at the SIGKILL, whichever comes first, so a command that
 * ignores SIGTERM cannot hold up the caller's cleanup. It rejects with the
 * abort reason on an interrupt, with
 * `PromptShellTimeoutError` on the timeout, and with an error naming the exit
 * code when the command fails. stderr goes to this process's stderr.
 */
export function runPromptShell(opts: {
  command: string;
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
    const child = spawn(command, {
      shell: true,
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    const chunks: Buffer[] = [];
    let settled = false;
    let failure: unknown = null;

    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      outcome();
    };

    const terminate = (error: unknown): void => {
      if (settled || failure !== null) return;
      failure = error;
      signalGroup(child, "SIGTERM");
      const escalation = setTimeout(() => {
        signalGroup(child, "SIGKILL");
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

    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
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
