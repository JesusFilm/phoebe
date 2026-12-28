import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "../config-schema.ts";
import { superviseAgent } from "./agent-process.ts";
import type {
  AgentEvent,
  AgentResumeRequest,
  AgentRun,
  AgentRunRequest,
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
  let resultText = "";
  let failed = false;
  let sessionId: string | null = null;
  return superviseAgent(request, {
    file,
    args,
    env: staged.env,
    cleanup: staged.cleanup,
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
