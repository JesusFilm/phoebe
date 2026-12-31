import { LEGACY_PROVIDER_KEYS, PROVIDER_CLI_KEYS } from "./agent-env.ts";
import type { ProxyClient } from "./credential-proxy-client.ts";
import { credentialInContainer } from "./providers/credential-proxy.ts";
import type { CredentialProxyLaunch, Provider } from "./providers/types.ts";
import type { CredentialPosture } from "./provider-key.ts";

/** How one agent run holds its provider credential. */
export type AgentCredential = {
  readonly posture: CredentialPosture;
  /** The env the agent is spawned with. A proxied run's holds no real credential. */
  readonly env: Record<string, string>;
  /** Present exactly when the run goes through the credential proxy. */
  readonly credentialProxy?: CredentialProxyLaunch;
  /** Revoke the run's proxy token. Safe to call more than once, and a no-op for a direct run. */
  readonly release: () => void;
};

/** What {@link agentCredential} reads to decide how one run holds its credential. */
export type AgentCredentialInput = {
  provider: Provider;
  /** The var `providerEnv` names for this provider. */
  key: string;
  /** The engine's env, which the real credential and any upstream base URL are read from. */
  env: Readonly<Record<string, string | undefined>>;
  /** The env `buildAgentEnv` built for the run. */
  agentEnv: Record<string, string>;
  /** Every var that can carry a provider key (`providerKeyNames`). */
  providerKeys: readonly string[];
  client: ProxyClient | null;
  /**
   * The agent runs in a tenant's own container, which a key that the proxy can
   * stand in for never enters. Without a token the run fails.
   */
  ownContainer: boolean;
  unit: string;
  log: (line: string) => void;
};

/**
 * Put one agent run behind the bootstrapper's credential proxy (#1137) when it
 * can go there: the provider declares `credentialProxy`, a bootstrapper is
 * supervising, and the credential sits in a var the proxy can present. The
 * proxied env loses every provider key name and the base URL vars; the
 * provider's launch wiring adds the token and the loopback base URL back.
 *
 * Anything else runs the way it always has, with the credential in the env
 * or a login file in `HOME`. A mint the bootstrapper refuses falls back the
 * same way, with a line in the log. In a tenant's own container there is no
 * falling back: a provider that declares `credentialProxy` gets a token or
 * this throws.
 */
export async function agentCredential(opts: AgentCredentialInput): Promise<AgentCredential> {
  const { provider, agentEnv } = opts;
  const wiring = provider.capabilities.credentialProxy ? provider.credentialProxy : undefined;
  const credential =
    (opts.ownContainer && wiring !== undefined
      ? credentialInContainer(wiring, opts.key, opts.env)
      : wiring?.credential(opts.key, opts.env)) ?? null;
  const direct: AgentCredential = {
    posture:
      credential !== null || agentEnv[opts.key] !== undefined ? "direct-env" : "direct-file-login",
    env: agentEnv,
    release: () => {},
  };
  const keyStaysOut = opts.ownContainer && wiring !== undefined;
  const noToken = (why: string): Error =>
    new Error(
      `The credential proxy did not issue a token for ${provider.name}: ${why}. The agent was ` +
        `not started, because in a tenant's own container it never gets the real key.`,
    );
  if (credential === null) {
    if (keyStaysOut) throw noToken(`${opts.key} holds no key that the proxy can carry`);
    return direct;
  }
  if (opts.client === null) {
    if (keyStaysOut) throw noToken("nothing is running the proxy");
    return direct;
  }

  const grant = await opts.client.mint({
    provider: provider.name,
    unit: opts.unit,
    route: credential.route,
    header: credential.header,
    credential: credential.credential,
    upstream: credential.upstream,
  });
  if (grant === null) {
    if (keyStaysOut) throw noToken("it refused or did not answer in time");
    opts.log(
      `The credential proxy did not mint a token — running ${provider.name} with its key in its env.`,
    );
    return direct;
  }

  const env = { ...agentEnv };
  for (const name of [
    ...opts.providerKeys,
    ...Object.values(LEGACY_PROVIDER_KEYS),
    ...Object.values(PROVIDER_CLI_KEYS),
    credential.keyVar,
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_BASE_URL",
  ]) {
    delete env[name];
  }
  let released = false;
  return {
    posture: "proxied",
    env,
    credentialProxy: { baseUrl: grant.baseUrl, token: grant.token, keyVar: credential.keyVar },
    release: () => {
      if (released) return;
      released = true;
      opts.client?.revoke(grant.token);
    },
  };
}
