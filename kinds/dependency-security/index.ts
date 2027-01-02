import type { PhoebeConfig } from "../../src/config-schema.ts";
import { addLabelCreatingIfMissing, type PhoebeLabel } from "../../src/labels.ts";
import {
  defineWorkKind,
  type WorkKindDefinition,
  type WorkKindRunCtx,
} from "../../src/work-kinds/definition.ts";
import {
  applyFiling,
  decideFiling,
  DEPENDENCIES_LABEL,
  readFiled,
  type FilingAction,
} from "../dependencies/filing.ts";
import { bundleKey } from "../dependencies/fingerprint.ts";
import { everyMs, isRecord } from "../dependencies/options.ts";
import { describeMinSeverity } from "../dependencies/policy.ts";
import { createScanInterval } from "../dependencies/scan-interval.ts";
import { DEPENDENCY_DETECT_PROMPT_FILE } from "../dependencies/sources/agent.ts";
import {
  realSources,
  sharedClients,
  type CreateSources,
} from "../dependencies/sources/assemble.ts";
import { runNativeSecuritySource } from "../dependencies/sources/native.ts";
import { isTrackingBody, transitiveRows } from "./body.ts";
import { runSources } from "../dependencies/sources/run.ts";
import { readParked, releaseParked } from "../dependency-updates/parked.ts";
import { commentedBundleIssues, readMoved, transitiveBundleIssues } from "./moved.ts";
import {
  FIXED_LABELS,
  resolveDependencySecurityOptions,
  type DependencySecurityOptions,
} from "./options.ts";
import { isSecurityKey, planSecurity } from "./plan.ts";
import { retireUncovered } from "./retire.ts";
import { actOnVerdicts, verdictIssues } from "./verdict.ts";

export const DEPENDENCY_SECURITY_KIND_NAME = "dependency-security";
export const SCAN_REF = `${DEPENDENCY_SECURITY_KIND_NAME}:scan`;

/** The one unit: a scan, its revision the window it falls in. */
export type ScanUnit = {
  ref: string;
  revision: string;
  /**
   * When the poll found the scan due. The engine can take the checkout before
   * it calls `run`, so this is the time known to come before it. `run` uses its
   * own start when this is absent.
   */
  foundDueAt?: Date;
};

export type DependencySecurityGathered = { due: ScanUnit | null };

/** Test seam: the sources behind the kind. */
export type DependencySecurityDeps = { createSources?: CreateSources };

type Kept = { uncovered: number[] };

function isKept(value: unknown): value is Kept {
  return (
    isRecord(value) &&
    Array.isArray(value["uncovered"]) &&
    value["uncovered"].every((issue) => typeof issue === "number")
  );
}

