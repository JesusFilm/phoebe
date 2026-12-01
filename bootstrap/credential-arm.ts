import { GH_APP_ID_KEY } from "./github-app.ts";

import type { CredentialArm } from "../src/contracts/credential-arm.ts";

export type { CredentialArm } from "../src/contracts/credential-arm.ts";

/**
 * Whether a credential value counts as present: non-null and not whitespace.
 * Shared with the lease handler (credential-ipc.ts) so "does this tenant carry
 * an explicit token" is one predicate everywhere, not a mirror kept by prose.
 */
export function isSet(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve the credential arm in force for one tenant.
 *
 * @param env The tenant's own environment — its parsed `.env` in workspace
 *   mode, or the ambient env for a solo deployment (where the root *is* the
 *   tenant). A non-empty `GH_TOKEN` here selects `pat` and always wins.
 * @param deploymentEnv The supervisor's environment, which is where the App
 *   key lives. Defaults to `env` for solo, where the two are the same env.
 */
export function resolveCredentialArm(
  env: Record<string, string | undefined>,
  deploymentEnv: Record<string, string | undefined> = env,
): CredentialArm {
  if (isSet(env["GH_TOKEN"])) return "pat";
  return isSet(deploymentEnv[GH_APP_ID_KEY]) ? "app" : "pat";
}
