import { posix } from "node:path";
import { configDirProblem, type ConfigDirProblem } from "../bootstrap/config-dir.ts";
import type { PhoebeUserConfig } from "./config-schema.ts";

/** Units run in an image that a Dockerfile makes. */
export type FromDockerfile = {
  /** The Dockerfile to build, relative to the repository root. */
  dockerfile: string;
  /** The build stage to use, for a Dockerfile with several. Omitted ⇒ the last one. */
  target?: string;
  devcontainer?: undefined;
};

/** Units run in an image that a `devcontainer.json` makes. */
export type FromDevcontainer = {
  /** The `devcontainer.json` to build, relative to the repository root. */
  devcontainer: string;
  dockerfile?: undefined;
  target?: undefined;
};

/**
 * The tenant's `container` block: units run in a container built from the
 * repository's own Dockerfile or `devcontainer.json`, which `phoebe start`
 * builds and starts. Not ready for general use yet.
 */
export type ContainerField = (FromDockerfile | FromDevcontainer) & {
  /** A group from the image that every unit's user joins. */
  group?: string;
};

const CONTAINER_FIELDS: readonly string[] = [
  "dockerfile",
  "devcontainer",
  "target",
  "group",
] satisfies (keyof ContainerField)[];

const LIFECYCLE_COMMANDS = ["startCommand", "stopCommand", "stopNowCommand"] as const;

const PATH_REFUSALS: Record<ConfigDirProblem, string> = {
  blank: "must be a non-empty path to a file, relative to the repository root",
  absolute: "must be relative to the repository root, not absolute",
  escapes: 'must stay inside the repository, with no ".." segments',
};

const DEVCONTAINER_NAMES = ["devcontainer.json", ".devcontainer.json"];

const STAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GROUP_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** What `phoebe doctor` says about a tenant whose `container` block is accepted. */
export const CONTAINER_NOT_READY =
  "`container` is set, so this tenant's units run in a container of its own, which `phoebe start` " +
  "starts. That is not ready for general use yet. Remove `container` from phoebe.config.ts to run " +
  "them in the shared container.";

/** What an engine says when the bootstrapper gave it no key to its tenant's container. */
export const CONTAINER_HAS_NO_KEY =
  "`container` is set, and this engine got no key to the tenant's container, so this tenant starts " +
  "no units. On the host, run `phoebe stop` and then `phoebe start`. If that changes nothing, the " +
  "installed Phoebe is too old for this setting, so upgrade it first. Remove `container` from " +
  "phoebe.config.ts to run units in the shared container.";

/** What the reports say while a tenant's container finishes its units before it is replaced. */
export const CONTAINER_IS_STOPPING =
  "This tenant's container is out of date and is stopping. Its units finish in it, for at most an " +
  "hour, and no new ones start. `phoebe start` on the host then starts a new container. If that " +
  "command is no longer running, run it again.";

/** Whether a loaded config opts its tenant in to a container of its own, well-formed or not. */
export function declaresContainer(user: { container?: unknown }): boolean {
  return user.container !== undefined;
}

