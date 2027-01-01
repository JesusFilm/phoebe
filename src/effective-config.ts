import { DEFAULT_RECONCILE_INTERVAL_MS } from "../bootstrap/reconcile.ts";
import { DEFAULT_SLOT_FLOOR_BUDGET } from "../bootstrap/slot-broker.ts";
import type {
  ConfigWarning,
  EffectiveFields,
  EffectiveLeaf,
  EnvLocation,
  EnvPresence,
  SettingReader as LeafReader,
  SettingSource,
  ShadowedValue,
  TenantEffectiveConfig,
} from "./contracts/effective-config.ts";
import {
  PR_SCOPED_KINDS,
  CONFIG_DEFAULTS,
  DEFAULT_LOW_MAX_LINES,
  DEFAULT_PIPELINE_NAME,
  DEFAULT_PROMPT_FILE_BY_KIND,
  DEPRECATED_PIPELINE_ALIASES,
  PIPELINE_DEFAULTS,
  PROMPT_FILE_KEY_BY_KIND,
  NOTICE_DEFAULTS,
  noticeEnvKeys,
  resolveConfig,
  WORK_KIND_NAMES,
  workKindOverride,
  type PhoebeConfig,
  type PhoebeUserConfig,
  type ProviderName,
  type ResolvedPipeline,
} from "./config-schema.ts";
import { applyEnvOverlay } from "./load-config.ts";
import { pipelineOwnedKinds } from "./pipeline.ts";
import { providerKeyNames } from "./agent-env.ts";
import { ENGINE_CREDENTIAL_KEYS } from "./shell-env.ts";
import {
  envNames,
  kindEnvNames,
  readLowMaxLines,
  SETTINGS,
  settingAt,
  type Setting,
} from "./settings-catalogue.ts";
import { SPEND_LEVELS, SPEND_LIMIT_KEYS } from "./spend.ts";

/**
 * The env as three layers, so a value can say where it was set. The engine child
 * sees one merged environment — the supervisor flattened the files into it long
 * before this runs — so the layers are how a caller hands back the provenance
 * that flattening threw away. Omit a layer and nothing is attributed to it;
 * `process` alone is a correct, less specific answer.
 */
export type EnvLayers = {
  /** What the process inherited: the compose file, a shell export, the image. */
  process?: NodeJS.ProcessEnv;
  /** The deployment root's `.env`, when the caller can read it. */
  root?: NodeJS.ProcessEnv;
  /** This tenant's own `.env`. */
  tenant?: NodeJS.ProcessEnv;
  /**
   * The tenant secret store (#504) — the top tier, above all three files. A key
   * it sets is the value the engine child holds, and the `.env` entry it beat is
   * reported `shadowed` rather than dropped.
   */
  store?: NodeJS.ProcessEnv;
};

/** Everything {@link computeEffectiveConfig} needs, and nothing it can read itself. */
export type EffectiveConfigInput = {
  /** The tenant's config exactly as its file exported it — before overlay or defaults. */
  user: PhoebeUserConfig;
  /** Where that file lives. Named as the `via` of every file-sourced leaf. */
  configPath: string;
  env?: EnvLayers;
  /** Data base for the derived `paths` block; defaults to `resolveConfig`'s. */
  dataBase?: string;
  /**
   * Env keys this tenant's work kinds declared (`requiredEnv` / `agentEnv`).
   * Passed in rather than read here because collecting them means loading the
   * tenant's kind modules, which is I/O and can fail on its own.
   */
  declaredEnv?: readonly string[];
};

type Candidate = {
  source: SettingSource;
  via?: string;
  from?: EnvLocation;
  value: unknown;
};

const PROVIDER_SETTING = settingAt("defaultProvider");
const MODEL_SETTING = settingAt("model");
const EFFORT_SETTING = settingAt("effort");
const RUN_TIMEOUT_SETTING = settingAt("runTimeoutMs");
const PR_SCOPE_SETTING = settingAt("prScope");
const POLL_INTERVAL_SETTING = settingAt("pollIntervalMs");
const BASE_SETTING = settingAt("kinds.issues.base");

