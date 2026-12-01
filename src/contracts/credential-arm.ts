/**
 * `pat` — the tenant's own `GH_TOKEN`. `app` — no explicit token, and the
 * deployment mints a short-lived installation token for it per poll.
 */
export type CredentialArm = "pat" | "app";
