import { isAbsolute } from "node:path";

import { configDirProblem, type ConfigDirProblem } from "../bootstrap/config-dir.ts";
import { validateWorkspaceField } from "../bootstrap/workspace-source.ts";
import { validateGitIdentityField, type GitIdentity } from "../bootstrap/git-identity.ts";
import { derivePaths } from "./paths.ts";
import { parseDurationMs } from "./duration.ts";
import { normalizeSpendField, validateSpendField } from "./spend.ts";
import { AGENT_PROVIDER_NAMES, perProvider } from "./contracts/agent-providers.ts";
import type { HarnessName } from "./contracts/harness.ts";
import type { SpendField } from "./contracts/spend.ts";
import type { RiskRules } from "./risk-grade.ts";
import { containersProblem, type ContainersField } from "./container-limits.ts";
import { containerProblem, type ContainerField } from "./tenant-container.ts";
import type { AnyWorkKindDefinition } from "./work-kinds/definition.ts";

export type ProviderName = HarnessName;
export const PROVIDER_NAMES: readonly ProviderName[] = AGENT_PROVIDER_NAMES;

export const WORK_KIND_NAMES = ["conflicts", "checks", "reviews", "issues", "research"] as const;
export type WorkKindName = (typeof WORK_KIND_NAMES)[number];

/** Whether `kind` names one of the built-in work kinds. */
export function isWorkKindName(kind: string): kind is WorkKindName {
  return (WORK_KIND_NAMES as readonly string[]).includes(kind);
}

/**
 * The order kinds register in: the built-ins, then each custom name not already
 * among them, in the order given. A custom kind that reuses a built-in name is
 * that built-in's replacement and keeps the built-in's slot.
 */
export function registeredKindNames(customNames: readonly string[]): string[] {
  return [...new Set<string>([...WORK_KIND_NAMES, ...customNames])];
}

/**
 * Which open PRs a PR janitor (`conflicts`, `checks`, `reviews`) scans — the
 * `prScope` field, on the tenant and on each of those three kind blocks (#655).
 *
 * Three spellings of one question, "whose branches may Phoebe work":
 *
 *   - `"phoebe"` — sugar for `[branchPrefix]`, the default and the narrow answer.
 *   - `"all"` — every same-repo PR, whatever its branch is called.
 *   - a string array — the literal set of admitted prefixes, matched by
 *     `startsWith` exactly as `branchPrefix` is. `["renovate/"]` admits one
 *     bot's branches and nothing else, Phoebe's own included; `[]` admits
 *     nothing, which is the spelling a tenant that only works issues wants.
 *
 * Widening it is a trust decision: the janitors run `installCommand` on a
 * scanned PR's head (docs/trust.md). Admitting a prefix to one kind rather than
 * to the tenant is how that decision stays as small as the reason for it.
 */
export type PrScope = "phoebe" | "all" | readonly string[];

/**
 * Whether `value` is a legal {@link PrScope}. A list entry may not be empty,
 * which would admit every branch, nor hold whitespace, which no branch name can
 * — `"  "` or `" renovate/"` would admit nothing and say nothing about it.
 */
export function isPrScope(value: unknown): value is PrScope {
  if (value === "phoebe" || value === "all") return true;
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.length > 0 && !/\s/.test(entry))
  );
}

/**
 * Throw unless `value` is a legal {@link PrScope}. `at` is the config path the
 * error names, so one message serves the tenant field and a kind's block.
 */
export function assertPrScope(value: unknown, at: string): void {
  if (isPrScope(value)) return;
  throw new Error(
    `phoebe.config.ts \`${at}\` must be "phoebe", "all", or an array of branch ` +
      `prefixes, each non-empty and free of whitespace — got ${JSON.stringify(value)}.`,
  );
}

/**
 * One step-up (#1170): the settings a kind uses for a run that follows an
 * unproductive, failed or timed-out run of the same unit. It stands in for the
 * block's `provider`, `model` and `effort` on that run, and a field it leaves
 * out takes the block's value. `effort: null` clears the effort, as it does on a
 * block.
 */
export type StepUp = Pick<WorkKindOverride, "provider" | "model" | "effort">;

/**
 * What a kind's pre-review runs on (#1182). A field left out takes the kind's own
 * first-run value, except that `model` and `effort` follow `provider` to that
 * provider's defaults when it is not the kind's. `effort: null` clears the
 * effort. `promptFile` replaces the shipped pre-review prompt and resolves
 * against the runtime root.
 */
export type PreReviewOptions = Pick<
  WorkKindOverride,
  "provider" | "model" | "effort" | "promptFile"
>;

/**
 * One work kind's tuning block (#300, widened by #415): each knob optional,
 * each falling back to the repo-level defaults when unset. The block
 * speaks for one provider — its own `provider`, else `defaultProvider` — and
 * its `model`/`effort` stay silent when a run's effective provider differs
 * (a `PHOEBE_AGENT` flip of a providerless block, or a `PHOEBE_<KIND>_AGENT`
 * flip of any block), so provider-specific model names never reach the wrong
 * CLI.
 */
export type WorkKindOverride = {
  provider?: ProviderName;
  model?: string;
  /**
   * String: pass that effort flag to the provider CLI.
   * `null`: clear any inherited effort — the kind runs with no effort flag even
   * when `defaultEfforts` names one for this provider.
   * Absent / `undefined`: fall through to the next rung of the resolution ladder.
   */
  effort?: string | null;
  /**
   * Where this kind's prompt template lives, relative to the runtime root
   * (#415) — the replacement for the top-level `promptFiles` block. A built-in
   * reads its prompt from here first and falls back to `promptFiles.<key>`; a
   * custom kind's declaration overrides its definition's own `promptFile`.
   * Declaring both this and the matching `promptFiles` key for one built-in is
   * a config error, not a merge.
   */
  promptFile?: string;
  /**
   * This kind's whole-unit wall-clock budget in ms (#415), resolved on the
   * existing ladder: `PHOEBE_<KIND>_RUN_TIMEOUT_MS` → this field →
   * `PHOEBE_RUN_TIMEOUT_MS` → the tenant's `runTimeoutMs`. A kind whose units
   * are unusually long or short no longer has to bend the tenant-wide number.
   */
  runTimeoutMs?: number;
  /**
   * Which open PRs *this* janitor scans (#655), overriding the tenant's
   * `prScope` for this kind alone; unset inherits it. Read only by the three
   * PR-keyed kinds — a block that sets it on `issues` configures nothing.
   *
   * The point of it being per kind: admitting another bot's branches so the
   * `checks` kind can fix a red gate on them is a different decision from
   * letting the `conflicts` kind resolve a merge in somebody else's work, and
   * one tenant-wide `prScope` would have made it one decision.
   */
  prScope?: PrScope;
  /**
   * Whether this kind's runs may pause on a question for a person
   * (`ask_human`) and resume once answered. Overrides the definition's own
   * `pausable`: the built-in `issues`, `research` and `reviews` and the
   * catalog `dependencies` and `plan` kinds are pausable unless this says `false`; any
   * other kind pauses only when this or its definition says `true`.
   */
  pausable?: boolean;
  /**
   * The settings for the runs that follow a bad run of the same unit (#1170):
   * the first entry after one bad run in a row, the second after two, and the
   * last entry for every run past the end. The count is quarantine's own, so
   * whatever resets it puts the unit back on this block's settings. Replaces a
   * definition's own `stepUps`.
   */
  stepUps?: readonly StepUp[];
  /**
   * Have a second agent run read the unit's commits before its pull request
   * opens (#1182). `true` runs it on the kind's own provider and model. Only for
   * a kind that opens a pull request from an issue. Replaces a definition's own
   * `preReview`.
   */
  preReview?: boolean | PreReviewOptions;
  /**
   * The sole off-switch for a kind (#415). `order` is priority, not
   * membership — every registered kind a pipeline owns runs, named there or
   * not — so taking a kind out of rotation means saying so here.
   */
  disabled?: boolean;
};

/**
 * A module-backed kind block (#465): the kind's `path`, the same tuning knobs
 * a built-in's block holds ({@link WorkKindOverride}), and — the index
 * signature — the kind's options, declared directly at the block root and
 * passed to the kind as `ctx.options` (unvalidated; the kind validates them).
 * `path` and the knob names are reserved words a kind's options cannot use.
 *
 * Paths resolve against the config file's directory and must be relative
 * (`./`, `../`) or absolute: tenant configs load from a container mount with
 * no reachable `node_modules`, so a bare specifier can never resolve. The
 * module's `default` export is the definition, or a `(config) => definition`
 * factory — the same shape the built-ins use.
 */
export type PathKindEntry = { path: string } & WorkKindOverride & {
    [option: string]: unknown;
  };

/**
 * One custom-kind declaration (#303/#350, flattened by #465) — a tenant-authored
 * work kind the engine registers beside the built-ins, declared directly under
 * `kinds.<name>` beside the built-ins' tuning blocks. Three arms:
 *
 *   - an inline definition object (close over values in the config file;
 *     inline entries carry no options — their knobs, `promptFile`, `model`,
 *     `effort`, live on the definition itself),
 *   - a path string — sugar for the zero-knob module case,
 *   - a {@link PathKindEntry} block — path, knobs, and options in one flat
 *     block, the same shape a built-in's is.
 */
export type CustomKindEntry = AnyWorkKindDefinition | string | PathKindEntry;

/**
 * What a built-in kind's key may hold (#465): its tuning block, or — with
 * `path` (or the path-string sugar) — a {@link PathKindEntry} replacing the
 * shipped definition with the tenant's module, loaded exactly like a custom
 * kind's. The tuning knobs keep applying to whatever definition lands under
 * the name; options at the block root are only legal beside `path`, because
 * the shipped built-ins never read `ctx.options`.
 */
export type BuiltInKindEntry = string | WorkKindOverride | PathKindEntry;

/**
 * The `kinds` field, one flat namespace (#465): a key naming a built-in is its
 * tuning block (optionally replacing the definition by `path`); any other key
 * is a custom-kind declaration. Runtime validation (`validateWorkKindsField`)
 * remains the authoritative typo net — an object under an unknown key that is
 * neither a `{ path }` block nor an inline definition is rejected as a
 * mistyped tuning block.
 */
export type WorkKindsField = {
  [kind: string]: BuiltInKindEntry | CustomKindEntry | undefined;
} & Partial<Record<WorkKindName, BuiltInKindEntry>>;

/**
 * The one bare-looking module path a kind declaration may use (#473): a path
 * under this prefix names a **catalog kind** — a kind shipped in the engine
 * checkout, resolved against the engine root rather than the config file's
 * directory (`phoebe-agent/kinds/sentry` → `<engine>/kinds/sentry/`). The
 * engine registers it exactly as it would a tenant's own module, so every
 * knob, env var and option a custom kind takes applies to it unchanged.
 */
export const CATALOG_KIND_PREFIX = "phoebe-agent/";

/** Legal custom-kind names: env-safe lowercase, hyphens allowed, ≤32 chars. */
export const CUSTOM_WORK_KIND_NAME_RE = /^[a-z][a-z0-9-]*$/;
const CUSTOM_WORK_KIND_NAME_MAX = 32;

/**
 * The key that used to hold custom-kind declarations (#303, retired by #465).
 * Kept only as a tombstone: a config still carrying a `custom` block fails at
 * load with a pointer at the flattening, rather than silently registering a
 * kind named "custom".
 */
export const CUSTOM_WORK_KINDS_KEY = "custom";

const WORK_KIND_KNOBS = [
  "provider",
  "model",
  "effort",
  "promptFile",
  "runTimeoutMs",
  "prScope",
  "pausable",
  "stepUps",
  "preReview",
  "disabled",
] as const satisfies readonly (keyof WorkKindOverride)[];

/**
 * The custom-kind declarations of a `kinds` field (#465): every entry whose key
 * is not a built-in name. Called on validated fields, where the tombstone has
 * already rejected a leftover `custom` block.
 */
export function customKindEntries(
  workKinds: WorkKindsField | undefined,
): Record<string, CustomKindEntry> {
  if (workKinds === undefined) return {};
  return Object.fromEntries(
    Object.entries(workKinds).filter(
      ([kind, entry]) =>
        entry !== undefined && !(WORK_KIND_NAMES as readonly string[]).includes(kind),
    ),
  ) as Record<string, CustomKindEntry>;
}

/**
 * The tuning knobs declared for `kind`, picked uniformly off its entry (#465):
 * every object entry — a built-in's block, a custom kind's `{ path, ... }`
 * wrapper — carries the same knobs. The string arm and an inline definition
 * carry none (an inline definition's knobs live on the definition itself).
 */
export function workKindOverride(
  workKinds: WorkKindsField,
  kind: string,
): WorkKindOverride | undefined {
  const entry = workKinds[kind];
  if (entry === undefined || typeof entry === "string") return undefined;
  const isBuiltIn = (WORK_KIND_NAMES as readonly string[]).includes(kind);
  if (!isBuiltIn && !("path" in entry)) return undefined;
  const knobs: Record<string, unknown> = {};
  for (const knob of WORK_KIND_KNOBS) {
    if (knob in entry) knobs[knob] = (entry as Record<string, unknown>)[knob];
  }
  return knobs as WorkKindOverride;
}

/**
 * A path block's options (#465): every root field that is not `path` and not a
 * tuning knob, exactly as declared — the payload the kind reads back as
 * `ctx.options`. `undefined` when the block declares none, so a zero-option
 * kind sees the same `ctx.options` as the string arm gives it.
 */
