import { reservedProviderKeyNames } from "../agent-env.ts";
import {
  isWorkKindName,
  registeredKindNames,
  workKindOverride,
  type PhoebeConfig,
  type WorkKindName,
} from "../config-schema.ts";
import { assertNoEnvNameCollisions } from "../settings-catalogue.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";
import { assertTakesPreReview, validateWorkKindDefinition } from "./validate.ts";
import { conflictsKind } from "./conflicts.ts";
import { checksKind } from "./checks.ts";
import { reviewsKind } from "./reviews.ts";
import { issuesKind } from "./issues.ts";
import { researchKind } from "./research.ts";

/**
 * One registered kind: the (type-erased) definition plus the tenant's
 * `options` payload for it — extra fields from a `{ module, options }` wrapper
 * entry, `undefined` for built-ins and the other declaration arms.
 */
export type RegisteredWorkKind = {
  definition: AnyWorkKindDefinition;
  options: unknown;
};

export type WorkKindRegistry = ReadonlyMap<string, RegisteredWorkKind>;

/** A custom kind as the loader hands it to registry assembly. */
export type LoadedCustomKind = {
  name: string;
  definition: AnyWorkKindDefinition;
  options: unknown;
};

/**
 * The built-in modules export factories, invoked at boot registration so a
 * definition can bake config-flavored values (nouns, prompt paths) in — and
 * stay invisible post-registration, which is what keeps the invariant.
 */
export const BUILT_IN_WORK_KIND_FACTORIES: Record<
  WorkKindName,
  (config: PhoebeConfig) => AnyWorkKindDefinition
> = {
  conflicts: conflictsKind,
  checks: checksKind,
  reviews: reviewsKind,
  issues: issuesKind,
  research: researchKind,
};

/**
 * Assemble the registry: built-ins first, then the tenant's custom kinds.
 * Every definition — built-in, custom, or a built-in's replacement — passes
 * the same validation. A loaded kind bearing a built-in name is that
 * built-in's declared replacement module (#465): it takes the shipped
 * factory's slot, and the name's tuning knobs keep applying to it.
 */
export function buildRegistry(
  config: PhoebeConfig,
  customs: readonly LoadedCustomKind[] = [],
): WorkKindRegistry {
  const registry = new Map<string, RegisteredWorkKind>();
  const providerKeys = reservedProviderKeyNames(config);

  const withDeclaredPrompt = (
    name: string,
    definition: AnyWorkKindDefinition,
  ): AnyWorkKindDefinition => {
    const declared = workKindOverride(config.workKinds, name)?.promptFile;
    return declared === undefined ? definition : { ...definition, promptFile: declared };
  };

  const registerBuiltIn = (
    name: WorkKindName,
    replacement: LoadedCustomKind | undefined,
  ): RegisteredWorkKind => {
    const at = replacement === undefined ? `built-in work kind "${name}"` : `kinds.${name}`;
    const definition = validateWorkKindDefinition(
      replacement?.definition ?? BUILT_IN_WORK_KIND_FACTORIES[name](config),
      at,
      providerKeys,
    );
    if (definition.name !== name) {
      throw new Error(`${at}: its definition names itself "${definition.name}", not "${name}".`);
    }
    return { definition: withDeclaredPrompt(name, definition), options: replacement?.options };
  };

  const registerCustom = (custom: LoadedCustomKind): RegisteredWorkKind => {
    const at = `kinds.${custom.name}`;
    const definition = validateWorkKindDefinition(custom.definition, at, providerKeys);
    if (definition.name !== custom.name) {
      throw new Error(
        `${at}: the definition's \`name\` ("${definition.name}") must match its declaration key.`,
      );
    }
    return { definition: withDeclaredPrompt(custom.name, definition), options: custom.options };
  };

  const assertBlockFits = (name: string, definition: AnyWorkKindDefinition): void => {
    if (workKindOverride(config.workKinds, name)?.preReview === undefined) return;
    assertTakesPreReview(definition, `kinds.${name}`);
  };

  const loaded = new Map(customs.map((custom) => [custom.name, custom]));
  for (const name of registeredKindNames([...loaded.keys()])) {
    const custom = loaded.get(name);
    if (isWorkKindName(name)) registry.set(name, registerBuiltIn(name, custom));
    else if (custom !== undefined) registry.set(name, registerCustom(custom));
  }

  for (const [name, { definition }] of registry) assertBlockFits(name, definition);
  assertNoEnvNameCollisions([...registry.keys()]);

  return registry;
}