function shapeProblem(container: unknown): string | null {
  if (typeof container !== "object" || container === null || Array.isArray(container)) {
    return (
      `phoebe.config.ts \`container\` must be an object with \`dockerfile\` or \`devcontainer\` ` +
      `(got ${JSON.stringify(container)}).`
    );
  }
  const limit = Object.keys(container).find((key) => key === "memory" || key === "cpus");
  if (limit !== undefined) {
    return (
      `phoebe.config.ts \`container.${limit}\` cannot be set. The limits of a tenant's container ` +
      `belong to the operator, in \`deployment.containers\` of the root config.`
    );
  }
  const unknownField = Object.keys(container).find((key) => !CONTAINER_FIELDS.includes(key));
  if (unknownField !== undefined) {
    return (
      `phoebe.config.ts \`container\` names unknown field "${unknownField}". The block holds ` +
      `only \`dockerfile\` with \`target\`, or \`devcontainer\`, and \`group\`.`
    );
  }
  const { dockerfile, devcontainer, target, group } = container as Record<string, unknown>;
  if (dockerfile === undefined && devcontainer === undefined) {
    return (
      `phoebe.config.ts \`container\` must name the file to build the image from. Set ` +
      `\`container.dockerfile\` or \`container.devcontainer\`.`
    );
  }
  if (dockerfile !== undefined && devcontainer !== undefined) {
    return (
      `phoebe.config.ts \`container\` sets both \`dockerfile\` and \`devcontainer\`. Keep the one ` +
      `to build the image from.`
    );
  }
  const [field, path] =
    devcontainer === undefined ? ["dockerfile", dockerfile] : ["devcontainer", devcontainer];
  const problem = configDirProblem(path);
  if (problem !== null) {
    return (
      `phoebe.config.ts \`container.${field}\` ${PATH_REFUSALS[problem]} ` +
      `(got ${JSON.stringify(path)}).`
    );
  }
  if (devcontainer !== undefined && !DEVCONTAINER_NAMES.includes(posix.basename(String(path)))) {
    return (
      `phoebe.config.ts \`container.devcontainer\` must name a file called devcontainer.json or ` +
      `.devcontainer.json (got ${JSON.stringify(path)}).`
    );
  }
  if (devcontainer !== undefined && target !== undefined) {
    return (
      `phoebe.config.ts \`container.target\` is for a Dockerfile. Remove it, and set ` +
      `\`build.target\` in ${String(path)}.`
    );
  }
  if (target !== undefined && (typeof target !== "string" || !STAGE_NAME.test(target))) {
    return (
      `phoebe.config.ts \`container.target\` must name a build stage in the Dockerfile ` +
      `(got ${JSON.stringify(target)}).`
    );
  }
  if (group !== undefined && (typeof group !== "string" || !GROUP_NAME.test(group))) {
    return (
      `phoebe.config.ts \`container.group\` must name a group in the image ` +
      `(got ${JSON.stringify(group)}).`
    );
  }
  return null;
}

/**
 * Why a deployment whose `deployment` block sets its own lifecycle commands
 * cannot give a tenant a container, or null when the block sets none. `where`
 * names the config that holds the block.
 */
export function lifecycleCommandsProblem(
  config: { deployment?: unknown },
  where: string,
): string | null {
  const block = config.deployment;
  if (typeof block !== "object" || block === null) return null;
  const set = LIFECYCLE_COMMANDS.filter(
    (key) => (block as Record<string, unknown>)[key] !== undefined,
  );
  if (set.length === 0) return null;
  const named = set.map((key) => `\`${key}\``).join(", ");
  return (
    `\`container\` needs Docker Compose, and the \`deployment\` block in ${where} replaces ` +
    `Compose with its own commands. Remove ${named} from \`deployment\`, or remove \`container\`.`
  );
}

/**
 * Why this config's `container` block is refused, naming the fix, or null when
 * it is accepted or absent. Reads one file. A workspace tenant's root config
 * needs {@link lifecycleCommandsProblem} as well.
 */
export function containerProblem(
  user: Partial<Record<keyof PhoebeUserConfig, unknown>>,
): string | null {
  if (!declaresContainer(user)) return null;
  if (user.workspace !== undefined) {
    return (
      `phoebe.config.ts declares \`container\` on a workspace root. A container belongs to one ` +
      `tenant, so the block goes on a tenant config.`
    );
  }
  const shape = shapeProblem(user.container);
  if (shape !== null) return shape;
  if (user.legacyAgentGitHubToken === true) {
    return (
      `phoebe.config.ts sets both \`container\` and \`legacyAgentGitHubToken\`. Agents in a ` +
      `tenant's own container get no GitHub token. Move prompt overrides that run \`gh\` or ` +
      `\`git push\` to the unit tools and remove \`legacyAgentGitHubToken\`, or remove ` +
      `\`container\`.`
    );
  }
  return lifecycleCommandsProblem(user, "phoebe.config.ts");
}
