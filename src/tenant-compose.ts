import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDotenv } from "../bootstrap/engine-child-env.ts";
import { memoryInMib, type ContainerLimits } from "./container-limits.ts";
import type { ContainerTenant } from "./container-tenants.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import { DEPLOYMENT_ENV_REL_PATH } from "./deployment-compose.ts";
import { mergeGitignore, TENANTS_COMPOSE_IGNORED } from "./init.ts";
import { DEFAULT_RUNNER_DIR } from "./runner/protocol.ts";
import { PHOEBE_SERVICE } from "./status.ts";
import { tenantImageName } from "./tenant-image.ts";
import {
  CONTAINER_SECRET_ENV,
  containerSecretId,
  isContainerSecret,
  newContainerSecret,
  RUNNER_KEY_ENV,
  runnerKeyOf,
  tenantServiceName,
} from "./tenant-keys.ts";

/** The generated Compose file, relative to the deployment directory. */
export const TENANTS_COMPOSE_REL_PATH = join("container", "compose.tenants.yml");

/** Marks a container and a network as one tenant's, with its `owner/repo`. */
export const TENANT_LABEL = "phoebe.tenant";
/** Holds a hash of the settings a tenant's container was started with. */
export const SETTINGS_LABEL = "phoebe.settings";
/** Says which deployment secret the orchestrator was started with. */
export const SECRET_LABEL = "phoebe.container-secret";

const PROFILE = "phoebe-tenants";
const SHARED_MEMORY = "1gb";
const STOP_GRACE = "30s";
const ISOLATED = "isolated";

const HEADER = `# \`phoebe start\` writes this file again each time it runs, so an edit here is lost.
# It holds no secret values. Use \`phoebe start\` and \`phoebe stop\`, because plain
# \`docker compose\` does not read it.
`;

const SECRET_COMMENT =
  "# `phoebe start` made this for tenants with a container of their own. Each one's key\n" +
  "# comes from it. Keep it private.";

/** The network that holds only a tenant's container and the orchestrator. */
export function tenantLinkName(slug: string): string {
  return `${tenantServiceName(slug)}-link`;
}

/** The volume of a tenant's own container, as Docker names it for the Compose project. */
export function tenantVolumeName(project: string, slug: string): string {
  return `${project}_${tenantServiceName(slug)}-data`;
}

function keyVariable(slug: string): string {
  return `${RUNNER_KEY_ENV}_OF_${tenantServiceName(slug).toUpperCase().replaceAll("-", "_")}`;
}

function limitFields({ memory, cpus }: ContainerLimits = {}): Record<string, unknown> {
  const mib = memoryInMib(memory);
  return {
    ...(mib === null ? {} : { mem_limit: `${mib}m`, memswap_limit: `${mib}m` }),
    ...(cpus === undefined ? {} : { cpus }),
  };
}

function serviceOf({ slug, container, limits }: ContainerTenant): Record<string, unknown> {
  const name = tenantServiceName(slug);
  return {
    profiles: [PROFILE],
    image: tenantImageName(slug),
    pull_policy: "never",
    restart: "unless-stopped",
    init: true,
    cap_drop: ["ALL"],
    cap_add: ["SETUID", "SETGID", "KILL", "CHOWN"],
    security_opt: ["no-new-privileges:true"],
    shm_size: SHARED_MEMORY,
    ...limitFields(limits),
    stop_grace_period: STOP_GRACE,
    environment: {
      [RUNNER_KEY_ENV]: `\${${keyVariable(slug)}:-}`,
      PHOEBE_RUNNER_GROUP: container.group ?? "",
    },
    volumes: [`${name}-data:${DEFAULT_RUNNER_DIR}`],
    networks: [tenantLinkName(slug), `${name}-out`],
  };
}

/** A hash of all that a tenant's container is started with, apart from its image and its key. */
export function tenantSettings(tenant: ContainerTenant): string {
  const service = JSON.stringify(serviceOf(tenant));
  return createHash("sha256").update(service).digest("hex").slice(0, 12);
}

/**
 * The Compose file for tenants with a container of their own. Their services
 * sit behind a profile, so that a plain `up` neither starts them nor removes
 * them. The orchestrator's service does not list their networks, because
 * Compose would then replace its container for each new tenant.
 */
