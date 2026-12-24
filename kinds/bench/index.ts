import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureInHub, issuesPipelineConfig, parseSuite, runBench } from "../../src/bench-run.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import type {
  BenchContenderSpec,
  BenchFixture,
  BenchSuite,
  BenchTrial,
} from "../../src/contracts/bench.ts";
import type { AgentRunRecord } from "../../src/contracts/unit-record.ts";
import { defaultGit, type GitRunner } from "../../src/git-model.ts";
import { changedGuidance } from "../../src/guidance.ts";
import { pipelineOwnedKinds } from "../../src/pipeline.ts";
import { selectProviderForKind } from "../../src/provider-selection.ts";
import { PHOEBE_QUARANTINE_LABEL } from "../../src/quarantine.ts";
import {
  defineWorkKind,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkKindRunResult,
} from "../../src/work-kinds/definition.ts";
import { GOVERNING_CONFIG } from "../observer/edit.ts";
import {
  MAIN_CONTENDER,
  PR_CONTENDER,
  renderBadSuiteComment,
  renderBenchComment,
  renderNoFixturesComment,
  renderNoSuiteComment,
  renderNothingToMeasureComment,
} from "./comment.ts";
import { BENCH_LABEL } from "./label.ts";
import { resolveBenchOptions, type BenchKindOptions } from "./options.ts";
import {
  resolveSides,
  settingsDiffer,
  type IssuesSettings,
  type RunSettingsChild,
  type Side,
} from "./sides.ts";

export { BENCH_LABEL };

export const BENCH_KIND_NAME = "bench";

/** The kind's placeholder prompt, an absolute path into the engine checkout. */
export const BENCH_PROMPT_FILE = join(import.meta.dirname, "prompt.md");

/** One labelled PR. `revision` is its head, so a push is a new unit to the engine. */
export type BenchUnit = {
  ref: string;
  github: { objectType: "pr"; id: number };
  revision: string;
  pr: { number: number; title: string; headSha: string; headRefName: string; labels: string[] };
};

export type BenchGathered = { units: BenchUnit[] };

/** Test seams: the bench itself, git in the hub clone, the config read, the runtime root. */
export type BenchKindDeps = {
  runBench?: typeof runBench;
  git?: GitRunner;
  runSettingsChild?: RunSettingsChild;
  /** Where the suite and the deployment's prompts resolve: the process cwd. */
  runtimeRoot?: string;
};

/**
 * The pipeline that declares the kind. It must schedule nothing else and hold
 * one slot: a bench runs for hours, and sharing a pipeline would hold a slot
 * work wanted.
 */
export function benchPipelineOf(config: PhoebeConfig, at: string): string {
  for (const [name, pipeline] of Object.entries(config.pipelines)) {
    if (pipeline.kinds[BENCH_KIND_NAME] === undefined) continue;
    const others = pipelineOwnedKinds({ pipelines: config.pipelines, name, pipeline }).filter(
      (kind) => kind !== BENCH_KIND_NAME,
    );
    if (others.length > 0) {
      throw new Error(
        `${at}: bench needs a pipeline of its own, and \`pipelines.${name}\` also runs ` +
          `${others.join(", ")}. Declare it under a new pipeline, e.g. ` +
          `\`pipelines.bench.kinds.bench\`.`,
      );
    }
    if (pipeline.concurrency !== 1) {
      throw new Error(
        `${at}: bench runs one bench at a time, and \`pipelines.${name}.concurrency\` is ` +
          `${pipeline.concurrency}. Leave it unset or set it to 1.`,
      );
    }
    return name;
  }
  throw new Error(`${at}: no pipeline declares the bench kind.`);
}

function deploymentSettings(config: PhoebeConfig): IssuesSettings {
  const selection = selectProviderForKind({
    kind: "issues",
    env: {},
    config: issuesPipelineConfig(config),
  });
  return {
    provider: selection.provider,
    model: selection.model,
    effort: selection.effort ?? null,
  };
}

