import { join } from "node:path";
import type { PathsConfig } from "./config-schema.ts";

/** Container base for all tenant data; the `phoebe-data` volume mounts here (#62). */
export const DEFAULT_DATA_BASE = "/data/repos";

/**
 * Derive a tenant's `{repoDir, worktreesDir, stateDir, scratchDir}` from its `owner/repo`
 * slug and the deployment data base. The slug is authoritative and the
 * `<owner>/<repo>` data path is derived from it (#58), so two tenants can never
 * collide and any
 * retained data is only ever reused by the same repo. A pure function of its
 * inputs — no environment read — so callers stay testable.
 */
export function derivePaths(repoSlug: string, dataBase: string = DEFAULT_DATA_BASE): PathsConfig {
  const root = join(dataBase, repoSlug);
  return {
    repoDir: join(root, "repo"),
    worktreesDir: join(root, "worktrees"),
    stateDir: join(root, "state"),
    scratchDir: join(root, "scratch"),
  };
}

/**
 * Where the read-only workspaces (#397) live inside `worktrees/`: one detached
 * tree per kind under `readonly/`, which is the one subtree of `worktrees/`
 * keyed by kind rather than by branch. The stale-state sweep (#426) reads the
 * same segment to find the trees of a retired kind, so the two agree by
 * construction rather than by two copies of a string literal.
 */
export const READONLY_WORKTREES_SEGMENT = "readonly";

/** Where the checkouts that kinds open for themselves live inside `worktrees/`, one per unit. */
export const CHECKOUT_WORKTREES_SEGMENT = "checkouts";

/** The read-only workspace directory for one kind. */
export function readonlyWorktreeDir(worktreesDir: string, kind: string): string {
  return join(worktreesDir, READONLY_WORKTREES_SEGMENT, kind);
}

/**
 * The deployment data base, honoring the `PHOEBE_DATA_DIR` host/dev override.
 * Kept apart from `derivePaths` so the derivation stays pure; the CLI reads the
 * env once and threads the result into `resolveConfig`.
 */
export function resolveDataBase(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env["PHOEBE_DATA_DIR"];
  return typeof raw === "string" && raw.length > 0 ? raw : DEFAULT_DATA_BASE;
}