function routeFixedIssues(
  actions: readonly FilingAction[],
  issues: ReadonlyMap<number, { body: string; labels: readonly string[] }>,
  routingLabel: PhoebeLabel,
  ctx: Pick<WorkKindRunCtx, "github" | "log">,
): void {
  for (const a of actions) {
    if (a.action !== "update") continue;
    const before = issues.get(a.issue);
    if (before === undefined) continue;
    const routes = a.planned.labels?.some((l) => l.name === routingLabel.name) === true;
    if (!routes) {
      if (!before.labels.includes(routingLabel.name)) continue;
      try {
        ctx.github.removeIssueLabel(a.issue, routingLabel.name);
        ctx.log(`#${a.issue}: no fix is left; took off "${routingLabel.name}".`);
      } catch (error) {
        ctx.log(
          `#${a.issue}: no fix is left but could not remove label "${routingLabel.name}"; remove it by hand. ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    if (!isTrackingBody(before.body)) continue;
    if (before.labels.includes(routingLabel.name)) continue;
    try {
      addLabelCreatingIfMissing(ctx.github, a.issue, routingLabel, (line) => ctx.log(line));
      ctx.log(`#${a.issue}: a fix is out; routed with "${routingLabel.name}".`);
    } catch (error) {
      ctx.log(
        `#${a.issue}: a fix is out but could not add label "${routingLabel.name}"; add it by hand. ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function createDependencySecurityKind(
  config: PhoebeConfig,
  options: DependencySecurityOptions,
  deps: DependencySecurityDeps = {},
): WorkKindDefinition<DependencySecurityGathered, ScanUnit> {
  if (FIXED_LABELS.includes(config.readyLabel)) {
    throw new Error(
      `kinds.${DEPENDENCY_SECURITY_KIND_NAME}: the ready label "${config.readyLabel}" is one every ` +
        "security issue wears; a pipeline running `issues` would take tracking tickets for its own.",
    );
  }
  if (options.label === config.readyLabel) {
    throw new Error(
      `kinds.${DEPENDENCY_SECURITY_KIND_NAME}: \`label\` must not be the ready label ` +
        `"${config.readyLabel}"; a pipeline running \`issues\` would take the ticket for its own.`,
    );
  }
  const createSources = deps.createSources ?? realSources(sharedClients(), runNativeSecuritySource);
  const window = everyMs(options.every);
  const routingLabel: PhoebeLabel = {
    name: options.label,
    description: "A dependency bundle for Phoebe to update",
  };
  const scans = createScanInterval<Kept>({
    config,
    kind: DEPENDENCY_SECURITY_KIND_NAME,
    every: options.every,
    nothing: { uncovered: [] },
    isKept,
  });
  let uncovered: number[] = [];

  async function scan(unit: ScanUnit, ctx: WorkKindRunCtx): Promise<void> {
    const now = ctx.clock.now();
    const sources = await createSources(ctx, options.sources);
    const { candidates, finished, complete } = await runSources(sources, ctx);
    if (finished.length === 0) {
      throw new Error("every dependency source failed; nothing to file this window.");
    }

    const filed = readFiled(ctx);
    const bundleIssues =
      options.transitive === "bundle" ? transitiveBundleIssues(filed.issues) : [];
    const parked = readParked(commentedBundleIssues(bundleIssues), ctx);
    const moved = readMoved(filed.prs, bundleIssues, parked);

    const plan = planSecurity(candidates, {
      minSeverity: options.minSeverity,
      routingLabel,
      bootstrapperPin: options.bootstrapperPin,
      transitive: options.transitive,
      moved,
    });
    const routed = plan.planned.filter((p) => p.routed).length;
    ctx.log(
      `${candidates.length} candidate(s): ${plan.bootstrapper} bootstrapper pin(s) left to ` +
        `\`phoebe upgrade\`, ${plan.below} with every advisory under minSeverity ` +
        `(${describeMinSeverity(options.minSeverity)}), not filed here, ${plan.unfixable} transitive ` +
        `with no fix released, not tracked; ${routed} issue(s) with a fix, ` +
        `${plan.planned.length - routed} awaiting one.`,
    );

    const criticalNow = new Map(
      plan.planned.map((p) => [
        bundleKey(p.bundle),
        new Set(
          p.bundle.candidates
            .flatMap((c) => c.advisories)
            .filter((a) => a.severity === "critical")
            .map((a) => a.id),
        ),
      ]),
    );
    const judged = actOnVerdicts(
      filed.issues,
      readParked(verdictIssues(filed.issues, options.label), ctx),
      options.label,
      ctx,
      criticalNow,
    );
    const retired = retireUncovered(
      judged,
      {
        plan,
        moved,
        prs: filed.prs,
        routingLabel: options.label,
        processingLabel: config.processingLabel,
        transitive: options.transitive,
        minSeverity: options.minSeverity,
        complete,
        uncovered: new Set(scans.kept(ctx).uncovered),
      },
      ctx,
    );
    uncovered = [...retired.uncovered];
    const issues = retired.issues;
    const decided = decideFiling(plan.planned, issues, filed.prs, {
      routingLabel: options.label,
      cap: options.prConcurrentLimit === 0 ? null : options.prConcurrentLimit,
      checkoutAt: unit.foundDueAt ?? now,
      holdsSlot: isSecurityKey,
    });
    const { actions } = releaseParked(decided, parked, ctx);
    for (const a of actions) {
      if (a.action !== "create" && a.action !== "update" && a.action !== "leave") continue;
      const leftOut = transitiveRows(a.planned.leftOut ?? []).length;
      if (leftOut === 0) continue;
      ctx.log(
        `${bundleKey(a.planned.bundle)}: the issue body is full; ${leftOut} package version(s) ` +
          "left out until earlier rows merge.",
      );
    }
    applyFiling(actions, ctx, [DEPENDENCIES_LABEL]);
    routeFixedIssues(
      actions,
      new Map(issues.map((issue) => [issue.number, issue])),
      routingLabel,
      ctx,
    );
  }

  return defineWorkKind<DependencySecurityGathered, ScanUnit>({
    name: DEPENDENCY_SECURITY_KIND_NAME,
    oneShotEligible: true,
    usesExecutionBackend: true,
    wakeEvents: [],
    promptFile: DEPENDENCY_DETECT_PROMPT_FILE,
    workspace: "readonly",
    unitKey: "none",
    report: {
      noun: "security scan(s)",
      describe: () => `dependency security scan (every ${options.every})`,
    },

    async fetch(ctx) {
      if (!scans.isDue(ctx)) return { due: null };
      const foundDueAt = ctx.clock.now();
      const revision = String(Math.floor(foundDueAt.getTime() / window));
      return { due: { ref: SCAN_REF, revision, foundDueAt } };
    },

    select(gathered, ctx) {
      const unit = gathered.due;
      if (unit === null) return { unit: null, skipped: [], total: 0 };
      if (ctx.inFlight.has(unit.ref)) {
        return { unit: null, skipped: [{ reason: "in flight", count: 1 }], total: 1 };
      }
      if (ctx.quarantined.has(unit.ref)) {
        return { unit: null, skipped: [{ reason: "quarantined in memory", count: 1 }], total: 1 };
      }
      return { unit, skipped: [], total: 1 };
    },

    async run(unit, ctx) {
      scans.start(ctx);
      uncovered = [];
      try {
        await scan(unit, ctx);
      } finally {
        scans.save({ uncovered }, ctx);
      }
    },
  });
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block fails `phoebe pipelines` and the pipeline's boot rather than a scan.
 */
export default function dependencySecurityKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<DependencySecurityGathered, ScanUnit> {
  return createDependencySecurityKind(
    config,
    resolveDependencySecurityOptions(options, `kinds.${DEPENDENCY_SECURITY_KIND_NAME}`),
  );
}