/** The suite cut to its newest `max` fixtures, by PR number, newest first. */
export function trimSuite(suite: BenchSuite, max: number): BenchSuite {
  const fixtures = [...suite.fixtures].sort((a, b) => b.pr.number - a.pr.number).slice(0, max);
  return { ...suite, fixtures };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every agent run a trial made, its judge's last. */
export function trialAgentRuns(trial: BenchTrial): AgentRunRecord[] {
  const judged = trial.judgement?.run ?? null;
  return judged === null ? trial.agentRuns : [...trial.agentRuns, judged];
}

function contenderOf(name: string, side: Side, promptFile: string): BenchContenderSpec {
  return {
    name,
    promptFile,
    ...(side.settings === null
      ? {}
      : {
          provider: side.settings.provider,
          model: side.settings.model,
          effort: side.settings.effort,
        }),
  };
}

export function createBenchKind(
  config: PhoebeConfig,
  options: BenchKindOptions,
  deps: BenchKindDeps = {},
): WorkKindDefinition<BenchGathered, BenchUnit> {
  benchPipelineOf(config, `kinds.${BENCH_KIND_NAME}`);
  const bench = deps.runBench ?? runBench;
  const git = deps.git ?? defaultGit;
  const runtimeRoot = deps.runtimeRoot ?? process.cwd();

  function finish(ctx: WorkKindRunCtx, unit: BenchUnit, body: string): void {
    ctx.github.postUnitComment(unit.github, body);
    ctx.github.removeUnitLabel(unit.github, BENCH_LABEL);
  }

  function ensurePrHead(hub: string, unit: BenchUnit): void {
    const present = (): boolean => {
      try {
        git(["cat-file", "-e", `${unit.pr.headSha}^{commit}`], { cwd: hub, stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    };
    if (present()) return;
    git(
      [
        "fetch",
        "--quiet",
        "--no-write-fetch-head",
        "origin",
        `+refs/pull/${unit.pr.number}/head:refs/phoebe-bench/pr-${unit.pr.number}`,
      ],
      { cwd: hub, stdio: "pipe" },
    );
    if (!present()) {
      throw new Error(
        `PR #${unit.pr.number}'s head ${unit.pr.headSha} is not in the hub clone after a ` +
          `fetch; it was probably pushed over. The next poll benches the new head.`,
      );
    }
  }

  function mergedPrChangedGuidance(ctx: WorkKindRunCtx, fixture: BenchFixture): boolean {
    const hub = ctx.config.paths.repoDir;
    try {
      for (const sha of [fixture.baseSha, fixture.pr.headSha]) {
        ensureInHub(git, ctx.config, fixture, sha);
      }
      return (
        changedGuidance({ git, repoDir: hub, from: fixture.baseSha, to: fixture.pr.headSha })
          .length > 0
      );
    } catch (error) {
      ctx.log(
        `could not read what PR #${fixture.pr.number} changed, so its fixture stays in. ${message(error)}`,
      );
      return false;
    }
  }

  return defineWorkKind<BenchGathered, BenchUnit>({
    name: BENCH_KIND_NAME,
    oneShotEligible: true,
    promptFile: BENCH_PROMPT_FILE,
    workspace: "scratch",
    report: {
      noun: "PR(s) labelled for bench",
      describe: (unit) => `bench of PR #${unit.pr.number} at ${unit.pr.headSha.slice(0, 12)}`,
    },

    async fetch(ctx) {
      const units = ctx.github
        .listLabeledPrs(BENCH_LABEL, [PHOEBE_QUARANTINE_LABEL])
        .map((pr): BenchUnit => ({
          ref: `pr:${pr.number}`,
          github: { objectType: "pr", id: pr.number },
          revision: pr.headSha,
          pr: {
            number: pr.number,
            title: pr.title,
            headSha: pr.headSha,
            headRefName: pr.headRefName,
            labels: pr.labels,
          },
        }));
      return { units };
    },

    select(gathered, ctx) {
      const total = gathered.units.length;
      let inFlight = 0;
      let quarantinedInMemory = 0;
      let quarantineLabelled = 0;
      for (const unit of gathered.units) {
        if (ctx.inFlight.has(unit.ref)) {
          inFlight += 1;
          continue;
        }
        if (ctx.quarantined.has(unit.ref)) {
          quarantinedInMemory += 1;
          continue;
        }
        if (unit.pr.labels.includes(PHOEBE_QUARANTINE_LABEL)) {
          quarantineLabelled += 1;
          continue;
        }
        return { unit, skipped: [], total };
      }
      const skipped = [
        ...(inFlight > 0 ? [{ reason: "in flight", count: inFlight }] : []),
        ...(quarantineLabelled > 0
          ? [{ reason: PHOEBE_QUARANTINE_LABEL, count: quarantineLabelled }]
          : []),
        ...(quarantinedInMemory > 0
          ? [{ reason: "quarantined in memory", count: quarantinedInMemory }]
          : []),
      ];
      return { unit: null, skipped, total };
    },

    async run(unit, ctx): Promise<WorkKindRunResult> {
      const prName = `PR #${unit.pr.number}`;
      const suiteFile = resolve(runtimeRoot, options.suite);
      if (!existsSync(suiteFile)) {
        finish(ctx, unit, renderNoSuiteComment(options.suite));
        const summary = `${prName}: no suite at ${options.suite}, nothing ran`;
        ctx.log(summary);
        return { summary };
      }
      let suite: BenchSuite;
      try {
        suite = parseSuite(readFileSync(suiteFile, "utf8"), ctx.config.repoSlug);
      } catch (error) {
        finish(ctx, unit, renderBadSuiteComment(options.suite, message(error)));
        const summary = `${prName}: the suite at ${options.suite} did not read, nothing ran`;
        ctx.log(`${summary}. ${message(error)}`);
        return { summary };
      }

      const hub = ctx.config.paths.repoDir;
      ctx.origin.fetch();
      const mainSha = ctx.origin.branchHead(ctx.config.defaultBranch);
      ensurePrHead(hub, unit);
      const scratch = ctx.workspace.scratch;
      const sides = resolveSides({
        git,
        hub,
        runtimeRoot,
        configFile: GOVERNING_CONFIG,
        promptFile: issuesPipelineConfig(ctx.config).promptFiles.issue,
        mainSha,
        prSha: unit.pr.headSha,
        scratch,
        env: ctx.env,
        providerEnv: ctx.config.providerEnv,
        ...(deps.runSettingsChild !== undefined ? { runChild: deps.runSettingsChild } : {}),
        log: (line) => ctx.log(line),
      });

      const promptChanged = sides.pr.prompt.text !== sides.main.prompt.text;
      const deployment = deploymentSettings(ctx.config);
      if (
        !promptChanged &&
        sides.guidance.differs.length === 0 &&
        !settingsDiffer(sides.main.settings ?? deployment, sides.pr.settings ?? deployment)
      ) {
        finish(ctx, unit, renderNothingToMeasureComment(unit.pr.headSha));
        const summary = `${prName}: nothing to measure, nothing ran`;
        ctx.log(summary);
        return { summary };
      }

      const notReplayed = suite.fixtures.filter((entry) => mergedPrChangedGuidance(ctx, entry));
      const replayable = suite.fixtures.filter((entry) => !notReplayed.includes(entry));
      if (replayable.length === 0) {
        finish(ctx, unit, renderNoFixturesComment(options.suite, notReplayed));
        const summary = `${prName}: every fixture's PR changed guidance, nothing ran`;
        ctx.log(summary);
        return { summary };
      }

      const promptDir = join(scratch, "prompts");
      mkdirSync(promptDir, { recursive: true });
      const mainPrompt = join(promptDir, `${MAIN_CONTENDER}.md`);
      const prPrompt = join(promptDir, `${PR_CONTENDER}.md`);
      writeFileSync(mainPrompt, sides.main.prompt.text);
      writeFileSync(prPrompt, sides.pr.prompt.text);

      const trimmed = trimSuite({ ...suite, fixtures: replayable }, options.maxFixtures);
      ctx.log(
        `${prName} at ${unit.pr.headSha.slice(0, 12)} against ${ctx.config.defaultBranch} at ` +
          `${mainSha.slice(0, 12)}: ${trimmed.fixtures.length} of ${replayable.length} replayable ` +
          `fixture(s), ${options.repeat} repeat(s)` +
          `${options.judge === null ? "" : `, judged by ${options.judge.provider} ${options.judge.model}`}.`,
      );
      const result = await bench({
        config: ctx.config,
        env: ctx.env,
        suite: trimmed,
        suitePath: options.suite,
        runtimeRoot,
        deploymentDir: runtimeRoot,
        benchConfig: {
          contenders: [
            contenderOf(MAIN_CONTENDER, sides.main, mainPrompt),
            contenderOf(PR_CONTENDER, sides.pr, prPrompt),
          ],
          repeat: options.repeat,
          ...(options.judge === null ? {} : { judge: options.judge }),
        },
        benchConfigPath: null,
        guidance: {
          contenders: { [MAIN_CONTENDER]: mainSha, [PR_CONTENDER]: unit.pr.headSha },
          baselines: mainSha,
        },
        concurrency: 1,
        signal: ctx.signal,
        onTrial: (trial) => {
          for (const run of trialAgentRuns(trial)) ctx.agent.recordRun(run);
        },
        deps: { log: (line) => ctx.log(line) },
      });
      if (result.report.interrupted) {
        throw new Error(
          `the bench of ${prName} (run ${result.runId}) was interrupted after ` +
            `${result.report.recorded}/${result.report.planned} trial(s). The label stays on, ` +
            `so the bench runs again.`,
        );
      }

      finish(
        ctx,
        unit,
        renderBenchComment({
          pr: { number: unit.pr.number, headSha: unit.pr.headSha },
          runId: result.runId,
          report: result.report,
          trials: result.trials,
          sides,
          replayable: replayable.length,
          notReplayed,
        }),
      );
      const rate = (name: string): string => {
        const test = result.report.contenders.find((row) => row.contender.name === name)?.test;
        return test === null || test === undefined || test.rate === null
          ? "—"
          : `${Math.round(test.rate * 100)}%`;
      };
      const summary =
        `${prName}: run ${result.runId}, test pass ${MAIN_CONTENDER} ${rate(MAIN_CONTENDER)}, ` +
        `${PR_CONTENDER} ${rate(PR_CONTENDER)}, over ${trimmed.fixtures.length} fixture(s)`;
      ctx.log(summary);
      return { summary };
    },
  });
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block fails `phoebe pipelines` and the pipeline's boot rather than a run.
 */
export default function benchKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<BenchGathered, BenchUnit> {
  const at = `kinds.${BENCH_KIND_NAME}`;
  return createBenchKind(config, resolveBenchOptions(options, at, process.env));
}
