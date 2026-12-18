import { spawn as nodeSpawn } from "node:child_process";
import type { ProviderName } from "../config-schema.ts";
import type {
  AgentChild,
  AgentEvent,
  AgentResumeRequest,
  AgentRun,
  AgentRunRequest,
  AgentRunResult,
  CredentialProxyWiring,
  Provider,
  ProviderCapabilities,
  SpawnAgent,
  UsageMeter,
} from "./types.ts";

/** Grace between SIGTERM and SIGKILL when a run is stopped or aborted (#72). */
export const AGENT_KILL_GRACE_MS = 5_000;

/** A ready-to-spawn CLI invocation. `argv[0]` is the binary; no shell involved. */
export type AgentCommand = {
  readonly argv: readonly string[];
  /** When set, piped to the child's stdin (large prompts don't fit argv). */
  readonly stdin?: string;
};

export type CliCommandRequest = Pick<AgentRunRequest, "prompt" | "model" | "effort" | "cwd"> & {
  /** CLI arguments that point the run at the credential proxy, when it goes through one. */
  readonly proxyArgs?: readonly string[];
};

/** How one agent CLI is invoked and how its JSONL stdout reads. */
export type CliDriver = {
  readonly buildCommand: (request: CliCommandRequest) => AgentCommand;
  readonly buildResumeCommand?: (
    request: CliCommandRequest & { readonly sessionId: string },
  ) => AgentCommand;
  readonly parseStreamLine: (line: string) => AgentEvent[];
};

const defaultSpawn: SpawnAgent = (file, args, opts) =>
  nodeSpawn(file, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });

type Launch = { command: CliCommandRequest; env: Record<string, string> };

function launchOf(
  name: ProviderName,
  request: AgentRunRequest,
  proxy: CredentialProxyWiring | undefined,
): Launch {
  if (request.mcpServers?.length) {
    throw new Error(`The "${name}" CLI runner does not inject MCP servers yet.`);
  }
  const command: CliCommandRequest = {
    prompt: request.prompt,
    model: request.model,
    cwd: request.cwd,
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
  };
  if (request.credentialProxy === undefined || proxy === undefined) {
    return { command, env: request.env };
  }
  const proxied = proxy.launch(request.credentialProxy);
  return {
    command: { ...command, proxyArgs: proxied.args },
    env: { ...request.env, ...proxied.env },
  };
}

/** Wraps a {@link CliDriver} as a {@link Provider} that runs the CLI as a subprocess. */
export function cliProvider(opts: {
  name: ProviderName;
  capabilities: ProviderCapabilities;
  driver: CliDriver;
  meterUsage: () => UsageMeter;
  credentialProxy?: CredentialProxyWiring;
}): Provider {
  const { name, capabilities, driver, meterUsage, credentialProxy } = opts;
  const resume = driver.buildResumeCommand;
  if (capabilities.sessionResume !== (resume !== undefined)) {
    throw new Error(
      `Provider "${name}" declares sessionResume: ${capabilities.sessionResume} but its CLI driver ${resume ? "can" : "cannot"} build a resume command.`,
    );
  }
  if (capabilities.credentialProxy !== (credentialProxy !== undefined)) {
    throw new Error(
      `Provider "${name}" declares credentialProxy: ${capabilities.credentialProxy} but ${credentialProxy ? "has" : "has no"} credential proxy wiring.`,
    );
  }
  return {
    name,
    capabilities,
    meterUsage,
    ...(credentialProxy !== undefined ? { credentialProxy } : {}),
    startRun: (request) => {
      const { command, env } = launchOf(name, request, credentialProxy);
      return runCliCommand(name, driver.buildCommand(command), request, env, driver);
    },
    ...(resume !== undefined
      ? {
          resumeRun: (request: AgentResumeRequest) => {
            const { command, env } = launchOf(name, request, credentialProxy);
            return runCliCommand(
              name,
              resume({ ...command, sessionId: request.sessionId }),
              request,
              env,
              driver,
            );
          },
        }
      : {}),
  };
}

function runCliCommand(
  name: ProviderName,
  command: AgentCommand,
  request: AgentRunRequest,
  env: Record<string, string>,
  driver: CliDriver,
): AgentRun {
  const [file, ...args] = command.argv;
  if (!file) {
    throw new Error(`Provider "${name}" built an empty command.`);
  }
  const spawn = request.spawn ?? defaultSpawn;
  let stop: () => void = () => {};

  const done = new Promise<AgentRunResult>((resolve, reject) => {
    let exited = false;
    const release = (): void => {
      exited = true;
      request.signal?.removeEventListener("abort", stop);
    };

    let child: AgentChild;
    try {
      child = spawn(file, args, { cwd: request.cwd, env });
    } catch (error) {
      release();
      reject(error);
      return;
    }
    const kill = child.kill?.bind(child);

    let stopping = false;
    stop = (): void => {
      if (stopping || exited || !kill) return;
      stopping = true;
      kill("SIGTERM");
      const grace = setTimeout(() => {
        if (!exited) kill("SIGKILL");
      }, AGENT_KILL_GRACE_MS);
      (grace as unknown as { unref?: () => void }).unref?.();
    };
    if (request.signal) {
      if (request.signal.aborted) stop();
      else request.signal.addEventListener("abort", stop, { once: true });
    }

    let resultText = "";
    let sessionId: string | null = null;
    let stdoutBuffer = "";

    const handleLine = (line: string): void => {
      request.meter?.observe(line);
      for (const event of driver.parseStreamLine(line)) {
        if (event.type === "result") resultText = event.result;
        else if (event.type === "session") sessionId = event.sessionId;
        request.onEvent?.(event);
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (chunk) => {
      request.onStderr?.(chunk.toString());
    });
    child.on("error", (error) => {
      release();
      reject(error);
    });
    child.on("close", (code) => {
      if (stdoutBuffer) handleLine(stdoutBuffer);
      release();
      resolve({ exitCode: code ?? 1, resultText, sessionId });
    });

    if (command.stdin !== undefined) {
      child.stdin.write(command.stdin);
    }
    child.stdin.end();
  });

  return { done, stop: () => stop() };
}
