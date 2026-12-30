/**
 * The credentials the engine holds for itself: the token it works GitHub with
 * and the App key it mints that token from. Stripped from the toolchain env
 * below, and — the other reader — reported for presence by the effective config
 * (#531), which is the same list seen from the other side: what a working
 * deployment must have, rather than what a consumer's install script must not.
 */
export const ENGINE_CREDENTIAL_KEYS = ["GH_TOKEN", "GH_APP_ID", "GH_APP_PRIVATE_KEY"] as const;

function withCorepackAnswer(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...parentEnv,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: parentEnv.COREPACK_ENABLE_DOWNLOAD_PROMPT ?? "0",
  };
}

function without(env: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  for (const key of keys) {
    delete env[key];
  }
  return env;
}

/**
 * Env for `installCommand`: the parent env minus GH_TOKEN, the GH_APP_*
 * credentials, every configured provider API key (`providerKeys` — the values
 * of `config.providerEnv`), and every key this pipeline's kinds declared
 * (`declaredKeys`). An install that needs GitHub auth of its own (private git
 * dependencies, GitHub Packages) must bring a dedicated token; the engine's
 * minted credential is not it.
 */
export function buildInstallCommandEnv(
  parentEnv: NodeJS.ProcessEnv,
  providerKeys: readonly string[],
  declaredKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  return without(withCorepackAnswer(parentEnv), [
    ...ENGINE_CREDENTIAL_KEYS,
    ...providerKeys,
    ...declaredKeys,
  ]);
}

/**
 * Env for the git the engine runs in a unit's checkout, whose hooks and filters
 * a unit can write. Keeps GH_TOKEN, because the credential helper `phoebe boot`
 * sets up reads it when a merge or a checkout has to download an LFS object or
 * a submodule. Drops the GH_APP_* credentials, every provider API key and every
 * declared key.
 */
export function buildCheckoutGitEnv(
  parentEnv: NodeJS.ProcessEnv,
  providerKeys: readonly string[],
  declaredKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  return without({ ...parentEnv }, [
    "GH_APP_ID",
    "GH_APP_PRIVATE_KEY",
    ...providerKeys,
    ...declaredKeys,
  ]);
}

/**
 * Env for prompt `!`...`` expansions: keeps GH_TOKEN, because a tenant's own
 * prompt may call `gh` (the shipped ones do not), but drops the GH_APP_*
 * credentials, every provider API key, and every declared key, none of which an
 * expansion has a use for.
 */
export function buildPromptShellEnv(
  parentEnv: NodeJS.ProcessEnv,
  providerKeys: readonly string[],
  declaredKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  return without(withCorepackAnswer(parentEnv), [
    "GH_APP_ID",
    "GH_APP_PRIVATE_KEY",
    ...providerKeys,
    ...declaredKeys,
  ]);
}
