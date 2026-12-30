import {
  containerProblem,
  declaresContainer,
  lifecycleCommandsProblem,
} from "../src/tenant-container.ts";
import type { HeldTenant } from "./deployment-state.ts";
import type { FleetDiscoverInput } from "./supervise-fleet.ts";
import type { TenantSample } from "./tenants.ts";

type LoadedConfig = Record<string, unknown>;

/** The launched engine, as far as the gate asks about it. */
export type GatedEngine = {
  /** How a refusal names it: `<repo>@<ref>`, or the local mount. */
  label: string;
  supportsContainer: boolean;
};

export type ContainerGate = {
  /** The engine the next poll's tenants would run on. Called at every launch. */
  useEngine: (engine: GatedEngine) => void;
  /**
   * A discover that leaves out every tenant whose `container` block cannot be
   * honoured. A left-out tenant's running pipelines drain. That is what sets it
   * apart from the discover result's `hold`, which keeps them running, and they
   * would be running in the shared container.
   */
  gate: (discover: () => FleetDiscoverInput) => () => FleetDiscoverInput;
};

export type ContainerGateDeps = {
  loadConfig: (configPath: string) => Promise<LoadedConfig>;
  /** The deployment's root config, whose `deployment` block may replace Compose. */
  rootConfigPath: string;
  /** Every tenant refused now, whenever that set or a reason in it changes. */
  onRefused: (refused: readonly HeldTenant[]) => void;
  warn: (message: string) => void;
};

/**
 * Keeps a tenant that sets `container` from ever running in the shared
 * container. It stands between discovery and the supervisor, so a workspace
 * tenant and a tenant that runs alone go through the same checks.
 */
export function createContainerGate(deps: ContainerGateDeps): ContainerGate {
  let engine: GatedEngine | null = null;
  let current = new Map<string, string>();

  const refusal = async (config: LoadedConfig): Promise<string | null> => {
    if (!declaresContainer(config)) return null;
    const problem =
      containerProblem(config) ??
      lifecycleCommandsProblem(await deps.loadConfig(deps.rootConfigPath), "the root config");
    if (problem !== null) return problem;
    if (engine?.supportsContainer === true) return null;
    return (
      `\`container\` is set, and the engine ${engine?.label ?? "(not launched)"} does not support ` +
      `it. Move \`engine\` in the root config to a version that does, or remove \`container\` to ` +
      `run this tenant in the shared container.`
    );
  };

  const report = (refused: readonly HeldTenant[]): void => {
    const fresh = refused.filter(({ id, reason }) => current.get(id) !== reason);
    if (fresh.length === 0 && refused.length === current.size) return;
    for (const { id, slug, reason } of fresh) {
      deps.warn(`[phoebe] boot: tenant ${slug ?? id} not started — ${reason}`);
    }
    current = new Map(refused.map(({ id, reason }) => [id, reason]));
    deps.onRefused(refused);
  };

  return {
    useEngine(next) {
      engine = next;
    },
    gate: (discover) => async () => {
      const raw = await discover();
      const found = Array.isArray(raw) ? { samples: raw } : raw;
      const samples: TenantSample[] = [];
      const refused: HeldTenant[] = [];
      const unreadable: string[] = [];
      for (const sample of found.samples) {
        const { id, dir, envPath, slug, configPath } = sample.tenant;
        let reason: string | null;
        try {
          reason = await refusal(await deps.loadConfig(configPath));
        } catch (error) {
          unreadable.push(id);
          deps.warn(
            `[phoebe] boot: could not check ${slug ?? id} for a \`container\` block — ` +
              `${error instanceof Error ? error.message : String(error)}. Looking again next poll.`,
          );
          continue;
        }
        if (reason === null) samples.push(sample);
        else refused.push({ id, dir, envPath, slug, reason });
      }
      report(refused);
      return { samples, hold: [...(found.hold ?? []), ...unreadable] };
    },
  };
}
