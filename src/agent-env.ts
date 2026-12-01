import type { PhoebeConfig, ProviderName } from "./config-schema.ts";

const BASE_ALLOWLIST = [
  "PATH",
  "HOME",
  "GH_TOKEN",
  "PHOEBE_GH_LOGIN",
  "COREPACK_HOME",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

const OTEL_PREFIX = "OTEL_";

export function buildAgentEnv(opts: {
  parentEnv: Record<string, string | undefined>;
  provider: ProviderName;
  providerEnv: PhoebeConfig["providerEnv"];
  agentEnv?: readonly string[];
}): Record<string, string> {
  const { parentEnv, provider, providerEnv, agentEnv = [] } = opts;
  const env: Record<string, string> = { CI: "true" };
  for (const key of [...BASE_ALLOWLIST, providerEnv[provider], ...agentEnv]) {
    if (key.startsWith(OTEL_PREFIX)) continue;
    const value = parentEnv[key];
    if (value !== undefined && value !== "") {
      env[key] = value;
    }
  }
  return env;
}
