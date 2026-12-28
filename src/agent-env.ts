import type { PhoebeConfig, ProviderName } from "./config-schema.ts";
import { AGENT_PROVIDERS } from "./contracts/agent-providers.ts";

const BASE_ALLOWLIST = [
  "PATH",
  "HOME",
  "PHOEBE_GH_LOGIN",
  "COREPACK_HOME",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

const OTEL_PREFIX = "OTEL_";

/**
 * The env var a provider CLI reads its key from, for a provider whose CLI
 * reads one fixed name whatever `providerEnv` says. Codex reads
 * `CODEX_API_KEY` and no other key from the environment, so a codex agent
 * holds its key under that name as well as the configured one.
 */
export const PROVIDER_CLI_KEYS: Partial<Record<ProviderName, string>> = {
  codex: "CODEX_API_KEY",
};

/**
 * The older name a provider key was read from before its default moved,
 * keyed by the new name. While the new name is unset, the old one stands in:
 * `providerEnv.codex` defaulted to `OPENAI_KEY` until #1130.
 */
export const LEGACY_PROVIDER_KEYS: Readonly<Record<string, string>> = {
  CODEX_API_KEY: "OPENAI_KEY",
};

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/**
 * The env var a provider key's value comes from: `key` itself when it is set,
 * else its legacy name when that is set, else `key`.
 */
export function providerKeySource(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (isSet(env[key])) return key;
  const legacy = LEGACY_PROVIDER_KEYS[key];
  return legacy !== undefined && isSet(env[legacy]) ? legacy : key;
}

/**
 * Every env var that can carry a provider key under this `providerEnv`: the
 * names it gives, their legacy names, and the names its providers' CLIs read.
 * The set a non-agent child is kept from, and a kind cannot declare.
 */
export function providerKeyNames(
  providerEnv: Readonly<Partial<Record<ProviderName, string>>>,
): string[] {
  const names = new Set<string>();
  for (const [provider, key] of Object.entries(providerEnv) as [ProviderName, string][]) {
    names.add(key);
    const legacy = LEGACY_PROVIDER_KEYS[key];
    if (legacy !== undefined) names.add(legacy);
    const cliKey = PROVIDER_CLI_KEYS[provider];
    if (cliKey !== undefined) names.add(cliKey);
  }
  return [...names];
}

/**
 * The provider key names a kind may not declare: {@link providerKeyNames}, less
 * a default nobody chose. Claude and Pi default to the same variable, so a
 * tenant that moved `providerEnv.claude` off it and does not run Pi by default
 * can still give that variable to a kind of its own.
 */
export function reservedProviderKeyNames(
  config: Pick<PhoebeConfig, "providerEnv" | "defaultProvider">,
): string[] {
  const { providerEnv, defaultProvider } = config;
  const chosen = AGENT_PROVIDERS.filter(({ name, keyVariable }) => {
    if (name === defaultProvider || providerEnv[name] !== keyVariable) return true;
    return !AGENT_PROVIDERS.some(
      (other) => other.keyVariable === keyVariable && providerEnv[other.name] !== keyVariable,
    );
  });
  return providerKeyNames(Object.fromEntries(chosen.map(({ name }) => [name, providerEnv[name]])));
}

/** Env names that carry a GitHub credential. */
export function isGitHubCredentialKey(key: string): boolean {
  return (
    key === "GH_TOKEN" ||
    key === "GITHUB_TOKEN" ||
    key === "GH_ENTERPRISE_TOKEN" ||
    key === "GITHUB_ENTERPRISE_TOKEN" ||
    key.startsWith("GH_APP_")
  );
}

/**
 * The agent child's environment: a fixed allowlist, the active provider's key,
 * and the kind's declared `agentEnv`. No GitHub credential reaches it (#1140):
 * the agent reaches GitHub through the engine's unit tools, and the engine
 * fetches and pushes for it. `gitHubToken` is the legacy escape hatch
 * (`legacyAgentGitHubToken`) that hands `GH_TOKEN` back for prompts that still
 * shell out to `gh`.
 */
export function buildAgentEnv(opts: {
  parentEnv: Record<string, string | undefined>;
  provider: ProviderName;
  providerEnv: PhoebeConfig["providerEnv"];
  agentEnv?: readonly string[];
  gitHubToken?: boolean;
}): Record<string, string> {
  const { parentEnv, provider, providerEnv, agentEnv = [], gitHubToken = false } = opts;
  const env: Record<string, string> = { CI: "true" };
  for (const key of [...BASE_ALLOWLIST, ...agentEnv]) {
    if (key.startsWith(OTEL_PREFIX) || isGitHubCredentialKey(key)) continue;
    const value = parentEnv[key];
    if (value !== undefined && value !== "") {
      env[key] = value;
    }
  }
  const providerKey = providerEnv[provider];
  const source = providerKeySource(providerKey, parentEnv);
  const value = parentEnv[source];
  if (
    !providerKey.startsWith(OTEL_PREFIX) &&
    !isGitHubCredentialKey(providerKey) &&
    !isGitHubCredentialKey(source) &&
    value !== undefined &&
    value !== ""
  ) {
    env[providerKey] = value;
    const cliKey = PROVIDER_CLI_KEYS[provider];
    if (cliKey !== undefined) env[cliKey] = value;
  }
  const token = parentEnv["GH_TOKEN"];
  if (gitHubToken && token !== undefined && token !== "") env["GH_TOKEN"] = token;
  return env;
}
