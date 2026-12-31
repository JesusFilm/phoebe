import { join } from "node:path";
import { PHOEBE_BLOCKED_LABEL } from "../../src/blocked.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import { isLabelAlreadyExistsError } from "../../src/gh-error.ts";
import type { Issue } from "../../src/orchestrator.ts";
import { addLabelCreatingIfMissing, processingLabelOf } from "../../src/labels.ts";
import { PHOEBE_QUARANTINE_LABEL } from "../../src/quarantine.ts";
import {
  defineWorkKind,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkKindSkip,
} from "../../src/work-kinds/definition.ts";
import { createPlannedTickets } from "./create.ts";
import {
  assertPlanCanPause,
  PLAN_KIND_NAME,
  resolvePlanOptions,
  type PlanOptions,
} from "./options.ts";
import { APPROVE, PROPOSE_PLAN_TOOL, proposePlanTool, type Plan } from "./tickets.ts";

/** The kind's own prompt, an absolute path into the engine checkout. */
export const PLAN_PROMPT_FILE = join(import.meta.dirname, "prompt.md");

const LABEL_DESCRIPTION = "Phoebe proposes tickets for this spec and creates them once approved";

const SUB_ISSUE_BODY_MAX = 2_000;

/** One spec issue. */
export type PlanUnit = {
  ref: string;
  github: { objectType: "issue"; id: number };
  title: string;
};

export type PlanGathered = { specs: readonly Issue[] };

function whySkipped(issue: Issue, ctx: WorkKindCtx): string | null {
  const ref = `issue:${issue.number}`;
  if (ctx.inFlight.has(ref)) return "in flight";
  if (ctx.paused?.has(ref) === true) return "paused on a question";
  for (const label of [PHOEBE_BLOCKED_LABEL, PHOEBE_QUARANTINE_LABEL, ctx.config.processingLabel]) {
    if (issue.labels.includes(label)) return label;
  }
  return null;
}

function existingSubIssues(specNumber: number, ctx: WorkKindRunCtx): string {
  const subIssues = ctx.github.listSubIssues(specNumber);
  if (subIssues.length === 0) return "(none)";
  return subIssues
    .map(({ number, title, state }) => {
      const body = ctx.github.issueBody(number).trim();
      const shown =
        body.length > SUB_ISSUE_BODY_MAX ? `${body.slice(0, SUB_ISSUE_BODY_MAX)}\n[cut]` : body;
      return `### #${number} (${state}) ${title}\n\n${shown || "(empty body)"}`;
    })
    .join("\n\n");
}

export function createPlanKind(
  config: PhoebeConfig,
  options: PlanOptions,
): WorkKindDefinition<PlanGathered, PlanUnit> {
  let labelEnsured = false;

  function ensureLabel(ctx: WorkKindCtx): void {
    if (labelEnsured || ctx.dryRun === true) return;
    labelEnsured = true;
    try {
      ctx.github.createLabel(options.label, LABEL_DESCRIPTION);
      ctx.log(`Created the label "${options.label}".`);
    } catch (error) {
      if (isLabelAlreadyExistsError(error)) return;
      ctx.log(
        `Could not create the label "${options.label}", so a person has to: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function withLiveLabels(spec: Issue, ctx: WorkKindCtx): Issue[] {
    if (whySkipped(spec, ctx) !== null) return [spec];
    try {
      const labels = ctx.github.issueLabels(spec.number);
      return labels.includes(options.label) ? [{ ...spec, labels }] : [];
    } catch (error) {
      ctx.log(
        `Skipping spec #${spec.number} this cycle, its labels could not be read: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  return defineWorkKind<PlanGathered, PlanUnit>({
    name: PLAN_KIND_NAME,
    oneShotEligible: false,
    pausable: true,
    wakeEvents: ["issue_comment", "issues"],
    promptFile: PLAN_PROMPT_FILE,
    workspace: "readonly",
    usesExecutionBackend: true,
    unitKey: "issue",
    unitLabel: options.label,
    mcpTools: [
      proposePlanTool({ maxTickets: options.maxTickets, maxPauseAge: config.maxPauseAge }),
    ],
    report: {
      noun: `${options.label} spec(s)`,
      describe: (unit) => `plan for spec #${unit.github.id}`,
    },

    async fetch(ctx) {
      const specs = ctx.github.listLabeledIssues(options.label);
      if (specs.length === 0) ensureLabel(ctx);
      return { specs: specs.flatMap((spec) => withLiveLabels(spec, ctx)) };
    },

    select(gathered, ctx) {
      const total = gathered.specs.length;
      const reasons = new Map<string, number>();
      for (const spec of gathered.specs) {
        const reason = whySkipped(spec, ctx);
        if (reason === null) {
          const unit: PlanUnit = {
            ref: `issue:${spec.number}`,
            github: { objectType: "issue", id: spec.number },
            title: spec.title,
          };
          return { unit, skipped: [], total };
        }
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      }
      const skipped = [...reasons].map(([reason, count]): WorkKindSkip => ({ reason, count }));
      return { unit: null, skipped, total };
    },

    async run(unit, ctx) {
      const specNumber = unit.github.id;
      addLabelCreatingIfMissing(ctx.github, specNumber, processingLabelOf(ctx.config), ctx.log);
      await ctx.agent.run({
        promptArgs: {
          ISSUE_NUMBER: String(specNumber),
          MAX_TICKETS: String(options.maxTickets),
          EXISTING_SUB_ISSUES: existingSubIssues(specNumber, ctx),
        },
      });
      return { summary: "ended without proposing a plan" };
    },

    async onAnswer(unit, { tool, data, choice }, ctx) {
      if (tool !== PROPOSE_PLAN_TOOL || choice !== APPROVE) return { outcome: "resume" };
      const numbers = await createPlannedTickets({
        plan: data as Plan,
        specNumber: unit.github.id,
        options,
        ctx,
      });
      const created = numbers.map((number) => `#${number}`).join(", ");
      return {
        outcome: "settled",
        summary: `${numbers.length} ticket${numbers.length === 1 ? "" : "s"} created (${created})`,
      };
    },
  });
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block or a provider that cannot resume fails `phoebe pipelines` and the
 * pipeline's boot rather than a run.
 */
export default function planKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<PlanGathered, PlanUnit> {
  const at = `kinds.${PLAN_KIND_NAME}`;
  const resolved = resolvePlanOptions(options, at);
  assertPlanCanPause(config, at, process.env);
  return createPlanKind(config, resolved);
}
