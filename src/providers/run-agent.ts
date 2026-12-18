import { DEFAULT_PIPELINE_NAME } from "../config-schema.ts";
import { unitTag } from "../unit-event.ts";
import type {
  AgentEvent,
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
  spawn?: SpawnAgent;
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
 * Runs one agent to completion through its provider's runner, logging what it
 * says under the unit's bracket. Every feature check reads
 * `provider.capabilities`, never `provider.name`.
 */
export async function runAgent(opts: RunAgentOptions): Promise<AgentRunResult> {
  const { provider } = opts;
  const { capabilities } = provider;
  const log = opts.log ?? ((line: string) => console.log(line));
  const pipeline = opts.pipeline ?? DEFAULT_PIPELINE_NAME;
  const unit = opts.unit ? `[${opts.unit}]` : "";
  const head = opts.tenant
    ? `${unitTag(opts.deployment ?? opts.tenant, opts.tenant, pipeline)}${unit}`
    : "";
  const out = `${head}[${provider.name}]`;
  const err = `${head}[${provider.name}:stderr]`;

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

  const request: AgentRunRequest = {
    prompt: opts.prompt,
    model: opts.model,
    cwd: opts.cwd,
    env: opts.env,
    ...(capabilities.effortFlag && opts.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    ...(opts.credentialProxy !== undefined ? { credentialProxy: opts.credentialProxy } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.spawn !== undefined ? { spawn: opts.spawn } : {}),
    ...(opts.meter !== undefined ? { meter: opts.meter } : {}),
    onEvent: (event) => {
      if (event.type === "text") logLines(out, event.text);
      else if (event.type === "tool_call") logLines(out, `${event.name}: ${event.args}`);
      opts.onEvent?.(event);
    },
    onStderr: (text) => logLines(err, text),
  };

  if (opts.resumeSessionId === undefined) return provider.startRun(request).done;
  if (!capabilities.sessionResume || provider.resumeRun === undefined) {
    throw new Error(`Provider "${provider.name}" cannot resume a session.`);
  }
  return provider.resumeRun({ ...request, sessionId: opts.resumeSessionId }).done;
}
