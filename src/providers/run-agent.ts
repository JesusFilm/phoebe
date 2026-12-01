import { spawn as nodeSpawn } from "node:child_process";
import { DEFAULT_PIPELINE_NAME } from "../config-schema.ts";
import { unitTag } from "../unit-event.ts";
import type { Provider, UsageMeter } from "./types.ts";

export type AgentRunResult = {
  exitCode: number;
  /** Last `result` event the provider emitted, if any. */
  resultText: string;
};

/** Minimal child-process surface so tests can inject a fake spawn. */
export type AgentChild = {
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stdin: { write(data: string): unknown; end(): unknown };
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  /** Terminate the child (SIGTERM → escalated SIGKILL by the run-timeout, #72). */
  kill?(signal?: NodeJS.Signals): boolean;
};

/** Grace between SIGTERM and SIGKILL when a run deadline aborts the agent (#72). */
export const AGENT_KILL_GRACE_MS = 5_000;

export type SpawnAgent = (
  file: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string> },
) => AgentChild;

const defaultSpawn: SpawnAgent = (file, args, opts) =>
  nodeSpawn(file, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });

export async function runAgent(opts: {
  provider: Provider;
  model: string;
  effort?: string;
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  spawn?: SpawnAgent;
  log?: (line: string) => void;
  signal?: AbortSignal;
  deployment?: string;
  tenant?: string;
  pipeline?: string;
  unit?: string;
  meter?: UsageMeter;
}): Promise<AgentRunResult> {
  const { provider, model, effort, prompt, cwd, env } = opts;
  const spawn = opts.spawn ?? defaultSpawn;
  const log = opts.log ?? ((line: string) => console.log(line));
  const pipeline = opts.pipeline ?? DEFAULT_PIPELINE_NAME;
  const unit = opts.unit ? `[${opts.unit}]` : "";
  const head = opts.tenant
    ? `${unitTag(opts.deployment ?? opts.tenant, opts.tenant, pipeline)}${unit}`
    : "";
  const out = `${head}[${provider.name}]`;
  const err = `${head}[${provider.name}:stderr]`;

  const command = provider.buildCommand({ prompt, model, effort });
  const [file, ...args] = command.argv;
  if (!file) {
    throw new Error(`Provider "${provider.name}" built an empty command.`);
  }

  return new Promise<AgentRunResult>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env });
    let resultText = "";
    let stdoutBuffer = "";

    const onAbort = (): void => {
      if (!child.kill) return;
      child.kill("SIGTERM");
      const grace = setTimeout(() => child.kill?.("SIGKILL"), AGENT_KILL_GRACE_MS);
      (grace as unknown as { unref?: () => void }).unref?.();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const logLines = (prefix: string, text: string): void => {
      for (const part of text.split("\n")) {
        const trimmed = part.trim();
        if (trimmed) log(`${prefix} ${trimmed}`);
      }
    };

    const handleLine = (line: string): void => {
      opts.meter?.observe(line);
      for (const event of provider.parseStreamLine(line)) {
        if (event.type === "text") {
          logLines(out, event.text);
        } else if (event.type === "tool_call") {
          logLines(out, `${event.name}: ${event.args}`);
        } else {
          resultText = event.result;
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (chunk) => {
      logLines(err, chunk.toString());
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (stdoutBuffer) handleLine(stdoutBuffer);
      resolve({ exitCode: code ?? 1, resultText });
    });

    if (command.stdin !== undefined) {
      child.stdin.write(command.stdin);
    }
    child.stdin.end();
  });
}
