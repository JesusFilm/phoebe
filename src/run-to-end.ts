import type { StartProcess, UnitCommand } from "./execution-backend.ts";

/** How a command ended, and everything it printed. */
export type CommandEnd = { code: number | null; stdout: string; stderr: string };

type Command = Pick<UnitCommand, "file" | "args" | "cwd" | "env">;

type RunLimits = { input?: string; timeoutMs?: number; signal?: AbortSignal };

/**
 * Run a command until it has ended and its output is complete, with `input` as
 * all of its input. A command that takes longer than `timeoutMs`, or is still
 * running when `signal` fires, is killed with everything it started. Rejects
 * then, and when the command cannot be started.
 */
export async function runToEnd(
  start: StartProcess,
  command: Command,
  opts: RunLimits,
): Promise<CommandEnd> {
  const { code, stdout, stderr } = await runForBytes(start, command, opts);
  return { code, stdout: stdout.toString("utf8"), stderr };
}

/**
 * {@link runToEnd} for output that is not text. A command that prints more than
 * `maxBytes` is killed, and this rejects.
 */
export function runForBytes(
  start: StartProcess,
  command: Command,
  opts: RunLimits & { maxBytes?: number },
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  const { input, timeoutMs, signal, maxBytes = Infinity } = opts;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = start(command);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let printed = 0;
    const giveUp = (reason: unknown): void => {
      stopWaiting();
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      reject(reason);
    };
    const onAbort = (): void => giveUp(signal?.reason);
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => giveUp(new Error(`${command.file} took more than ${timeoutMs / 1000} seconds.`)),
            timeoutMs,
          );
    const stopWaiting = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      const bytes = Buffer.from(chunk);
      printed += bytes.length;
      if (printed > maxBytes) {
        return giveUp(new Error(`${command.file} printed more than ${maxBytes} bytes.`));
      }
      stdout.push(bytes);
    });
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      stopWaiting();
      reject(error);
    });
    child.on("close", (code) => {
      stopWaiting();
      resolve({
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}
