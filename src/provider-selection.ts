import {
  PROVIDER_NAMES,
  workKindOverride,
  type PhoebeConfig,
  type ProviderName,
  type StepUp,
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
  /** The number of the step-up entry these settings came from, 1 for the first. Absent on a first run. */
  stepUp?: number;
};

/** The settings a kind's definition brings of its own; any definition is one. */
export type KindDefinitionDefaults = {
  model?: string;
  effort?: string;
  stepUps?: readonly StepUp[];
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

/** The step-ups of `kind`: its config block's list, else its definition's, else none. */
export function stepUpsOf(opts: {
  kind: string;
  config: Pick<PhoebeConfig, "workKinds">;
  definitionDefaults?: KindDefinitionDefaults;
}): readonly StepUp[] {
  return (
    workKindOverride(opts.config.workKinds, opts.kind)?.stepUps ??
    opts.definitionDefaults?.stepUps ??
    []
  );
}

/** A step-up field a set per-kind env name keeps from ever applying. */
export type SilencedStepUpField = { field: keyof StepUp; via: string };

/** The fields `stepUps` sets that a per-kind env name of `kind` pins on every run. */
export function silencedStepUpFields(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  stepUps: readonly StepUp[];
}): SilencedStepUpField[] {
  return (
    [
      ["provider", PROVIDER_SETTING],
      ["model", MODEL_SETTING],
      ["effort", EFFORT_SETTING],
    ] as const
  ).flatMap(([field, setting]) => {
    const pinned = readKindSetting(opts.env, setting, opts.kind);
    const isSet = opts.stepUps.some((entry) => entry[field] !== undefined);
    return pinned !== undefined && isSet ? [{ field, via: pinned.via }] : [];
  });
}

function steppedUp(
  block: StepUp | undefined,
  entry: StepUp,
  defaultProvider: ProviderName,
): StepUp {
  const switchesProvider =
    entry.provider !== undefined && entry.provider !== (block?.provider ?? defaultProvider);
  return switchesProvider ? entry : { ...block, ...definedFields(entry) };
}

function definedFields(entry: StepUp): StepUp {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

/**
 * Resolve which provider, model, and effort one work unit of `kind` runs with.
 * Empty env values read as unset throughout, so compose's `"${VAR:-}"`
 * passthrough never silently forces a blank value. Throws on a provider name
 * outside the closed set, naming the env var that supplied it — the config
 * side was already validated at boot.
 *
 * `badRuns` is how many unproductive, failed or timed-out runs in a row the unit
 * has behind it. With any, the kind's step-up for that count stands in for its
 * block. Left out, the answer is the kind's first-run settings.
 */
export function selectProviderForKind(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  config: Pick<
    PhoebeConfig,
    "defaultProvider" | "defaultModels" | "defaultEfforts" | "workKinds" | "model" | "effort"
  >;
  definitionDefaults?: KindDefinitionDefaults;
  badRuns?: number;
}): ProviderSelection {
  const { kind, env, config } = opts;
  const declaredBlock = workKindOverride(config.workKinds, kind);
  const stepUps = stepUpsOf(opts);
  const stepUp = Math.min(opts.badRuns ?? 0, stepUps.length);
  const entry = stepUp > 0 ? stepUps[stepUp - 1] : undefined;
  const block: StepUp | undefined =
    entry === undefined ? declaredBlock : steppedUp(declaredBlock, entry, config.defaultProvider);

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

  return { provider, model, effort, ...(entry !== undefined ? { stepUp } : {}) };
}
