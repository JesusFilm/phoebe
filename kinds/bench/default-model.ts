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
  settleChange,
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

  function file(
    ctx: WorkKindRunCtx,
    change: DefaultModelChange,
    filing: IssueFiling,
  ): WorkKindRunResult {
    const filed =
      change.filing === undefined
        ? undefined
        : ctx.github
            .listIssuesMentioning(change.id)
            .find((issue) => issue.body.includes(changeMarker(change)));
    if (change.filing === undefined) {
      updateState((state) => ({ ...state, pending: { ...change, filing } }));
    }
    const number =
      filed?.number ?? ctx.github.createIssue({ title: filing.title, body: filing.body });
    updateState((state) => settleChange(state, change, filing.compared));
    const summary = `${filing.summary}, filed #${number}`;
    ctx.log(summary);
    return { summary };
  }

  async function run(unit: DefaultModelUnit, ctx: WorkKindRunCtx): Promise<WorkKindRunResult> {
    const { change } = unit;
    if (change.filing !== undefined) return file(ctx, change, change.filing);

    const name = `default model ${change.before} to ${change.after}`;
    const { provider, model: issuesModel, effort } = deps.issuesSettings(ctx);
    const read = deps.readSuite(ctx);
    if (read.suite === null) {
      return file(ctx, change, {
        ...renderNoBenchIssue({ change, suite: deps.suitePath, error: read.error, issuesModel }),
        compared: false,
        summary: `${name}: no readable suite at ${deps.suitePath}, nothing ran`,
      });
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
    return file(ctx, change, {
      ...renderDefaultModelIssue({
        change,
        runId,
        report,
        trials,
        available: read.suite.fixtures.length,
        issuesModel,
      }),
      compared: true,
      summary:
        `${name}: run ${runId}, test pass ${BEFORE_CONTENDER} ` +
        `${passRate(report, BEFORE_CONTENDER)}, ${NEW_DEFAULT_CONTENDER} ` +
        `${passRate(report, NEW_DEFAULT_CONTENDER)}, over ${suite.fixtures.length} fixture(s)`,
    });
  }

  return { watch, run };
}
