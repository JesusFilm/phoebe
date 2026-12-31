import { createHash } from "node:crypto";

import { isSet } from "./credential-arm.ts";
import { gitIdentityEnv, type GitIdentity } from "./git-identity.ts";
import { type MintedCredentials } from "./tenants.ts";
import { deploymentGlobalEnvNames } from "../src/settings-catalogue.ts";
import { withRunnerEnv } from "../src/tenant-keys.ts";

/**
 * Hardcoded base allowlist: process essentials plus the deployment-global git
 * identity every tenant shares. Not secrets, and not per-tenant.
 */
export const ENGINE_CHILD_BASE_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

/**
 * Deployment-global `PHOEBE_*` knobs the engine reads that are safe to share
 * across every tenant — the settings catalogue's own answer (#530), so the list
 * tracks the catalogue instead of drifting behind it. Deliberately excludes the
 * tenant-identity settings (`PHOEBE_REPO_SLUG`, `PHOEBE_INSTALL_COMMAND`, the
 * label names): each tenant loads its own `phoebe.config.ts`, so one global
 * value would corrupt every tenant identically. See `deploymentGlobalEnvNames`.
 */
export const ENGINE_CHILD_DEPLOYMENT_KNOBS = [
  ...deploymentGlobalEnvNames(),
  "PHOEBE_DATA_DIR",
  "PHOEBE_DEPLOYMENT_NAME",
] as const;

/**
 * Parse a `.env` file's contents into a plain record. Minimal by design — the
 * supervisor only needs `KEY=VALUE` for a tenant's `GH_TOKEN` + provider key:
 * blank lines and `#` comments are skipped, an optional `export ` prefix and
 * surrounding single/double quotes are stripped, and `=` inside a value is
 * preserved. No interpolation, no multiline values.
 */
