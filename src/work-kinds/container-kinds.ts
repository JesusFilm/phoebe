import { CATALOG_KIND_PREFIX, type PhoebeConfig } from "../config-schema.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";

/** One scheduled kind, under the config its pipeline runs it with. */
export type ContainerKind = {
  name: string;
  definition: Pick<AnyWorkKindDefinition, "legacyAgentGitHubToken" | "usesExecutionBackend">;
  config: Pick<PhoebeConfig, "container" | "workKinds">;
};

function isCatalogKind({ name, config }: ContainerKind): boolean {
  const entry = config.workKinds[name];
  const path = typeof entry === "object" && "path" in entry ? entry.path : entry;
  return typeof path === "string" && path.startsWith(CATALOG_KIND_PREFIX);
}

function problemsOf(kind: ContainerKind): string[] {
  const { name, definition, config } = kind;
  if (config.container === undefined) return [];
  const needsToken = definition.legacyAgentGitHubToken === true;
  const undeclared = definition.usesExecutionBackend !== true;
  if (!needsToken && !undeclared) return [];
  if (isCatalogKind(kind)) {
    const why = needsToken
      ? "sets `legacyAgentGitHubToken`, and agents in a tenant's own container get no GitHub token"
      : "does not set `usesExecutionBackend`, so its commands and files would stay in the engine's container";
    return [
      `kinds.${name} ${why}. The kind ships with Phoebe, so its definition is not yours to ` +
        `change. Set \`disabled: true\` in its block, or remove \`container\`.`,
    ];
  }
  return [
    ...(needsToken
      ? [
          `kinds.${name} sets \`legacyAgentGitHubToken\`, and agents in a tenant's own container ` +
            `get no GitHub token. Move its prompt from \`gh\` and \`git push\` to the unit tools ` +
            `and remove \`legacyAgentGitHubToken\` from its definition, or remove \`container\`.`,
        ]
      : []),
    ...(undeclared
      ? [
          `kinds.${name} does not say that it works in a tenant's own container. Move the ` +
            `commands and file access in its \`run\` to \`ctx.execution\` and set ` +
            `\`usesExecutionBackend: true\` on its definition, or remove \`container\`.`,
        ]
      : []),
  ];
}

/**
 * Why these kinds cannot run for a tenant with a container of its own, one line
 * for each thing to change. Empty for a tenant without a `container` block.
 */
export function containerKindProblems(kinds: readonly ContainerKind[]): string[] {
  return kinds.flatMap(problemsOf);
}

/**
 * Boot check, in the posture of the declared-key check (declared-env.ts): a
 * scheduled kind that a tenant's own container cannot run is a startup failure.
 * A disabled kind runs nothing, so it refuses no boot.
 */
export function assertKindsFitContainer(opts: {
  repoSlug: string;
  pipeline: string;
  kinds: readonly ContainerKind[];
}): void {
  const problems = containerKindProblems(opts.kinds);
  if (problems.length === 0) return;
  throw new Error(
    `Tenant ${opts.repoSlug} pipeline ${opts.pipeline} sets \`container\` and schedules kinds ` +
      `that cannot run there:\n${problems.map((problem) => `  ${problem}`).join("\n")}`,
  );
}
