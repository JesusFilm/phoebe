import { existsSync } from "node:fs";
import { providerKeySource } from "./agent-env.ts";
import type { PhoebeConfig, ProviderName } from "./config-schema.ts";
import {
  selectPreReviewer,
  selectProviderForKind,
  stepUpsOf,
  type KindDefinitionDefaults,
} from "./provider-selection.ts";
import {
  loginFilePath,
  PROVIDER_LOGIN_COMMANDS,
  PROVIDER_LOGIN_FILES,
} from "./providers/login-files.ts";
import { CLAUDE_PROXIED_KEYS, credentialInContainer } from "./providers/credential-proxy.ts";
import { PROVIDERS } from "./providers/providers.ts";

/**
 * Whether a provider's login file is there: true or false when it was looked
 * for, null when it could not be (doctor on the host cannot see the container's
 * `HOME`).
 */
export type LoginFileProbe = (provider: ProviderName) => boolean | null;

/** Look for each provider's login file under `home`, the agent child's `HOME`. */
export function loginFileProbe(home: string | undefined): LoginFileProbe {
  return (provider) => {
    const file = loginFilePath(provider, home);
    return file !== null && existsSync(file);
  };
}

/**
 * For a caller that cannot see the agent child's `HOME`: a provider with a login
 * file might have one, and one without cannot.
 */
export const cannotSeeLoginFiles: LoginFileProbe = (provider) =>
  PROVIDER_LOGIN_FILES[provider] === undefined ? false : null;

/** Where a provider's login file lives, as a person would write it: `~/.claude/…`. */
export function loginFileLabel(provider: ProviderName): string {
  const file = PROVIDER_LOGIN_FILES[provider];
  return file === undefined ? "(none)" : `~/${file}`;
}

/** The config fields provider selection and the key lookup read. */
export type ProviderKeyConfig = Pick<
  PhoebeConfig,
  | "defaultProvider"
  | "defaultModels"
  | "defaultEfforts"
  | "workKinds"
  | "providerEnv"
  | "model"
  | "effort"
  | "container"
>;

/** One scheduled kind, under the config its pipeline runs it with. */
export type ProviderKeyKind = {
  kind: string;
  /** How the kind is named in findings; the kind's own name when absent. */
  label?: string;
  config: ProviderKeyConfig;
  /** The kind's definition, for the step-ups an inline one declares. */
  definitionDefaults?: KindDefinitionDefaults;
};

/**
 * - `set`: the key holds a non-blank value.
 * - `login-file`: the key is unset, and the provider's login file is there.
 * - `unverifiable`: the key is unset, and the provider has a login file nobody
 *   could look for.
 * - `missing`: the key is unset and nothing else signs the agent in.
 */
export type ProviderKeyState = "set" | "login-file" | "unverifiable" | "missing";

/** One provider a pipeline's kinds run on, and whether it can sign in. */
export type ProviderKeyUse = {
  provider: ProviderName;
  /** The env var `providerEnv[provider]` names. */
  key: string;
  /** The kinds that run on it, in the order they were given. */
  kinds: string[];
  state: ProviderKeyState;
  /**
   * The legacy name the key was read from, when `key` is unset and that name
   * holds it (`OPENAI_KEY` for `CODEX_API_KEY`). Absent otherwise.
   */
  legacyKey?: string;
  /**
   * The tenant's units run in a container of their own, where a login file does
   * not work, so none was looked for. Absent otherwise.
   */
  ownContainer?: true;
  /**
   * Why the credential proxy cannot carry the key, for a provider whose key
   * never goes into a tenant's own container: it does not know the variable, or
   * Claude Code settings in the engine's `HOME` send calls to a gateway that
   * the tenant's env does not name. Absent when it can.
   */
  notCarried?: "variable" | "gateway";
};

const noLoginFile: LoginFileProbe = () => false;

/**
 * Every provider these kinds run on, grouped, in first-use order. The provider
 * is resolved the way the engine resolves it for a unit
 * (`selectProviderForKind`), so a kind block's `provider` and a `PHOEBE_AGENT`
 * flip in `env` both count. So does every provider the kind's step-ups name,
 * whether or not `maxUnproductiveRuns` lets a run reach it, and the one its
 * pre-review runs on. Throws what that resolution throws on a provider name
 * outside the closed set.
 *
 * Never reads a value further than asking whether it is blank. `home` is the
 * engine's `HOME`, left out when the caller cannot see it.
 */
export function providerKeyUses(opts: {
  kinds: readonly ProviderKeyKind[];
  env: Readonly<Record<string, string | undefined>>;
  loginFile: LoginFileProbe;
  home?: string | undefined;
}): ProviderKeyUse[] {
  const uses = new Map<string, ProviderKeyUse>();
  for (const { label, ...scheduled } of opts.kinds) {
    const { kind, config } = scheduled;
    for (const provider of providersOf(scheduled, opts.env)) {
      const key = config.providerEnv[provider];
      const id = `${provider}\0${key}`;
      const existing = uses.get(id);
      if (existing !== undefined) {
        existing.kinds.push(label ?? kind);
        continue;
      }
      const source = providerKeySource(key, opts.env);
      const problem =
        config.container === undefined
          ? null
          : whyNotCarried(provider, key, { ...opts.env, HOME: opts.home });
      uses.set(id, {
        provider,
        key,
        kinds: [label ?? kind],
        state: keyState(
          provider,
          opts.env[source],
          config.container === undefined ? opts.loginFile : noLoginFile,
        ),
        ...(config.container === undefined ? {} : { ownContainer: true as const }),
        ...(problem === null ? {} : { notCarried: problem }),
        ...(source === key ? {} : { legacyKey: source }),
      });
    }
  }
  return [...uses.values()];
}

