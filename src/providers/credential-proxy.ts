import { readFileSync } from "node:fs";
import { join } from "node:path";
import { providerKeySource } from "../agent-env.ts";
import type { ProxyAuthHeader } from "../credential-proxy-client.ts";
import type { CredentialProxyWiring, ProxiedCredential } from "./types.ts";

/** Where Claude Code sends model calls when `ANTHROPIC_BASE_URL` is unset. */
export const ANTHROPIC_DEFAULT_UPSTREAM = "https://api.anthropic.com";

/** Where Codex sends model calls when `OPENAI_BASE_URL` is unset. */
export const OPENAI_DEFAULT_UPSTREAM = "https://api.openai.com/v1";

/** The id Phoebe's generated Codex model provider goes by. */
export const CODEX_PROXY_PROVIDER_ID = "phoebe";

/**
 * The Claude Code key vars the proxy can stand in for, and the header the
 * real credential travels upstream in. A `claude setup-token` token is a
 * bearer like `ANTHROPIC_AUTH_TOKEN`; the CLI sends the OAuth beta header
 * itself because the placeholder sits in `CLAUDE_CODE_OAUTH_TOKEN`.
 */
export const CLAUDE_PROXIED_KEYS: Readonly<Record<string, ProxyAuthHeader>> = {
  ANTHROPIC_API_KEY: "x-api-key",
  ANTHROPIC_AUTH_TOKEN: "authorization",
  CLAUDE_CODE_OAUTH_TOKEN: "authorization",
};

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function upstreamFrom(value: string | undefined, fallback: string): string {
  return isSet(value) ? value.trim() : fallback;
}

function claudeSettingsPinGateway(home: string | undefined): boolean {
  if (!isSet(home)) return false;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(home, ".claude", "settings.json"), "utf8"),
    );
    const env = (parsed as { env?: unknown } | null)?.env;
    if (typeof env !== "object" || env === null) return false;
    return isSet((env as Record<string, unknown>)["ANTHROPIC_BASE_URL"] as string | undefined);
  } catch {
    return false;
  }
}

export const claudeCredentialProxy: CredentialProxyWiring = {
  proxies: (key) => CLAUDE_PROXIED_KEYS[key] !== undefined,
  credential(key, env) {
    const header = CLAUDE_PROXIED_KEYS[key];
    const value = env[key];
    if (header === undefined || !isSet(value)) return null;
    if (claudeSettingsPinGateway(env["HOME"])) return null;
    return {
      route: "anthropic",
      header,
      keyVar: key,
      credential: value,
      upstream: upstreamFrom(env["ANTHROPIC_BASE_URL"], ANTHROPIC_DEFAULT_UPSTREAM),
    };
  },
  launch: ({ baseUrl, token, keyVar }) => ({
    env: {
      ANTHROPIC_BASE_URL: `${baseUrl}/anthropic`,
      [keyVar]: token,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    args: [],
  }),
};

/**
 * {@link CredentialProxyWiring.credential} for an agent in a tenant's own
 * container. Claude Code settings in the engine's `HOME` do not reach that
 * agent, so a gateway they pin gives way to an `ANTHROPIC_BASE_URL` in `env`.
 */
export function credentialInContainer(
  wiring: CredentialProxyWiring,
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): ProxiedCredential | null {
  return wiring.credential(
    key,
    isSet(env["ANTHROPIC_BASE_URL"]) ? { ...env, HOME: undefined } : env,
  );
}

export const codexCredentialProxy: CredentialProxyWiring = {
  proxies: () => true,
  credential(key, env) {
    const value = env[providerKeySource(key, env)];
    if (!isSet(value)) return null;
    return {
      route: "openai",
      header: "authorization",
      keyVar: "CODEX_API_KEY",
      credential: value,
      upstream: upstreamFrom(env["OPENAI_BASE_URL"], OPENAI_DEFAULT_UPSTREAM),
    };
  },
  launch: ({ baseUrl, token, keyVar }) => ({
    env: { [keyVar]: token, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    args: [
      "-c",
      `model_providers.${CODEX_PROXY_PROVIDER_ID}={name="${CODEX_PROXY_PROVIDER_ID}",` +
        `base_url="${baseUrl}/openai/v1",wire_api="responses",env_key="${keyVar}"}`,
      "-c",
      `model_provider="${CODEX_PROXY_PROVIDER_ID}"`,
      "-c",
      "features.plugins=false",
      "-c",
      "analytics.enabled=false",
    ],
  }),
};
