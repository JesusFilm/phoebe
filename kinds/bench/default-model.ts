import { isDeepStrictEqual } from "node:util";
import type { BenchRunResult } from "../../src/bench-run.ts";
import type { ProviderName } from "../../src/config-schema.ts";
import type { BenchContenderSpec, BenchSuite } from "../../src/contracts/bench.ts";
import type {
  WorkKindCtx,
  WorkKindRunCtx,
  WorkKindRunResult,
} from "../../src/work-kinds/definition.ts";
import { passRate } from "./comment.ts";
import {
  BEFORE_CONTENDER,
  changeMarker,
  NEW_DEFAULT_CONTENDER,
  renderDefaultModelIssue,
  renderNoBenchIssue,
} from "./default-model-issue.ts";
import {
  observeModels,
  readDefaultModelState,
  saveFiling,
  writeDefaultModelState,
  type DefaultModelChange,
  type DefaultModelState,
  type IssueFiling,
} from "./default-model-state.ts";
import type { IssuesSettings } from "./sides.ts";

/** A pending change of the engine's default model. It has no GitHub target. */
export type DefaultModelUnit = { ref: string; change: DefaultModelChange };

/** The suite as it read, or why it did not. `error` is `null` when the file is missing. */
export type SuiteRead = { suite: BenchSuite } | { suite: null; error: string | null };

export type DefaultModelBenchDeps = {
  statePath: string;
  suitePath: string;
  /** The models the engine ships, not the tenant's `defaultModels`. */
  builtInModels: Readonly<Record<ProviderName, string>>;
  issuesSettings(ctx: WorkKindCtx): IssuesSettings;
  readSuite(ctx: WorkKindRunCtx): SuiteRead;
  trim(suite: BenchSuite): BenchSuite;
  bench(
    ctx: WorkKindRunCtx,
    suite: BenchSuite,
    contenders: BenchContenderSpec[],
  ): Promise<BenchRunResult>;
};

/** Watch the engine's default model for the `issues` provider, and bench a change of it. */
export function createDefaultModelBench(deps: DefaultModelBenchDeps) {
  const { statePath } = deps;

  function watch(ctx: WorkKindCtx): DefaultModelUnit | null {
    try {
      const { provider, model } = deps.issuesSettings(ctx);
      const state = readDefaultModelState(statePath);
      const next = observeModels(
        state,
        {
          provider,
          issuesModel: model,
          builtInModel: deps.builtInModels[provider as ProviderName],
        },
        ctx.clock.now().toISOString(),
      );
      if (!isDeepStrictEqual(next, state)) writeDefaultModelState(statePath, next);
      const change = next.pending;
      return change === null
        ? null
        : { ref: `default-model:${change.before}:${change.after}`, change };
    } catch (error) {
      ctx.log(
        `could not check the engine's default model against ${statePath}, so no default-model ` +
          `bench starts. ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  function updateState(update: (state: DefaultModelState) => DefaultModelState): void {
    const state = readDefaultModelState(statePath);
    if (state === null) throw new Error(`${statePath} is gone, so the change it held is lost.`);
    writeDefaultModelState(statePath, update(state));
  }

  function fileIssue(
    ctx: WorkKindRunCtx,
    { title, body, summary }: IssueFiling,
    alreadyFiled?: number,
  ): WorkKindRunResult {
    const number = alreadyFiled ?? ctx.github.createIssue({ title, body });
    updateState((state) => ({ ...state, pending: null }));
    const line = `${summary}, filed #${number}`;
    ctx.log(line);
    return { summary: line };
  }

  function fileSaved(
    ctx: WorkKindRunCtx,
    change: DefaultModelChange,
    filing: IssueFiling,
  ): WorkKindRunResult {
    const marker = changeMarker(change);
    const filed = ctx.github
      .listIssuesMentioning(change.id)
      .find((issue) => issue.body.includes(marker));
    return fileIssue(ctx, filing, filed?.number);
  }

  function saveAndFile(
    ctx: WorkKindRunCtx,
    change: DefaultModelChange,
    filing: IssueFiling,
    compared: boolean,
  ): WorkKindRunResult {
    updateState((state) => saveFiling(state, change, filing, compared));
    return fileIssue(ctx, filing);
  }

  async function run(unit: DefaultModelUnit, ctx: WorkKindRunCtx): Promise<WorkKindRunResult> {
    const { change } = unit;
    if (change.filing !== undefined) return fileSaved(ctx, change, change.filing);

    const name = `default model ${change.before} to ${change.after}`;
    const { provider, model: issuesModel, effort } = deps.issuesSettings(ctx);
    const read = deps.readSuite(ctx);
    if (read.suite === null) {
      const filing = {
        ...renderNoBenchIssue({ change, suite: deps.suitePath, error: read.error, issuesModel }),
        summary: `${name}: no readable suite at ${deps.suitePath}, nothing ran`,
      };
      return saveAndFile(ctx, change, filing, false);
    }

    ctx.origin.fetch();
    const suite = deps.trim(read.suite);
    const { runId, report, trials } = await deps.bench(ctx, suite, [
      { name: BEFORE_CONTENDER, provider, model: change.before, effort },
      { name: NEW_DEFAULT_CONTENDER, provider, model: change.after, effort },
    ]);
    if (report.interrupted) {
      throw new Error(
        `the bench of ${name} (run ${runId}) was interrupted after ` +
          `${report.recorded}/${report.planned} trial(s). The change stays pending, so the bench ` +
          "runs again.",
      );
    }
    const filing = {
      ...renderDefaultModelIssue({
        change,
        runId,
        report,
        trials,
        available: read.suite.fixtures.length,
        issuesModel,
      }),
      summary:
        `${name}: run ${runId}, test pass ${BEFORE_CONTENDER} ` +
        `${passRate(report, BEFORE_CONTENDER)}, ${NEW_DEFAULT_CONTENDER} ` +
        `${passRate(report, NEW_DEFAULT_CONTENDER)}, over ${suite.fixtures.length} fixture(s)`,
    };
    return saveAndFile(ctx, change, filing, true);
  }

  return { watch, run };
}
