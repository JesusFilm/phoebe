import { DEPENDENCY_SECURITY_OPTION_DEFAULTS } from "../../kinds/dependency-security/options.ts";
import { DEPENDENCY_UPDATES_OPTION_DEFAULTS } from "../../kinds/dependency-updates/options.ts";
import { RENOVATE_SOURCE_NAME } from "../../kinds/dependencies/sources/renovate.ts";
import { CATALOG_KIND_PREFIX, type PhoebeConfig } from "../config-schema.ts";

const SOURCES_BY_DEFAULT = new Map<string, readonly string[]>([
  [`${CATALOG_KIND_PREFIX}kinds/dependency-updates`, DEPENDENCY_UPDATES_OPTION_DEFAULTS.sources],
  [`${CATALOG_KIND_PREFIX}kinds/dependency-security`, DEPENDENCY_SECURITY_OPTION_DEFAULTS.sources],
]);

/** Whether the kind that `config` declares as `name` runs Renovate, as a dependency kind can. */
export function runsRenovate(name: string, config: Pick<PhoebeConfig, "workKinds">): boolean {
  const entry: unknown = config.workKinds[name];
  const { path, sources } = (typeof entry === "string" ? { path: entry } : (entry ?? {})) as {
    path?: unknown;
    sources?: unknown;
  };
  const byDefault = SOURCES_BY_DEFAULT.get(String(path));
  if (byDefault === undefined) return false;
  return (Array.isArray(sources) ? sources : byDefault).includes(RENOVATE_SOURCE_NAME);
}
