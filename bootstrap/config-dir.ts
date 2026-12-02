import { isAbsolute } from "node:path";

/** Default asset dir: co-located with `phoebe.config.ts` (today's behavior). */
export const DEFAULT_TENANT_CONFIG_DIR = ".";

/** Why a `configDir` value is refused: not a non-empty string, absolute, or escaping with `..`. */
export type ConfigDirProblem = "blank" | "absolute" | "escapes";

/**
 * The one rule for `configDir`, shared by config validation and the supervisor's
 * read: null when the value is a non-empty relative path with no `..` segment,
 * else which part of that it breaks.
 */
export function configDirProblem(value: unknown): ConfigDirProblem | null {
  if (typeof value !== "string" || value.trim().length === 0) return "blank";
  if (isAbsolute(value)) return "absolute";
  if (value.split(/[/\\]/).some((segment) => segment === "..")) return "escapes";
  return null;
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
  if (typeof field !== "string" || configDirProblem(field) !== null) {
    throw new Error(
      `phoebe.config.ts \`configDir\` must be a non-empty relative path with no ` +
        `".." segment (got ${JSON.stringify(field)}).`,
    );
  }
  return field;
}