export function pathEntryOptions(entry: object): Record<string, unknown> | undefined {
  const options = Object.fromEntries(
    Object.entries(entry).filter(
      ([key]) => key !== "path" && !(WORK_KIND_KNOBS as readonly string[]).includes(key),
    ),
  );
  return Object.keys(options).length > 0 ? options : undefined;
}

/**
 * The replacement module declared for a built-in kind, when any (#465): the
 * `path` and root options off its block, or the path-string sugar.
 * `undefined` means the shipped definition stands.
 */
export function builtInKindPath(
  workKinds: WorkKindsField | undefined,
  kind: WorkKindName,
): { path: string; options?: Record<string, unknown> } | undefined {
  const entry = workKinds?.[kind];
  if (entry === undefined) return undefined;
  if (typeof entry === "string") return { path: entry };
  if (typeof entry === "object" && "path" in entry && typeof entry.path === "string") {
    const options = pathEntryOptions(entry);
    return options === undefined ? { path: entry.path } : { path: entry.path, options };
  }
  return undefined;
}

/**
 * The reserved default pipeline. It exists whether or not the tenant declares
 * it — an engine child with no `--pipeline` flag runs this pipeline — and declaring
 * it is how a tenant tunes the work it was already doing.
 */
export const DEFAULT_PIPELINE_NAME = "work";

/**
 * One `pipelines.<name>` declaration: a named pipeline of work with its own
 * priority order, kind tuning, cadence, and concurrency. Every field is
 * optional; {@link PIPELINE_DEFAULTS} fills the four scalars.
 */
export type PipelineDeclaration = {
  /**
   * Priority, not membership. Named kinds are polled first, in this sequence;
   * every other kind this pipeline owns follows in declaration order. Taking a
   * kind out of rotation is `kinds.<name>.disabled`, not omission here.
   */
  order?: readonly string[];
  /** This pipeline's work-kind tuning blocks and custom-kind declarations, one flat namespace (#465). */
  kinds?: WorkKindsField;
  /** Units this pipeline may hold in flight at once. Default 1. */
  concurrency?: number;
  /**
   * Idle poll cadence in ms. Outranks `PHOEBE_POLL_INTERVAL_MS`; the env var
   * is the fallback for a pipeline that declares nothing, then the default.
   */
  pollIntervalMs?: number;
  /** Operator off-switch for this pipeline. Hot — it never relaunches the pipeline. */
  disabled?: boolean;
  /** Tenant-local scheduling priority; higher wins a contended slot. Hot. */
  priority?: number;
  /**
   * This pipeline's spend limits (#990): a `warn` and a `ceiling`, each with
   * optional `usd24h`, `usd7d`, `tokens24h` and `tokens7d`. Weighed against this
   * pipeline's own history, apart from the tenant's limits. Hot — the bootstrapper
   * acts on an edit without relaunching the pipeline.
   */
  spend?: SpendField;
};

/** The tenant's `pipelines` block, keyed by pipeline name. */
export type PipelinesField = Record<string, PipelineDeclaration>;

/**
 * One pipeline as the engine sees it. The four scalars are filled; `order` and
 * `kinds` carry whatever the tenant declared (aliases folded in for the `work`
 * pipeline). `pollIntervalMs` stays optional on purpose: absent means "declared
 * nothing", which is what lets `PHOEBE_POLL_INTERVAL_MS` be the fallback rather
 * than being outranked by a default nobody asked for.
 */
export type ResolvedPipeline = {
  order: readonly string[];
  kinds: WorkKindsField;
  concurrency: number;
  pollIntervalMs?: number;
  disabled: boolean;
  priority: number;
  /** The pipeline's spend limits, absent when it declares none. */
  spend?: SpendField;
};

/** Per-pipeline defaults for the knobs a declaration may omit. */
export const PIPELINE_DEFAULTS = {
  concurrency: 1,
  pollIntervalMs: 300_000,
  disabled: false,
  priority: 0,
} as const;

const PIPELINE_KNOBS = [
  "order",
  "kinds",
  "concurrency",
  "pollIntervalMs",
  "disabled",
  "priority",
  "spend",
] as const satisfies readonly (keyof PipelineDeclaration)[];

/**
 * Which `promptFiles` key holds each built-in kind's prompt. The two spellings
 * differ (`promptFiles.issue` for the `issues` kind, `promptFiles.conflict`
 * for `conflicts`), so the mapping is written down once here and read by both
 * the alias-conflict check and pipeline selection.
 */
export const PROMPT_FILE_KEY_BY_KIND = {
  conflicts: "conflict",
  checks: "checks",
  reviews: "reviews",
  issues: "issue",
  research: "research",
} as const satisfies Record<WorkKindName, keyof PromptFilesConfig>;

/**
 * Where each built-in kind's prompt lives when nobody says otherwise (#419).
 * This is the kinds' own list, and `CONFIG_DEFAULTS.promptFiles` is derived
 * from it rather than the other way round: `promptFiles` is on its way out, so
 * the thing that scaffolds prompt files and the thing that reports drift ask
 * the kind, not the deprecated block.
 */
export const DEFAULT_PROMPT_FILE_BY_KIND = {
  conflicts: "prompts/conflict-prompt.md",
  checks: "prompts/checks-prompt.md",
  reviews: "prompts/reviews-prompt.md",
  issues: "prompts/issues-prompt.md",
  research: "prompts/research-prompt.md",
} as const satisfies Record<WorkKindName, string>;

/**
 * The top-level fields `pipelines.work` replaces (#415). Each keeps working —
 * an existing config needs no edit — but pairs with exactly one new field, and
 * declaring both sides of a pair is an error rather than a silent merge.
 */
export const DEPRECATED_PIPELINE_ALIASES = [
  { alias: "workOrder", replacement: "pipelines.work.order" },
  { alias: "workKinds", replacement: "pipelines.work.kinds" },
  { alias: "promptFiles", replacement: "pipelines.work.kinds.<name>.promptFile" },
] as const satisfies readonly { alias: keyof PhoebeUserConfig; replacement: string }[];

/**
 * Which deprecated top-level fields this config still uses. Returned rather
 * than warned about here: `resolveConfig` runs per tenant and inside the
 * bootstrapper's reconcile loop, so the one-warning-at-load policy belongs to
 * the CLI that loads the config, not to the pure resolver.
 */
export function deprecatedPipelineAliases(user: PhoebeUserConfig): readonly string[] {
  return DEPRECATED_PIPELINE_ALIASES.filter(({ alias }) => user[alias] !== undefined).map(
    ({ alias }) => alias,
  );
}

function claimedKindNames(pipeline: PipelineDeclaration): string[] {
  return [...(pipeline.order ?? []), ...Object.keys(customKindEntries(pipeline.kinds))];
}

/**
 * Reject a malformed `pipelines` block (#415). Names reuse the custom-kind
 * regex — so `#`, which the fleet's `slug:pipeline` tags reserve, can never
 * appear in one — and each pipeline's knobs are checked by type, because a
 * mistyped `concurency` would sit inert forever looking configured.
 *
 * The cross-pipeline pass is the partition invariant from #403: a kind belongs to at
 * most one pipeline, so two pipelines naming the same kind is fatal for the tenant
 * at load rather than a race between two engine children over the same PR.
 */
