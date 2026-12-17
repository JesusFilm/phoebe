import type { ProviderName } from "../config-schema.ts";
import type { AgentRunUsage } from "../contracts/unit-record.ts";

/**
 * What a provider can do, declared up front so the engine gates features on
 * these fields and never on `provider.name` (#1132).
 */
export type ProviderCapabilities = {
  /**
   * How a run takes per-run MCP servers: `strict` by CLI flags that shut out
   * every other server, `temp-home` through a throwaway `HOME` holding the
   * CLI's MCP config file, `acp` over the Agent Client Protocol session, and
   * `none` when the provider cannot take them at all.
   */
  readonly mcpInjection: "strict" | "temp-home" | "acp" | "none";
  /** The provider emits a session id and implements `resumeRun`. */
  readonly sessionResume: boolean;
  /** The provider can reach its model API through Phoebe's loopback credential proxy. */
  readonly credentialProxy: boolean;
  /** The provider honours the run's `effort` level. */
  readonly effortFlag: boolean;
};

/** One MCP server handed to a single run. `name` is the server's tool namespace. */
export type McpServer =
  | {
      readonly name: string;
      readonly transport: "http";
      readonly url: string;
      /** Env var, set on the run, holding the bearer token sent as `Authorization`. */
      readonly bearerTokenEnvVar?: string;
    }
  | {
      readonly name: string;
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    };

/** Events a provider reports while a run is in flight. */
export type AgentEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "result"; result: string }
  | { type: "tool_call"; name: string; args: string };

/** Minimal child-process surface so tests can inject a fake spawn. */
export type AgentChild = {
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stdin: { write(data: string): unknown; end(): unknown };
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  /** Terminate the child: SIGTERM, escalated to SIGKILL when the run is stopped (#72). */
  kill?(signal?: NodeJS.Signals): boolean;
};

/** Launches the agent's process. Injected by tests; defaults to `node:child_process`. */
export type SpawnAgent = (
  file: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string> },
) => AgentChild;

/** Everything one agent run needs, whatever transport drives it. */
export type AgentRunRequest = {
  readonly prompt: string;
  readonly model: string;
  /**
   * The reasoning-effort level for this run (`defaultEfforts` /
   * `PHOEBE_EFFORT`). Read only by providers whose `effortFlag` is set;
   * omitting it leaves the agent's own default in place.
   */
  readonly effort?: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  /** Per-run MCP servers, wired in the way `capabilities.mcpInjection` names. */
  readonly mcpServers?: readonly McpServer[];
  /** Aborting it stops the run the way {@link AgentRun.stop} does. */
  readonly signal?: AbortSignal;
  readonly spawn?: SpawnAgent;
  /** Fed every raw line of the agent's output as it arrives. */
  readonly meter?: UsageMeter;
  readonly onEvent?: (event: AgentEvent) => void;
  /** The agent's diagnostic output, as it arrives. */
  readonly onStderr?: (text: string) => void;
};

/** A follow-up run that continues the session a previous run reported. */
export type AgentResumeRequest = AgentRunRequest & { readonly sessionId: string };

export type AgentRunResult = {
  exitCode: number;
  /** Last `result` event the provider emitted, if any. */
  resultText: string;
  /** Last `session` event the provider emitted, or `null` when it reported none. */
  sessionId: string | null;
};

/** A run in flight. */
export type AgentRun = {
  /** Settles once the agent has exited. */
  readonly done: Promise<AgentRunResult>;
  /**
   * Ask the agent to end, leaving its session resumable: SIGTERM, escalated
   * to SIGKILL after a grace. Safe to call more than once or after exit.
   */
  stop(): void;
};

/**
 * One coding agent behind a transport-agnostic runner boundary. The built-in
 * providers drive their CLI as a subprocess; an ACP driver would implement
 * the same shape over JSON-RPC.
 */
export type Provider = {
  readonly name: ProviderName;
  readonly capabilities: ProviderCapabilities;
  startRun(request: AgentRunRequest): AgentRun;
  /** Present exactly when `capabilities.sessionResume` is set. */
  resumeRun?(request: AgentResumeRequest): AgentRun;
  /** A fresh meter for one run. */
  meterUsage(): UsageMeter;
};

/**
 * Reads the usage a provider CLI reports out of its stdout stream (#926). Fed
 * every raw line as it arrives, and read whenever the unit settles — which, for
 * a run its budget killed, is before the child has exited. So `read` answers
 * with whatever has arrived so far, at any moment.
 */
export type UsageMeter = {
  observe(line: string): void;
  read(): AgentRunUsage;
};
