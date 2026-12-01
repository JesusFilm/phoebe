import { workKindOverride, type PrScope, type WorkKindsField } from "./config-schema.ts";
import { kindEnvNames, readEnv, settingAt } from "./settings-catalogue.ts";

const PR_SCOPE_SETTING = settingAt("prScope");

/**
 * The kinds that read `prScope`: the three janitors, whose shared
 * scan (src/work-kinds/pr-stack.ts) is where the field is applied. A custom kind
 * keyed by PRs reads no scope, since it lists its own PRs however it likes.
 */
export const PR_SCOPED_KINDS = ["conflicts", "checks", "reviews"] as const;

const PR_SCOPE_ENV_VALUES: readonly string[] = PR_SCOPE_SETTING.values ?? [];

/**
 * The prefixes a scope admits, with `"phoebe"` desugared against
 * `branchPrefix`. `null` is `"all"` — no prefix bounds it.
 */
export function admittedPrefixes(scope: PrScope, branchPrefix: string): readonly string[] | null {
  if (scope === "all") return null;
  if (scope === "phoebe") return [branchPrefix];
  return scope;
}

/** Whether `branch` is one this scope admits, matched the way `branchPrefix` matches. */
export function prScopeAdmits(scope: PrScope, branchPrefix: string, branch: string): boolean {
  const prefixes = admittedPrefixes(scope, branchPrefix);
  if (prefixes === null) return true;
  return prefixes.some((prefix) => branch.startsWith(prefix));
}

/**
 * One kind's `prScope`, on the ladder the other per-kind knobs use:
 *
 *   1. per-kind env    (`PHOEBE_CHECKS_PR_SCOPE`, enum-only)
 *   2. per-kind config (`kinds.checks.prScope`)
 *   3. the tenant's    `prScope` — which `PHOEBE_PR_SCOPE` has already written
 *      onto, since that leaf is an overlay setting
 *
 * A per-kind env value that is neither `phoebe` nor `all` throws, naming the
 * variable — the answer `PHOEBE_PR_SCOPE` gets from the overlay and an unknown
 * `PHOEBE_<KIND>_PROVIDER` gets from `selectProviderForKind`. Asking the next
 * rung instead would run the engine on a scope `phoebe config` does not show,
 * since that view reports the variable as set. The client resolves the listing
 * scope as it is built, so the throw lands at startup rather than mid-cycle.
 */
export function resolvePrScopeForKind(opts: {
  kind: string;
  env: NodeJS.ProcessEnv;
  workKinds: WorkKindsField;
  configValue: PrScope;
}): PrScope {
  const read = readEnv(opts.env, kindEnvNames(PR_SCOPE_SETTING, opts.kind));
  if (read !== undefined) {
    if (!PR_SCOPE_ENV_VALUES.includes(read.value)) {
      throw new Error(
        `${read.via} must be one of ${PR_SCOPE_ENV_VALUES.join(", ")} (got "${read.value}"). ` +
          `A list of branch prefixes is a config-file value.`,
      );
    }
    return read.value as PrScope;
  }
  return workKindOverride(opts.workKinds, opts.kind)?.prScope ?? opts.configValue;
}

/**
 * The narrowest scope that admits everything `scopes` do, together — the one
 * the shared PR listing filters on.
 *
 * `"all"` anywhere wins outright: a kind that scans every PR makes the listing
 * every PR. Otherwise the prefixes are unioned, each scope desugared against
 * `branchPrefix` first, so a tenant on `"phoebe"` with `checks` on
 * `["renovate/"]` lists both and lets the janitors sort it out.
 */
export function widestPrScope(scopes: readonly PrScope[], branchPrefix: string): PrScope {
  const prefixes = new Set<string>();
  for (const scope of scopes) {
    const admitted = admittedPrefixes(scope, branchPrefix);
    if (admitted === null) return "all";
    for (const prefix of admitted) prefixes.add(prefix);
  }
  return [...prefixes];
}