export function validatePipelinesField(pipelines: PipelinesField): void {
  if (typeof pipelines !== "object" || pipelines === null || Array.isArray(pipelines)) {
    throw new Error(
      `phoebe.config.ts \`pipelines\` must be an object keyed by pipeline name — ` +
        `got ${JSON.stringify(pipelines)}.`,
    );
  }

  for (const [name, pipeline] of Object.entries(pipelines)) {
    if (!CUSTOM_WORK_KIND_NAME_RE.test(name) || name.length > CUSTOM_WORK_KIND_NAME_MAX) {
      throw new Error(
        `phoebe.config.ts \`pipelines\` names illegal pipeline "${name}". Pipeline names are ` +
          `lowercase \`[a-z][a-z0-9-]*\`, at most ${CUSTOM_WORK_KIND_NAME_MAX} characters.`,
      );
    }
    const at = `phoebe.config.ts \`pipelines.${name}\``;
    if (typeof pipeline !== "object" || pipeline === null || Array.isArray(pipeline)) {
      throw new Error(
        `${at} must be an object holding ${PIPELINE_KNOBS.join(", ")} — got ${JSON.stringify(pipeline)}.`,
      );
    }
    for (const knob of Object.keys(pipeline)) {
      if (!(PIPELINE_KNOBS as readonly string[]).includes(knob)) {
        throw new Error(
          `${at} names unknown knob "${knob}". A pipeline holds only ` +
            `${PIPELINE_KNOBS.join(", ")}.`,
        );
      }
    }
    if (pipeline.order !== undefined && !Array.isArray(pipeline.order)) {
      throw new Error(
        `${at}.order must be an array of kind names — got ${JSON.stringify(pipeline.order)}.`,
      );
    }
    for (const knob of ["concurrency", "pollIntervalMs"] as const) {
      const value = pipeline[knob];
      if (
        value !== undefined &&
        (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      ) {
        throw new Error(`${at}.${knob} must be a positive number — got ${JSON.stringify(value)}.`);
      }
    }
    if (pipeline.priority !== undefined && !Number.isInteger(pipeline.priority)) {
      throw new Error(
        `${at}.priority must be an integer — got ${JSON.stringify(pipeline.priority)}.`,
      );
    }
    if (pipeline.disabled !== undefined && typeof pipeline.disabled !== "boolean") {
      throw new Error(
        `${at}.disabled must be a boolean — got ${JSON.stringify(pipeline.disabled)}.`,
      );
    }
    if (pipeline.kinds !== undefined) {
      validateWorkKindsField(pipeline.kinds, `pipelines.${name}.kinds`);
    }
    if (pipeline.spend !== undefined) {
      validateSpendField(pipeline.spend, `pipelines.${name}.spend`);
    }
  }

  const owner = new Map<string, string>();
  for (const [name, pipeline] of Object.entries(pipelines)) {
    for (const kind of claimedKindNames(pipeline)) {
      const held = owner.get(kind);
      if (held !== undefined && held !== name) {
        throw new Error(
          `phoebe.config.ts work kind "${kind}" is claimed by both \`pipelines.${held}\` and ` +
            `\`pipelines.${name}\`. A kind belongs to at most one pipeline — the two pipelines are ` +
            `separate processes and would race each other over the same work.`,
        );
      }
      owner.set(kind, name);
    }
  }
}

/**
 * Fold the deprecated top-level aliases into `pipelines.work` and fill the
 * per-pipeline defaults. The `work` pipeline is materialized whether or not the tenant
 * declared it, so every reader can index the block by name without a fallback.
 */
export function resolvePipelines(user: PhoebeUserConfig): Record<string, ResolvedPipeline> {
  const declared = user.pipelines ?? {};
  const names = new Set([DEFAULT_PIPELINE_NAME, ...Object.keys(declared)]);
  const resolved: Record<string, ResolvedPipeline> = {};
  for (const name of names) {
    const pipeline = declared[name] ?? {};
    const isDefaultPipeline = name === DEFAULT_PIPELINE_NAME;
    const order = pipeline.order ?? (isDefaultPipeline ? user.workOrder : undefined) ?? [];
    const kinds = pipeline.kinds ?? (isDefaultPipeline ? user.workKinds : undefined) ?? {};
    const spend = normalizeSpendField(pipeline.spend);
    resolved[name] = {
      order,
      kinds,
      concurrency: pipeline.concurrency ?? PIPELINE_DEFAULTS.concurrency,
      ...(pipeline.pollIntervalMs !== undefined ? { pollIntervalMs: pipeline.pollIntervalMs } : {}),
      disabled: pipeline.disabled ?? PIPELINE_DEFAULTS.disabled,
      priority: pipeline.priority ?? PIPELINE_DEFAULTS.priority,
      ...(spend !== undefined ? { spend } : {}),
    };
  }
  return resolved;
}

function validatePipelineAliasConflicts(user: PhoebeUserConfig): void {
  const workPipeline = user.pipelines?.[DEFAULT_PIPELINE_NAME];
  if (workPipeline === undefined) return;
  const conflict = (alias: string, replacement: string): never => {
    throw new Error(
      `phoebe.config.ts declares both \`${alias}\` and \`${replacement}\`. ` +
        `\`${alias}\` is the deprecated alias for \`${replacement}\` — keep one.`,
    );
  };
  if (user.workOrder !== undefined && workPipeline.order !== undefined) {
    conflict("workOrder", "pipelines.work.order");
  }
  if (user.workKinds !== undefined && workPipeline.kinds !== undefined) {
    conflict("workKinds", "pipelines.work.kinds");
  }
  if (user.promptFiles === undefined || workPipeline.kinds === undefined) return;
  for (const [kind, promptKey] of Object.entries(PROMPT_FILE_KEY_BY_KIND)) {
    const declaredOnKind = workKindOverride(workPipeline.kinds, kind)?.promptFile;
    if (declaredOnKind !== undefined && user.promptFiles[promptKey] !== undefined) {
      conflict(`promptFiles.${promptKey}`, `pipelines.work.kinds.${kind}.promptFile`);
    }
  }
}

/**
 * Selects where the thin `phoebe boot` bootstrapper materializes the engine
 * from — a GitHub ref (branch/tag/SHA, defaulting to `main` on the shipped
 * engine repo) or a local mount. The engine itself never reads this: it is a
 * bootstrapper concern, resolved by `bootstrap/engine-source.ts`. It lives on
 * `PhoebeUserConfig` only so a consumer config that sets it still type-checks,
 * and `resolveConfig` deliberately drops it — it never reaches `PhoebeConfig`.
 */
export type EngineSourceField =
  | { source: "github"; ref?: string; repo?: string }
  | { source: "local" };

/**
 * Bootstrapper-only workspace discovery knobs (#83/#97/#128). Presence of this
 * block on the deployment-root config selects workspace mode; the block then
 * declares exactly one of two discovery arms. The engine never reads this: it
 * lives on `PhoebeUserConfig` so a consumer config that sets it still
 * type-checks, and `resolveConfig` deliberately drops it — it never reaches
 * `PhoebeConfig`.
 *
 * The union is the arms' mutual exclusion expressed in the type, so a config
 * declaring both fails to compile as well as failing `validateWorkspaceField`.
 */
export type WorkspaceField =
  | {
      /** Scan depth under the workspace root; omit ⇒ 1. */
      depth?: number;
      tenants?: never;
    }
  | {
      /**
       * The fleet, declared. Directory paths resolved against the workspace
       * root, in the order they should be supervised. Absolute and `..` entries
       * supervise repos outside the workspace checkout.
       */
      tenants: string[];
      depth?: never;
    };

export type { GitIdentity };

/**
 * The host-side deployment block, in two halves and never read by the engine
 * (see the field doc on {@link PhoebeUserConfig.deployment}).
 *
 * **Lifecycle commands** (#189/#260) — literal shell strings, like
 * `installCommand`/`checkCommand` rather than a runtime name, so `podman
 * compose …`, `systemctl …`, or a different compose invocation all fit. Read by
 * `phoebe start` / `phoebe stop` on the host.
 *
 * **Host knobs** (#530) — the three numbers that protect the machine, read by
 * `phoebe boot` and catalogued like every other setting, so each has an env
 * name that beats it. They live here rather than beside the tenant's fields
 * because they are the operator's business, not the repo's.
 *
 * Either half stands alone: a block carrying only knobs leaves compose driving
 * start and stop, and a block carrying only commands leaves the knobs at their
 * defaults. What is rejected is a *half-declared* lifecycle.
 */
export type DeploymentField = {
  /** Bring the deployment up. Run by `phoebe start`. Required with `stopCommand`. */
  startCommand?: string;
  /** Drain and stop the deployment. Run by `phoebe stop`. Required with `startCommand`. */
  stopCommand?: string;
  /**
   * Optional short-grace stop for `phoebe stop --now`.
   * When absent, `--now` falls back to `stopCommand`.
   */
  stopNowCommand?: string;
  /**
   * Cap on work units executing at once across the whole container (#407/#530).
   * Absent ⇒ `max(concurrency)` across the live pipelines. Its derived env name
   * `PHOEBE_DEPLOYMENT_SLOT_CAP` (permanent alias `PHOEBE_MAX_CONCURRENT_AGENTS`)
   * beats it, as env beats file everywhere.
   */
  slotCap?: number;
  /** Over-cap grants allowed fleet-wide at once for starved pipelines. Absent ⇒ 1. */
  slotFloorBudget?: number;
  /** How often `phoebe boot` polls the config and the tracked ref. Absent ⇒ 60s. */
  reconcileIntervalMs?: number;
  /**
   * Memory and CPU limits for the containers of tenants that set `container`.
   * `phoebe start` reads them from the root config only, so a workspace tenant
   * cannot change its own. Absent ⇒ no limits.
   */
  containers?: ContainersField;
};

/**
 * The lifecycle half of {@link DeploymentField}, as `phoebe start` / `phoebe
 * stop` need it: both commands present. A block that carries only the host
 * knobs has no lifecycle half, and those two commands keep driving compose.
 */
export type DeploymentCommands = {
  startCommand: string;
  stopCommand: string;
  stopNowCommand?: string;
};

/** The bootstrapper's half of {@link DeploymentField} — the three host knobs. */
export type DeploymentHostKnobs = {
  slotCap?: number;
  slotFloorBudget?: number;
  reconcileIntervalMs?: number;
};

const HOST_KNOB_SHAPES = [
  { key: "slotCap", min: 1, integer: true },
  { key: "slotFloorBudget", min: 0, integer: true },
  { key: "reconcileIntervalMs", min: 1, integer: false },
] as const satisfies readonly { key: keyof DeploymentHostKnobs; min: number; integer: boolean }[];

/**
 * The crash reporter's switch (#474): where Phoebe's *own* install and
 * upgrade faults go. Bootstrapper- and operator-command-only — the engine's
 * work loop never reports, so `resolveConfig` drops it like `engine`. It lives
 * beside `engine` (the root config in workspace mode, the tenant config in
 * solo), is never `PHOEBE_*`-overlayable and never an env var, so no kind can
 * declare it. Both targets unset means no client is built and nothing is sent;
 * that absence is the opt-out.
 */
export type ReportingField = {
  /** Send to the Phoebe maintainers' project (a DSN baked into the engine). Default false. */
  maintainers?: boolean;
  /** Send to the consumer's own project. */
  dsn?: string;
  /**
   * Include the identifying fields — the tenant `repoSlug` and, where a fault
   * names one, the unit ref — as one unit. Off, the tenant tag is `redacted`.
   * Default false.
   */
  includeRef?: boolean;
};

/**
 * How this deployment is reached from another machine (map #690, decided in
 * #691): over Tailscale, with the deployment API behind a paired bearer. The
 * one field, `tailscale`, says where Tailscale runs.
 *
 *   - `"sidecar"` — a `tailscale/tailscale` container joins the tailnet beside
 *     the deployment (`container/compose.tailscale-sidecar.yml`). The listener
 *     is a Unix socket Serve proxies to; no TCP port exists. `port` and
 *     `httpsPort` are refused here: `container/tailscale/serve.json` is that
 *     arm's truth.
 *   - `"host"` — the machine's own Tailscale serves a loopback port the
 *     container publishes (`container/compose.tailscale-host.yml`). `port` is
 *     the loopback port the host publishes (default 7463); `httpsPort` is the
 *     tailnet-side port Serve listens on (default 443, which another app on the
 *     machine may already serve on).
 *
 * Root-only and bootstrapper-only, like `relay` was and `engine` is:
 * `resolveConfig` drops it, no `PHOEBE_*` var overlays it, and a config edit
 * refuses it. Boot-time, not hot: a change is `phoebe stop` then `phoebe start`,
 * and the doctor `remote` check says so while the running services do not match
 * the block. No block: nothing listens, and the deployment is byte for byte
 * the deployment it was before this field existed.
 */
export type RemoteField =
  | { tailscale: "sidecar" }
  | { tailscale: "host"; port?: number; httpsPort?: number };

/**
 * How the bootstrapper paces the wakes it passes to pipelines (#1133). A wake
 * ends a pipeline's idle wait so its next pass starts now; `pollIntervalMs`
 * stays the fallback either way.
 *
 * - `debounceMs`: a GitHub-event wake waits this long, and every such wake for
 *   the same pipeline in that window joins it. Default 3 000.
 * - `minIntervalMs`: the shortest gap between two GitHub-event wakes of one
 *   pipeline. Default 5 000.
 * - `githubRelay`: where GitHub events come from (see {@link GithubRelayField}).
 *   Absent: no relay is dialled and only an operator's wake ends a wait early.
 *
 * An operator's own wake (`phoebe wake`, `POST /api/wake`, an answer to a
 * paused unit) is sent at once and is paced by neither. Root config only and
 * bootstrapper-only: `resolveConfig` drops it, a tenant config's block is never
 * read, and a change takes effect at the next `phoebe start`.
 */
export type WakeField = {
  debounceMs?: number;
  minIntervalMs?: number;
  githubRelay?: GithubRelayField;
};

/**
 * The outbound GitHub webhook relay (#1135): the bootstrapper dials an
 * HTTPS Server-Sent Events stream, verifies each delivery's
 * `X-Hub-Signature-256`, and wakes the pipelines the event concerns. Both
 * fields name environment variables, read from the root `.env` and never from
 * config:
 *
 * - `urlEnv`: the relay's stream URL. Default `PHOEBE_WEBHOOK_RELAY_URL`.
 * - `secretEnv`: the webhook secret GitHub signs with. Default
 *   `PHOEBE_WEBHOOK_SECRET`.
 *
 * Neither value reaches an engine or agent child.
 */
export type GithubRelayField = { urlEnv?: string; secretEnv?: string };

/** `wake.githubRelay` with its defaults filled. */
export type ResolvedGithubRelay = { urlEnv: string; secretEnv: string };

/** What an empty `wake.githubRelay` block names. */
export const GITHUB_RELAY_DEFAULTS: ResolvedGithubRelay = Object.freeze({
  urlEnv: "PHOEBE_WEBHOOK_RELAY_URL",
  secretEnv: "PHOEBE_WEBHOOK_SECRET",
});

/** The `wake` block with its defaults filled. */
export type ResolvedWake = { debounceMs: number; minIntervalMs: number };

/** What an absent `wake` block, or an absent field in one, means. */
export const WAKE_DEFAULTS: ResolvedWake = Object.freeze({
  debounceMs: 3_000,
  minIntervalMs: 5_000,
});

/** The moments a tenant's notice can report, each one a unit starting to wait for a person. */
export const NOTICE_EVENTS = ["paused", "blocked", "quarantined"] as const;

/** One of {@link NOTICE_EVENTS}. */
export type NoticeEvent = (typeof NOTICE_EVENTS)[number];

/**
 * Where the engine sends a notice when a unit pauses on a question, is blocked
 * or is quarantined (#1200). The block turns notices on; its absence leaves
 * them off. `urlEnv` and `secretEnv` name environment variables, read from the
 * tenant's secrets and never from config:
 *
 * - `urlEnv`: the `https` URL each notice is sent to. Default
 *   `PHOEBE_NOTICE_URL`.
 * - `secretEnv`: the secret a notice is signed with. Default
 *   `PHOEBE_NOTICE_SECRET`. While the variable is unset, notices go unsigned.
 * - `events`: which moments send one. Default all of {@link NOTICE_EVENTS}.
 */
export type NoticeField = {
  urlEnv?: string;
  secretEnv?: string;
  events?: readonly NoticeEvent[];
};

/** The `notice` block with its defaults filled. */
export type ResolvedNotice = {
  urlEnv: string;
  secretEnv: string;
  events: readonly NoticeEvent[];
};

/** What an empty `notice` block means. */
export const NOTICE_DEFAULTS: ResolvedNotice = Object.freeze({
  urlEnv: "PHOEBE_NOTICE_URL",
  secretEnv: "PHOEBE_NOTICE_SECRET",
  events: NOTICE_EVENTS,
});

/** The transport arms a `remote` block may name. */
export type RemoteArm = RemoteField["tailscale"];

/**
 * The port the container's listener binds on the host arm, inside the
 * container. A constant, never configured: the overlay publishes it as
 * `127.0.0.1:${PHOEBE_REMOTE_PORT:-7463}:7463`, and `remote.port` moves only
 * the host side of that mapping.
 */
export const REMOTE_CONTAINER_PORT = 7463;

/** `remote.port` when the host arm leaves it unset. */
export const DEFAULT_REMOTE_PORT = 7463;

/** `remote.httpsPort` when the host arm leaves it unset. */
export const DEFAULT_REMOTE_HTTPS_PORT = 443;

/**
 * The `remote` block with its defaults filled — what every reader on the host
 * and in the container works from, so no two of them can disagree about which
 * port a missing field means.
 */
export type ResolvedRemote = { arm: "sidecar" } | { arm: "host"; port: number; httpsPort: number };

export type PromptFilesConfig = {
  issue: string;
  conflict: string;
  checks: string;
  reviews: string;
  research: string;
};

export type PathsConfig = {
  /** The private clone (origin hub). */
  repoDir: string;
  /** Per-unit git worktrees. */
  worktreesDir: string;
  /** Reserved per-tenant state (supervisor status.json, #73). */
  stateDir: string;
  /**
   * Root for `workspace: "scratch"` workspaces (#358) — one directory per
   * kind, cleared and recreated per run. On the tenant volume rather than
   * `/tmp` so it inherits per-tenant isolation and dies with the tenant's data.
   */
  scratchDir: string;
};

export type PhoebeConfig = {
  /** GitHub `owner/repo` slug, passed to every `gh -R` call. */
  repoSlug: string;
  /** HTTPS clone URL for the container's private clone. */
  repoUrl: string;
  /** Branch PRs target and worktrees base off (usually `main`). */
  defaultBranch: string;
  /** Prefix for agent branches; issue branches are `<prefix>issue-<n>`. */
  branchPrefix: string;
  /** Label marking issues Phoebe may pick up. */
  readyLabel: string;
  /** Label marking wayfinder research tickets the `research` work kind picks up. */
  researchLabel: string;
  /** Label the agent applies to an issue it has claimed and is working. */
  processingLabel: string;
  /**
   * Label marking a **landed member** (#449): a feature member whose own PR has
   * merged into the feature branch and now waits on the integration PR. Same
   * family as `processingLabel` — plain, lowercase, created on demand, never a
   * human's gesture. The feature-closes sweep applies it as the member's PR
   * merges into the feature branch (#486); selection, blocker resolution and
   * the stranded-unit sweep read it and leave the member alone (#485). Nothing
   * ever removes it.
   */
  mergedLabel: string;
  /**
   * Label a **parent** issue carries to say "my children land on one branch"
   * (#341). Children of an issue wearing it base off `<branchPrefix>feature-<n>`
   * instead of `defaultBranch`, and reach it through a single human-owned
   * integration PR. Phoebe never creates this label: like `readyLabel` it is a
   * human's deliberate gesture, so a repo that never adds it simply has no
   * feature branches.
   */
  featureLabel: string;
  /** Which open PRs the conflicts/checks/reviews work-kinds scan (see {@link PrScope}). */
  prScope: PrScope;
  /** Draft PR handling: "skip-non-phoebe" = drafts on non-Phoebe branches are
   *  off-limits; "skip-all" = never touch drafts; "include" = drafts are fair game. */
  draftPrs: "skip-non-phoebe" | "skip-all" | "include";
  /** PRs carrying this label are excluded from the PR scan in every mode. */
  prOptOutLabel: string;
  /** Shell command strings — toolchains differ per repo, so these are data. */
  installCommand: string;
  checkCommand: string;
  testCommand: string;
  /** The all-in-one gate the agent runs before pushing (e.g. `npm run ready`).
   *  Substituted into default prompts as `{{READY_COMMAND}}`. */
  readyCommand: string;
  /**
   * JavaScript-compatible regex source that matches an issue-blocker reference
   * in issue body text. Must expose the blocker issue number as capture group 1.
   * Compiled with the `gi` flags.
   */
  blockedByPattern: string;
  /**
   * JavaScript-compatible regex source that matches a hand-authored membership
   * declaration in issue body text — the fallback for `featureLabel` (#341)
   * when GitHub's native sub-issue link is absent, so an issue typed in a
   * browser can still join a feature. Must expose the parent issue number as
   * capture group 1. Compiled case-insensitively; the first match wins, and a
   * native parent link beats it wherever both are present.
   */
  partOfPattern: string;
  /**
   * Markdown heading the reviews agent must include when it posts its summary
   * comment. The orchestrator detects the summary by substring match on this
   * exact string, so it must be unique enough not to collide with other
   * comments. Substituted into the default reviews prompt as
   * `{{REVIEWS_SUCCESS_HEADING}}`.
   */
  reviewsSuccessHeading: string;
  /**
   * Prompt template paths, relative to the runtime root (process cwd —
   * consumer checkout on the host; `/etc/phoebe` in the container where
   * compose mounts config + `prompts/`). Absolute paths are accepted as-is.
   */
  promptFiles: PromptFilesConfig;
  /** Ordered work kinds, validated by the orchestrator at startup. */
  workOrder: readonly string[];
  defaultProvider: ProviderName;
  defaultModels: Record<ProviderName, string>;
  /**
   * Per-provider reasoning-effort level, e.g. `{ claude: "low" }`. Partial on
   * purpose: an unset provider passes no effort flag at all, so that CLI's own
   * default stands, and a provider whose CLI has no such knob ignores it.
   * The per-provider floor under {@link effort}.
   */
  defaultEfforts: Partial<Record<ProviderName, string>>;
  /**
   * Model for *the active provider*, whichever that turns out to be — the leaf
   * `defaultModels` fills per provider, hoisted so one name addresses it.
   * `PHOEBE_MODEL` is its derived env name and beats it; a kind's own `model`
   * is a more specific path and beats both. Absent ⇒ `defaultModels[provider]`.
   */
  model?: string;
  /**
   * Reasoning effort for *the active provider* — the leaf `defaultEfforts`
   * fills per provider. `PHOEBE_EFFORT` is its derived env name and beats it; a
   * kind's own `effort` beats both. Absent ⇒ `defaultEfforts[provider]`, which
   * is itself empty by default, so no effort flag is passed at all.
   */
  effort?: string;
  /**
   * Per-work-kind agent overrides (#300), e.g.
   * `{ reviews: { provider: "claude", model: "claude-haiku-4-5", effort: "low" } }`.
   * Each knob resolves independently, most specific wins: per-kind env
   * (`PHOEBE_REVIEWS_MODEL`) → this block → global env (`PHOEBE_MODEL`) → the
   * repo defaults above. A kind's block deliberately outranks the *global* env
   * vars: it is durable policy that survives a blanket `PHOEBE_AGENT` /
   * `PHOEBE_MODEL` override; only the kind-specific env var pushes it aside.
   * Blocks for kinds absent from `workOrder` are allowed and inert. `model` is an
   * unvalidated pass-through string. `effort` accepts a string (pass-through) or
   * `null` (explicit clear: suppress the effort flag even when `defaultEfforts`
   * names one for this provider) — the CLIs are the authority on string values.
   *
   * Any non-built-in key declares a tenant-authored kind (#303/#465); see
   * {@link CustomKindEntry}. Custom kinds are tuned by knobs on their
   * `{ path, ... }` block and `PHOEBE_<KIND>_*` env vars exactly like
   * built-ins (hyphens in a kind name map to underscores in its env vars).
   */
  workKinds: WorkKindsField;
  /**
   * Every pipeline this tenant declares, defaults filled and the deprecated
   * top-level aliases folded into the `work` pipeline (#415). The `work` pipeline is
   * always present, declared or not.
   *
   * Unlike `engine`/`workspace`/`deployment`, this block survives into the
   * resolved config: the supervisor's pipeline enumerator and the cross-pipeline
   * partition check both need to see every pipeline at once, and `selectPipeline`
   * (src/pipeline.ts) reads it to flatten one pipeline into the fields above.
   */
  pipelines: Record<string, ResolvedPipeline>;
  /** Env var holding each provider's API key — the only key the agent child inherits. */
  providerEnv: Record<ProviderName, string>;
  /**
   * Whole-unit wall-clock budget in ms (#72). A fleet-protection backstop: a
   * hung unit that exceeds this has its agent subprocess killed so it cannot
   * hold the #59 concurrency slot forever. Env-overridable via
   * `PHOEBE_RUN_TIMEOUT_MS`. Default 45 min.
   */
  runTimeoutMs: number;
  /**
   * Consecutive unproductive runs before a unit is quarantined and escalated to
   * a human (#75, #367). Env-overridable via `PHOEBE_MAX_UNPRODUCTIVE_RUNS`
   * (or the deprecated alias `PHOEBE_MAX_UNIT_TIMEOUTS`). Default 3.
   */
  maxUnproductiveRuns: number;
  /**
   * The questions one unit may ask a person through `ask_human` (#1139). The
   * call past this posts the question, drops the paused work and parks the
   * unit as `phoebe:blocked`. Default 3.
   */
  maxQuestionsPerUnit: number;
  /**
   * How long a paused unit waits for its answer (#1139): a duration such as
   * `"7d"`, `"36h"` or `"90m"`. Past it the paused work is dropped and the
   * unit parked as `phoebe:blocked`. Default `"7d"`.
   */
  maxPauseAge: string;
  /**
   * GitHub handles whose comment answers a paused unit's question (#1141), on
   * top of the repository's owners, members and collaborators. Phoebe's own
   * login and bots never answer. Default none.
   */
  pauseAnswerAuthors: readonly string[];
  /**
   * Credit the issue author on issue-derived work (#198): when true, every
   * commit Phoebe pushes for an `issues` / `research` unit carries a
   * `Co-authored-by: <login> <id>+<login>@users.noreply.github.com` trailer
   * naming the human who filed the ticket, so the work their issue produced
   * lands on their contribution graph. Bots are never credited. Turn it off on
   * a repo where a drive-by reporter's name on agent-written code would read
   * as misattribution rather than credit. Default true.
   */
  creditIssueAuthor: boolean;
  /**
   * Whether the `conflicts` kind keeps a live feature branch current with
   * `defaultBranch` (#341), by merging it into the branch behind the feature's
   * integration PR. Off means a feature branch drifts until a human catches it
   * up. Global, not per-feature: `prOptOutLabel` on an integration PR already
   * takes one specific feature out of janitor scope. Default true.
   */
  featureBranchCatchUp: boolean;
  /**
   * Whether each engine start wipes the last error and timeout its pipelines'
   * snapshots carried over from earlier runs. Off keeps them as history, so the
   * console goes on showing a failure from days ago until a later one replaces
   * it; on makes every warning on the report one the current run produced.
   * Default false.
   */
  clearErrorsOnStart: boolean;
  /**
   * Hand `GH_TOKEN` back to every agent child (#1140). Off by default: agents
   * reach GitHub only through the engine's unit-scoped MCP tools, and the
   * engine fetches and pushes for them. For a tenant whose prompt overrides
   * still shell out to `gh` or run `git push`; `phoebe doctor` warns while it
   * is on. Default false.
   */
  legacyAgentGitHubToken: boolean;
  /**
   * Human off-switch for this tenant (#202). When `true`, the engine starts no
   * new work units; a unit already in flight finishes. Quarantine state is
   * cleared when disabled — no work means nothing to get stuck on, and a
   * re-enabled tenant should start clean. Distinct from quarantine, which is
   * Phoebe's own decision; this is the operator's.
   */
  disabled: boolean;
  /**
   * The tenant's spend limits (#990), weighed against the sum of its pipelines'
   * history. Absent when the tenant declares none, which means no limits. The
   * engine never acts on them: it prints them for the bootstrapper, which
   * evaluates them and holds admission when a ceiling is reached.
   */
  spend?: SpendField;
  /**
   * The rules a pull request's risk grade comes from (#1184). Absent when the
   * tenant declares no `risk` block, which means nothing is graded.
   */
  risk?: RiskRules;
  /**
   * Where notices go when a unit needs a person (#1200). Absent when the tenant
   * declares no `notice` block, which means none is sent.
   */
  notice?: ResolvedNotice;
  /**
   * The container this tenant's units run in. Absent when they run in the shared
   * one. While it is set the engine starts no units, because nothing can run
   * them there yet.
   */
  container?: ContainerField;
  /**
   * Per-tenant filesystem layout. Not user-supplied: derived from `repoSlug`
   * and the deployment data base by `resolveConfig` (see src/paths.ts, #58/#62).
   */
  paths: PathsConfig;
};

/** The most changed lines a low-risk pull request may have, when `risk.lowMaxLines` is absent. */
export const DEFAULT_LOW_MAX_LINES = 200;

/**
 * The `risk` block. `high` and `low` are glob patterns over repo-relative
 * paths. `lowMaxLines` counts added plus deleted lines over the whole diff.
 */
export type RiskField = {
  high?: readonly string[];
  low?: readonly string[];
  /** Default {@link DEFAULT_LOW_MAX_LINES}. */
  lowMaxLines?: number;
};

/**
 * User-facing shape of `phoebe.config.ts`. Only the five fields with no sane
 * cross-repo default are required; everything else is optional and filled from
 * `CONFIG_DEFAULTS` by `resolveConfig()`. Nested objects (`promptFiles`,
 * `defaultModels`, `defaultEfforts`, `providerEnv`) are merged key-by-key, so overriding one
 * provider's model or one prompt file does not force the caller to supply the
 * rest. `paths` is *not* here: it is derived from `repoSlug` (src/paths.ts).
 */
export type PhoebeUserConfig = {
  repoSlug: string;
  repoUrl: string;
  installCommand: string;
  checkCommand: string;
  testCommand: string;
  /** Bootstrapper-only engine source (see {@link EngineSourceField}). The
   *  engine ignores it; `resolveConfig` drops it. Omitted ⇒ github/main. */
  engine?: EngineSourceField;
  /**
   * Bootstrapper-only workspace discovery (see {@link WorkspaceField}).
   * Presence of this block selects workspace discovery mode (#83/#91); `depth`
   * is how many directory levels under the root to scan for child configs
   * (default 1 when omitted). The engine never reads it; `resolveConfig` drops
   * it the same way it drops `engine`.
   */
  workspace?: WorkspaceField;
  /**
   * Where Phoebe's own faults are reported (#474); see {@link ReportingField}.
   * Read by `phoebe boot` and the operator commands; the engine never reads it
   * and `resolveConfig` drops it — the `engine` precedent.
   */
  reporting?: ReportingField;
  /**
   * How this deployment is reached over Tailscale (see {@link RemoteField}).
   * Root config only, bootstrapper-only, boot-time: the engine never reads it,
   * `resolveConfig` drops it, no `PHOEBE_*` var overlays it, and a change takes
   * effect at the next `phoebe start`.
   */
  remote?: RemoteField;
  /**
   * How the bootstrapper paces wakes (see {@link WakeField}). Root config
   * only, bootstrapper-only, boot-time: the engine never reads it and
   * `resolveConfig` drops it.
   */
  wake?: WakeField;
  /**
   * Bootstrapper-only asset directory (#98). Relocates where this tenant's
   * co-located `.env` and prompt/asset files live to a subdirectory of the dir
   * holding this `phoebe.config.ts` — e.g. `configDir: ".phoebe"` reuses a
   * standalone deployment's `.phoebe/` folder instead of duplicating `.env` and
   * `prompts/` at the repo root. Default `"."` (co-located — today's behavior).
   *
   * Honored for fleet tenants (workspace children): the
   * supervisor reads the tenant `.env` from `<dir>/<configDir>/.env` and runs
   * the tenant's engine child with cwd `<dir>/<configDir>` (so relative
   * `promptFiles` resolve there), while still loading THIS config from `<dir>`.
   * A `phoebe.config.ts` must stay at `<dir>` — workspace discovery skips
   * dotfolders, so a tenant with nothing at its root is never found.
   *
   * That root file may be a *pointer* (#663): one that declares `configDir` and
   * no `repoSlug`. When `<dir>/<configDir>/phoebe.config.ts` exists, that file
   * governs the tenant instead, so a repo deployed both as a workspace child and
   * on its own keeps one config. The governing config declares no `configDir`
   * itself.
   *
   * Must be a relative path with no `..`. The engine never reads it;
   * `resolveConfig` drops it.
   */
  configDir?: string;
  /**
   * Bootstrapper-only commit attribution (#199): how this repo's commits are
   * signed, declared by the repo rather than restated in every deployment's
   * `.env`. Both halves are required — #161 established that the email must be
   * exact for GitHub's commit→account linkage, so a name-only declaration would
   * look like it worked and attribute nothing — and the pair sets all four
   * `GIT_AUTHOR_*` / `GIT_COMMITTER_*` vars.
   *
   * Omitted ⇒ commits carry whatever identity the deployment supplies (its env,
   * or the App arm's bot fallback), exactly as before this field existed. The
   * engine never reads it: it lives here so a consumer config that sets it still
   * type-checks, and `resolveConfig` drops it — the `engine`/`workspace`/
   * `configDir` precedent. The supervisor layers it into the engine child's env
   * above every deployment-wide default and below the tenant's own `.env`
   * (`bootstrap/engine-child-env.ts`).
   */
  gitIdentity?: GitIdentity;
  /**
   * Host-side lifecycle commands (#189/#260) and the three host knobs (#530);
   * see {@link DeploymentField}. The commands are literal shell strings that
   * bring the deployment up or down from the host. When absent (the default)
   * `phoebe start` / `phoebe stop` drive the scaffolded docker compose file.
   * When present, the compose driver is bypassed and the strings run via
   * `/bin/sh -c` with inherited stdio — exit 0 means success, non-zero means
   * failure. Compose-specific behaviours (state pre-checks, the
   * exited-immediately probe, killed-mid-run detection, env-file discovery,
   * `--build`) are not available on this path; the operator encodes drain grace
   * in `stopCommand` themselves. The engine never reads it: it lives here so a
   * consumer config that sets it still type-checks, and `resolveConfig` drops
   * it — the `engine`/`workspace`/`configDir` precedent.
   */
  deployment?: DeploymentField;
  defaultBranch?: string;
  branchPrefix?: string;
  readyLabel?: string;
  researchLabel?: string;
  processingLabel?: string;
  /** Label marking a landed member awaiting integration (#449); default `merged-to-feature`. */
  mergedLabel?: string;
  /** Opt-in label on a parent issue whose children share a feature branch (#341); default `phoebe:feature`. */
  featureLabel?: string;
  prScope?: PhoebeConfig["prScope"];
  draftPrs?: PhoebeConfig["draftPrs"];
  prOptOutLabel?: string;
  readyCommand?: string;
  blockedByPattern?: string;
  /** Regex for the `Part of #M` feature-membership fallback (#341); default `` String.raw`Part of\s+#(\d+)` ``. */
  partOfPattern?: string;
  reviewsSuccessHeading?: string;
  /** @deprecated Use `pipelines.<name>.kinds.<kind>.promptFile`. */
  promptFiles?: Partial<PromptFilesConfig>;
  /** @deprecated Use `pipelines.work.order`. */
  workOrder?: readonly string[];
  defaultProvider?: ProviderName;
  defaultModels?: Partial<Record<ProviderName, string>>;
  defaultEfforts?: Partial<Record<ProviderName, string>>;
  /** Model for the active provider (see {@link PhoebeConfig.model}). */
  model?: string;
  /** Reasoning effort for the active provider (see {@link PhoebeConfig.effort}). */
  effort?: string;
  /**
   * Per-work-kind overrides + custom kinds (#300/#303); see
   * {@link PhoebeConfig.workKinds}.
   *
   * @deprecated Use `pipelines.work.kinds`.
   */
  workKinds?: WorkKindsField;
  /**
   * Named pipelines (#415/#402): pipelines of work this tenant runs as separate
   * engine children, each with its own priority order, kind tuning, cadence
   * and concurrency. Tenant-only — a workspace root declaring it is a
   * validation error, since the root supervises tenants rather than work.
   *
   * `work` is the reserved default pipeline: it exists whether or not it is
   * declared, and it is the home of the work-kind config the three deprecated
   * top-level fields above used to hold.
   */
  pipelines?: PipelinesField;
  providerEnv?: Partial<Record<ProviderName, string>>;
  /** Whole-unit wall-clock timeout in ms (#72); default 45 min. */
  runTimeoutMs?: number;
  /** Consecutive unproductive runs before a unit is quarantined (#75, #367); default 3. */
  maxUnproductiveRuns?: number;
  /** @deprecated Use maxUnproductiveRuns. */
  maxUnitTimeouts?: number;
  /** Questions one unit may ask through `ask_human` before it is parked (#1139); default 3. */
  maxQuestionsPerUnit?: number;
  /** How long a paused unit waits for an answer, e.g. `"7d"` (#1139); default `"7d"`. */
  maxPauseAge?: string;
  /** Handles besides owners, members and collaborators whose comment answers a paused unit (#1141). */
  pauseAnswerAuthors?: readonly string[];
  /** Co-author trailer for the issue author on issue-derived commits (#198); default true. */
  creditIssueAuthor?: boolean;
  /** Keep live feature branches current with the default branch (#341); default true. */
  featureBranchCatchUp?: boolean;
  /** Wipe each pipeline's last error and timeout when the engine starts; default false. */
  clearErrorsOnStart?: boolean;
  /** Give agent children `GH_TOKEN` for prompts that still run `gh` (#1140); default false. */
  legacyAgentGitHubToken?: boolean;
  /**
   * Human off-switch for this tenant (#202). When `true`, the engine starts no
   * new work. Hot — takes effect on the next engine cycle without a restart. A
   * run in flight finishes; existing quarantine state is cleared. Distinct from
   * quarantine (Phoebe's own decision). Default `false`.
   */
  disabled?: boolean;
  /**
   * The tenant's spend limits (#990, decision #978): a `warn` and a `ceiling`,
   * each with optional `usd24h`, `usd7d`, `tokens24h` and `tokens7d`. `usd` is
   * API spend only, `tokens` input plus output tokens; the windows are rolling.
   * A warning limit is reported. A ceiling holds admission on every pipeline of
   * the tenant until spend ages out of the window or the ceiling is raised.
   * Tenant-only, like `pipelines`. Hot. No block means no limits.
   */
  spend?: SpendField;
  /**
   * Rules that grade every pull request Phoebe opens as low, medium or high
   * risk (#1184), shown as a label and a line in its body. Tenant-only, like
   * `pipelines`. No block means nothing is graded.
   */
  risk?: RiskField;
  /**
   * Sends an HTTP `POST` when a unit pauses on a question, is blocked or is
   * quarantined (#1200); see {@link NoticeField}. Tenant-only, like
   * `pipelines`. No block means nothing is sent.
   */
  notice?: NoticeField;
  /**
   * Runs this tenant's units in a container of their own, built from the
   * repository's Dockerfile or `devcontainer.json`; see {@link ContainerField}.
   * Not ready for general use. Tenant-only, like `pipelines`.
   */
  container?: ContainerField;
};

/**
 * The heading a reviews agent opens its summary with when it could not finish:
 * the thread list would not fetch, the gate would not go green, or it got
 * stuck. Distinct from `reviewsSuccessHeading` so a stuck run is not read as a
 * clean one (#816). Fixed rather than configurable: only the shipped reviews
 * prompt names it, as `{{REVIEWS_FAILURE_HEADING}}`.
 */
export const REVIEWS_FAILURE_HEADING = "## Review feedback not handled";

/**
 * Engine defaults for every optional user field. These land in the resolved
 * config whenever the consumer's `phoebe.config.ts` omits them, so a minimal
 * consumer config only has to name the repo and its three toolchain commands.
 */
export const CONFIG_DEFAULTS = {
  defaultBranch: "main",
  branchPrefix: "phoebe/",
  readyLabel: "ready-for-agent",
  researchLabel: "wayfinder:research",
  processingLabel: "processing",
  mergedLabel: "merged-to-feature",
  featureLabel: "phoebe:feature",
  prScope: "phoebe" as const,
  draftPrs: "skip-non-phoebe" as const,
  prOptOutLabel: "ready-for-human",
  readyCommand: "npm run ready",
  blockedByPattern: String.raw`Blocked by\s+#(\d+)`,
  partOfPattern: String.raw`Part of\s+#(\d+)`,
  reviewsSuccessHeading: "## Review feedback addressed",
  promptFiles: {
    issue: DEFAULT_PROMPT_FILE_BY_KIND.issues,
    conflict: DEFAULT_PROMPT_FILE_BY_KIND.conflicts,
    checks: DEFAULT_PROMPT_FILE_BY_KIND.checks,
    reviews: DEFAULT_PROMPT_FILE_BY_KIND.reviews,
    research: DEFAULT_PROMPT_FILE_BY_KIND.research,
  } satisfies PromptFilesConfig,
  workOrder: ["conflicts", "checks", "reviews", "issues", "research"] as readonly string[],
  defaultProvider: "claude" as ProviderName,
  defaultModels: {
    claude: "claude-sonnet-5-6",
    cursor: "composer-2.5",
    codex: "gpt-5.4-mini",
    pi: "anthropic/claude-sonnet-5-6",
    opencode: "anthropic/claude-sonnet-5-6",
    antigravity: "gemini-3.1-pro",
    grok: "grok-4.7",
  } satisfies Record<ProviderName, string>,
  defaultEfforts: {} satisfies Partial<Record<ProviderName, string>>,
  workKinds: {} satisfies WorkKindsField,
  providerEnv: perProvider<string>(({ keyVariable }) => keyVariable),
  runTimeoutMs: 2_700_000,
  maxUnproductiveRuns: 3,
  maxQuestionsPerUnit: 3,
  maxPauseAge: "7d",
  pauseAnswerAuthors: [] as readonly string[],
  creditIssueAuthor: true,
  featureBranchCatchUp: true,
  clearErrorsOnStart: false,
  legacyAgentGitHubToken: false,
  disabled: false,
} as const;

const REQUIRED_USER_FIELDS = [
  "repoSlug",
  "repoUrl",
  "installCommand",
  "checkCommand",
  "testCommand",
] as const satisfies readonly (keyof PhoebeUserConfig)[];

function countCaptureGroups(source: string): number {
  const compiled = new RegExp(`${source}|`);
  const match = compiled.exec("");
  if (!match) {
    return 0;
  }
  return match.length - 1;
}

function validateIssueRefPattern(
  field: "blockedByPattern" | "partOfPattern",
  pattern: string,
  detail: { reads: string; example: string },
): void {
  try {
    new RegExp(pattern, "gi");
  } catch (err) {
    throw new Error(`phoebe.config.ts ${field} is not a valid regex: ${(err as Error).message}`);
  }
  if (countCaptureGroups(pattern) < 1) {
    throw new Error(
      `phoebe.config.ts ${field} must define capture group 1 for the ` +
        `${detail.reads}. Wrap the number portion in parentheses, ` +
        `e.g. String.raw\`${detail.example}\`.`,
    );
  }
}

/**
 * Throw when a required field is missing or blank, or when `blockedByPattern`
 * or `partOfPattern` is not a valid regex or fails to expose an issue number as
 * capture group 1. Both are read as `match[1]`, so a pattern without a capture
 * group would silently break the path that reads it — the blocker walk, or
 * feature membership — rather than failing here. Kept separate from
 * `resolveConfig` so consumers or tests can validate a config independent of
 * the defaults merge.
 *
 * Workspace-root configs carry a `workspace` block in place of the five tenant
 * fields and are exempt from that check — the block's presence is the canonical
 * mode selector, and declaring both is rejected by `validateWorkspaceField`.
 */
export function validateUserConfig(user: PhoebeUserConfig): void {
  if (user.workspace === undefined) {
    const missing = REQUIRED_USER_FIELDS.filter((key) => {
      const value = user[key];
      return typeof value !== "string" || value.trim().length === 0;
    });
    if (missing.length > 0) {
      throw new Error(
        `phoebe.config.ts is missing required field(s): ${missing.join(", ")}. ` +
          `Only these five fields are required — the engine fills the rest from its defaults.`,
      );
    }
  }
  if (user.blockedByPattern !== undefined) {
    validateIssueRefPattern("blockedByPattern", user.blockedByPattern, {
      reads: "blocker issue number (parseBlockedBy reads match[1])",
      example: String.raw`Blocked by\s+#(\d+)`,
    });
  }
  if (user.partOfPattern !== undefined) {
    validateIssueRefPattern("partOfPattern", user.partOfPattern, {
      reads: "parent issue number (parsePartOf reads match[1])",
      example: String.raw`Part of\s+#(\d+)`,
    });
  }
  if (user.prScope !== undefined) {
    assertPrScope(user.prScope, "prScope");
  }
  if (
    user.maxQuestionsPerUnit !== undefined &&
    (!Number.isInteger(user.maxQuestionsPerUnit) || user.maxQuestionsPerUnit < 0)
  ) {
    throw new Error(
      `phoebe.config.ts \`maxQuestionsPerUnit\` must be a whole number of questions, 0 or ` +
        `more — got ${JSON.stringify(user.maxQuestionsPerUnit)}.`,
    );
  }
  if (
    user.maxPauseAge !== undefined &&
    (typeof user.maxPauseAge !== "string" || parseDurationMs(user.maxPauseAge) === null)
  ) {
    throw new Error(
      `phoebe.config.ts \`maxPauseAge\` must be a duration such as "7d", "36h" or "90m" — ` +
        `got ${JSON.stringify(user.maxPauseAge)}.`,
    );
  }
  if (
    user.pauseAnswerAuthors !== undefined &&
    (!Array.isArray(user.pauseAnswerAuthors) ||
      !user.pauseAnswerAuthors.every(
        (handle) => typeof handle === "string" && handle.trim() !== "",
      ))
  ) {
    throw new Error(
      `phoebe.config.ts \`pauseAnswerAuthors\` must be a list of GitHub handles, such as ` +
        `["octocat"] — got ${JSON.stringify(user.pauseAnswerAuthors)}.`,
    );
  }
  if (user.workKinds !== undefined) {
    validateWorkKindsField(user.workKinds);
  }
  if (user.pipelines !== undefined) {
    if (user.workspace !== undefined) {
      throw new Error(
        `phoebe.config.ts declares \`pipelines\` on a workspace root. Pipelines are pipelines of ` +
          `work inside one tenant, so the block belongs on a tenant config — the root only ` +
          `says which tenants exist.`,
      );
    }
    validatePipelinesField(user.pipelines);
    validatePipelineAliasConflicts(user);
  }
  if (user.spend !== undefined) {
    if (user.workspace !== undefined) {
      throw new Error(
        `phoebe.config.ts declares \`spend\` on a workspace root. Spend limits belong to a ` +
          `tenant or one of its pipelines, so the block goes on a tenant config.`,
      );
    }
    validateSpendField(user.spend, "spend");
  }
  if (user.risk !== undefined) {
    if (user.workspace !== undefined) {
      throw new Error(
        `phoebe.config.ts declares \`risk\` on a workspace root. Risk rules are about one ` +
          `repository's paths, so the block goes on a tenant config.`,
      );
    }
    validateRiskField(user.risk);
  }
  if (user.notice !== undefined) {
    if (user.workspace !== undefined) {
      throw new Error(
        `phoebe.config.ts declares \`notice\` on a workspace root. Each tenant has its own ` +
          `notice URL, so the block goes on a tenant config.`,
      );
    }
    validateNoticeField(user.notice);
  }
  if (user.workspace !== undefined) {
    validateWorkspaceField(user.workspace);
  }
  if (user.configDir !== undefined) {
    validateConfigDir(user.configDir);
  }
  if (user.gitIdentity !== undefined) {
    validateGitIdentityField(user.gitIdentity);
  }
  if (user.deployment !== undefined) {
    validateDeploymentField(user.deployment);
  }
  if (user.reporting !== undefined) {
    validateReportingField(user.reporting);
  }
  if (user.remote !== undefined) {
    validateRemoteField(user.remote);
  }
  if (user.wake !== undefined) {
    validateWakeField(user.wake);
  }
  const container = containerProblem(user);
  if (container !== null) throw new Error(container);
}

const RISK_FIELDS: readonly string[] = ["high", "low", "lowMaxLines"] satisfies (keyof RiskField)[];

/** Reject a malformed `risk` block: two lists of glob patterns and a line count, and nothing else. */
export function validateRiskField(risk: unknown): void {
  if (typeof risk !== "object" || risk === null || Array.isArray(risk)) {
    throw new Error(
      `phoebe.config.ts \`risk\` must be an object with optional \`high\`, \`low\` and ` +
        `\`lowMaxLines\` (got ${JSON.stringify(risk)}).`,
    );
  }
  for (const key of Object.keys(risk)) {
    if (RISK_FIELDS.includes(key)) continue;
    throw new Error(
      `phoebe.config.ts \`risk\` names unknown field "${key}". The block holds only \`high\`, ` +
        `\`low\` and \`lowMaxLines\`.`,
    );
  }
  const block = risk as Record<string, unknown>;
  for (const key of ["high", "low"]) {
    const patterns = block[key];
    if (patterns === undefined) continue;
    if (!Array.isArray(patterns)) {
      throw new Error(
        `phoebe.config.ts \`risk.${key}\` must be a list of glob patterns ` +
          `(got ${JSON.stringify(patterns)}).`,
      );
    }
    for (const [i, pattern] of patterns.entries()) {
      if (typeof pattern === "string" && pattern.trim() !== "") continue;
      throw new Error(
        `phoebe.config.ts \`risk.${key}[${i}]\` must be a non-empty glob pattern ` +
          `(got ${JSON.stringify(pattern)}).`,
      );
    }
  }
  const lines = block["lowMaxLines"];
  if (lines !== undefined && (!Number.isInteger(lines) || (lines as number) < 1)) {
    throw new Error(
      `phoebe.config.ts \`risk.lowMaxLines\` must be a positive whole number ` +
        `(got ${JSON.stringify(lines)}).`,
    );
  }
}

/**
 * Reject a malformed `wake` block: two optional non-negative integers and an
 * optional `githubRelay`, and nothing else.
 */
export function validateWakeField(wake: WakeField): void {
  if (typeof wake !== "object" || wake === null || Array.isArray(wake)) {
    throw new Error(
      `phoebe.config.ts \`wake\` must be an object with optional \`debounceMs\`, ` +
        `\`minIntervalMs\` and \`githubRelay\` (got ${JSON.stringify(wake)}).`,
    );
  }
  for (const key of Object.keys(wake)) {
    if (key === "debounceMs" || key === "minIntervalMs" || key === "githubRelay") continue;
    throw new Error(
      `phoebe.config.ts \`wake\` names unknown field "${key}". The block holds only ` +
        `\`debounceMs\`, \`minIntervalMs\` and \`githubRelay\`.`,
    );
  }
  if (wake.githubRelay !== undefined) validateGithubRelayField(wake.githubRelay);
  for (const key of ["debounceMs", "minIntervalMs"] as const) {
    const value = wake[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(
        `phoebe.config.ts \`wake.${key}\` must be a whole number of milliseconds, 0 or more ` +
          `(got ${JSON.stringify(value)}).`,
      );
    }
  }
}

/**
 * The root config's `wake` block with its defaults filled, read the lenient
 * way boot reads `remote`: a block that will not validate is no block, and the
 * defaults govern.
 */
export function readWakeLeniently(user: unknown): ResolvedWake {
  const block = (user as { wake?: unknown } | null | undefined)?.wake;
  if (block === undefined) return { ...WAKE_DEFAULTS };
  try {
    validateWakeField(block as WakeField);
  } catch {
    return { ...WAKE_DEFAULTS };
  }
  const field = block as WakeField;
  return {
    debounceMs: field.debounceMs ?? WAKE_DEFAULTS.debounceMs,
    minIntervalMs: field.minIntervalMs ?? WAKE_DEFAULTS.minIntervalMs,
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Reject a malformed `wake.githubRelay`: two optional environment variable names, and nothing else. */
export function validateGithubRelayField(relay: GithubRelayField): void {
  if (typeof relay !== "object" || relay === null || Array.isArray(relay)) {
    throw new Error(
      `phoebe.config.ts \`wake.githubRelay\` must be an object with optional \`urlEnv\` and ` +
        `\`secretEnv\` (got ${JSON.stringify(relay)}).`,
    );
  }
  for (const key of Object.keys(relay)) {
    if (key === "urlEnv" || key === "secretEnv") continue;
    throw new Error(
      `phoebe.config.ts \`wake.githubRelay\` names unknown field "${key}". The block holds ` +
        `only \`urlEnv\` and \`secretEnv\`, the names of the variables in the root \`.env\` ` +
        `that carry the relay URL and the webhook secret.`,
    );
  }
  for (const key of ["urlEnv", "secretEnv"] as const) {
    const value = relay[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !ENV_NAME.test(value)) {
      throw new Error(
        `phoebe.config.ts \`wake.githubRelay.${key}\` must name an environment variable, ` +
          `letters, digits and underscores (got ${JSON.stringify(value)}). The value itself ` +
          `goes in the root \`.env\`, never in config.`,
      );
    }
  }
}

const NOTICE_FIELDS: readonly string[] = [
  "urlEnv",
  "secretEnv",
  "events",
] satisfies (keyof NoticeField)[];

const NOTICE_DEFAULT_NAMES: readonly string[] = [NOTICE_DEFAULTS.urlEnv, NOTICE_DEFAULTS.secretEnv];

/** Reject a malformed `notice` block: two variable names and a list of events, and nothing else. */
export function validateNoticeField(notice: unknown): void {
  if (typeof notice !== "object" || notice === null || Array.isArray(notice)) {
    throw new Error(
      `phoebe.config.ts \`notice\` must be an object with optional \`urlEnv\`, \`secretEnv\` ` +
        `and \`events\`. The URL itself goes in the tenant's secrets, never in config.`,
    );
  }
  for (const key of Object.keys(notice)) {
    if (NOTICE_FIELDS.includes(key)) continue;
    throw new Error(
      `phoebe.config.ts \`notice\` names unknown field "${key}". The block holds only ` +
        `\`urlEnv\`, \`secretEnv\` and \`events\`.`,
    );
  }
  const block = notice as Record<string, unknown>;
  for (const key of ["urlEnv", "secretEnv"]) {
    const name = block[key];
    if (name === undefined || (typeof name === "string" && ENV_NAME.test(name))) continue;
    throw new Error(
      `phoebe.config.ts \`notice.${key}\` must name an environment variable, letters, digits ` +
        `and underscores. The value itself goes in the tenant's secrets, never in config.`,
    );
  }
  const { urlEnv, secretEnv } = resolveNotice(block as NoticeField);
  for (const [key, name] of Object.entries({ urlEnv, secretEnv })) {
    if (!name.startsWith("PHOEBE_") || NOTICE_DEFAULT_NAMES.includes(name)) continue;
    throw new Error(
      `phoebe.config.ts \`notice.${key}\` names ${name}. Names that start with PHOEBE_ belong ` +
        `to Phoebe's own settings, whose values \`phoebe config\` prints. Pick a name without ` +
        `that prefix, or leave the field out for ${NOTICE_DEFAULTS[key as "urlEnv" | "secretEnv"]}.`,
    );
  }
  if (urlEnv === secretEnv) {
    throw new Error(
      `phoebe.config.ts \`notice.urlEnv\` and \`notice.secretEnv\` both name ${urlEnv}. The URL ` +
        `and the signing secret need a variable each.`,
    );
  }
  const events = block["events"];
  if (events === undefined) return;
  if (!Array.isArray(events)) {
    throw new Error(
      `phoebe.config.ts \`notice.events\` must be a list drawn from ${NOTICE_EVENTS.join(", ")} ` +
        `(got ${JSON.stringify(events)}).`,
    );
  }
  for (const event of events) {
    if ((NOTICE_EVENTS as readonly unknown[]).includes(event)) continue;
    throw new Error(
      `phoebe.config.ts \`notice.events\` names unknown event ${JSON.stringify(event)}. ` +
        `The events are ${NOTICE_EVENTS.join(", ")}.`,
    );
  }
}

/** A valid `notice` block with its defaults filled. */
export function resolveNotice(notice: NoticeField): ResolvedNotice {
  return {
    urlEnv: notice.urlEnv ?? NOTICE_DEFAULTS.urlEnv,
    secretEnv: notice.secretEnv ?? NOTICE_DEFAULTS.secretEnv,
    events: notice.events ?? NOTICE_DEFAULTS.events,
  };
}

/** The variables that hold a notice's URL and signing secret, or none without a `notice` block. */
export function noticeEnvKeys(notice: ResolvedNotice | undefined): string[] {
  return notice === undefined ? [] : [notice.urlEnv, notice.secretEnv];
}

/**
 * The root config's `wake.githubRelay` with its defaults filled, or null when
 * there is none. Lenient like {@link readWakeLeniently}: a `wake` block that
 * will not validate configures no relay.
 */
export function readGithubRelayLeniently(user: unknown): ResolvedGithubRelay | null {
  const block = (user as { wake?: unknown } | null | undefined)?.wake;
  if (block === undefined) return null;
  try {
    validateWakeField(block as WakeField);
  } catch {
    return null;
  }
  const relay = (block as WakeField).githubRelay;
  if (relay === undefined) return null;
  return {
    urlEnv: relay.urlEnv ?? GITHUB_RELAY_DEFAULTS.urlEnv,
    secretEnv: relay.secretEnv ?? GITHUB_RELAY_DEFAULTS.secretEnv,
  };
}

function assertPort(value: unknown, at: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(
      `phoebe.config.ts \`${at}\` must be an integer port between 1 and 65535 ` +
        `(got ${JSON.stringify(value)}).`,
    );
  }
}

/**
 * Reject a malformed `remote` block (#691). `tailscale` names one of the two
 * arms and nothing else is read; the two port fields are the host arm's alone,
 * because on the sidecar arm the ports are `container/tailscale/serve.json`'s
 * to declare, and a `port` that sat inert there would look configured while
 * doing nothing.
 */
export function validateRemoteField(remote: RemoteField): void {
  if (typeof remote !== "object" || remote === null || Array.isArray(remote)) {
    throw new Error(
      `phoebe.config.ts \`remote\` must be an object with \`tailscale: "sidecar"\` or ` +
        `\`tailscale: "host"\` (got ${JSON.stringify(remote)}).`,
    );
  }
  const record = remote as Record<string, unknown>;
  const arm = record["tailscale"];
  if (arm !== "sidecar" && arm !== "host") {
    throw new Error(
      `phoebe.config.ts \`remote.tailscale\` must be "sidecar" (Tailscale runs beside the ` +
        `container) or "host" (the machine's own Tailscale serves it) — got ` +
        `${JSON.stringify(arm)}.`,
    );
  }
  for (const key of Object.keys(record)) {
    if (key === "tailscale" || key === "port" || key === "httpsPort") continue;
    throw new Error(
      `phoebe.config.ts \`remote\` names unknown field "${key}". The block holds only ` +
        `\`tailscale\`, and on the host arm \`port\` and \`httpsPort\`.`,
    );
  }
  for (const key of ["port", "httpsPort"] as const) {
    if (record[key] === undefined) continue;
    if (arm === "sidecar") {
      throw new Error(
        `phoebe.config.ts \`remote.${key}\` is a host-arm field. On the sidecar arm the ` +
          `tailnet port and the socket are declared in container/tailscale/serve.json, ` +
          `which is that arm's truth — remove \`${key}\` from the block.`,
      );
    }
    assertPort(record[key], `remote.${key}`);
  }
}

/**
 * Read the validated `remote` block off a loaded config, before or instead of
 * `resolveConfig`, which drops it. `undefined` when there is no block, which
 * every reader treats as "nothing listens".
 */
export function readRemoteField(user: { remote?: unknown }): RemoteField | undefined {
  if (user.remote === undefined) return undefined;
  validateRemoteField(user.remote as RemoteField);
  return user.remote as RemoteField;
}

/** The block with its defaults filled; see {@link ResolvedRemote}. */
export function resolveRemote(remote: RemoteField): ResolvedRemote {
  if (remote.tailscale === "sidecar") return { arm: "sidecar" };
  return {
    arm: "host",
    port: remote.port ?? DEFAULT_REMOTE_PORT,
    httpsPort: remote.httpsPort ?? DEFAULT_REMOTE_HTTPS_PORT,
  };
}

/**
 * The block as the bootstrapper reads it at boot: lenient, like
 * {@link readDeploymentHostKnobs}, because boot has nowhere to report a config
 * error yet and the engine's own `resolveConfig` refuses the same block loudly
 * a moment later. A block that will not validate is no block.
 */
export function readRemoteLeniently(user: unknown): ResolvedRemote | undefined {
  const block = (user as { remote?: unknown } | null | undefined)?.remote;
  if (block === undefined) return undefined;
  try {
    validateRemoteField(block as RemoteField);
  } catch {
    return undefined;
  }
  return resolveRemote(block as RemoteField);
}

/**
 * Reject a malformed `reporting` block: three optional fields, each typed, and
 * nothing else — a typo'd `maintainer: true` would otherwise sit inert while
 * the operator believed they had consented.
 */
export function validateReportingField(reporting: ReportingField): void {
  if (typeof reporting !== "object" || reporting === null || Array.isArray(reporting)) {
    throw new Error(
      `phoebe.config.ts \`reporting\` must be an object with optional \`maintainers\`, ` +
        `\`dsn\` and \`includeRef\` (got ${JSON.stringify(reporting)}).`,
    );
  }
  for (const key of Object.keys(reporting)) {
    if (key !== "maintainers" && key !== "dsn" && key !== "includeRef") {
      throw new Error(
        `phoebe.config.ts \`reporting\` names unknown field "${key}". The block holds only ` +
          `\`maintainers\`, \`dsn\` and \`includeRef\`.`,
      );
    }
  }
  for (const key of ["maintainers", "includeRef"] as const) {
    if (reporting[key] !== undefined && typeof reporting[key] !== "boolean") {
      throw new Error(
        `phoebe.config.ts \`reporting.${key}\` must be a boolean (got ${JSON.stringify(reporting[key])}).`,
      );
    }
  }
  if (
    reporting.dsn !== undefined &&
    (typeof reporting.dsn !== "string" || reporting.dsn.trim().length === 0)
  ) {
    throw new Error(
      `phoebe.config.ts \`reporting.dsn\` must be a non-empty DSN string when present ` +
        `(got ${JSON.stringify(reporting.dsn)}).`,
    );
  }
}

/**
 * Read the validated `reporting` block off a loaded config — root or tenant,
 * before or instead of `resolveConfig`, which drops it. `undefined` when the
 * block is absent, which every reader treats as "send nothing".
 */
export function readReportingField(user: { reporting?: unknown }): ReportingField | undefined {
  if (user.reporting === undefined) return undefined;
  validateReportingField(user.reporting as ReportingField);
  return user.reporting as ReportingField;
}

/**
 * Read the validated host-CLI-only `deployment` block off a loaded user config,
 * or `undefined` when there is none. `phoebe start` / `phoebe stop` run before
 * `resolveConfig` — and `resolveConfig` drops the block anyway — so they read it
 * through here and get the same validation a resolved config would have applied.
 * The `readEngineSource` precedent for the other host-side-only field.
 */
export function readDeploymentField(user: {
  deployment?: DeploymentField;
}): DeploymentCommands | undefined {
  if (user.deployment === undefined) return undefined;
  validateDeploymentField(user.deployment);
  const { startCommand, stopCommand, stopNowCommand } = user.deployment;
  if (startCommand === undefined || stopCommand === undefined) return undefined;
  return {
    startCommand,
    stopCommand,
    ...(stopNowCommand !== undefined ? { stopNowCommand } : {}),
  };
}

/**
 * Read the three host knobs off a loaded user config (#530). Lenient where
 * {@link readDeploymentField} is strict: `phoebe boot` calls this before it has
 * anywhere to report a config error, and a value that fails its test is simply
 * no answer, leaving the env name or the default to win. The strict rejection
 * of the same block happens at `resolveConfig` and on the host CLIs.
 */
export function readDeploymentHostKnobs(user: unknown): DeploymentHostKnobs {
  const block = (user as { deployment?: unknown } | null | undefined)?.deployment;
  if (typeof block !== "object" || block === null || Array.isArray(block)) return {};
  const record = block as Record<string, unknown>;
  const knobs: DeploymentHostKnobs = {};
  for (const { key, min, integer } of HOST_KNOB_SHAPES) {
    const value = record[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) continue;
    if (integer && !Number.isInteger(value)) continue;
    knobs[key] = value;
  }
  return knobs;
}

function validateCustomKindEntry(name: string, entry: CustomKindEntry, kindsAt: string): void {
  const at = `phoebe.config.ts \`${kindsAt}.${name}\``;
  if (!CUSTOM_WORK_KIND_NAME_RE.test(name) || name.length > CUSTOM_WORK_KIND_NAME_MAX) {
    throw new Error(
      `phoebe.config.ts \`${kindsAt}\` names illegal kind "${name}". ` +
        `Custom kind names are lowercase \`[a-z][a-z0-9-]*\`, at most ` +
        `${CUSTOM_WORK_KIND_NAME_MAX} characters.`,
    );
  }

  if (typeof entry === "string") {
    assertModulePath(at, entry);
    return;
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(
      `${at} must be an inline definition object, a module path string, or ` +
        `\`{ path, ...knobs, ...options }\` — got ${JSON.stringify(entry)}.`,
    );
  }
  if ("path" in entry || "module" in entry) {
    assertPathBlock(at, entry as Record<string, unknown>);
    validateKnobValues(entry as Record<string, unknown>, `${kindsAt}.${name}`);
    return;
  }
  if (DEFINITION_DISCRIMINANTS.some((member) => member in entry)) {
    return;
  }
  throw new Error(
    `phoebe.config.ts \`${kindsAt}\` names unknown work kind "${name}". A tuning block is ` +
      `only legal for a declared kind — use one of: ${WORK_KIND_NAMES.join(", ")}. To declare ` +
      `"${name}" as a custom kind, use a module path string, a \`{ path, ...knobs, ...options }\` ` +
      `block, or an inline definition.`,
  );
}

const DEFINITION_DISCRIMINANTS = ["fetch", "select", "run"] as const;

function assertModulePath(at: string, path: unknown): void {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new Error(`${at} must name a module path — got ${JSON.stringify(path)}.`);
  }
  if (path.startsWith(CATALOG_KIND_PREFIX)) {
    if (path.length === CATALOG_KIND_PREFIX.length) {
      throw new Error(
        `${at} names "${path}", which is the catalog prefix and nothing else — name a ` +
          `catalog kind, e.g. \`${CATALOG_KIND_PREFIX}kinds/sentry\`.`,
      );
    }
    return;
  }
  if (!path.startsWith("./") && !path.startsWith("../") && !isAbsolute(path)) {
    throw new Error(
      `${at} names module "${path}", which is a bare specifier. Kind modules load ` +
        `from the tenant checkout, where no \`node_modules\` is reachable — use a ` +
        `path starting with \`./\`, \`../\`, or \`/\` (resolved against the config ` +
        `file's directory), or \`${CATALOG_KIND_PREFIX}kinds/<name>\` for a kind the ` +
        `engine ships.`,
    );
  }
}

function assertPathBlock(at: string, entry: Record<string, unknown>): void {
  if (entry["module"] !== undefined) {
    throw new Error(
      `${at} declares \`module\`. The knob is named \`path\` (#465) — rename it ` +
        `(\`phoebe migrate\` does this).`,
    );
  }
  assertModulePath(at, entry["path"]);
  if (entry["options"] !== undefined) {
    throw new Error(
      `${at} declares \`options\`. The wrapper was retired (#465): a kind's options are ` +
        `the block's own root fields, beside \`path\` and the tuning knobs — move each ` +
        `\`options.<key>\` up one level (\`phoebe migrate\` does this).`,
    );
  }
}

const STEP_UP_FIELDS = ["provider", "model", "effort"] as const satisfies readonly (keyof StepUp)[];

function isStringOrAbsent(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/**
 * What is wrong with a `stepUps` value, as a sentence that opens with the path
 * of the list or the entry at fault, or `null` when it is well-formed. `at` is
 * the list's own path.
 */
export function stepUpsProblem(value: unknown, at: string): string | null {
  if (!Array.isArray(value)) {
    return `\`${at}\` must be a list of step-ups — got ${JSON.stringify(value)}.`;
  }
  for (const [index, entry] of (value as unknown[]).entries()) {
    const entryAt = `${at}[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return (
        `\`${entryAt}\` must be an object with any of ` +
        `${STEP_UP_FIELDS.map((field) => `\`${field}\``).join(", ")} — got ${JSON.stringify(entry)}.`
      );
    }
    const unknownField = Object.keys(entry).find(
      (field) => !(STEP_UP_FIELDS as readonly string[]).includes(field),
    );
    if (unknownField !== undefined) {
      return (
        `\`${entryAt}\` names unknown field "${unknownField}". A step-up holds only ` +
        `${STEP_UP_FIELDS.map((field) => `\`${field}\``).join(", ")}.`
      );
    }
    const problem = runSettingsProblem(entry as Record<string, unknown>, entryAt);
    if (problem !== null) return problem;
  }
  return null;
}

function runSettingsProblem(settings: Record<string, unknown>, at: string): string | null {
  const { provider, model, effort } = settings;
  if (provider !== undefined && !(PROVIDER_NAMES as readonly unknown[]).includes(provider)) {
    return (
      `\`${at}.provider\` must be one of ${PROVIDER_NAMES.join(", ")} ` +
      `(got ${JSON.stringify(provider)}).`
    );
  }
  if (!isStringOrAbsent(model)) {
    return `\`${at}.model\` must be a string — got ${JSON.stringify(model)}.`;
  }
  if (effort !== null && !isStringOrAbsent(effort)) {
    return `\`${at}.effort\` must be a string or null — got ${JSON.stringify(effort)}.`;
  }
  return null;
}

