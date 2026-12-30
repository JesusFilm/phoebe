import type { StartProcess, UnitCommand } from "./execution-backend.ts";

/** How a command ended, and everything it printed. */
export type CommandEnd = { code: number | null; stdout: string; stderr: string };

/**
 * Run a command until it has ended and its output is complete, with `input` as
 * all of its input. A command that takes longer than `timeoutMs` is killed with
 * everything it started. Rejects then, and when the command cannot be started.
 */
export function runToEnd(
  start: StartProcess,
  command: Pick<UnitCommand, "file" | "args" | "cwd" | "env">,
  opts: { input?: string; timeoutMs: number },
): Promise<CommandEnd> {
  return new Promise((resolve, reject) => {
    const child = start({ ...command, killTree: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error(`${command.file} took more than ${opts.timeoutMs / 1000} seconds.`));
    }, opts.timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}
