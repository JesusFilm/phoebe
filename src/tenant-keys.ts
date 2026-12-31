import { createHash, createHmac, randomBytes } from "node:crypto";

/** Holds the deployment secret, in the deployment's `.env` and in the orchestrator's environment. */
export const CONTAINER_SECRET_ENV = "PHOEBE_CONTAINER_SECRET";
/** Holds one tenant's key, for that tenant's runner and its engine. */
export const RUNNER_KEY_ENV = "PHOEBE_RUNNER_KEY";
/** Names the host where an engine finds its tenant's runner. */
export const RUNNER_HOST_ENV = "PHOEBE_RUNNER_HOST";

const SECRET = /^[0-9a-f]{64}$/i;
const READABLE_NAME_LENGTH = 40;

type Env = Record<string, string | undefined>;

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A fresh deployment secret, which every tenant's key is worked out from. */
export function newContainerSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Whether `text` can be a deployment secret. */
export function isContainerSecret(text: string): boolean {
  return SECRET.test(text);
}

/** Tells one deployment secret from another without giving it away. */
export function containerSecretId(secret: string): string {
  return digest(`phoebe container secret ${secret}`).slice(0, 12);
}

/** The key that a tenant's runner and engine share. */
export function runnerKeyOf(secret: string, slug: string): string {
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update(`phoebe runner key ${slug.toLowerCase()}`)
    .digest("hex");
}

/**
 * The name of a tenant's Compose service, which is also the name its container
 * answers to on its network. It fits in one DNS label, and two tenants never
 * share one.
 */
export function tenantServiceName(slug: string): string {
  const lower = slug.toLowerCase();
  const readable = lower
    .replaceAll(/[^a-z0-9]+/g, "-")
    .slice(0, READABLE_NAME_LENGTH)
    .replaceAll(/^-|-$/g, "");
  return `tenant-${readable}-${digest(lower).slice(0, 8)}`;
}

/** Take the deployment secret out of `env`, so that no process started from it inherits it. */
export function takeContainerSecret(env: Env): string | null {
  const secret = env[CONTAINER_SECRET_ENV];
  delete env[CONTAINER_SECRET_ENV];
  return secret !== undefined && isContainerSecret(secret) ? secret : null;
}

/**
 * `env` for one tenant's engine: with that tenant's key and the name of its
 * container, and with no other key. A tenant cannot set either one itself.
 */
export function withRunnerEnv(
  env: Readonly<Env>,
  opts: { readonly secret: string | null; readonly slug: string | null },
): Record<string, string> {
  const out = { ...env } as Record<string, string>;
  for (const name of [CONTAINER_SECRET_ENV, RUNNER_KEY_ENV, RUNNER_HOST_ENV]) delete out[name];
  const slug = out["PHOEBE_REPO_SLUG"] || opts.slug;
  if (opts.secret === null || !slug) return out;
  out[RUNNER_KEY_ENV] = runnerKeyOf(opts.secret, slug);
  out[RUNNER_HOST_ENV] = tenantServiceName(slug);
  return out;
}
