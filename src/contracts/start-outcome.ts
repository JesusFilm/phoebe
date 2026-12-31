/**
 * What `phoebe start` did about Serve on the host arm (map #690), when the
 * config names that arm. Absent on the sidecar arm, where containerboot owns
 * Serve, and with no `remote` block at all.
 *
 *   - `ready`     the tailnet URL answers with this deployment's descriptor.
 *   - `pending`   the mapping is in place but the first-request certificate is
 *                 still being issued; the URL will answer shortly.
 *   - `refused`   nothing was changed, and `detail` says why: Tailscale is not
 *                 running, a mapping on the port points somewhere else, or
 *                 something that is not this deployment answers there.
 */
export type ServeOutcome =
  | { state: "ready"; url: string }
  | { state: "pending"; url: string }
  | { state: "refused"; detail: string };

/** A tenant whose own image `phoebe start` could not build, and why. */
export type FailedTenantImage = { tenant: string; reason: string };

/**
 * The state `phoebe start` left the deployment container in. `failedImages` is
 * there only when a tenant's own image could not be built.
 */
export type StartOutcome =
  | { kind: "started"; serve?: ServeOutcome; failedImages?: FailedTenantImage[] }
  | { kind: "already-running"; serve?: ServeOutcome; failedImages?: FailedTenantImage[] }
  | { kind: "exited-immediately"; exitCode: number | null };
