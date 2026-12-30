import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { matchConfigFlag } from "./cli-flags.ts";
import {
  noticeEnvKeys,
  resolveConfig,
  type PhoebeConfig,
  type ResolvedPipeline,
} from "./config-schema.ts";
import { followConfigPointer } from "./config-pointer.ts";
import { applyEnvOverlay, loadUserConfig, resolveConfigPath } from "./load-config.ts";
import { resolveDataBase } from "./paths.ts";
import { resolvePipelineWorkOrder, pipelineOwnedKinds, selectPipeline } from "./pipeline.ts";
import { declaredEnvKeys, type DeclaringKind } from "./work-kinds/declared-env.ts";
import { setResolvedConfig } from "./resolved-config.ts";
import { pooledWakeEvents } from "./wake-events.ts";
import { createWorkKindRegistry } from "./work-kinds/load-custom.ts";
import type { AnyWorkKindDefinition, WorkspaceMode } from "./work-kinds/definition.ts";
import type { WorkKindRegistry } from "./work-kinds/registry.ts";
import type { SpendField } from "./contracts/spend.ts";

/**
 * The output contract's version. Bumped when a field changes meaning; new
 * fields are additive and do not move it, since a supervisor reads the fields
 * it knows and ignores the rest.
 */
export const PIPELINE_ENUMERATION_VERSION = 1;

/** One pipeline as the supervisor sees it: how to run it, and when to relaunch it. */
export type EnumeratedPipeline = {
  name: string;
  /** Hot: the operator's off-switch, acted on without relaunching the pipeline. */
  disabled: boolean;
  /** Hot: tenant-local priority for a contended concurrency slot. */
  priority: number;
  /** Units this pipeline may hold in flight. */
  concurrency: number;
  /**
   * Whether this pipeline's work needs the tenant's git clone — true when any kind
   * it owns declares a `worktree` or `readonly` workspace (#403).
   */
  needsClone: boolean;
  /**
   * The keys this pipeline's work declares (#425): the union of `requiredEnv` over
   * the kinds it schedules, and the variables the tenant's `notice` block names,
   * which every pipeline reads. The supervisor subtracts it against its siblings'
   * to decide what to take out of the pipeline's child env, and digests the tenant's
   * `.env` through it so a rotation relaunches only the pipelines that see the key.
   */
  env: string[];
  /**
   * The two variables the tenant's `notice` block names, absent without a block.
   * They are in `env` too; the supervisor reads them here to redact their values,
   * whatever the tenant called them.
   */
  noticeEnv?: string[];
  /**
   * The kinds this pipeline schedules, in work order (#937). The supervisor reads
   * it for one thing: which pipeline a manual observer run goes to.
   */
  kinds: string[];
  /**
   * The GitHub events that wake this pipeline, pooled over the kinds it
   * schedules. Absent when one of them wakes on every event.
   */
  wakeEvents?: string[];
  /**
   * This pipeline's spend limits (#990), absent when it declares none. Hot: the
   * supervisor evaluates them and never relaunches the pipeline for an edit.
   */
  spend?: SpendField;
  /**
   * The tenant's spend limits, the same on every pipeline of the tenant. Carried
   * here because the supervisor reads a tenant only through its pipelines.
   */
  tenantSpend?: SpendField;
  /** Opaque digest of the pipeline's cold config; a move means relaunch this pipeline. */
  fingerprint: string;
};

/** What the subcommand prints on stdout: one JSON object, last line. */
export type PipelineEnumeration = {
  version: number;
  pipelines: EnumeratedPipeline[];
};

/** What the subcommand prints for `--probe`: capability, not a tenant's pipelines. */
export type PipelineProbe = {
  version: number;
  supported: true;
  /**
   * This engine reads a tenant's `container` block and never runs that tenant's
   * units in the shared container. The supervisor starts no opted-in tenant on
   * an engine that does not say so.
   */
  container: true;
};

const CLONE_WORKSPACE_MODES: ReadonlySet<WorkspaceMode> = new Set(["worktree", "readonly"]);

const HOT_KEYS: ReadonlySet<string> = new Set(["disabled", "priority"]);

