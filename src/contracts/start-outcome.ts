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

/** A tenant that `phoebe start` could not do something for, and why. */
export type FailedTenant = { tenant: string; reason: string };

/** What went wrong with tenants that have a container of their own. Each field is absent when nothing did. */
export type TenantsOutcome = {
  /** Tenants whose image could not be built. */
  failedImages?: FailedTenant[];
  /** Tenants whose container could not be started, or did not stay up. */
  failedContainers?: FailedTenant[];
  /** The deployment has to stop and start once before any tenant's container can be used. */
  needsRestart?: true;
};

/** The state `phoebe start` left the deployment container in. */
export type StartOutcome =
  | ({ kind: "started"; serve?: ServeOutcome } & TenantsOutcome)
  | ({ kind: "already-running"; serve?: ServeOutcome } & TenantsOutcome)
  | { kind: "exited-immediately"; exitCode: number | null };
