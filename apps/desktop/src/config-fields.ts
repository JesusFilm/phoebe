import type { ConfigFieldFacts } from "phoebe-agent/contracts";
import { DEFAULT_ENGINE_REPO } from "../../../bootstrap/engine-source.ts";
import { editConfigGetFieldAt } from "../../../src/config-handle.ts";
import { CONFIG_DEFAULTS } from "../../../src/config-schema.ts";
import { SETTINGS } from "../../../src/settings-catalogue.ts";

/** Which config this is: a workspace's root, one of its children, or a solo install's. */
export type ConfigRole = "workspace" | "tenant" | "solo";

type Row = Pick<
  ConfigFieldFacts,
  | "path"
  | "scope"
  | "type"
  | "values"
  | "suggestions"
  | "env"
  | "locked"
  | "via"
  | "listAlternative"
> & {
  fallback?: string | number | boolean;
  prefillFrom?: string;
  computedWithBlock?: true;
};

const SUGGESTIONS: Readonly<Record<string, readonly string[]>> = {
  model: [...new Set(Object.values(CONFIG_DEFAULTS.defaultModels))],
  effort: ["low", "medium", "high", "xhigh", "max"],
  defaultBranch: ["main", "master", "develop"],
};

/**
 * The leaves of the closed `engine` block the companion writes with `config
 * set` (verb-dispatch.ts). The ref is not one: it goes through `upgrade`.
 */
export const LOCAL_OPEN_PATHS: readonly string[] = ["engine.source", "engine.repo"];

const FLEET_LOCK = "The fleet declaration is a git edit.";

const DEPLOYMENT_ROWS: readonly Row[] = [
  {
    path: "engine.source",
    scope: "deployment",
    type: "enum",
    values: ["github", "local"],
    fallback: "github",
  },
  {
    path: "engine.repo",
    scope: "deployment",
    type: "string",
    suggestions: [DEFAULT_ENGINE_REPO],
    fallback: DEFAULT_ENGINE_REPO,
  },
  { path: "engine.ref", scope: "deployment", type: "string", fallback: "main", via: "upgrade" },
  { path: "reporting.maintainers", scope: "deployment", type: "boolean", fallback: false },
  { path: "reporting.dsn", scope: "deployment", type: "string" },
  { path: "reporting.includeRef", scope: "deployment", type: "boolean", fallback: false },
];

const FLEET_ROWS: readonly Row[] = [
  {
    path: "workspace.depth",
    scope: "deployment",
    type: "integer",
    fallback: 1,
    locked: FLEET_LOCK,
  },
  { path: "workspace.tenants", scope: "deployment", type: "string", locked: FLEET_LOCK },
];

const TENANT_ROWS: readonly Row[] = SETTINGS.filter(
  (setting) => setting.envOnly !== true && setting.kindOnly !== true && !setting.path.includes("."),
).map((setting) => {
  const fallback = (CONFIG_DEFAULTS as Record<string, unknown>)[setting.path];
  return {
    path: setting.path,
    scope: "tenant" as const,
    type: setting.type,
    env: setting.env,
    ...(setting.values === undefined ? {} : { values: setting.values }),
    ...(setting.listAlternative === undefined ? {} : { listAlternative: setting.listAlternative }),
    ...(setting.listPrefillFrom === undefined ? {} : { prefillFrom: setting.listPrefillFrom }),
    ...(SUGGESTIONS[setting.path] === undefined ? {} : { suggestions: SUGGESTIONS[setting.path] }),
    ...(typeof fallback === "string" ||
    typeof fallback === "number" ||
    typeof fallback === "boolean"
      ? { fallback }
      : {}),
  };
});

const PROVIDER_ENV_ROWS: readonly Row[] = Object.entries(CONFIG_DEFAULTS.providerEnv).map(
  ([provider, key]) => ({
    path: `providerEnv.${provider}`,
    scope: "tenant" as const,
    type: "string" as const,
    locked: "Which env var a provider's key is read from is a config-file edit.",
    fallback: key,
    computedWithBlock: true as const,
  }),
);

function listPrefillOf(source: string, prefillFrom: string): readonly string[] {
  const read = editConfigGetFieldAt(source, prefillFrom.split("."));
  const value =
    read.ok && read.found
      ? read.literal
      : (CONFIG_DEFAULTS as Record<string, unknown>)[prefillFrom];
  return typeof value === "string" && value !== "" ? [value] : [];
}

const ROWS: Record<ConfigRole, readonly Row[]> = {
  workspace: [...DEPLOYMENT_ROWS, ...FLEET_ROWS],
  tenant: [...TENANT_ROWS, ...PROVIDER_ENV_ROWS],
  solo: [...DEPLOYMENT_ROWS, ...TENANT_ROWS, ...PROVIDER_ENV_ROWS],
};

/**
 * Every row this config's form has, with what `source` says about each. Empty
 * when the config will not parse: a form over a file nobody could read would
 * be a form of guesses, and the file view is still there.
 *
 * A locked row the file does not set is left out. There is nothing to show and
 * nothing to change, so it would be a row about a field that is not there.
 */
export function configFieldsOf(
  source: string,
  role: ConfigRole,
  offer: { engineRefs?: readonly string[] } = {},
): ConfigFieldFacts[] {
  const fields: ConfigFieldFacts[] = [];
  const engineRefs = offer.engineRefs ?? ["main"];
  for (const { fallback, prefillFrom, computedWithBlock, ...declared } of ROWS[role]) {
    const withRefs =
      declared.path === "engine.ref" ? { ...declared, suggestions: engineRefs } : declared;
    const row =
      prefillFrom === undefined
        ? withRefs
        : { ...withRefs, listPrefill: listPrefillOf(source, prefillFrom) };
    const read = editConfigGetFieldAt(source, row.path.split("."));
    if (!read.ok) {
      if (!row.path.includes(".")) return [];
      const block = computedWithBlock
        ? editConfigGetFieldAt(source, [row.path.split(".")[0]!])
        : null;
      if (block?.ok === true && block.found) {
        fields.push({
          ...row,
          state: "computed",
          raw: block.raw,
          ...(fallback === undefined ? {} : { default: fallback }),
        });
      }
      continue;
    }
    if (!read.found && row.locked !== undefined) continue;
    fields.push({
      ...row,
      ...(!read.found
        ? { state: "unset" as const }
        : read.literal === undefined
          ? { state: "computed" as const, raw: read.raw }
          : { state: "set" as const, value: read.literal }),
      ...(fallback === undefined ? {} : { default: fallback }),
    });
  }
  return fields;
}
