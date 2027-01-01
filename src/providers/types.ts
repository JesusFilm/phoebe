import type { ProviderName } from "../config-schema.ts";
import type { AgentRunUsage } from "../contracts/unit-record.ts";
import type { ProxyAuthHeader, ProxyRoute } from "../credential-proxy-client.ts";
import type { OpenExecution } from "../execution-backend.ts";
import type { SessionStore } from "./session-store.ts";

/**
 * What a provider can do, declared up front so the engine gates features on
 * these fields and never on `provider.name` (#1132).
 */
export type ProviderCapabilities = {
  /**
   * How a run takes per-run MCP servers: `strict` by CLI flags that shut out
   * every other server, `temp-home` through a throwaway `HOME` holding the
   * CLI's MCP config file, or a throwaway config folder, `acp` over the Agent Client Protocol session, and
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

/** What a proxied run gets in place of its real credential (#1137). */
export type CredentialProxyLaunch = {
  /** `http://127.0.0.1:<port>`, without a route prefix. */
  readonly baseUrl: string;
  /** The per-run token the CLI presents as its key. */
  readonly token: string;
  /** The env var the CLI reads its key from, which the token goes in. */
  readonly keyVar: string;
};

/** A credential a run would hold, and how the proxy should carry it upstream. */
export type ProxiedCredential = {
  readonly route: ProxyRoute;
  readonly header: ProxyAuthHeader;
  /** The env var the CLI reads the credential from. */
  readonly keyVar: string;
  readonly credential: string;
  readonly upstream: string;
};

/** How a provider's CLI reaches its model API through the credential proxy. */
export type CredentialProxyWiring = {
  /** Whether a credential held under this env var can go through the proxy. */
  proxies(key: string): boolean;
  /**
   * The credential the run would hold under `key`, read from `env`, or null
   * when it holds none the proxy can carry: a login file, or a var the proxy
   * does not know how to present.
   */
  credential(
    key: string,
    env: Readonly<Record<string, string | undefined>>,
  ): ProxiedCredential | null;
  /** The env vars and CLI arguments that point the run at the proxy. */
  launch(grant: CredentialProxyLaunch): {
    env: Readonly<Record<string, string>>;
    args: readonly string[];
  };
};

/**
 * Events a provider reports while a run is in flight. `mcp_status` lists the
 * MCP servers the agent reports at startup and whether each connected. A
 * `partial` text is a piece of a message still being written, so its end is
 * not the end of a line. `failed` says the agent's last message was an error:
 * unless a `result` follows it, the run failed whatever its process exits with.
 */
export type AgentEvent =
  | { type: "session"; sessionId: string }
  | { type: "mcp_status"; servers: ReadonlyArray<{ name: string; status: string }> }
  | { type: "text"; text: string; partial?: true }
  | { type: "result"; result: string }
  | { type: "failed"; message: string }
  | { type: "tool_call"; name: string; args: string };

/** Minimal child-process surface so tests can inject a fake spawn. */
export type AgentChild = {
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stdin: {
    write(data: string): unknown;
    end(): unknown;
    on?(event: "error", listener: (err: Error) => void): unknown;
  };
  on(event: "error", listener: (err: Error) => void): unknown;
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal?: NodeJS.Signals | null) => void,
  ): unknown;
  /** Terminate the child: SIGTERM, escalated to SIGKILL when the run is stopped (#72). */
  kill?(signal?: NodeJS.Signals): boolean;
};

/**
 * Launches the agent's process. The engine starts it through the unit's
 * execution; without one it is a child process of the caller. `stdout: "file"`
 * hands the output over in one piece at the end, for a command that exits
 * without waiting for its output to be read.
 */
export type SpawnAgent = (
  file: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; stdout?: "file" },
) => AgentChild;

/**
 * What a provider's own record of a session says it used, over every prompt
 * the session has had. `usageComplete` is false when the record leaves out
 * model calls the session made.
 */
export type SessionUsage = Pick<
  AgentRunUsage,
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "costUsd"
  | "turns"
  | "reportedModels"
  | "usageComplete"
>;

/** What a provider needs to find a session in its own records. */
export type SessionUsageRequest = {
  readonly sessionId: string;
  /** The run's environment, holding the variables {@link Provider.persistSessions} returned. */
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly spawn?: SpawnAgent;
};

/**
 * Where a run's figures came from: the agent's output `stream`, or the
 * provider's own record of the `session`.
 */
export type UsageSource = "stream" | "session";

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
  /** The env var this run's key is read from, for a message about signing in. */
  readonly keyVariable?: string;
  /** Per-run MCP servers, wired in the way `capabilities.mcpInjection` names. */
  readonly mcpServers?: readonly McpServer[];
  /**
   * Route the run's model calls through the credential proxy. Read only by
   * providers whose `capabilities.credentialProxy` is set; `env` must not
   * hold the real credential.
   */
  readonly credentialProxy?: CredentialProxyLaunch;
  /** Aborting it stops the run the way {@link AgentRun.stop} does. */
  readonly signal?: AbortSignal;
  readonly spawn?: SpawnAgent;
  /** Where the run's config files go. Defaults to this machine. */
  readonly execution?: OpenExecution;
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
 * providers drive a CLI's output stream (`cli-runner.ts`) or speak the Agent
 * Client Protocol to it (`acp-driver.ts`).
 */
export type Provider = {
  readonly name: ProviderName;
  readonly capabilities: ProviderCapabilities;
  startRun(request: AgentRunRequest): AgentRun;
  /** Present exactly when `capabilities.sessionResume` is set. */
  resumeRun?(request: AgentResumeRequest): AgentRun;
  /** Present exactly when `capabilities.credentialProxy` is set. */
  readonly credentialProxy?: CredentialProxyWiring;
  /**
   * Keeps the CLI's sessions in a directory the engine names. Present
   * exactly when `capabilities.sessionResume` is set.
   */
  readonly persistSessions?: SessionStore;
  /**
   * The part of a session's earlier totals that a resumed run's own figures
   * repeat. Absent when they repeat all of it, as a CLI that reports totals for
   * the whole conversation does. {@link nothingRepeated} when they repeat none
   * of it.
   */
  readonly repeatedOnResume?: (prior: AgentRunUsage, source: UsageSource) => AgentRunUsage;
  /**
   * Reads the usage of a session from the provider's own record of it, once the
   * agent's process has exited. Rejects with the reason when it cannot. Present
   * when that record covers more than the agent's stream does.
   */
  readonly readSessionUsage?: (request: SessionUsageRequest) => Promise<SessionUsage>;
  /** A fresh meter for one run. */
  meterUsage(): UsageMeter;
};

/**
 * Reads the usage a provider CLI reports out of its stdout stream (#926). Fed
 * every raw line of the run as it arrives, and read whenever the unit settles — which, for
 * a run its budget killed, is before the child has exited. So `read` answers
 * with whatever has arrived so far, at any moment.
 */
export type UsageMeter = {
  observe(line: string): void;
  read(): AgentRunUsage;
};
