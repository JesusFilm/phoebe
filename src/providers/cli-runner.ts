import { spawn as nodeSpawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "../config-schema.ts";
import type {
  AgentChild,
  AgentEvent,
  AgentResumeRequest,
  AgentRun,
  AgentRunRequest,
  AgentRunResult,
  CredentialProxyWiring,
  McpServer,
  Provider,
  ProviderCapabilities,
  SpawnAgent,
  UsageMeter,
} from "./types.ts";
import type { SessionStore } from "./session-store.ts";

/** Grace between SIGTERM and SIGKILL when a run is stopped or aborted (#72). */
export const AGENT_KILL_GRACE_MS = 5_000;

/**
 * The longest a stopped run takes to settle: the SIGTERM grace, then as long
 * again for the SIGKILLed child to close its output. A child whose output is
 * still open by then, held by a process it left behind, is given up on.
 */
export const AGENT_STOP_MAX_MS = 2 * AGENT_KILL_GRACE_MS;

/** A ready-to-spawn CLI invocation. `argv[0]` is the binary; no shell involved. */
export type AgentCommand = {
  readonly argv: readonly string[];
  /** When set, piped to the child's stdin (large prompts don't fit argv). */
  readonly stdin?: string;
};

export type CliCommandRequest = Pick<AgentRunRequest, "prompt" | "model" | "effort" | "cwd"> & {
  /** CLI arguments that point the run at the credential proxy, when it goes through one. */
  readonly proxyArgs?: readonly string[];
  /** The flags {@link CliDriver.injectMcp} returned, for the driver to place in its argv. */
  readonly mcpArgs?: readonly string[];
};

/** Where a driver may write a run's MCP config: a private temp dir removed when the run ends. */
export type McpStage = {
  readonly dir: string;
  /** The run's env, for reading the bearer token a server names. */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
};

/** How a driver wires a run's MCP servers into its CLI. */
export type McpInjection = {
  readonly args: readonly string[];
  /** Merged over the run's env. */
  readonly env?: Readonly<Record<string, string>>;
  /** Told to the run's stderr stream before the CLI starts. */
  readonly warnings?: readonly string[];
};

/** How one agent CLI is invoked and how its JSONL stdout reads. */
export type CliDriver = {
  readonly buildCommand: (request: CliCommandRequest) => AgentCommand;
  readonly buildResumeCommand?: (
    request: CliCommandRequest & { readonly sessionId: string },
  ) => AgentCommand;
  readonly parseStreamLine: (line: string) => AgentEvent[];
  /** Present when the CLI can take per-run MCP servers. */
  readonly injectMcp?: (servers: readonly McpServer[], stage: McpStage) => McpInjection;
  /**
   * Stage a run that has no MCP servers too, for a CLI whose config folder
   * would otherwise be one that other runs share.
   */
  readonly alwaysStaged?: boolean;
};

const defaultSpawn: SpawnAgent = (file, args, opts) =>
  nodeSpawn(file, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });

type StagedRun = {
  readonly request: CliCommandRequest;
  readonly env: Record<string, string>;
  readonly cleanup: () => void;
};

function withProxy(
  staged: StagedRun,
  request: AgentRunRequest,
  proxy: CredentialProxyWiring | undefined,
): StagedRun {
  if (request.credentialProxy === undefined || proxy === undefined) return staged;
  const proxied = proxy.launch(request.credentialProxy);
  return {
    request: { ...staged.request, proxyArgs: proxied.args },
    env: { ...staged.env, ...proxied.env },
    cleanup: staged.cleanup,
  };
}