/**
 * The kinds that read `prScope`: the three janitors, whose shared
 * scan (src/work-kinds/pr-stack.ts) is where the field is applied. A custom kind
 * keyed by PRs reads no scope, since it lists its own PRs however it likes.
 */
export const PR_SCOPED_KINDS = ["conflicts", "checks", "reviews"] as const;

const PRE_REVIEW_FIELDS = [
  "provider",
  "model",
  "effort",
  "promptFile",
] as const satisfies readonly (keyof PreReviewOptions)[];

/**
 * What is wrong with a `preReview` value, as a sentence that opens with the path
 * at fault, or `null` when it is well-formed. `at` is the field's own path.
 */
export function preReviewProblem(value: unknown, at: string): string | null {
  if (typeof value === "boolean") return null;
  const fields = PRE_REVIEW_FIELDS.map((field) => `\`${field}\``).join(", ");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return (
      `\`${at}\` must be a boolean or an object with any of ${fields} — ` +
      `got ${JSON.stringify(value)}.`
    );
  }
  const unknownField = Object.keys(value).find(
    (field) => !(PRE_REVIEW_FIELDS as readonly string[]).includes(field),
  );
  if (unknownField !== undefined) {
    return `\`${at}\` names unknown field "${unknownField}". It holds only ${fields}.`;
  }
  const settings = value as Record<string, unknown>;
  const { promptFile } = settings;
  if (
    promptFile !== undefined &&
    (typeof promptFile !== "string" || promptFile.trim().length === 0)
  ) {
    return `\`${at}.promptFile\` must be a path string — got ${JSON.stringify(promptFile)}.`;
  }
  return runSettingsProblem(settings, at);
}

