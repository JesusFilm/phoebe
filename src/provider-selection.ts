import {
  PROVIDER_NAMES,
  workKindOverride,
  type PhoebeConfig,
  type PreReviewOptions,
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
  preReview?: boolean | PreReviewOptions;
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

/** The step-up fields one set per-kind env name keeps from ever applying. */
export type SilencedStepUpFields = { via: string; fields: string[] };

/**
 * What the per-kind env names of `kind` silence in its step-ups, as paths such as
 * `stepUps[0].model`. Each name pins its own field on every run. A pinned
 * provider also silences the rest of an entry that speaks for another one.
 */
export function silencedStepUpFields(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  config: Pick<PhoebeConfig, "workKinds" | "defaultProvider">;
  definitionDefaults?: KindDefinitionDefaults;
}): SilencedStepUpFields[] {
  const { kind, env, config } = opts;
  const block = workKindOverride(config.workKinds, kind);
  const pinned = {
    provider: readKindSetting(env, PROVIDER_SETTING, kind),
    model: readKindSetting(env, MODEL_SETTING, kind),
    effort: readKindSetting(env, EFFORT_SETTING, kind),
  };
  const silenced = new Map<string, string[]>();
  for (const [index, entry] of stepUpsOf(opts).entries()) {
    const providerPin =
      pinned.provider?.value === providerSpokenFor(entry, block, config.defaultProvider)
        ? undefined
        : pinned.provider;
    for (const field of ["provider", "model", "effort"] as const) {
      const via = (pinned[field] ?? providerPin)?.via;
      if (entry[field] === undefined || via === undefined) continue;
      silenced.set(via, [...(silenced.get(via) ?? []), `stepUps[${index}].${field}`]);
    }
  }
  return [...silenced].map(([via, fields]) => ({ via, fields }));
}

function providerSpokenFor(
  entry: StepUp | undefined,
  block: StepUp | undefined,
  defaultProvider: ProviderName,
): ProviderName {
  return entry?.provider ?? block?.provider ?? defaultProvider;
}

function steppedUp(
  block: StepUp | undefined,
  entry: StepUp,
  defaultProvider: ProviderName,
): StepUp {
  const keepsProvider =
    providerSpokenFor(entry, block, defaultProvider) ===
    providerSpokenFor(undefined, block, defaultProvider);
  return keepsProvider ? { ...block, ...definedFields(entry) } : entry;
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
 * block, unless the env moves the run off the provider that step-up speaks for.
 * Left out, the answer is the kind's first-run settings.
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
      : (entry?.provider ??
        declaredBlock?.provider ??
        (globalProvider !== undefined
          ? assertProvider(globalProvider.value, globalProvider.via)
          : config.defaultProvider));

  const usedEntry =
    entry !== undefined &&
    providerSpokenFor(entry, declaredBlock, config.defaultProvider) === provider
      ? entry
      : undefined;
  const block: StepUp | undefined =
    usedEntry === undefined
      ? declaredBlock
      : steppedUp(declaredBlock, usedEntry, config.defaultProvider);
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

  return { provider, model, effort, ...(usedEntry !== undefined ? { stepUp } : {}) };
}

/** What {@link selectPreReviewer} answers: the reviewer's settings, and its prompt when one is named. */
export type PreReviewSelection = Omit<ProviderSelection, "stepUp"> & { promptFile?: string };

/** The `preReview` of `kind`: its config block's, else its definition's. `null` when it is off. */
export function preReviewOf(opts: {
  kind: string;
  config: Pick<PhoebeConfig, "workKinds">;
  definitionDefaults?: KindDefinitionDefaults;
}): PreReviewOptions | null {
  const declared =
    workKindOverride(opts.config.workKinds, opts.kind)?.preReview ??
    opts.definitionDefaults?.preReview ??
    false;
  if (declared === false) return null;
  return declared === true ? {} : declared;
}

/**
 * Resolve what the pre-review of one unit of `kind` runs on, or `null` when the
 * kind has none. It starts from the kind's first-run settings, whatever step-up
 * the unit is on. A provider of its own brings that provider's defaults. A
 * `model` or `effort` set without a provider speaks for the provider the block
 * does, and stays silent when the env runs the kind on another.
 */
export function selectPreReviewer(
  opts: Omit<Parameters<typeof selectProviderForKind>[0], "badRuns">,
): PreReviewSelection | null {
  const options = preReviewOf(opts);
  if (options === null) return null;
  const { config } = opts;
  const { stepUp: _stepUp, ...own } = selectProviderForKind(opts);
  const provider = options.provider ?? own.provider;
  const base =
    provider === own.provider
      ? own
      : {
          provider,
          model: config.defaultModels[provider],
          effort: config.defaultEfforts[provider],
        };
  const block = workKindOverride(config.workKinds, opts.kind);
  const speaks =
    options.provider !== undefined ||
    providerSpokenFor(undefined, block, config.defaultProvider) === provider;
  const named = speaks ? options : {};
  return {
    provider,
    model: named.model ?? base.model,
    effort: named.effort === null ? undefined : (named.effort ?? base.effort),
    ...(options.promptFile !== undefined ? { promptFile: options.promptFile } : {}),
  };
}