export function parseDotenv(contents: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of contents.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice("export ".length) : line;
    const eq = withoutExport.indexOf("=");
    if (eq === -1) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (key.length === 0) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * The reconcile identity of one tenant's `.env` *contents*, minus `GH_TOKEN`'s
 * value — the `.env` half of the fleet's tenant fingerprint (#205).
 *
 * Every other `.env` value is frozen into the child env at spawn by
 * {@link buildEngineChildEnv}, so editing one must keep relaunching the child —
 * the relaunch is the only delivery those values have. `GH_TOKEN`'s *value*
 * alone is excluded: nothing in the engine caches it (gh, git, and the
 * agent-env builder all read `process.env` live), and the supervisor's
 * credential lease hands the current value to the running child per request.
 * Counting it here would spend a full drain-and-respawn on a rotation the
 * lease already delivers in place.
 *
 * The token's *presence* is still counted. The lease can deliver a new value
 * but not an absence — its null answer means "keep what you have" — so
 * removing (or blanking) the token must land on the relaunch axis: the
 * respawned child's scrubbed env then genuinely lacks it, and a PAT the
 * operator deleted stops being used. A blank `GH_TOKEN=` counts as absent,
 * matching the arm resolver's and the lease handler's `isSet` reading.
 *
 * Digests the *parsed* env (sorted keys), not the bytes, so reordering lines or
 * editing comments is as invisible to reconcile as it is to the child.
 *
 * `hidden` narrows it to what one pipeline would actually hold: pass the keys the
 * subtractive scrub removes for that pipeline and the digest stops moving for
 * rotations that pipeline cannot see. Empty — the tenant-wide reading — is every
 * key, which is what the tenant fingerprint wants.
 *
 * `store` is the tenant secret store (#504), folded in over the file exactly as
 * {@link buildEngineChildEnv} overlays it. That is what gives a console-set
 * provider key the relaunch it needs: the store has no live channel either, so
 * setting one has to move this digest. `GH_TOKEN` keeps its one exemption on
 * both tiers, so a rotation through the store is delivered by the lease and
 * costs no drain, while setting or clearing it still relaunches.
 */
export function envReconcileDigest(
  contents: string,
  hidden: readonly string[] = [],
  store: Readonly<Record<string, string>> = {},
): string {
  const parsed = parseDotenv(contents);
  for (const [key, value] of Object.entries(store)) {
    if (value !== "") parsed[key] = value;
  }
  const hasToken = isSet(parsed["GH_TOKEN"]);
  delete parsed["GH_TOKEN"];
  for (const key of hidden) delete parsed[key];
  const hash = createHash("sha256");
  hash.update(hasToken ? "token" : "no-token");
  hash.update("\0");
  for (const key of Object.keys(parsed).sort()) {
    hash.update(key);
    hash.update("\0");
    hash.update(parsed[key]!);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Runtime allowlist for keys copied from `mintedEnv` into the child env.
 * Mirrors the fields of {@link MintedCredentials} — the type is the
 * compile-time barrier; this set is the runtime one (defense in depth).
 */
export const MINTED_ENV_ALLOWED_KEYS: ReadonlySet<keyof MintedCredentials> = new Set([
  "GH_TOKEN",
  "PHOEBE_GH_LOGIN",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

/**
 * Build a scrubbed, tenant-only env for one engine child. Deny-by-default: start
 * empty, copy the allowlisted base + deployment knobs from `base` (the
 * supervisor's `process.env`), then overlay the supervisor-minted credentials
 * (GH_TOKEN from an App installation token, PHOEBE_GH_LOGIN, fallback git
 * identity), then overlay tenant T's parsed `.env`. Because `base`'s `GH_TOKEN`
 * is not on either allowlist, the only `GH_TOKEN` a child can hold is the one
 * its tenant explicitly carries or the supervisor minted for it. App credential
 * keys (GH_APP_*) are structurally absent — simply never on any list.
 *
 * Layer order (later wins):
 *   1. allowlisted base + deployment knobs  (PATH, HOME, PHOEBE_*, …)
 *   2. mintedEnv  (GH_TOKEN, PHOEBE_GH_LOGIN, git identity from App minting)
 *   3. configIdentity  (the tenant config's `gitIdentity`, #199)
 *   4. tenantEnv  (tenant's parsed .env)
 *   5. secretStore  (the tenant secret store — the top tier, #504)
 *   6. scrubKeys  (subtracted: keys a sibling pipeline declared and this one did not)
 *   7. runner  (this tenant's key to its own container, which no layer above can set)
 */
export function buildEngineChildEnv(opts: {
  base: Record<string, string | undefined>;
  tenantEnv: Record<string, string>;
  mintedEnv?: MintedCredentials | Record<string, string>;
  configIdentity?: GitIdentity | null;
  scrubKeys?: readonly string[];
  secretStore?: Readonly<Record<string, string>>;
  runner?: { readonly secret: string | null; readonly slug: string | null };
}): Record<string, string> {
  const { runner = { secret: null, slug: null } } = opts;
  const { base, tenantEnv, mintedEnv, configIdentity, scrubKeys = [], secretStore = {} } = opts;
  const env: Record<string, string> = {};
  for (const key of [...ENGINE_CHILD_BASE_KEYS, ...ENGINE_CHILD_DEPLOYMENT_KNOBS]) {
    const value = base[key];
    if (value !== undefined && value !== "") {
      env[key] = value;
    }
  }
  if (mintedEnv) {
    for (const [key, value] of Object.entries(mintedEnv)) {
      if ((MINTED_ENV_ALLOWED_KEYS as ReadonlySet<string>).has(key) && value !== "")
        env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(gitIdentityEnv(configIdentity))) {
    if (value !== "") env[key] = value;
  }
  for (const [key, value] of Object.entries(tenantEnv)) {
    if (value !== "") env[key] = value;
  }
  for (const [key, value] of Object.entries(secretStore)) {
    if (value !== "") env[key] = value;
  }
  const deploymentName = base.PHOEBE_DEPLOYMENT_NAME;
  if (deploymentName !== undefined && deploymentName !== "") {
    env.PHOEBE_DEPLOYMENT_NAME = deploymentName;
  } else {
    delete env.PHOEBE_DEPLOYMENT_NAME;
  }
  for (const key of scrubKeys) delete env[key];
  return withRunnerEnv(env, runner);
}