function validateKnobValues(block: Record<string, unknown>, at: string): void {
  const knobs = block as WorkKindOverride;
  if (
    knobs.promptFile !== undefined &&
    (typeof knobs.promptFile !== "string" || knobs.promptFile.trim().length === 0)
  ) {
    throw new Error(
      `phoebe.config.ts \`${at}.promptFile\` must be a path string — ` +
        `got ${JSON.stringify(knobs.promptFile)}.`,
    );
  }
  if (
    knobs.runTimeoutMs !== undefined &&
    (typeof knobs.runTimeoutMs !== "number" ||
      !Number.isFinite(knobs.runTimeoutMs) ||
      knobs.runTimeoutMs <= 0)
  ) {
    throw new Error(
      `phoebe.config.ts \`${at}.runTimeoutMs\` must be a positive number of ` +
        `milliseconds — got ${JSON.stringify(knobs.runTimeoutMs)}.`,
    );
  }
  if (knobs.pausable !== undefined && typeof knobs.pausable !== "boolean") {
    throw new Error(
      `phoebe.config.ts \`${at}.pausable\` must be a boolean — ` +
        `got ${JSON.stringify(knobs.pausable)}.`,
    );
  }
  if (knobs.disabled !== undefined && typeof knobs.disabled !== "boolean") {
    throw new Error(
      `phoebe.config.ts \`${at}.disabled\` must be a boolean — ` +
        `got ${JSON.stringify(knobs.disabled)}.`,
    );
  }
  if (knobs.prScope !== undefined) {
    assertPrScope(knobs.prScope, `${at}.prScope`);
  }
  if (knobs.stepUps !== undefined) {
    const problem = stepUpsProblem(knobs.stepUps, `${at}.stepUps`);
    if (problem !== null) throw new Error(`phoebe.config.ts ${problem}`);
  }
  if (knobs.preReview !== undefined) {
    const problem = preReviewProblem(knobs.preReview, `${at}.preReview`);
    if (problem !== null) throw new Error(`phoebe.config.ts ${problem}`);
  }
  const provider = knobs.provider;
  if (provider !== undefined && !(PROVIDER_NAMES as readonly string[]).includes(provider)) {
    throw new Error(
      `phoebe.config.ts \`${at}.provider\` must be one of ` +
        `${PROVIDER_NAMES.join(", ")} (got ${JSON.stringify(provider)}).`,
    );
  }
}

