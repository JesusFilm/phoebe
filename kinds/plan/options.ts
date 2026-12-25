import { workKindOverride, type PhoebeConfig } from "../../src/config-schema.ts";
import { selectProviderForKind, stepUpsOf } from "../../src/provider-selection.ts";
import { PROVIDERS } from "../../src/providers/providers.ts";
import { fail, isRecord, nonEmptyString, onlyKeys } from "../dependencies/options.ts";

export const PLAN_KIND_NAME = "plan";

export type PlanOptions = {
  /** The label a person puts on a spec issue to have it planned. */
  label: string;
  /** The most tickets one plan proposes. */
  maxTickets: number;
  /** Whether every created ticket gets the tenant's `readyLabel`. */
  applyReadyLabel: boolean;
};

export const PLAN_OPTION_DEFAULTS: PlanOptions = {
  label: "phoebe:plan",
  maxTickets: 12,
  applyReadyLabel: false,
};

const OPTION_KEYS: readonly (keyof PlanOptions)[] = ["label", "maxTickets", "applyReadyLabel"];

function maxTickets(at: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(at, `\`maxTickets\` must be a positive integer — got ${JSON.stringify(value)}.`);
  }
  return value;
}

function applyReadyLabel(at: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    fail(at, `\`applyReadyLabel\` must be a boolean — got ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * Validate the block a tenant declared and fill the defaults. `at` is the
 * config path the errors name. An unknown field is refused, as every catalog
 * kind refuses one, because a typo'd option would otherwise sit inert while
 * looking configured.
 */
export function resolvePlanOptions(raw: unknown, at: string): PlanOptions {
  const defaults = PLAN_OPTION_DEFAULTS;
  if (raw === undefined) return defaults;
  if (!isRecord(raw)) fail(at, "the plan kind's options must be an object.");
  onlyKeys(at, raw, OPTION_KEYS);
  return {
    label: nonEmptyString(at, "label", raw["label"] ?? defaults.label),
    maxTickets: maxTickets(at, raw["maxTickets"] ?? defaults.maxTickets),
    applyReadyLabel: applyReadyLabel(at, raw["applyReadyLabel"] ?? defaults.applyReadyLabel),
  };
}

/**
 * Refuse a config the kind could never finish a plan under: one that turns its
 * pausing off, or resolves it, on a first run or on any step-up, to a provider
 * that cannot resume a session.
 */
export function assertPlanCanPause(config: PhoebeConfig, at: string, env: NodeJS.ProcessEnv): void {
  const kind = PLAN_KIND_NAME;
  if (workKindOverride(config.workKinds, kind)?.pausable === false) {
    fail(at, "`pausable: false` leaves the plan kind no way to ask for approval. Remove it.");
  }
  const steps = stepUpsOf({ kind, config }).length;
  for (let badRuns = 0; badRuns <= steps; badRuns++) {
    const { provider } = selectProviderForKind({ kind, env, config, badRuns });
    if (PROVIDERS[provider].capabilities.sessionResume) continue;
    const able = Object.values(PROVIDERS)
      .filter((candidate) => candidate.capabilities.sessionResume)
      .map((candidate) => candidate.name);
    fail(
      at,
      `the plan kind pauses for approval and then resumes its agent's session, and the ` +
        `provider it resolves to${badRuns > 0 ? ` on step-up ${badRuns}` : ""}, "${provider}", ` +
        `cannot resume one. Set its \`provider\` to one of: ${able.join(", ")}.`,
    );
  }
}
