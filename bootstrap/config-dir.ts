import { isAbsolute } from "node:path";

/** Default asset dir: co-located with `phoebe.config.ts` (today's behavior). */
export const DEFAULT_TENANT_CONFIG_DIR = ".";

function isConfigDir(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  if (isAbsolute(value)) return false;
  return !value.split(/[/\\]/).some((segment) => segment === "..");
}

/**
 * Extract the resolved `configDir` from a loaded tenant config, defaulting to
 * `"."` (co-located) when the field is absent. A present but malformed value is
 * a hard error — silent defaulting would hide a typo that sent the supervisor
 * reading the wrong `.env`.
 */
export function readConfigDir(config: Record<string, unknown>): string {
  const field = config["configDir"];
  if (field === undefined) return DEFAULT_TENANT_CONFIG_DIR;
  if (!isConfigDir(field)) {
    throw new Error(
      `phoebe.config.ts \`configDir\` must be a non-empty relative path with no ` +
        `".." segment (got ${JSON.stringify(field)}).`,
    );
  }
  return field;
}