function stageRun(name: ProviderName, request: AgentRunRequest, driver: CliDriver): StagedRun {
  const base = {
    prompt: request.prompt,
    model: request.model,
    cwd: request.cwd,
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
  };
  const servers = request.mcpServers ?? [];
  if (servers.length === 0 && driver.alwaysStaged !== true) {
    return { request: { ...base, mcpArgs: [] }, env: request.env, cleanup: () => {} };
  }
  if (driver.injectMcp === undefined) {
    throw new Error(`The "${name}" CLI driver cannot inject MCP servers.`);
  }
  const dir = mkdtempSync(join(tmpdir(), `phoebe-mcp-${name}-`));
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    const injection = driver.injectMcp(servers, { dir, env: request.env, cwd: request.cwd });
    for (const warning of injection.warnings ?? []) request.onStderr?.(`${warning}\n`);
    return {
      request: { ...base, mcpArgs: injection.args },
      env: { ...request.env, ...injection.env },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function buildStaged(
  name: ProviderName,
  request: AgentRunRequest,
  driver: CliDriver,
  proxy: CredentialProxyWiring | undefined,
  build: (request: CliCommandRequest) => AgentCommand,
): { command: AgentCommand; staged: StagedRun } {
  const staged = stageRun(name, request, driver);
  try {
    const routed = withProxy(staged, request, proxy);
    return { command: build(routed.request), staged: routed };
  } catch (error) {
    staged.cleanup();
    throw error;
  }
}

/** Wraps a {@link CliDriver} as a {@link Provider} that runs the CLI as a subprocess. */
export function cliProvider(opts: {
  name: ProviderName;
  capabilities: ProviderCapabilities;
  driver: CliDriver;
  meterUsage: () => UsageMeter;
  credentialProxy?: CredentialProxyWiring;
  persistSessions?: SessionStore;
  metersEachRunAlone?: boolean;
}): Provider {
  const { name, capabilities, driver, meterUsage, credentialProxy, persistSessions } = opts;
  const resume = driver.buildResumeCommand;
  if (capabilities.sessionResume !== (resume !== undefined)) {
    throw new Error(
      `Provider "${name}" declares sessionResume: ${capabilities.sessionResume} but its CLI driver ${resume ? "can" : "cannot"} build a resume command.`,
    );
  }
  if (capabilities.sessionResume !== (persistSessions !== undefined)) {
    throw new Error(
      `Provider "${name}" declares sessionResume: ${capabilities.sessionResume} but ${persistSessions ? "has" : "has no"} session store.`,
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
    ...(persistSessions !== undefined ? { persistSessions } : {}),
    ...(opts.metersEachRunAlone === true ? { metersEachRunAlone: true } : {}),
    startRun: (request) =>
      runCliCommand(
        name,
        buildStaged(name, request, driver, credentialProxy, driver.buildCommand),
        request,
        driver,
      ),
    ...(resume !== undefined
      ? {
          resumeRun: (request: AgentResumeRequest) =>
            runCliCommand(
              name,
              buildStaged(name, request, driver, credentialProxy, (staged) =>
                resume({ ...staged, sessionId: request.sessionId }),
              ),
              request,
              driver,
            ),
        }
      : {}),
  };
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

function runCliCommand(
  name: ProviderName,
  { command, staged }: { command: AgentCommand; staged: StagedRun },
  request: AgentRunRequest,
  driver: CliDriver,
): AgentRun {
  const [file, ...args] = command.argv;
  if (!file) {
    staged.cleanup();
    throw new Error(`Provider "${name}" built an empty command.`);
  }
  const spawn = request.spawn ?? defaultSpawn;
  let stop: () => void = () => {};

  const done = new Promise<AgentRunResult>((resolve, reject) => {
    let exited = false;
    const release = (): boolean => {
      if (exited) return false;
      exited = true;
      request.signal?.removeEventListener("abort", stop);
      staged.cleanup();
      return true;
    };

    let child: AgentChild;
    try {
      child = spawn(file, args, { cwd: request.cwd, env: staged.env });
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
      unrefTimer(
        setTimeout(() => {
          if (exited) return;
          kill("SIGKILL");
          unrefTimer(setTimeout(settle, AGENT_STOP_MAX_MS - AGENT_KILL_GRACE_MS, 1));
        }, AGENT_KILL_GRACE_MS),
      );
    };
    if (request.signal) {
      if (request.signal.aborted) stop();
      else request.signal.addEventListener("abort", stop, { once: true });
    }

    let resultText = "";
    let failed = false;
    let sessionId: string | null = null;
    let stdoutBuffer = "";

    const handleLine = (line: string): void => {
      request.meter?.observe(line);
      for (const event of driver.parseStreamLine(line)) {
        if (event.type === "result") {
          resultText = event.result;
          failed = false;
        } else if (event.type === "failed") failed = true;
        else if (event.type === "session") sessionId = event.sessionId;
        request.onEvent?.(event);
      }
    };

    const settle = (code: number | null): void => {
      if (exited) return;
      if (stdoutBuffer) handleLine(stdoutBuffer);
      release();
      const exitCode = code ?? 1;
      resolve({ exitCode: failed && exitCode === 0 ? 1 : exitCode, resultText, sessionId });
    };

    child.stdout.on("data", (chunk) => {
      if (exited) return;
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (chunk) => {
      request.onStderr?.(chunk.toString());
    });
    child.on("error", (error) => {
      if (release()) reject(error);
    });
    child.on("close", settle);

    if (command.stdin !== undefined) {
      child.stdin.write(command.stdin);
    }
    child.stdin.end();
  });

  return { done, stop: () => stop() };
}
