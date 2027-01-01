import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDotenv } from "../bootstrap/engine-child-env.ts";
import { TENANT_CONFIG_FILE, TENANT_ENV_FILE } from "../bootstrap/tenants.ts";
import { readDeploymentLimits, type ContainerLimits } from "./container-limits.ts";
import { resolveConfig } from "./config-schema.ts";
import type { FailedTenant } from "./contracts/start-outcome.ts";
import { applyEnvOverlay, loadUserConfig, type LoadConfig } from "./load-config.ts";
import {
  declaresContainer,
  lifecycleCommandsProblem,
  type ContainerField,
} from "./tenant-container.ts";
import { enumerateWorkspaceTenants } from "./tenant-commands.ts";

/** A tenant that runs its units in a container of its own, as its image is built from it. */
export type ContainerTenant = {
  /** `owner/repo`. */
  readonly slug: string;
  readonly repoUrl: string;
  readonly defaultBranch: string;
  readonly container: ContainerField;
  /** What the root config lets the container use. Absent when it sets no limits. */
  readonly limits?: ContainerLimits;
  /** The `GH_TOKEN` in the tenant's `.env`. Without one, git signs in as the operator does. */
  readonly token?: string;
};

export type ContainerTenants = {
  readonly tenants: readonly ContainerTenant[];
  /** Tenants that set `container` in a config that Phoebe refuses. */
  readonly refused: readonly FailedTenant[];
  /** Tenants of a workspace that Phoebe passes over, so whether they set `container` is not known. */
  readonly skipped: readonly { readonly dir: string; readonly reason: string }[];
  /** Names the root config sets limits for that are no tenant's directory. Absent when there are none. */
  readonly unknownLimits?: readonly string[];
};

function envIn(envPath: string): Record<string, string> {
  return existsSync(envPath) ? parseDotenv(readFileSync(envPath, "utf8")) : {};
}

/**
 * The tenants of the deployment at `configDir` that set `container`: the
 * children of a workspace, or the deployment's own config when it runs alone.
 * A process that reads them more than once passes a `load` that reads the files
 * again, because Node keeps the first import of each.
 */
export async function readContainerTenants(
  configDir: string,
  load: LoadConfig = loadUserConfig,
): Promise<ContainerTenants> {
  const rootConfigPath = join(configDir, TENANT_CONFIG_FILE);
  if (!existsSync(rootConfigPath)) return { tenants: [], refused: [], skipped: [] };
  const root = await load(rootConfigPath);
  const workspace = await enumerateWorkspaceTenants({ configDir, load });
  const candidates = workspace?.tenants ?? [
    { dir: configDir, configPath: rootConfigPath, envPath: join(configDir, TENANT_ENV_FILE) },
  ];
  const skipped = workspace?.holds ?? [];
  const deploymentLimits = readDeploymentLimits(root, configDir);
  const unknownLimits = deploymentLimits.namesOutside(
    [...candidates, ...skipped].map(({ dir }) => dir),
  );

  const tenants: ContainerTenant[] = [];
  const refused: FailedTenant[] = [];
  for (const { dir, configPath, envPath } of candidates) {
    const user = await load(configPath);
    if (!declaresContainer(user)) continue;
    try {
      const problem = lifecycleCommandsProblem(root, "the root config");
      if (problem !== null) throw new Error(problem);
      const env = envIn(envPath);
      const { repoSlug, repoUrl, defaultBranch, container } = resolveConfig(
        applyEnvOverlay(user, env),
      );
      const token = env["GH_TOKEN"];
      const limits = deploymentLimits.of(dir);
      tenants.push({
        slug: repoSlug,
        repoUrl,
        defaultBranch,
        container: container!,
        ...(Object.keys(limits).length > 0 ? { limits } : {}),
        ...(token ? { token } : {}),
      });
    } catch (error) {
      refused.push({ tenant: user.repoSlug ?? configPath, reason: (error as Error).message });
    }
  }
  return {
    tenants,
    refused,
    skipped,
    ...(unknownLimits.length > 0 ? { unknownLimits } : {}),
  };
}