function validateWorkKindsField(
  workKinds: NonNullable<PhoebeUserConfig["workKinds"]>,
  at = "workKinds",
): void {
  if (typeof workKinds !== "object" || workKinds === null || Array.isArray(workKinds)) {
    throw new Error(
      `phoebe.config.ts \`${at}\` must be an object keyed by work kind ` +
        `(${WORK_KIND_NAMES.join(", ")}) — got ${JSON.stringify(workKinds)}.`,
    );
  }

  for (const [kind, block] of Object.entries(workKinds)) {
    if (kind === CUSTOM_WORK_KINDS_KEY) {
      throw new Error(
        `phoebe.config.ts \`${at}.custom\` was retired (#465): custom kinds are declared ` +
          `directly under \`${at}\`, beside the built-ins' tuning blocks. Move each ` +
          `\`${at}.custom.<name>\` entry up one level (\`phoebe migrate\` does this), and fold ` +
          `any sibling tuning block for a custom kind into its \`{ path, ... }\` block.`,
      );
    }
    if (!(WORK_KIND_NAMES as readonly string[]).includes(kind)) {
      validateCustomKindEntry(kind, block as CustomKindEntry, at);
      continue;
    }
    if (typeof block === "string") {
      assertModulePath(`phoebe.config.ts \`${at}.${kind}\``, block);
      continue;
    }
    if (typeof block !== "object" || block === null || Array.isArray(block)) {
      throw new Error(
        `phoebe.config.ts \`${at}.${kind}\` must be a module path string or an object with ` +
          `optional ${WORK_KIND_KNOBS.map((knob) => `\`${knob}\``).join(", ")}, \`path\` — ` +
          `got ${JSON.stringify(block)}.`,
      );
    }
    if ("path" in block || "module" in block) {
      assertPathBlock(`phoebe.config.ts \`${at}.${kind}\``, block as Record<string, unknown>);
    } else {
      for (const knob of Object.keys(block)) {
        if (!(WORK_KIND_KNOBS as readonly string[]).includes(knob)) {
          throw new Error(
            `phoebe.config.ts \`${at}.${kind}\` names unknown knob "${knob}". ` +
              `Each block holds only ${WORK_KIND_KNOBS.map((k) => `\`${k}\``).join(", ")}, ` +
              `\`path\` — options are only read by a replacement \`path\` module.`,
          );
        }
      }
    }
    validateKnobValues(block as Record<string, unknown>, `${at}.${kind}`);
    if (
      (PR_SCOPED_KINDS as readonly string[]).includes(kind) &&
      (block as WorkKindOverride).preReview !== undefined
    ) {
      throw new Error(
        `phoebe.config.ts \`${at}.${kind}.preReview\` cannot be set: the ${kind} kind works on ` +
          `pull requests that are already open. Only a kind that opens one from an issue takes ` +
          `\`preReview\`.`,
      );
    }
  }
}

