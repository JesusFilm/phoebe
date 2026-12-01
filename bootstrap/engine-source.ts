import type { EngineSourceField } from "../src/config-schema.ts";

/** Repo the engine is cloned from when `source: "github"` omits `repo`. */
export const DEFAULT_ENGINE_REPO = "JesusFilm/phoebe";
/** Ref the engine is checked out at when `source: "github"` omits `ref`. */
export const DEFAULT_ENGINE_REF = "main";

/**
 * The engine source with every default applied — what the bootstrapper acts on.
 * `github` always carries a concrete `ref` and `repo`; `local` carries nothing
 * (the engine is read from its mount).
 */
export type ResolvedEngineSource =
  | { source: "github"; ref: string; repo: string }
  | { source: "local" };

/**
 * Resolve the optional `engine` field into a concrete source. An omitted field
 * (or an omitted `ref`/`repo` on a github source) falls back to the shipped
 * defaults: github, ref `main`, repo `JesusFilm/phoebe`.
 */
export function resolveEngineSource(field: EngineSourceField | undefined): ResolvedEngineSource {
  if (field === undefined || field.source === "github") {
    return {
      source: "github",
      ref: field?.ref ?? DEFAULT_ENGINE_REF,
      repo: field?.repo ?? DEFAULT_ENGINE_REPO,
    };
  }
  return { source: "local" };
}

function isEngineSourceField(value: unknown): value is EngineSourceField {
  if (value === null || typeof value !== "object") return false;
  const field = value as Record<string, unknown>;
  if (field["source"] === "local") return true;
  return (
    field["source"] === "github" &&
    (field["ref"] === undefined || typeof field["ref"] === "string") &&
    (field["repo"] === undefined || typeof field["repo"] === "string")
  );
}

/** Whether two resolved sources name the same engine — the semantic confirm on a stat-only config move. */
export function engineSourcesEqual(a: ResolvedEngineSource, b: ResolvedEngineSource): boolean {
  if (a.source === "local" && b.source === "local") return true;
  if (a.source === "github" && b.source === "github") {
    return a.ref === b.ref && a.repo === b.repo;
  }
  return false;
}

export function readEngineSource(config: Record<string, unknown>): ResolvedEngineSource {
  const field = config["engine"];
  if (field !== undefined && !isEngineSourceField(field)) {
    throw new Error(
      `phoebe.config.ts \`engine\` must be { source: "github", ref?, repo? } or ` +
        `{ source: "local" } with string ref/repo (got ${JSON.stringify(field)}).`,
    );
  }
  return resolveEngineSource(field);
}
