import { DEFAULT_PIPELINE_NAME } from "../config-schema.ts";
import type { OpenExecution } from "../execution-backend.ts";
import { unitTag } from "../unit-event.ts";
import type {
  AgentEvent,
  AgentRun,
  AgentRunRequest,
  AgentRunResult,
  CredentialProxyLaunch,
  McpServer,
  Provider,
  SpawnAgent,
  UsageMeter,
} from "./types.ts";

export type RunAgentOptions = {
  provider: Provider;
  model: string;
  effort?: string;
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  /** The env var the run's key is read from, for a message about signing in. */
  keyVariable?: string;
  spawn?: SpawnAgent;
  /** Where the run's config files go. Defaults to this machine. */
  execution?: OpenExecution;
  log?: (line: string) => void;
  signal?: AbortSignal;
  deployment?: string;
  tenant?: string;
  pipeline?: string;
  unit?: string;
  meter?: UsageMeter;
  mcpServers?: readonly McpServer[];
  /** Route the run's model calls through the credential proxy (#1137). */
  credentialProxy?: CredentialProxyLaunch;
  /** Continue this session instead of starting a fresh one. */
  resumeSessionId?: string;
  onEvent?: (event: AgentEvent) => void;
};

/**
 * The agent reported at startup that one of the run's MCP servers did not
 * connect, so the engine stopped it before it could work without its tools.
 * A setup failure: nothing the agent did, and nothing to count against the unit.
 */
export class McpSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpSetupError";
  }
}

function mcpStartupProblem(
  required: readonly McpServer[],
  reported: ReadonlyArray<{ name: string; status: string }>,
): string | null {
  for (const server of required) {
    const status = reported.find((entry) => entry.name === server.name)?.status;
    if (status !== "connected") {
      return `MCP server "${server.name}" did not connect at agent startup (${status ?? "not listed"}).`;
    }
  }
  return null;
}

/** What opens each log line of a run: the unit's bracket when it has one, then the provider's. */
export function agentLogPrefix(
  opts: Pick<RunAgentOptions, "provider" | "deployment" | "tenant" | "pipeline" | "unit">,
  stream = "",
): string {
  const pipeline = opts.pipeline ?? DEFAULT_PIPELINE_NAME;
  const unit = opts.unit ? `[${opts.unit}]` : "";
  const head = opts.tenant
    ? `${unitTag(opts.deployment ?? opts.tenant, opts.tenant, pipeline)}${unit}`
    : "";
  return `${head}[${opts.provider.name}${stream}]`;
}

/**
 * Runs one agent to completion through its provider's runner, logging what it
 * says under the unit's bracket. Every feature check reads
 * `provider.capabilities`, never `provider.name`.
 */
export async function runAgent(opts: RunAgentOptions): Promise<AgentRunResult> {
  const { provider } = opts;
  const { capabilities } = provider;
  const log = opts.log ?? ((line: string) => console.log(line));
  const out = agentLogPrefix(opts);
  const err = agentLogPrefix(opts, ":stderr");

  if (opts.credentialProxy !== undefined && !capabilities.credentialProxy) {
    throw new Error(
      `Provider "${provider.name}" cannot reach its model through the credential proxy.`,
    );
  }

  if (opts.mcpServers?.length && capabilities.mcpInjection === "none") {
    throw new Error(`Provider "${provider.name}" cannot take MCP servers.`);
  }

  const logLines = (prefix: string, text: string): void => {
    for (const part of text.split("\n")) {
      const trimmed = part.trim();
      if (trimmed) log(`${prefix} ${trimmed}`);
    }
  };

  let unfinishedLine = "";
  const flushUnfinishedLine = (): void => {
    logLines(out, unfinishedLine);
    unfinishedLine = "";
  };
  const logPartial = (text: string): void => {
    const lines = `${unfinishedLine}${text}`.split("\n");
    unfinishedLine = lines.pop() ?? "";
    logLines(out, lines.join("\n"));
  };

  let setupProblem: string | null = null;
  let run: AgentRun | undefined;
  const request: AgentRunRequest = {
    prompt: opts.prompt,
    model: opts.model,
    cwd: opts.cwd,
    env: opts.env,
    ...(opts.keyVariable !== undefined ? { keyVariable: opts.keyVariable } : {}),
    ...(capabilities.effortFlag && opts.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    ...(opts.credentialProxy !== undefined ? { credentialProxy: opts.credentialProxy } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.spawn !== undefined ? { spawn: opts.spawn } : {}),
    ...(opts.execution !== undefined ? { execution: opts.execution } : {}),
    ...(opts.meter !== undefined ? { meter: opts.meter } : {}),
    onEvent: (event) => {
      if (event.type === "text" && event.partial) logPartial(event.text);
      else flushUnfinishedLine();
      if (event.type === "text" && !event.partial) logLines(out, event.text);
      else if (event.type === "tool_call") logLines(out, `${event.name}: ${event.args}`);
      else if (event.type === "failed") logLines(err, event.message);
      else if (event.type === "mcp_status" && opts.mcpServers?.length && setupProblem === null) {
        setupProblem = mcpStartupProblem(opts.mcpServers, event.servers);
        if (setupProblem !== null) {
          logLines(err, setupProblem);
          run?.stop();
        }
      }
      opts.onEvent?.(event);
    },
    onStderr: (text) => logLines(err, text),
  };

  if (opts.resumeSessionId === undefined) {
    run = provider.startRun(request);
  } else {
    if (!capabilities.sessionResume || provider.resumeRun === undefined) {
      throw new Error(`Provider "${provider.name}" cannot resume a session.`);
    }
    run = provider.resumeRun({ ...request, sessionId: opts.resumeSessionId });
  }
  if (setupProblem !== null) run.stop();
  const result = await run.done.finally(flushUnfinishedLine);
  if (setupProblem !== null) throw new McpSetupError(setupProblem);
  return result;
}