function whyNotCarried(
  provider: ProviderName,
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): ProviderKeyUse["notCarried"] | null {
  const { capabilities, credentialProxy: wiring } = PROVIDERS[provider];
  const isUnset = (env[providerKeySource(key, env)] ?? "").trim() === "";
  if (isUnset || !capabilities.credentialProxy || wiring === undefined) return null;
  if (credentialInContainer(wiring, key, env) !== null) return null;
  return wiring.proxies(key) ? "gateway" : "variable";
}

/**
 * One line naming a key that is set and that no agent in a tenant's own
 * container could use, and how to change that. Shared by boot and doctor.
 */
export function describeUncarriedKey(use: ProviderKeyUse, envLabel: string): string {
  const what =
    `providerEnv.${use.provider} names ${use.key} (used by ${use.kinds.join(", ")}). An agent in ` +
    `a tenant's own container never gets the real key`;
  if (use.notCarried === "gateway") {
    return (
      `${what}, and ~/.claude/settings.json sends its calls to a gateway that the credential ` +
      `proxy is not told about. Set ANTHROPIC_BASE_URL to that gateway in ${envLabel}`
    );
  }
  const carried = Object.keys(CLAUDE_PROXIED_KEYS);
  return (
    `${what}, and the credential proxy does not know how to send that variable. Put the ` +
    `credential in ${carried.slice(0, -1).join(", ")} or ${carried.at(-1)}, whichever it is, in ` +
    `${envLabel}, and set providerEnv.${use.provider} to that name`
  );
}

function providersOf(
  scheduled: Omit<ProviderKeyKind, "label">,
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<ProviderName> {
  const providers = new Set<ProviderName>();
  for (let badRuns = 0; badRuns <= stepUpsOf(scheduled).length; badRuns++) {
    providers.add(selectProviderForKind({ ...scheduled, env, badRuns }).provider);
  }
  const reviewer = selectPreReviewer({ ...scheduled, env });
  if (reviewer !== null) providers.add(reviewer.provider);
  return providers;
}

function keyState(
  provider: ProviderName,
  value: string | undefined,
  loginFile: LoginFileProbe,
): ProviderKeyState {
  if (value !== undefined && value.trim().length > 0) return "set";
  const found = loginFile(provider);
  if (found === null) return "unverifiable";
  return found ? "login-file" : "missing";
}

/**
 * How far a provider's credential is kept from its agent (#1137):
 * - `proxied`: the key stays in the bootstrapper and the agent holds a per-run
 *   token for the loopback credential proxy.
 * - `direct-file-login`: the agent signs in from a login file in its `HOME`,
 *   which refreshes against hosts the proxy cannot sit in front of.
 * - `direct-env`: the agent holds the key in its environment, because its
 *   provider cannot use the proxy or the key is under a var the proxy does not
 *   know how to present.
 */
export type CredentialPosture = "proxied" | "direct-file-login" | "direct-env";

/** The posture a provider's runs take under a supervising bootstrapper, or null when it cannot sign in. */
export function credentialPosture(use: ProviderKeyUse): CredentialPosture | null {
  if (use.state === "missing") return null;
  if (use.state !== "set") return "direct-file-login";
  const { capabilities, credentialProxy } = PROVIDERS[use.provider];
  return capabilities.credentialProxy && credentialProxy?.proxies(use.key) === true
    ? "proxied"
    : "direct-env";
}

/**
 * One line naming a provider whose key is missing, shared by boot and doctor.
 * When nothing signs the agent in and its login file can be created in the
 * container, the line says how.
 */
export function describeMissingKey(use: ProviderKeyUse, envLabel: string): string {
  const unset =
    `providerEnv.${use.provider} names ${use.key}, which is unset in ${envLabel} ` +
    `(used by ${use.kinds.join(", ")})`;
  if (use.ownContainer === true) {
    return `${unset}. A login file does not work in a tenant's own container, so set the key`;
  }
  const login = PROVIDER_LOGIN_COMMANDS[use.provider];
  if (use.state !== "missing" || login === undefined) return unset;
  return (
    `${unset}, and there is no ${loginFileLabel(use.provider)}. ` +
    `Set the key, or run \`${login}\` in the container to create that file (steps in docs/configuration.md)`
  );
}

/**
 * Boot check, in the posture of the declared-key check
 * (work-kinds/declared-env.ts): a scheduled kind whose provider cannot sign in
 * is a startup failure, not a run of units that each die on "Not logged in".
 */
export function assertProviderKeysPresent(opts: {
  repoSlug: string;
  pipeline: string;
  kinds: readonly ProviderKeyKind[];
  env: Readonly<Record<string, string | undefined>>;
  loginFile: LoginFileProbe;
}): void {
  const uses = providerKeyUses({ ...opts, home: opts.env["HOME"] });
  const uncarried = uses.filter((use) => use.notCarried !== undefined);
  if (uncarried.length > 0) {
    throw new Error(
      `Tenant ${opts.repoSlug} pipeline ${opts.pipeline} sets \`container\` and has a provider ` +
        `key that its agents cannot use:\n` +
        uncarried.map((use) => `  ${describeUncarriedKey(use, "this tenant's .env")}.`).join("\n"),
    );
  }
  const missing = uses.filter((use) => use.state === "missing");
  if (missing.length === 0) return;
  throw new Error(
    `Tenant ${opts.repoSlug} pipeline ${opts.pipeline} has no provider key:\n` +
      `${missing.map((use) => `  ${describeMissingKey(use, "this tenant's env")}`).join("\n")}\n` +
      `An agent run without its key fails on "Not logged in". Set the key in this tenant's .env, ` +
      `or point providerEnv at the var that holds the credential.`,
  );
}
