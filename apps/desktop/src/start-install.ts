import type { StartOutcome, VerbIo } from "phoebe-agent/contracts";
import { readContainerTenants } from "../../../src/container-tenants.ts";
import { loadUserConfig, type LoadConfig } from "../../../src/load-config.ts";
import { runStart } from "../../../src/start.ts";

const NOT_FROM_HERE =
  "The companion does not start tenants' own containers on an install in WSL. Run `phoebe start` " +
  "in a terminal of that distro.";

type StartDeps = NonNullable<Parameters<typeof runStart>[0]["deps"]>;

function loadAgain(): LoadConfig {
  const reloadKey = `companion-start-${Date.now()}`;
  return (configPath) => loadUserConfig(configPath, { reloadKey });
}

/**
 * Start the deployment at `root` and its tenants' own containers, as
 * `phoebe start` does. On an install in WSL only the deployment starts, and each
 * such tenant is reported with what to do instead.
 */
export async function startInstall(opts: {
  readonly root: string;
  readonly build: boolean;
  readonly packageRoot: string;
  readonly inWsl: boolean;
  readonly io: VerbIo;
  readonly deps?: Omit<StartDeps, "cwd" | "io" | "packageRoot" | "containerTenants">;
}): Promise<StartOutcome> {
  const { root, build, packageRoot, inWsl, io } = opts;
  const containerTenants = () => readContainerTenants(root, loadAgain());
  const deps = { ...opts.deps, cwd: root, io };
  if (!inWsl) return await runStart({ build, deps: { ...deps, packageRoot, containerTenants } });

  const outcome = await runStart({ build, deps });
  if (outcome.kind === "exited-immediately") return outcome;
  const tenants = await containerTenants().then(
    (found) => found.tenants,
    (error: unknown) => {
      io.stderr(`[phoebe] Could not read which tenants set \`container\`: ${String(error)}`);
      return [];
    },
  );
  if (tenants.length === 0) return outcome;
  for (const { slug } of tenants) io.stderr(`[phoebe] ${slug} was not started. ${NOT_FROM_HERE}`);
  return {
    ...outcome,
    failedContainers: tenants.map(({ slug }) => ({ tenant: slug, reason: NOT_FROM_HERE })),
  };
}
