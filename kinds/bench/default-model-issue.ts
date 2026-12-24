import type { BenchTrial } from "../../src/contracts/bench.ts";
import type { BenchReport } from "../../src/contracts/bench-report.ts";
import {
  closingLines,
  comparisonTable,
  figureRows,
  reportRow,
  scopeText,
  selectCommand,
  settingsCell,
  SMALL_SUITE_NOTE,
} from "./comment.ts";
import type { DefaultModelChange } from "./default-model-state.ts";

/** The names the two contenders run under, in the report and the issue. */
export const BEFORE_CONTENDER = "before";
export const NEW_DEFAULT_CONTENDER = "new-default";

/** The hidden line every issue of this kind ends with. */
export function changeMarker(change: DefaultModelChange): string {
  return `<!-- phoebe-default-model-bench change=${change.id} -->`;
}

export type IssueText = { title: string; body: string };

function changeLine(change: DefaultModelChange): string {
  return (
    `The engine's default model for \`${change.provider}\` changed from ` +
    `\`${change.builtInBefore}\` to \`${change.after}\`. Before the change, Phoebe ran ` +
    `\`issues\` here on \`${change.before}\`.`
  );
}

function chooseModelLines(change: DefaultModelChange, issuesModel: string): string[] {
  const other = issuesModel === change.after ? change.before : change.after;
  return [
    "### Keep or change the model",
    "",
    `Phoebe now runs \`issues\` here on \`${issuesModel}\`. To run \`${other}\` instead, name it ` +
      "for the `issues` kind, in the pipeline that runs `issues`:",
    "",
    "```ts",
    `issues: { provider: "${change.provider}", model: "${other}" }`,
    "```",
    "",
    "`PHOEBE_ISSUES_MODEL` in the environment sets the same thing and beats the config file. " +
      "When neither the config nor the environment names a model, `issues` follows the engine's default.",
    "",
  ];
}

function failedThroughoutLines(
  change: DefaultModelChange,
  report: BenchReport,
  trials: readonly BenchTrial[],
): string[] {
  const failed = report.contenders.filter((row) => row.trials > 0 && row.outcomes.completed === 0);
  if (failed.length === 0) return [];
  const committed = (name: string): number =>
    trials.filter((trial) => trial.contender === name && trial.change === "committed").length;
  return [
    "> [!WARNING]",
    ...failed.map(
      ({ contender, trials: count }) =>
        `> Every trial of \`${contender.name}\` (${contender.provider} \`${contender.model}\`) ` +
        `failed or timed out, and ${committed(contender.name)} of ${count} left commits.`,
    ),
    `> The \`${change.provider}\` CLI in this deployment's image may be too old for the model, or ` +
      "the model may no longer be offered.",
    ...(failed.some(({ contender }) => committed(contender.name) > 0)
      ? [
          "> A trial that left commits did reach the model, so neither of those explains why it failed.",
        ]
      : []),
    "",
  ];
}

export type DefaultModelIssueInput = {
  change: DefaultModelChange;
  runId: string;
  report: BenchReport;
  trials: readonly BenchTrial[];
  /** How many fixtures the suite holds, before `maxFixtures` trimmed them. */
  available: number;
  /** The model `issues` runs on now. */
  issuesModel: string;
};

/** The issue one default-model bench files. */
export function renderDefaultModelIssue(input: DefaultModelIssueInput): IssueText {
  const { change, report, trials } = input;
  const names = [BEFORE_CONTENDER, NEW_DEFAULT_CONTENDER] as const;
  const settingsOf = (name: string): string => settingsCell(null, reportRow(report, name));
  const lines = [
    ...failedThroughoutLines(change, report, trials),
    changeLine(change),
    "",
    `Bench compared \`${change.before}\` with \`${change.after}\` in run \`${input.runId}\`: ` +
      `${scopeText(report, input.available)}. Both contenders ran on the provider, effort and ` +
      "prompt `issues` uses now, and differ only in model.",
    "",
    ...comparisonTable(names, [
      ["Settings", settingsOf(BEFORE_CONTENDER), settingsOf(NEW_DEFAULT_CONTENDER)],
      ...figureRows(report, trials, names),
    ]),
    "",
    ...closingLines(report, trials),
    SMALL_SUITE_NOTE,
    "",
    ...chooseModelLines(change, input.issuesModel),
    changeMarker(change),
  ];
  return {
    title: `Bench: ${change.before} against ${change.after}, the engine's new default ${change.provider} model`,
    body: `${lines.join("\n")}\n`,
  };
}

/** The issue filed when there is no suite to run. `error` is `null` when the file is missing. */
export function renderNoBenchIssue(input: {
  change: DefaultModelChange;
  suite: string;
  error: string | null;
  issuesModel: string;
}): IssueText {
  const { change, suite, error } = input;
  const why =
    error === null
      ? [`This deployment has no suite at \`${suite}\`.`]
      : [`The suite at \`${suite}\` could not be read:`, "", "```text", error, "```"];
  const lines = [
    `Bench did not run, so \`${change.before}\` and \`${change.after}\` were not compared. ${why[0]}`,
    ...why.slice(1),
    "",
    changeLine(change),
    "",
    error === null
      ? "Pin a suite in the deployment directory:"
      : "Fix the file, or pin a new suite in the deployment directory:",
    "",
    "```sh",
    selectCommand(suite),
    "```",
    "",
    "The kind will bench the next change of the engine's default model with it, but not this " +
      "one. To compare these two models yourself, name them as contenders in a bench config and " +
      "run `phoebe bench run`.",
    "",
    ...chooseModelLines(change, input.issuesModel),
    changeMarker(change),
  ];
  return {
    title: `Bench did not run: ${change.before} against ${change.after}, the engine's new default ${change.provider} model`,
    body: `${lines.join("\n")}\n`,
  };
}
