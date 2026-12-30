import type { ProviderName } from "../config-schema.ts";
import type { OpenExecution } from "../execution-backend.ts";
import { localExecution } from "../local-backend.ts";
import { superviseAgent } from "./agent-process.ts";
import type {
  AgentEvent,
  AgentResumeRequest,
  AgentRun,
  AgentRunRequest,
  AgentRunResult,
  CredentialProxyWiring,
  McpServer,
  Provider,
  ProviderCapabilities,
  UsageMeter,
} from "./types.ts";
import type { SessionStore } from "./session-store.ts";

export { AGENT_KILL_GRACE_MS, AGENT_STOP_MAX_MS } from "./agent-process.ts";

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
  /** What the driver writes and links through. */
  readonly execution: OpenExecution;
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

type InjectMcp = (
  servers: readonly McpServer[],
  stage: McpStage,
) => McpInjection | Promise<McpInjection>;

/** How one agent CLI is invoked and how its JSONL stdout reads. */
export type CliDriver = {
  readonly buildCommand: (request: CliCommandRequest) => AgentCommand;
  readonly buildResumeCommand?: (
    request: CliCommandRequest & { readonly sessionId: string },
  ) => AgentCommand;
  readonly parseStreamLine: (line: string) => AgentEvent[];
  /** Present when the CLI can take per-run MCP servers. */
  readonly injectMcp?: InjectMcp;
  /**
   * Stage a run that has no MCP servers too, for a CLI whose config folder
   * would otherwise be one that other runs share.
   */
  readonly alwaysStaged?: boolean;
};

type BuildCommand = (request: CliCommandRequest) => AgentCommand;

type Launch = { readonly mcpArgs: readonly string[]; readonly env: Record<string, string> };

function injectorFor(
  name: ProviderName,
  request: AgentRunRequest,
  driver: CliDriver,
): InjectMcp | null {
  if (!request.mcpServers?.length && driver.alwaysStaged !== true) return null;
  if (driver.injectMcp === undefined) {
    throw new Error(`The "${name}" CLI driver cannot inject MCP servers.`);
  }
  return driver.injectMcp;
}

function runInOwnFolder(
  name: ProviderName,
  request: AgentRunRequest,
  injectMcp: InjectMcp,
  begin: (launch: Launch) => AgentRun,
): AgentRun {
  const execution = request.execution ?? localExecution();
  let run: AgentRun | null = null;
  let stopAsked = false;

  const runIn = async (dir: string): Promise<AgentRunResult> => {
    const { cwd, env } = request;
    const injection = await injectMcp(request.mcpServers ?? [], {
      dir,
      execution,
      env,
      cwd,
    });
    for (const warning of injection.warnings ?? []) request.onStderr?.(`${warning}\n`);
    if (stopAsked || request.signal?.aborted) {
      return { exitCode: 1, resultText: "", sessionId: null };
    }
    run = begin({ mcpArgs: injection.args, env: { ...env, ...injection.env } });
    return await run.done;
  };

  const work = async (): Promise<AgentRunResult> => {
    const dir = await execution.openFolder({ temporary: `phoebe-mcp-${name}-` });
    try {
      return await runIn(dir);
    } finally {
      await execution.files.remove(dir).catch((error: unknown) => {
        request.onStderr?.(`Could not remove ${dir}: ${String(error)}\n`);
      });
    }
  };

  return {
    done: work(),
    stop: () => {
      stopAsked = true;
      run?.stop();
    },
  };
}

function launchCli(
  name: ProviderName,
  request: AgentRunRequest,
  driver: CliDriver,
  proxy: CredentialProxyWiring | undefined,
  build: BuildCommand,
): AgentRun {
  const begin = ({ mcpArgs, env }: Launch): AgentRun => {
    const proxied =
      request.credentialProxy === undefined ? undefined : proxy?.launch(request.credentialProxy);
    const command = build({
      prompt: request.prompt,
      model: request.model,
      cwd: request.cwd,
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      mcpArgs,
      ...(proxied !== undefined ? { proxyArgs: proxied.args } : {}),
    });
    return runCliCommand(name, command, { ...env, ...proxied?.env }, request, driver);
  };
  const injectMcp = injectorFor(name, request, driver);
  return injectMcp === null
    ? begin({ mcpArgs: [], env: request.env })
    : runInOwnFolder(name, request, injectMcp, begin);
}

/** Wraps a {@link CliDriver} as a {@link Provider} that runs the CLI as a subprocess. */
export function cliProvider(opts: {
  name: ProviderName;
  capabilities: ProviderCapabilities;
  driver: CliDriver;
  meterUsage: () => UsageMeter;
  credentialProxy?: CredentialProxyWiring;
  persistSessions?: SessionStore;
  repeatedOnResume?: Provider["repeatedOnResume"];
}): Provider {
  const {
    name,
    capabilities,
    driver,
    meterUsage,
    credentialProxy,
    persistSessions,
    repeatedOnResume,
  } = opts;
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
    ...(repeatedOnResume !== undefined ? { repeatedOnResume } : {}),
    startRun: (request) => launchCli(name, request, driver, credentialProxy, driver.buildCommand),
    ...(resume !== undefined
      ? {
          resumeRun: (request: AgentResumeRequest) =>
            launchCli(name, request, driver, credentialProxy, (built) =>
              resume({ ...built, sessionId: request.sessionId }),
            ),
        }
      : {}),
  };
}

function runCliCommand(
  name: ProviderName,
  command: AgentCommand,
  env: Record<string, string>,
  request: AgentRunRequest,
  driver: CliDriver,
): AgentRun {
  const [file, ...args] = command.argv;
  if (!file) throw new Error(`Provider "${name}" built an empty command.`);
  let resultText = "";
  let failed = false;
  let sessionId: string | null = null;
  return superviseAgent(request, {
    file,
    args,
    env,
    cleanup: () => {},
    onStart: (agent) => {
      if (command.stdin !== undefined) agent.write(command.stdin);
      agent.end();
    },
    onLine: (line) => {
      request.meter?.observe(line);
      for (const event of driver.parseStreamLine(line)) {
        if (event.type === "result") {
          resultText = event.result;
          failed = false;
        } else if (event.type === "failed") failed = true;
        else if (event.type === "session") sessionId = event.sessionId;
        request.onEvent?.(event);
      }
    },
    onStderr: (text) => request.onStderr?.(text),
    result: (code) => {
      const exitCode = code ?? 1;
      return { exitCode: failed && exitCode === 0 ? 1 : exitCode, resultText, sessionId };
    },
  });
}
