import { resolve } from "node:path";
import { resolveDeclaredTenantDir } from "../bootstrap/tenants.ts";

/** What a tenant's own container may use of the machine. A limit left out is not set. */
export type ContainerLimits = {
  /** The most memory, as a number with `m` or `g`, such as `"8g"`. */
  memory?: string;
  /** The most CPUs, such as `4` or `1.5`. */
  cpus?: number;
};

/** The root config's `deployment.containers`: limits for every tenant's own container. */
export type ContainersField = ContainerLimits & {
  /**
   * Limits for single tenants, by their directory as `workspace.tenants` names
   * it. A field left out keeps the limit for every tenant.
   */
  tenants?: Record<string, ContainerLimits>;
};

const LIMIT_FIELDS: readonly string[] = ["memory", "cpus"] satisfies (keyof ContainerLimits)[];

const MEMORY = /^(\d+(?:\.\d+)?)(m|g)b?$/i;
const MIB_PER_GIB = 1024;
const LEAST_MEMORY_MIB = 6;
const LEAST_CPUS = 0.01;

/** A memory limit in MiB, or null when it is not a number with `m` or `g`. */
export function memoryInMib(memory: unknown): number | null {
  const parts = typeof memory === "string" ? MEMORY.exec(memory) : null;
  if (parts === null) return null;
  const unit = parts[2]!.toLowerCase() === "g" ? MIB_PER_GIB : 1;
  const mib = Math.round(Number(parts[1]) * unit);
  return Number.isFinite(mib) ? mib : null;
}

function isBlock(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function limitsProblem(block: unknown, at: string, fields: readonly string[]): string | null {
  const named = `phoebe.config.ts \`${at}\``;
  if (!isBlock(block)) {
    return `${named} must be an object with \`memory\` and \`cpus\` (got ${JSON.stringify(block)}).`;
  }
  const unknownField = Object.keys(block).find((key) => !fields.includes(key));
  if (unknownField !== undefined) {
    const known = fields.map((field) => `\`${field}\``).join(", ");
    return `${named} names unknown field "${unknownField}". The block holds only ${known}.`;
  }
  const { memory, cpus } = block;
  if (memory !== undefined && (memoryInMib(memory) ?? 0) < LEAST_MEMORY_MIB) {
    return (
      `phoebe.config.ts \`${at}.memory\` must be a number with \`m\` or \`g\`, such as "8g", and ` +
      `at least ${LEAST_MEMORY_MIB}m (got ${JSON.stringify(memory)}).`
    );
  }
  const isCount = typeof cpus === "number" && Number.isFinite(cpus) && cpus >= LEAST_CPUS;
  if (cpus !== undefined && !isCount) {
    return (
      `phoebe.config.ts \`${at}.cpus\` must be a number of CPUs, at least ${LEAST_CPUS} ` +
      `(got ${JSON.stringify(cpus)}).`
    );
  }
  return null;
}

/** Why a `deployment.containers` block is refused, naming the fix, or null when it is accepted. */
export function containersProblem(containers: unknown): string | null {
  const at = "deployment.containers";
  const problem = limitsProblem(containers, at, [...LIMIT_FIELDS, "tenants"]);
  if (problem !== null) return problem;
  const { tenants } = containers as Record<string, unknown>;
  if (tenants === undefined) return null;
  if (!isBlock(tenants)) {
    return (
      `phoebe.config.ts \`${at}.tenants\` must be an object that holds each tenant's limits by ` +
      `its directory (got ${JSON.stringify(tenants)}).`
    );
  }
  for (const [name, limits] of Object.entries(tenants)) {
    const refused = limitsProblem(limits, `${at}.tenants.${name}`, LIMIT_FIELDS);
    if (refused !== null) return refused;
  }
  return null;
}

/** The limits that a deployment's root config sets. */
export type DeploymentLimits = {
  /** The limits for the tenant in `dir`. */
  of(dir: string): ContainerLimits;
  /** The names under `tenants` that belong to none of `dirs`. */
  namesOutside(dirs: readonly string[]): string[];
};

/**
 * Read the limits from the root config in `configDir`. Tenants go by directory,
 * because a tenant can change the `repoSlug` in its own config. Throws when the
 * block is refused.
 */
export function readDeploymentLimits(
  root: { readonly deployment?: unknown },
  configDir: string,
): DeploymentLimits {
  const containers = isBlock(root.deployment) ? root.deployment["containers"] : undefined;
  const problem = containers === undefined ? null : containersProblem(containers);
  if (problem !== null) throw new Error(problem);
  const { tenants = {}, ...forAll } = (containers ?? {}) as ContainersField;
  const dirOf = (name: string): string => resolve(resolveDeclaredTenantDir(configDir, name));
  return {
    of: (dir) => {
      const own = Object.entries(tenants).find(([name]) => dirOf(name) === dirOf(dir));
      const memory = own?.[1].memory ?? forAll.memory;
      const cpus = own?.[1].cpus ?? forAll.cpus;
      return {
        ...(memory === undefined ? {} : { memory }),
        ...(cpus === undefined ? {} : { cpus }),
      };
    },
    namesOutside: (dirs) => {
      const known = new Set(dirs.map(dirOf));
      return Object.keys(tenants).filter((name) => !known.has(dirOf(name)));
    },
  };
}

/** Says that names under `deployment.containers.tenants` set no tenant's limits. */
export function describeUnknownNames(names: readonly string[]): string {
  const named = names.map((name) => `"${name}"`).join(", ");
  return (
    `\`deployment.containers.tenants\` names ${named}, and no tenant is in such a directory, so ` +
    `those limits apply to nobody. Name each tenant by its directory, relative to the root config.`
  );
}