const EXTRA_DEFAULTS: Readonly<Record<string, unknown>> = {
  pollIntervalMs: PIPELINE_DEFAULTS.pollIntervalMs,
  "deployment.slotFloorBudget": DEFAULT_SLOT_FLOOR_BUDGET,
  "deployment.reconcileIntervalMs": DEFAULT_RECONCILE_INTERVAL_MS,
  "risk.lowMaxLines": DEFAULT_LOW_MAX_LINES,
};

const BOOTSTRAPPER_BLOCKS = [
  "engine",
  "workspace",
  "configDir",
  "gitIdentity",
  "reporting",
] as const satisfies readonly (keyof PhoebeUserConfig)[];

const DEPLOYMENT_COMMANDS = ["startCommand", "stopCommand", "stopNowCommand"] as const;

const FILE_ONLY_RECORDS = ["defaultModels", "defaultEfforts", "providerEnv"] as const;
const FILE_ONLY_SCALARS = ["creditIssueAuthor", "legacyAgentGitHubToken", "disabled"] as const;

function isSet(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function mergeLayers(layers: EnvLayers): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...layers.process };
  for (const layer of [layers.root, layers.tenant, layers.store]) {
    if (layer === undefined) continue;
    for (const [name, value] of Object.entries(layer)) {
      if (isSet(value)) merged[name] = value;
    }
  }
  return merged;
}

function locate(layers: EnvLayers, name: string): EnvLocation {
  if (isSet(layers.store?.[name])) return "store";
  if (isSet(layers.tenant?.[name])) return "tenantEnv";
  if (isSet(layers.root?.[name])) return "rootEnv";
  return "process";
}

function leafFrom(candidates: readonly Candidate[], reader: LeafReader): EffectiveLeaf {
  const [winner, ...losers] = candidates;
  if (winner === undefined) return { value: null, source: "default", reader };
  const shadowed: ShadowedValue[] = losers
    .filter((candidate) => candidate.source !== "default" && candidate.source !== "derived")
    .map((candidate) => ({
      source: candidate.source,
      ...(candidate.via !== undefined ? { via: candidate.via } : {}),
      value: summarize(candidate.value),
    }));
  const opaque = !isSerializable(winner.value);
  return {
    value: summarize(winner.value),
    source: winner.source,
    ...(winner.via !== undefined ? { via: winner.via } : {}),
    ...(winner.from !== undefined ? { from: winner.from } : {}),
    reader,
    ...(shadowed.length > 0 ? { shadowed } : {}),
    ...(opaque ? { opaque: true } : {}),
  };
}

function isSerializable(value: unknown): boolean {
  if (typeof value === "function") return false;
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(isSerializable);
  return Object.values(value as Record<string, unknown>).every(isSerializable);
}

function summarize(value: unknown): unknown {
  if (isSerializable(value)) return value;
  if (typeof value === "function") return `<function ${value.name || "anonymous"}>`;
  const keys = Object.keys(value as Record<string, unknown>).join(", ");
  return `<inline definition: ${keys}>`;
}

function coerce(entry: Setting, raw: string): unknown {
  if (entry.type === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  if (entry.type === "number" || entry.type === "integer") {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : raw;
  }
  return raw;
}

function envCandidates(
  entry: Setting,
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  layers: EnvLayers,
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const [index, name] of names.entries()) {
    const raw = env[name];
    if (!isSet(raw)) continue;
    candidates.push({
      source: index === 0 ? "overlay" : "alias",
      via: name,
      from: locate(layers, name),
      value: coerce(entry, raw),
    });
  }
  return candidates;
}

function fileCandidate(value: unknown, via: string): Candidate[] {
  return value === undefined ? [] : [{ source: "file", via, value }];
}

function inherit(from: EffectiveLeaf, path: string): Candidate[] {
  return [{ source: "inherited", via: path, value: from.value }];
}

function derive(value: unknown, from: string): Candidate[] {
  return value === undefined ? [] : [{ source: "derived", via: from, value }];
}

function fallback(value: unknown): Candidate[] {
  return value === undefined ? [] : [{ source: "default", value }];
}