function canonicalJson(value: unknown): string {
  if (typeof value === "function") return JSON.stringify(String(value));
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const members = Object.entries(value as Record<string, unknown>)
    .filter(([key, member]) => member !== undefined && !HOT_KEYS.has(key))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`);
  return `{${members.join(",")}}`;
}

/**
 * The pipeline's fingerprint: its own resolved config, minus the hot knobs, hashed.
 * The name is part of it so two pipelines tuned identically still differ — a rename
 * is a delete plus a create (#411), never a silent hand-over.
 *
 * Deliberately not covering tenant-wide fields (`repoSlug`, `gitIdentity`, the
 * deprecated top-level `promptFiles`): a change there is not attributable to
 * one pipeline, and the supervisor fans those out to every pipeline of the tenant.
 *
 * The `notice` and `container` blocks are the exceptions. The supervisor skips
 * that fan-out for a tenant whose same edit also moved a pipeline or a hot knob,
 * and an engine reads both blocks once, at start. It would keep sending the old
 * events, or keep running units in the shared container.
 */
export function pipelineFingerprint(
  name: string,
  pipeline: ResolvedPipeline,
  tenant: Pick<PhoebeConfig, "notice" | "container"> = {},
): string {
  const cold = { ...pipeline, spend: undefined };
  return createHash("sha256")
    .update(
      canonicalJson({
        name,
        pipeline: cold,
        notice: tenant.notice,
        container: tenant.container,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

async function mapPipelines<T>(
  config: PhoebeConfig,
  configDir: string,
  visit: (ctx: {
    name: string;
    pipeline: ResolvedPipeline;
    registry: WorkKindRegistry;
    rowConfig: PhoebeConfig;
  }) => T,
): Promise<T[]> {
  const out: T[] = [];
  for (const [name, pipeline] of Object.entries(config.pipelines)) {
    const rowConfig = selectPipeline(config, name);
    setResolvedConfig(rowConfig);
    out.push(
      visit({
        name,
        pipeline,
        registry: await createWorkKindRegistry(rowConfig, configDir),
        rowConfig,
      }),
    );
  }
  return out;
}

function scheduledKindsOf(
  config: PhoebeConfig,
  name: string,
  pipeline: ResolvedPipeline,
  registry: WorkKindRegistry,
): DeclaringKind[] {
  return resolvePipelineWorkOrder({ pipelines: config.pipelines, name, pipeline }).flatMap(
    (kind) => {
      const registered = registry.get(kind);
      return registered === undefined ? [] : [{ name: kind, definition: registered.definition }];
    },
  );
}

/** One scheduled kind's declaration, as `phoebe doctor` reads it (#425). */
export type PipelineKindDeclaration = { pipeline: string; kind: string; keys: readonly string[] };

/**
 * Every scheduled kind's `requiredEnv`, pipeline by pipeline — the shape a caller that
 * wants to *attribute* a missing key needs, where {@link EnumeratedPipeline}'s `env`
 * is the union the supervisor scrubs by. Doctor's tenant sweep is the caller.
 */
export async function enumerateDeclaredEnv(
  config: PhoebeConfig,
  configDir: string,
): Promise<PipelineKindDeclaration[]> {
  const perPipeline = await mapPipelines(config, configDir, ({ name, pipeline, registry }) =>
    scheduledKindsOf(config, name, pipeline, registry).map((kind) => ({
      pipeline: name,
      kind: kind.name,
      keys: kind.definition.requiredEnv ?? [],
    })),
  );
  return perPipeline.flat().filter((declaration) => declaration.keys.length > 0);
}

/** One scheduled kind under the config its pipeline's engine child runs it with. */
export type PipelineScheduledKind = {
  pipeline: string;
  kind: string;
  definition: AnyWorkKindDefinition;
  config: PhoebeConfig;
};

/**
 * Every scheduled kind, pipeline by pipeline, paired with its pipeline's config —
 * what a caller needs to resolve the provider each kind runs on (#886). Doctor's
 * tenant sweep is the caller.
 */
export async function enumerateScheduledKinds(
  config: PhoebeConfig,
  configDir: string,
): Promise<PipelineScheduledKind[]> {
  const perPipeline = await mapPipelines(
    config,
    configDir,
    ({ name, pipeline, registry, rowConfig }) =>
      scheduledKindsOf(config, name, pipeline, registry).map((kind) => ({
        pipeline: name,
        kind: kind.name,
        definition: kind.definition,
        config: rowConfig,
      })),
  );
  return perPipeline.flat();
}

export async function enumeratePipelines(
  config: PhoebeConfig,
  configDir: string,
): Promise<EnumeratedPipeline[]> {
  return await mapPipelines(config, configDir, ({ name, pipeline, registry }) => {
    const owned = pipelineOwnedKinds({ pipelines: config.pipelines, name, pipeline });
    const scheduled = scheduledKindsOf(config, name, pipeline, registry);
    const wakeEvents = pooledWakeEvents(scheduled);
    const noticeEnv = noticeEnvKeys(config.notice);
    return {
      name,
      disabled: pipeline.disabled,
      priority: pipeline.priority,
      concurrency: pipeline.concurrency,
      needsClone: owned.some((kind) => {
        const mode = registry.get(kind)?.definition.workspace;
        return mode !== undefined && CLONE_WORKSPACE_MODES.has(mode);
      }),
      env: [...new Set([...declaredEnvKeys(scheduled), ...noticeEnv])],
      ...(noticeEnv.length > 0 ? { noticeEnv } : {}),
      kinds: scheduled.map((kind) => kind.name),
      ...(wakeEvents !== null ? { wakeEvents } : {}),
      ...(pipeline.spend !== undefined ? { spend: pipeline.spend } : {}),
      ...(config.spend !== undefined ? { tenantSpend: config.spend } : {}),
      fingerprint: pipelineFingerprint(name, pipeline, config),
    };
  });
}

export type ParsedPipelinesArgs = {
  configPath: string | undefined;
  probe: boolean;
  help: boolean;
};

/**
 * Parse the subcommand's argv. `--probe` asks the checkout whether it supports
 * enumeration at all and reads no config: capability is a property of the
 * engine, validity a property of the tenant, and a supervisor that could not
 * tell them apart would spawn a `work` pipeline against a config it already knows is
 * broken (#401).
 */
export function parsePipelinesArgs(argv: readonly string[]): ParsedPipelinesArgs {
  let configPath: string | undefined;
  let probe = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--probe") {
      probe = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const config = matchConfigFlag(argv, i);
    if (config !== undefined) {
      configPath = config.value;
      i += config.consumed - 1;
      continue;
    }
    throw new Error(
      `Unknown argument \`${String(arg)}\` for \`phoebe pipelines\`. ` +
        `See \`phoebe pipelines --help\`.`,
    );
  }
  return { configPath, probe, help };
}

