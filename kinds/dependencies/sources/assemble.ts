import type { WorkKindRunCtx } from "../../../src/work-kinds/definition.ts";
import { createDepsDevClient, type DepsDevClient } from "../registry/deps-dev.ts";
import { createOsvClient, type OsvClient } from "../registry/osv.ts";
import { nativeRows } from "../rows/index.ts";
import { createToolRunner } from "../rows/tool.ts";
import { AGENT_SOURCE_NAME, runAgentSource } from "./agent.ts";
import { detectNative, NATIVE_SOURCE_NAME, type NativeProject } from "./native.ts";
import { RENOVATE_SOURCE_NAME, RENOVATE_TIMEOUT_MS, runRenovateSource } from "./renovate.ts";
import type { SourceRun } from "./run.ts";
import type { SourceResult } from "./source.ts";

export const SOURCE_NAMES = [NATIVE_SOURCE_NAME, AGENT_SOURCE_NAME, RENOVATE_SOURCE_NAME] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];

/** Each source's deadline. Renovate gets a minute past its own kill so it reports first. */
export const SOURCE_TIMEOUT_MS: Record<SourceName, number> = {
  [NATIVE_SOURCE_NAME]: 15 * 60_000,
  [AGENT_SOURCE_NAME]: 30 * 60_000,
  [RENOVATE_SOURCE_NAME]: RENOVATE_TIMEOUT_MS + 60_000,
};

const TOOL_ENV = ["PATH", "HOME"] as const;

export type RegistryClients = { depsDev: DepsDevClient; osv: OsvClient };

/** A detector's sources for one run, by the names its options list. */
export type CreateSources = (
  ctx: WorkKindRunCtx,
  names: readonly SourceName[],
) => Promise<SourceRun[]>;

/** The native pass a detector runs over the projects the rows claimed, at the run's clock. */
export type NativePass = (
  projects: readonly NativeProject[],
  deps: RegistryClients & { log: (line: string) => void; now: Date },
) => Promise<SourceResult>;

let shared: RegistryClients | null = null;

/**
 * One pair of clients per process, made on first use. Their caches are what
 * let the hourly security pass and the daily updates pass share an OSV
 * advisory detail, and a deps.dev answer within its hour.
 */
export function sharedClients(): RegistryClients {
  shared ??= { depsDev: createDepsDevClient(), osv: createOsvClient() };
  return shared;
}

/**
 * The real sources. Native detection runs before any source starts, because
 * the agent is told which manifests the rows claimed; with the native source
 * off, the rows claim nothing and the agent covers every manifest. Package
 * managers run in the unit's execution. Renovate runs in the engine, so it gets
 * the engine's workspace and never the one the unit works in.
 */
export function realSources(clients: RegistryClients, native: NativePass): CreateSources {
  return async (ctx, names) => {
    const { execution, engineWorkspace } = ctx;
    if (execution === undefined || engineWorkspace === undefined) {
      throw new Error("the dependency sources need a unit's execution and the engine's workspace.");
    }
    const log = (line: string) => ctx.log(line);
    const now = ctx.clock.now();
    const env: NodeJS.ProcessEnv = {};
    for (const name of TOOL_ENV) if (ctx.env[name] !== undefined) env[name] = ctx.env[name];
    const nativeDeadline = new AbortController();
    let unseen = false;
    const rows = nativeRows({
      run: createToolRunner({
        env,
        start: execution.start,
        signal: AbortSignal.any([ctx.signal, nativeDeadline.signal]),
      }),
      disk: execution,
      log,
      incomplete: () => {
        unseen = true;
      },
    });
    const detection = names.includes(NATIVE_SOURCE_NAME)
      ? await detectNative(rows, ctx.workspace.dir, log)
      : { projects: [], claimed: [], partial: false };

    return names.map((name): SourceRun => {
      const timeoutMs = SOURCE_TIMEOUT_MS[name];
      switch (name) {
        case NATIVE_SOURCE_NAME:
          return {
            name,
            timeoutMs,
            run: async (signal) => {
              signal.addEventListener("abort", () => nativeDeadline.abort(), { once: true });
              const result = await native(detection.projects, { ...clients, log, now });
              return result.ok && (detection.partial || unseen)
                ? { ...result, partial: true }
                : result;
            },
          };
        case AGENT_SOURCE_NAME:
          return {
            name,
            timeoutMs,
            run: (signal) =>
              runAgentSource(
                {
                  ...ctx,
                  agent: { ...ctx.agent, run: (opts) => ctx.agent.run({ ...opts, signal }) },
                },
                { claimed: detection.claimed },
              ),
          };
        case RENOVATE_SOURCE_NAME:
          return {
            name,
            timeoutMs,
            run: async (signal) =>
              await runRenovateSource({ ...ctx, workspace: engineWorkspace, signal }),
          };
      }
    });
  };
}