function fileValueAt(user: PhoebeUserConfig, path: string): unknown {
  let node: unknown = user;
  for (const segment of path.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

function catalogueLeaf(opts: {
  entry: Setting;
  user: PhoebeUserConfig;
  configPath: string;
  env: NodeJS.ProcessEnv;
  layers: EnvLayers;
  derived?: Candidate[];
}): EffectiveLeaf {
  const { entry, user, env, layers } = opts;
  const declared = entry.envOnly === true ? undefined : fileValueAt(user, entry.path);
  return leafFrom(
    [
      ...envCandidates(entry, envNames(entry), env, layers),
      ...fileCandidate(declared, opts.configPath),
      ...(opts.derived ?? []),
      ...fallback(defaultFor(entry.path)),
    ],
    entry.reader,
  );
}

function defaultFor(path: string): unknown {
  if (path in EXTRA_DEFAULTS) return EXTRA_DEFAULTS[path];
  return (CONFIG_DEFAULTS as Record<string, unknown>)[path];
}

/**
 * Compute one tenant's effective config. Total: a config that will not resolve
 * comes back as the error arm rather than as a throw, because a fleet report
 * with one broken tenant in it is still a report, and `phoebe config` is exactly
 * the command an operator reaches for when a tenant is broken.
 */
export function computeEffectiveConfig(input: EffectiveConfigInput): TenantEffectiveConfig {
  const layers = input.env ?? {};
  const env = mergeLayers(layers);
  const tenant = readableSlug(input.user) ?? input.configPath;
  let config: PhoebeConfig;
  try {
    config = resolveConfig(
      applyEnvOverlay(input.user, env),
      input.dataBase !== undefined ? { dataBase: input.dataBase } : {},
    );
  } catch (error) {
    return {
      tenant,
      error: error instanceof Error ? error.message : String(error),
      fields: null,
      env: null,
      warnings: [],
    };
  }

  const globals = globalFields({ ...input, config, env, layers });
  const fields: EffectiveFields = {
    ...globals,
    deployment: deploymentFields({ ...input, config, env, layers }),
    pipelines: pipelineFields({ ...input, config, env, layers, globals }),
  };
  return {
    tenant,
    error: null,
    fields,
    env: envSection({ config, layers, env, declaredEnv: input.declaredEnv ?? [] }),
    warnings: warningsFor(input.user, fields),
  };
}

/** The error arm, for a tenant whose config never got as far as parsing. */
export function effectiveConfigError(tenant: string, error: unknown): TenantEffectiveConfig {
  return {
    tenant,
    error: error instanceof Error ? error.message : String(error),
    fields: null,
    env: null,
    warnings: [],
  };
}

function readableSlug(user: PhoebeUserConfig): string | null {
  return typeof user.repoSlug === "string" && user.repoSlug.length > 0 ? user.repoSlug : null;
}

type Pass = EffectiveConfigInput & {
  config: PhoebeConfig;
  env: NodeJS.ProcessEnv;
  layers: EnvLayers;
};

function globalFields(pass: Pass): EffectiveFields {
  const { user, config, env, layers, configPath } = pass;
  const fields: EffectiveFields = {};
  for (const entry of SETTINGS) {
    if (entry.path.includes(".") || entry === MODEL_SETTING || entry === EFFORT_SETTING) continue;
    fields[entry.path] = catalogueLeaf({ entry, user, configPath, env, layers });
  }

  const provider = (fields["defaultProvider"] as EffectiveLeaf).value as ProviderName;
  fields["model"] = catalogueLeaf({
    entry: MODEL_SETTING,
    user,
    configPath,
    env,
    layers,
    derived: derive(config.defaultModels[provider], `defaultModels.${provider}`),
  });
  fields["effort"] = catalogueLeaf({
    entry: EFFORT_SETTING,
    user,
    configPath,
    env,
    layers,
    derived: derive(config.defaultEfforts[provider], `defaultEfforts.${provider}`),
  });

  for (const block of BOOTSTRAPPER_BLOCKS) {
    fields[block] = leafFrom(fileCandidate(user[block], configPath), "bootstrapper");
  }

  for (const key of FILE_ONLY_RECORDS) {
    const record = config[key] as Record<string, unknown>;
    const branch: EffectiveFields = {};
    for (const [name, value] of Object.entries(record)) {
      branch[name] = leafFrom(
        [
          ...fileCandidate((user[key] as Record<string, unknown> | undefined)?.[name], configPath),
          ...fallback(value),
        ],
        "engine",
      );
    }
    fields[key] = branch;
  }
  for (const key of FILE_ONLY_SCALARS) {
    fields[key] = leafFrom(
      [...fileCandidate(user[key], configPath), ...fallback(CONFIG_DEFAULTS[key])],
      "engine",
    );
  }

  const spend: EffectiveFields = {};
  for (const level of SPEND_LEVELS) {
    const branch: EffectiveFields = {};
    for (const key of SPEND_LIMIT_KEYS) {
      branch[key] = catalogueLeaf({
        entry: settingAt(`spend.${level}.${key}`),
        user,
        configPath,
        env,
        layers,
      });
    }
    spend[level] = branch;
  }
  fields["spend"] = spend;

  fields["risk"] = {
    high: leafFrom(fileCandidate(user.risk?.high, configPath), "engine"),
    low: leafFrom(fileCandidate(user.risk?.low, configPath), "engine"),
    lowMaxLines: catalogueLeaf({
      entry: settingAt("risk.lowMaxLines"),
      user,
      configPath,
      env: readLowMaxLines(env) === undefined ? {} : env,
      layers,
    }),
  };

  fields["notice"] = Object.fromEntries(
    (["urlEnv", "secretEnv", "events"] as const).map((key) => [
      key,
      leafFrom(
        [
          ...fileCandidate(user.notice?.[key], configPath),
          ...fallback(user.notice === undefined ? undefined : NOTICE_DEFAULTS[key]),
        ],
        "engine",
      ),
    ]),
  );

  fields["container"] = Object.fromEntries(
    (["dockerfile", "devcontainer", "target", "group"] as const).map((key) => [
      key,
      leafFrom(fileCandidate(user.container?.[key], configPath), "both"),
    ]),
  );

  const paths: EffectiveFields = {};
  for (const [name, value] of Object.entries(config.paths)) {
    paths[name] = leafFrom(derive(value, "repoSlug"), "both");
  }
  fields["paths"] = paths;
  return fields;
}

function deploymentFields(pass: Pass): EffectiveFields {
  const { user, config, env, layers, configPath } = pass;
  const fields: EffectiveFields = {};
  for (const entry of SETTINGS) {
    if (!entry.path.startsWith("deployment.")) continue;
    const name = entry.path.slice("deployment.".length);
    const derived =
      name === "slotCap"
        ? derive(
            Math.max(1, ...Object.values(config.pipelines).map((pipeline) => pipeline.concurrency)),
            "max(pipelines.*.concurrency)",
          )
        : [];
    fields[name] = catalogueLeaf({ entry, user, configPath, env, layers, derived });
  }
  for (const command of DEPLOYMENT_COMMANDS) {
    fields[command] = leafFrom(
      fileCandidate(user.deployment?.[command], configPath),
      "bootstrapper",
    );
  }
  fields["containers"] = leafFrom(
    fileCandidate(user.deployment?.containers, configPath),
    "bootstrapper",
  );
  return fields;
}

function pipelineFields(pass: Pass & { globals: EffectiveFields }): EffectiveFields {
  const { user, config, env, layers, configPath, globals } = pass;
  const fields: EffectiveFields = {};
  for (const [name, pipeline] of Object.entries(config.pipelines)) {
    const declared = user.pipelines?.[name];
    const isDefault = name === DEFAULT_PIPELINE_NAME;
    const owned = ownedKinds(config, name, pipeline);
    const branch: EffectiveFields = {
      order: leafFrom(
        [
          ...fileCandidate(declared?.order, configPath),
          ...(isDefault && user.workOrder !== undefined
            ? [{ source: "alias" as const, via: "workOrder", value: user.workOrder }]
            : []),
          ...derive(owned, "the kinds this pipeline owns"),
        ],
        "engine",
      ),
      concurrency: leafFrom(
        [
          ...fileCandidate(declared?.concurrency, configPath),
          ...fallback(PIPELINE_DEFAULTS.concurrency),
        ],
        "engine",
      ),
      pollIntervalMs: leafFrom(
        [
          ...fileCandidate(declared?.pollIntervalMs, configPath),
          ...inherit(globals["pollIntervalMs"] as EffectiveLeaf, POLL_INTERVAL_SETTING.path),
        ],
        "engine",
      ),
      disabled: leafFrom(
        [...fileCandidate(declared?.disabled, configPath), ...fallback(PIPELINE_DEFAULTS.disabled)],
        "engine",
      ),
      priority: leafFrom(
        [...fileCandidate(declared?.priority, configPath), ...fallback(PIPELINE_DEFAULTS.priority)],
        "engine",
      ),
    };
    const spend: EffectiveFields = {};
    for (const level of SPEND_LEVELS) {
      const limits: EffectiveFields = {};
      for (const key of SPEND_LIMIT_KEYS) {
        limits[key] = leafFrom(
          fileCandidate(declared?.spend?.[level]?.[key], configPath),
          "bootstrapper",
        );
      }
      spend[level] = limits;
    }
    branch["spend"] = spend;
    const kinds: EffectiveFields = {};
    for (const kind of owned) {
      kinds[kind] = kindFields({ kind, pipeline, pass, globals });
    }
    branch["kinds"] = kinds;
    fields[name] = branch;
  }
  return fields;
}

function ownedKinds(
  config: PhoebeConfig,
  name: string,
  pipeline: ResolvedPipeline,
): readonly string[] {
  try {
    return pipelineOwnedKinds({ pipelines: config.pipelines, name, pipeline });
  } catch {
    return WORK_KIND_NAMES;
  }
}

function kindFields(opts: {
  kind: string;
  pipeline: ResolvedPipeline;
  pass: Pass;
  globals: EffectiveFields;
}): EffectiveFields {
  const { kind, pipeline, globals } = opts;
  const { env, layers, configPath } = opts.pass;
  const block = workKindOverride(pipeline.kinds, kind);
  const declaration = pipeline.kinds[kind];

  const kindEnv = (entry: Setting): Candidate[] =>
    envCandidates(entry, kindEnvNames(entry, kind), env, layers);

  const providerLeaf = leafFrom(
    [
      ...kindEnv(PROVIDER_SETTING),
      ...fileCandidate(block?.provider, configPath),
      ...inherit(globals["defaultProvider"] as EffectiveLeaf, PROVIDER_SETTING.path),
    ],
    "engine",
  );
  const globalProvider = (globals["defaultProvider"] as EffectiveLeaf).value;
  const speaks = (block?.provider ?? globalProvider) === providerLeaf.value;
  const blockKnob = (value: unknown): { ahead: Candidate[]; behind: Candidate[] } => {
    const candidate = fileCandidate(value, configPath);
    return speaks ? { ahead: candidate, behind: [] } : { ahead: [], behind: candidate };
  };

  const model = blockKnob(block?.model);
  const effort = blockKnob(block?.effort);
  const fields: EffectiveFields = {
    provider: providerLeaf,
    model: leafFrom(
      [
        ...kindEnv(MODEL_SETTING),
        ...model.ahead,
        ...inherit(globals["model"] as EffectiveLeaf, MODEL_SETTING.path),
        ...model.behind,
      ],
      "engine",
    ),
    effort: leafFrom(
      [
        ...kindEnv(EFFORT_SETTING),
        ...effort.ahead,
        ...inherit(globals["effort"] as EffectiveLeaf, EFFORT_SETTING.path),
        ...effort.behind,
      ],
      "engine",
    ),
    runTimeoutMs: leafFrom(
      [
        ...kindEnv(RUN_TIMEOUT_SETTING),
        ...fileCandidate(block?.runTimeoutMs, configPath),
        ...inherit(globals["runTimeoutMs"] as EffectiveLeaf, RUN_TIMEOUT_SETTING.path),
      ],
      "engine",
    ),
    disabled: leafFrom(
      [...fileCandidate(block?.disabled, configPath), ...fallback(false)],
      "engine",
    ),
    promptFile: promptFileLeaf({ kind, block, pass: opts.pass }),
  };

  if ((PR_SCOPED_KINDS as readonly string[]).includes(kind)) {
    fields["prScope"] = leafFrom(
      [
        ...kindEnv(PR_SCOPE_SETTING),
        ...fileCandidate(block?.prScope, configPath),
        ...inherit(globals["prScope"] as EffectiveLeaf, PR_SCOPE_SETTING.path),
      ],
      "engine",
    );
  }

  if (kind === "issues") {
    fields["base"] = leafFrom(
      envCandidates(BASE_SETTING, envNames(BASE_SETTING), env, layers),
      "engine",
    );
  }

  const declaredPath = modulePathOf(declaration);
  if (declaredPath !== undefined) {
    fields["path"] = leafFrom(fileCandidate(declaredPath, configPath), "engine");
  } else if (declaration !== undefined && !isBuiltInKind(kind)) {
    fields["definition"] = leafFrom(fileCandidate(declaration, configPath), "engine");
  }
  return fields;
}

function isBuiltInKind(kind: string): boolean {
  return (WORK_KIND_NAMES as readonly string[]).includes(kind);
}

function modulePathOf(declaration: unknown): string | undefined {
  if (typeof declaration === "string") return declaration;
  if (typeof declaration !== "object" || declaration === null) return undefined;
  const path = (declaration as { path?: unknown }).path;
  return typeof path === "string" ? path : undefined;
}

function promptFileLeaf(opts: {
  kind: string;
  block: ReturnType<typeof workKindOverride>;
  pass: Pass;
}): EffectiveLeaf {
  const { kind, block } = opts;
  const { user, configPath } = opts.pass;
  const promptKey = (PROMPT_FILE_KEY_BY_KIND as Record<string, string | undefined>)[kind];
  const aliased =
    promptKey === undefined
      ? undefined
      : (user.promptFiles as Record<string, string | undefined> | undefined)?.[promptKey];
  const shipped = (DEFAULT_PROMPT_FILE_BY_KIND as Record<string, string | undefined>)[kind];
  return leafFrom(
    [
      ...fileCandidate(block?.promptFile, configPath),
      ...(aliased !== undefined
        ? [{ source: "alias" as const, via: `promptFiles.${promptKey}`, value: aliased }]
        : []),
      ...fallback(shipped),
    ],
    "engine",
  );
}

function envSection(opts: {
  config: PhoebeConfig;
  layers: EnvLayers;
  env: NodeJS.ProcessEnv;
  declaredEnv: readonly string[];
}): Record<string, EnvPresence> {
  const names = [
    ...ENGINE_CREDENTIAL_KEYS,
    ...providerKeyNames(opts.config.providerEnv),
    ...noticeEnvKeys(opts.config.notice),
    ...opts.declaredEnv,
    ...Object.keys(opts.layers.store ?? {}),
  ];
  const section: Record<string, EnvPresence> = {};
  for (const name of names) {
    if (name in section) continue;
    const present = isSet(opts.env[name]);
    if (!present) {
      section[name] = { present };
      continue;
    }
    const from = locate(opts.layers, name);
    const shadowed =
      from === "store" &&
      (isSet(opts.layers.tenant?.[name]) ||
        isSet(opts.layers.root?.[name]) ||
        isSet(opts.layers.process?.[name]));
    section[name] = shadowed ? { present, from, shadowed } : { present, from };
  }
  return section;
}

function warningsFor(user: PhoebeUserConfig, fields: EffectiveFields): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  walkLeaves(fields, (path, leaf) => {
    if (leaf.source !== "alias" || leaf.via === undefined) return;
    const setting = SETTINGS.find((entry) => envNames(entry).includes(leaf.via!));
    warnings.push({
      path,
      message:
        setting === undefined
          ? `\`${leaf.via}\` is a permanent alias and still works; the current name is on the field it replaced.`
          : `\`${leaf.via}\` is a permanent alias for \`${setting.env}\` and still works — no removal date.`,
    });
  });
  for (const { alias, replacement } of DEPRECATED_PIPELINE_ALIASES) {
    if (user[alias] === undefined) continue;
    warnings.push({
      path: alias,
      message: `\`${alias}\` is the deprecated alias for \`${replacement}\`; \`phoebe migrate\` moves it.`,
    });
  }
  if (user.maxUnitTimeouts !== undefined) {
    warnings.push({
      path: "maxUnitTimeouts",
      message: "`maxUnitTimeouts` is the deprecated alias for `maxUnproductiveRuns`.",
    });
  }
  return warnings;
}

/** Whether a node is a leaf: only a leaf carries a string `source`. */
export function isLeaf(node: unknown): node is EffectiveLeaf {
  return (
    typeof node === "object" &&
    node !== null &&
    typeof (node as { source?: unknown }).source === "string"
  );
}

/** Visit every leaf of the tree, depth first, with its dotted path. */
export function walkLeaves(
  fields: EffectiveFields,
  visit: (path: string, leaf: EffectiveLeaf) => void,
  prefix = "",
): void {
  for (const [key, node] of Object.entries(fields)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (isLeaf(node)) visit(path, node);
    else walkLeaves(node, visit, path);
  }
}