const PIPELINES_HELP_TEXT = `phoebe pipelines — print this tenant's pipelines as JSON

Usage:
  phoebe pipelines [--config <path>]   One JSON object: { version, pipelines[] }
  phoebe pipelines --probe             Report what this engine supports

Each pipeline carries its name, the hot knobs (disabled, priority, and its own and its
tenant's spend limits), its concurrency,
whether it needs the tenant's git clone, the env keys and kinds it schedules, the GitHub events
that wake it, and an opaque fingerprint that moves
when the pipeline's cold config does. The supervisor reads it; nothing else does.
`;

function assertTenantConfig(userConfig: { workspace?: unknown }, configPath: string): void {
  if (userConfig.workspace === undefined) return;
  throw new Error(
    `${configPath} is a workspace root (it carries a \`workspace\` block). Pipelines are pipelines ` +
      `of work inside one tenant — enumerate a tenant's config instead.`,
  );
}

/**
 * `phoebe pipelines [--config <path>]`. Prints one JSON object as the final
 * line of stdout — final, not only, so a chatty custom kind module loading
 * during enumeration cannot corrupt the answer.
 */
export async function runPipelinesCli(argv: readonly string[]): Promise<void> {
  const parsed = parsePipelinesArgs(argv);
  if (parsed.help) {
    process.stdout.write(PIPELINES_HELP_TEXT);
    return;
  }
  if (parsed.probe) {
    const probe: PipelineProbe = {
      version: PIPELINE_ENUMERATION_VERSION,
      supported: true,
      container: true,
    };
    process.stdout.write(`${JSON.stringify(probe)}\n`);
    return;
  }
  const configPath = await followConfigPointer(resolveConfigPath(parsed.configPath, process.cwd()));
  const userConfig = await loadUserConfig(configPath);
  assertTenantConfig(userConfig, configPath);
  const overlaid = applyEnvOverlay(userConfig, process.env);
  const config = resolveConfig(overlaid, { dataBase: resolveDataBase(process.env) });
  const enumeration: PipelineEnumeration = {
    version: PIPELINE_ENUMERATION_VERSION,
    pipelines: await enumeratePipelines(config, dirname(configPath)),
  };
  process.stdout.write(`${JSON.stringify(enumeration)}\n`);
}