export function renderTenantsCompose(tenants: readonly ContainerTenant[], secret: string): string {
  const services: Record<string, unknown> = {
    [PHOEBE_SERVICE]: {
      environment: { [CONTAINER_SECRET_ENV]: `\${${CONTAINER_SECRET_ENV}:-}` },
      labels: { [SECRET_LABEL]: containerSecretId(secret) },
      volumes: ["/dev/null:/etc/phoebe/.env:ro"],
    },
  };
  const networks: Record<string, unknown> = {};
  const volumes: Record<string, unknown> = {};
  for (const tenant of tenants) {
    const { slug } = tenant;
    const name = tenantServiceName(slug);
    const labels = { [TENANT_LABEL]: slug };
    services[name] = {
      ...serviceOf(tenant),
      labels: { ...labels, [SETTINGS_LABEL]: tenantSettings(tenant) },
    };
    networks[tenantLinkName(slug)] = {
      driver: "bridge",
      internal: true,
      driver_opts: {
        "com.docker.network.bridge.gateway_mode_ipv4": ISOLATED,
        "com.docker.network.bridge.gateway_mode_ipv6": ISOLATED,
      },
      labels,
    };
    networks[`${name}-out`] = { driver: "bridge", labels };
    volumes[`${name}-data`] = { labels };
  }
  return `${HEADER}${JSON.stringify({ services, networks, volumes }, null, 2)}\n`;
}

/** The variables that Compose fills one tenant's service from. They are never written to a file. */
export function tenantComposeEnv(slug: string, secret: string): Record<string, string> {
  return { [keyVariable(slug)]: runnerKeyOf(secret, slug) };
}

function heldOrNewSecret(envFile: string, io: VerbIo): string {
  const text = existsSync(envFile) ? readFileSync(envFile, "utf8") : null;
  const held = parseDotenv(text ?? "")[CONTAINER_SECRET_ENV];
  if (held) {
    if (isContainerSecret(held)) return held;
    throw new Error(
      `${CONTAINER_SECRET_ENV} in ${envFile} must be 64 hexadecimal digits. Remove the line, and ` +
        `\`phoebe start\` makes a new one.`,
    );
  }
  const secret = newContainerSecret();
  const lines = `${SECRET_COMMENT}\n${CONTAINER_SECRET_ENV}=${secret}\n`;
  if (text === null) writeFileSync(envFile, lines, { mode: 0o600 });
  else appendFileSync(envFile, `${text === "" || text.endsWith("\n") ? "" : "\n"}\n${lines}`);
  io.stdout(`[phoebe] Added ${CONTAINER_SECRET_ENV} to ${DEPLOYMENT_ENV_REL_PATH}.`);
  return secret;
}

function keepOutOfGit(deploymentDir: string, io: VerbIo): void {
  const path = join(deploymentDir, ".gitignore");
  const held = existsSync(path) ? readFileSync(path, "utf8") : "";
  const wanted = mergeGitignore(held, [DEPLOYMENT_ENV_REL_PATH, TENANTS_COMPOSE_IGNORED]);
  if (wanted === held) return;
  writeFileSync(path, wanted);
  io.stdout(`[phoebe] Added ${TENANTS_COMPOSE_IGNORED} to .gitignore.`);
}

/** What `phoebe start` wrote for the tenants with a container of their own. */
export type TenantsCompose = { readonly file: string; readonly secret: string };

/**
 * Write the tenants' Compose file, and the deployment secret when `.env` has
 * none. Null, with nothing written, for a deployment where no tenant ever had a
 * container of its own. Once one did, the file stays and is kept current, so
 * that the orchestrator keeps its secret.
 */
export function writeTenantsCompose(opts: {
  readonly deploymentDir: string;
  readonly tenants: readonly ContainerTenant[];
  readonly io: VerbIo;
}): TenantsCompose | null {
  const { deploymentDir, tenants, io } = opts;
  const file = join(deploymentDir, TENANTS_COMPOSE_REL_PATH);
  if (tenants.length === 0 && !existsSync(file)) return null;
  keepOutOfGit(deploymentDir, io);
  const secret = heldOrNewSecret(join(deploymentDir, DEPLOYMENT_ENV_REL_PATH), io);
  writeFileSync(file, renderTenantsCompose(tenants, secret));
  return { file, secret };
}