function validateDeploymentField(deployment: DeploymentField): void {
  if (typeof deployment !== "object" || deployment === null || Array.isArray(deployment)) {
    throw new Error(
      `phoebe.config.ts \`deployment\` must be an object with \`startCommand\` and ` +
        `\`stopCommand\` (got ${JSON.stringify(deployment)}).`,
    );
  }
  for (const { key, min, integer } of HOST_KNOB_SHAPES) {
    const value = deployment[key];
    if (value === undefined) continue;
    const ok =
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= min &&
      (!integer || Number.isInteger(value));
    if (!ok) {
      throw new Error(
        `phoebe.config.ts \`deployment.${key}\` must be ` +
          `${integer ? "an integer" : "a number"} ≥ ${min} (got ${JSON.stringify(value)}).`,
      );
    }
  }
  if (deployment.containers !== undefined) {
    const problem = containersProblem(deployment.containers);
    if (problem !== null) throw new Error(problem);
  }
  const isBlank = (value: unknown): boolean =>
    typeof value !== "string" || value.trim().length === 0;
  const declaresLifecycle = (["startCommand", "stopCommand", "stopNowCommand"] as const).some(
    (key) => deployment[key] !== undefined,
  );
  const declaresKnob =
    deployment.containers !== undefined ||
    HOST_KNOB_SHAPES.some(({ key }) => deployment[key] !== undefined);
  if (!declaresLifecycle && declaresKnob) return;
  const missing = (["startCommand", "stopCommand"] as const).filter((key) =>
    isBlank(deployment[key]),
  );
  if (missing.length > 0) {
    const named = missing.map((key) => `\`${key}\``).join(" and ");
    throw new Error(
      `phoebe.config.ts \`deployment\` requires non-empty ${named} — both are required ` +
        `together (got ${JSON.stringify(deployment)}).`,
    );
  }
  if (deployment.stopNowCommand !== undefined && isBlank(deployment.stopNowCommand)) {
    throw new Error(
      `phoebe.config.ts \`deployment.stopNowCommand\` must be a non-empty command when ` +
        `present — omit it to have \`phoebe stop --now\` fall back to \`stopCommand\` ` +
        `(got ${JSON.stringify(deployment.stopNowCommand)}).`,
    );
  }
}

