/**
 * Every agent provider Phoebe can run, in the order a page lists them, with
 * `claude`, the default, first. The names, labels, commands and key variables
 * used anywhere else are read from here.
 *
 * - `name`: what a config calls it.
 * - `command`: what its CLI is run as.
 * - `label`: what its vendor calls it.
 * - `telemetryVendor`: the GenAI conventions' name for who serves its models,
 *   used when the model's own name does not say (`anthropic/claude-sonnet-5-6`).
 * - `keyVariable`: the env var its key is read from unless `providerEnv` says
 *   otherwise.
 */
export const AGENT_PROVIDERS = [
  {
    name: "claude",
    command: "claude",
    label: "Claude Code",
    telemetryVendor: "anthropic",
    keyVariable: "ANTHROPIC_API_KEY",
  },
  {
    name: "cursor",
    command: "agent",
    label: "Cursor agent",
    telemetryVendor: "cursor",
    keyVariable: "CURSOR_API_KEY",
  },
  {
    name: "codex",
    command: "codex",
    label: "Codex",
    telemetryVendor: "openai",
    keyVariable: "CODEX_API_KEY",
  },
  {
    name: "pi",
    command: "pi",
    label: "Pi",
    telemetryVendor: "pi",
    keyVariable: "ANTHROPIC_API_KEY",
  },
  {
    name: "opencode",
    command: "opencode",
    label: "OpenCode",
    telemetryVendor: "opencode",
    keyVariable: "ANTHROPIC_API_KEY",
  },
  {
    name: "antigravity",
    command: "agy",
    label: "Antigravity",
    telemetryVendor: "gcp.gemini",
    keyVariable: "GEMINI_API_KEY",
  },
  {
    name: "grok",
    command: "grok",
    label: "Grok",
    telemetryVendor: "x_ai",
    keyVariable: "XAI_API_KEY",
  },
] as const;

export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

/** The providers' names, in the table's order. */
export const AGENT_PROVIDER_NAMES: readonly AgentProvider["name"][] = AGENT_PROVIDERS.map(
  ({ name }) => name,
);

/** A record with one value for each provider, keyed by name in the table's order. */
export function perProvider<T>(
  valueOf: (provider: AgentProvider) => T,
): Record<AgentProvider["name"], T> {
  return Object.fromEntries(
    AGENT_PROVIDERS.map((provider) => [provider.name, valueOf(provider)]),
  ) as Record<AgentProvider["name"], T>;
}

/** Names as a sentence offers them: `claude, cursor or codex`. */
export function orList(names: readonly string[]): string {
  return new Intl.ListFormat("en-GB", { type: "disjunction" }).format(names);
}
