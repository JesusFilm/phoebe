/** The env var one deployment's leases ride on, from the bootstrapper to doctor. */
export const DOCTOR_LEASE_ENV = "PHOEBE_DOCTOR_LEASES";

/** Tenant slug (`owner/repo`) → the installation token leased for it. */
export type DoctorLeases = Record<string, string>;

/** Encode leases for the child's env. Empty in, empty string out — never `{}`. */
export function encodeDoctorLeases(leases: DoctorLeases): string {
  const entries = Object.entries(leases).filter(([slug, token]) => slug !== "" && token !== "");
  return entries.length === 0 ? "" : JSON.stringify(Object.fromEntries(entries));
}

/**
 * Read the leases off an env. Anything malformed is no leases at all: the
 * checks then report what they always reported for an App-arm tenant, which is
 * a report that says less rather than a report that says something wrong.
 */
export function parseDoctorLeases(value: string | undefined): DoctorLeases {
  if (value === undefined || value.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const leases: DoctorLeases = {};
  for (const [slug, token] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof token === "string" && token.length > 0) leases[slug] = token;
  }
  return leases;
}