const CONFIG_DIR_REFUSALS: Record<ConfigDirProblem, string> = {
  blank: "must be a non-empty relative path",
  absolute: "must be relative to the config's directory, not absolute",
  escapes: 'must stay within the tenant directory — no ".." segments',
};

function validateConfigDir(configDir: NonNullable<PhoebeUserConfig["configDir"]>): void {
  const problem = configDirProblem(configDir);
  if (problem === null) return;
  throw new Error(
    `phoebe.config.ts \`configDir\` ${CONFIG_DIR_REFUSALS[problem]} ` +
      `(got ${JSON.stringify(configDir)}).`,
  );
}

/**
 * Merge a user config with `CONFIG_DEFAULTS` and return the fully-populated
 * shape the engine runs against. Nested records are shallow-merged so partial
 * overrides (one prompt file, one provider's env var, etc.) work as expected.
 *
 * `paths` is *derived*, not merged: it comes from `repoSlug` and the deployment
 * data base (`opts.dataBase`, default `/data/repos`; the CLI threads
 * `PHOEBE_DATA_DIR` through — see src/paths.ts, #58/#62), so a tenant's on-disk
 * layout is a function of its slug and can never drift from it.
 */
export function resolveConfig(
  user: PhoebeUserConfig,
  opts: { dataBase?: string } = {},
): PhoebeConfig {
  validateUserConfig(user);
  return {
    repoSlug: user.repoSlug,
    repoUrl: user.repoUrl,
    installCommand: user.installCommand,
    checkCommand: user.checkCommand,
    testCommand: user.testCommand,
    defaultBranch: user.defaultBranch ?? CONFIG_DEFAULTS.defaultBranch,
    branchPrefix: user.branchPrefix ?? CONFIG_DEFAULTS.branchPrefix,
    readyLabel: user.readyLabel ?? CONFIG_DEFAULTS.readyLabel,
    researchLabel: user.researchLabel ?? CONFIG_DEFAULTS.researchLabel,
    processingLabel: user.processingLabel ?? CONFIG_DEFAULTS.processingLabel,
    mergedLabel: user.mergedLabel ?? CONFIG_DEFAULTS.mergedLabel,
    featureLabel: user.featureLabel ?? CONFIG_DEFAULTS.featureLabel,
    prScope: user.prScope ?? CONFIG_DEFAULTS.prScope,
    draftPrs: user.draftPrs ?? CONFIG_DEFAULTS.draftPrs,
    prOptOutLabel: user.prOptOutLabel ?? CONFIG_DEFAULTS.prOptOutLabel,
    readyCommand: user.readyCommand ?? CONFIG_DEFAULTS.readyCommand,
    blockedByPattern: user.blockedByPattern ?? CONFIG_DEFAULTS.blockedByPattern,
    partOfPattern: user.partOfPattern ?? CONFIG_DEFAULTS.partOfPattern,
    reviewsSuccessHeading: user.reviewsSuccessHeading ?? CONFIG_DEFAULTS.reviewsSuccessHeading,
    promptFiles: { ...CONFIG_DEFAULTS.promptFiles, ...user.promptFiles },
    workOrder: user.workOrder ?? CONFIG_DEFAULTS.workOrder,
    defaultProvider: user.defaultProvider ?? CONFIG_DEFAULTS.defaultProvider,
    defaultModels: { ...CONFIG_DEFAULTS.defaultModels, ...user.defaultModels },
    defaultEfforts: { ...CONFIG_DEFAULTS.defaultEfforts, ...user.defaultEfforts },
    ...(user.model !== undefined ? { model: user.model } : {}),
    ...(user.effort !== undefined ? { effort: user.effort } : {}),
    workKinds: { ...CONFIG_DEFAULTS.workKinds, ...user.workKinds },
    pipelines: resolvePipelines(user),
    providerEnv: { ...CONFIG_DEFAULTS.providerEnv, ...user.providerEnv },
    runTimeoutMs: user.runTimeoutMs ?? CONFIG_DEFAULTS.runTimeoutMs,
    maxUnproductiveRuns:
      user.maxUnproductiveRuns ?? user.maxUnitTimeouts ?? CONFIG_DEFAULTS.maxUnproductiveRuns,
    maxQuestionsPerUnit: user.maxQuestionsPerUnit ?? CONFIG_DEFAULTS.maxQuestionsPerUnit,
    maxPauseAge: user.maxPauseAge ?? CONFIG_DEFAULTS.maxPauseAge,
    pauseAnswerAuthors: user.pauseAnswerAuthors ?? CONFIG_DEFAULTS.pauseAnswerAuthors,
    creditIssueAuthor: user.creditIssueAuthor ?? CONFIG_DEFAULTS.creditIssueAuthor,
    featureBranchCatchUp: user.featureBranchCatchUp ?? CONFIG_DEFAULTS.featureBranchCatchUp,
    clearErrorsOnStart: user.clearErrorsOnStart ?? CONFIG_DEFAULTS.clearErrorsOnStart,
    legacyAgentGitHubToken: user.legacyAgentGitHubToken === true,
    disabled: user.disabled ?? CONFIG_DEFAULTS.disabled,
    ...spendOf(user),
    ...riskOf(user),
    ...(user.notice !== undefined ? { notice: resolveNotice(user.notice) } : {}),
    ...(user.container !== undefined ? { container: user.container } : {}),
    paths: derivePaths(user.repoSlug, opts.dataBase),
  };
}

function riskOf({ risk }: PhoebeUserConfig): { risk?: RiskRules } {
  if (risk === undefined) return {};
  const { high = [], low = [], lowMaxLines = DEFAULT_LOW_MAX_LINES } = risk;
  return { risk: { high, low, lowMaxLines } };
}

function spendOf(user: PhoebeUserConfig): { spend?: SpendField } {
  const spend = normalizeSpendField(user.spend);
  return spend === undefined ? {} : { spend };
}
