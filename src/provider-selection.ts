import {
  PROVIDER_NAMES,
  workKindOverride,
  type PhoebeConfig,
  type ProviderName,
} from "./config-schema.ts";
import {
  readKindSetting,
  readSetting,
  settingAt,
  workKindEnvVar as catalogueWorkKindEnvVar,
} from "./settings-catalogue.ts";

export type ProviderSelection = {
  provider: ProviderName;
  model: string;
  /** Unset means "pass no effort flag" — the provider CLI's own default stands. */
  effort: string | undefined;
};

/** The per-kind settings: one env name per knob a kind block holds. */
export type WorkKindEnvKnob = "PROVIDER" | "AGENT" | "MODEL" | "EFFORT" | "RUN_TIMEOUT_MS";

/**
 * The name of one per-kind setting, e.g. `PHOEBE_REVIEWS_MODEL`. The
 * catalogue owns the derivation (src/settings-catalogue.ts); this keeps the
 * knob-shaped spelling its callers already use.
 */
export function workKindEnvVar(kind: string, knob: WorkKindEnvKnob): string {
  return catalogueWorkKindEnvVar(kind, knob.toLowerCase());
}

const PROVIDER_SETTING = settingAt("defaultProvider");
const MODEL_SETTING = settingAt("model");
const EFFORT_SETTING = settingAt("effort");

/**
 * Resolve which provider, model, and effort one work unit of `kind` runs with.
 * Empty env values read as unset throughout, so compose's `"${VAR:-}"`
 * passthrough never silently forces a blank value. Throws on a provider name
 * outside the closed set, naming the env var that supplied it — the config
 * side was already validated at boot.
 */
export function selectProviderForKind(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  config: Pick<
    PhoebeConfig,
    "defaultProvider" | "defaultModels" | "defaultEfforts" | "workKinds" | "model" | "effort"
  >;
  definitionDefaults?: { model?: string; effort?: string };
}): ProviderSelection {
  const { kind, env, config } = opts;
  const block = workKindOverride(config.workKinds, kind);

  const assertProvider = (name: string, source: string): ProviderName => {
    if (!(PROVIDER_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Unknown ${source} "${name}". Use one of: ${PROVIDER_NAMES.join(", ")}.`);
    }
    return name as ProviderName;
  };

  const perKindProvider = readKindSetting(env, PROVIDER_SETTING, kind);
  const globalProvider = readSetting(env, PROVIDER_SETTING);
  const provider =
    perKindProvider !== undefined
      ? assertProvider(perKindProvider.value, perKindProvider.via)
      : (block?.provider ??
        (globalProvider !== undefined
          ? assertProvider(globalProvider.value, globalProvider.via)
          : config.defaultProvider));

  const blockSpeaks =
    block !== undefined && (block.provider ?? config.defaultProvider) === provider;

  const definitionSpeaks =
    opts.definitionDefaults !== undefined && provider === config.defaultProvider;

  const model =
    readKindSetting(env, MODEL_SETTING, kind)?.value ??
    (blockSpeaks ? block.model : undefined) ??
    readSetting(env, MODEL_SETTING)?.value ??
    config.model ??
    (definitionSpeaks ? opts.definitionDefaults?.model : undefined) ??
    config.defaultModels[provider];

  const effortFromKindEnv = readKindSetting(env, EFFORT_SETTING, kind)?.value;
  const blockEffort = blockSpeaks ? block?.effort : undefined;
  const effort: string | undefined =
    effortFromKindEnv !== undefined
      ? effortFromKindEnv
      : blockEffort !== undefined
        ? blockEffort === null
          ? undefined
          : blockEffort
        : (readSetting(env, EFFORT_SETTING)?.value ??
          config.effort ??
          (definitionSpeaks ? opts.definitionDefaults?.effort : undefined) ??
          config.defaultEfforts[provider]);

  return { provider, model, effort };
}
