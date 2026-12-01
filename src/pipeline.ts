import { matchPipelineFlag } from "./cli-flags.ts";
import {
  DEFAULT_PIPELINE_NAME,
  PIPELINE_DEFAULTS,
  PROMPT_FILE_KEY_BY_KIND,
  WORK_KIND_NAMES,
  customKindEntries,
  workKindOverride,
  type PhoebeConfig,
  type PromptFilesConfig,
  type ResolvedPipeline,
} from "./config-schema.ts";
import { envNames, readNumber, settingAt } from "./settings-catalogue.ts";

const POLL_INTERVAL_SETTING = settingAt("pollIntervalMs");

/**
 * Read `--pipeline <name>` / `--pipeline=<name>` off the engine child's argv.
 * Absent, the pipeline is the reserved default — which is why a deployment that has
 * never heard of pipelines keeps running the work it always did.
 */
export function parsePipelineName(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const match = matchPipelineFlag(argv, i);
    if (match !== undefined) return match.value;
  }
  return DEFAULT_PIPELINE_NAME;
}

/**
 * The declared pipeline named `pipeline`. An unknown name is a boot error rather
 * than an empty pipeline: a typo'd `--pipeline` would otherwise start a child that
 * polls forever and finds nothing, which reads as "the tracker is quiet".
 */
export function declaredPipeline(config: PhoebeConfig, name: string): ResolvedPipeline {
  const pipeline = config.pipelines[name];
  if (pipeline === undefined) {
    throw new Error(
      `Unknown pipeline "${name}". This tenant declares: ` +
        `${Object.keys(config.pipelines).join(", ")}.`,
    );
  }
  return pipeline;
}

/**
 * How long an idle cycle of this pipeline waits: what the pipeline declares wins, else
 * `PHOEBE_POLL_INTERVAL_MS`, else the default (#408). The declaration outranks
 * the env var because a fleet-wide cadence is exactly the wrong answer for a
 * pipeline whose whole point is a different one — an intake pipeline polling every 15s
 * beside a work pipeline polling every 5 min. In catalogue terms the pipeline's
 * own `pollIntervalMs` is the more specific path; the env name addresses the
 * tenant leaf it would otherwise inherit, and named pipelines stay file-only.
 */
export function resolvePollIntervalMs(pipeline: ResolvedPipeline, env: NodeJS.ProcessEnv): number {
  if (pipeline.pollIntervalMs !== undefined) return pipeline.pollIntervalMs;
  const fromEnv = readNumber(env, envNames(POLL_INTERVAL_SETTING));
  return fromEnv ?? PIPELINE_DEFAULTS.pollIntervalMs;
}

function kindOwners(pipelines: Record<string, ResolvedPipeline>): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [name, pipeline] of Object.entries(pipelines)) {
    for (const kind of [...pipeline.order, ...Object.keys(customKindEntries(pipeline.kinds))]) {
      if (!owners.has(kind)) owners.set(kind, name);
    }
  }
  return owners;
}

function registeredKindNames(pipeline: ResolvedPipeline): string[] {
  return [...WORK_KIND_NAMES, ...Object.keys(customKindEntries(pipeline.kinds))];
}

/**
 * Every kind this pipeline owns, in priority order: the ones it names first, in that
 * sequence, then the rest in declaration order. Switched-off kinds are still
 * here — `disabled` decides what the pipeline *runs*, not what it owns, which is
 * what lets the enumerator (#417) derive a pipeline's need for a git clone from a
 * fact no hot knob can flip.
 */
export function pipelineOwnedKinds(opts: {
  pipelines: Record<string, ResolvedPipeline>;
  name: string;
  pipeline: ResolvedPipeline;
}): readonly string[] {
  const { pipelines, name, pipeline } = opts;
  const registered = registeredKindNames(pipeline);
  for (const kind of pipeline.order) {
    if (!registered.includes(kind)) {
      throw new Error(
        `Unknown work kind "${kind}" in \`pipelines.${name}.order\`. ` +
          `Use one of: ${registered.join(", ")}.`,
      );
    }
  }
  const owners = kindOwners(pipelines);
  const rest = registered.filter(
    (kind) =>
      !pipeline.order.includes(kind) && (owners.get(kind) ?? DEFAULT_PIPELINE_NAME) === name,
  );
  return [...new Set([...pipeline.order, ...rest])];
}

/**
 * This pipeline's work order: the kinds it owns, minus anything switched off with
 * `kinds.<name>.disabled` — the sole off-switch now that omission from `order`
 * means "no opinion about priority" rather than "never run this".
 */
export function resolvePipelineWorkOrder(opts: {
  pipelines: Record<string, ResolvedPipeline>;
  name: string;
  pipeline: ResolvedPipeline;
}): readonly string[] {
  return pipelineOwnedKinds(opts).filter(
    (kind) => workKindOverride(opts.pipeline.kinds, kind)?.disabled !== true,
  );
}

function resolvePipelinePromptFiles(
  config: PhoebeConfig,
  pipeline: ResolvedPipeline,
): PromptFilesConfig {
  const promptFiles = { ...config.promptFiles };
  for (const [kind, key] of Object.entries(PROMPT_FILE_KEY_BY_KIND)) {
    const declared = workKindOverride(pipeline.kinds, kind)?.promptFile;
    if (declared !== undefined) promptFiles[key] = declared;
  }
  return promptFiles;
}

/**
 * Flatten one pipeline onto the tenant config. The result is an ordinary
 * `PhoebeConfig` — `workOrder`, `workKinds` and `promptFiles` now say what
 * *this pipeline* runs — so every module downstream of here keeps reading the
 * fields it always read and never learns the word "pipeline". The whole
 * `pipelines` block rides along untouched: the poll cadence and the pipeline's
 * concurrency are read back off it by the engine child.
 */
export function selectPipeline(config: PhoebeConfig, name: string): PhoebeConfig {
  const pipeline = declaredPipeline(config, name);
  return {
    ...config,
    workOrder: resolvePipelineWorkOrder({ pipelines: config.pipelines, name, pipeline }),
    workKinds: { ...pipeline.kinds },
    promptFiles: resolvePipelinePromptFiles(config, pipeline),
  };
}
