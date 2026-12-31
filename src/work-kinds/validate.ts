import { preReviewProblem, stepUpsProblem } from "../config-schema.ts";
import { ASK_HUMAN_TOOL_NAME, SHARED_UNIT_TOOL_NAMES } from "../mcp/shared-tools.ts";
import { kindUnitToolNames } from "../mcp/kind-tools.ts";
import { PRE_REVIEW_TOOL_NAMES } from "../mcp/pre-review-tools.ts";
import { validateUnitTools } from "../mcp/unit-tool.ts";
import { validateDeclaredEnv } from "./declared-env.ts";
import type { AnyWorkKindDefinition, WorkspaceMode, WorkUnitKey } from "./definition.ts";

const WORKSPACE_VALUES = [
  "worktree",
  "scratch",
  "readonly",
] as const satisfies readonly WorkspaceMode[];

const UNIT_KEY_VALUES = ["issue", "pr", "none"] as const satisfies readonly WorkUnitKey[];

function isGitHubEventName(value: unknown): boolean {
  return typeof value === "string" && /^[a-z]+(_[a-z]+)*$/.test(value);
}

function fail(at: string, problem: string): never {
  throw new Error(`${at}: ${problem}`);
}

/** Refuse `preReview` on a kind whose units are not issues, which opens no pull request from one. */
export function assertTakesPreReview(
  definition: Pick<AnyWorkKindDefinition, "name" | "unitKey">,
  at: string,
): void {
  if (definition.unitKey === "issue") return;
  fail(
    at,
    `the ${definition.name} kind cannot take \`preReview\`: only a kind that opens a pull request ` +
      `from an issue does, and says so with \`unitKey: "issue"\`.`,
  );
}

export function validateWorkKindDefinition(
  candidate: unknown,
  at: string,
  providerKeys: readonly string[] = [],
): AnyWorkKindDefinition {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    fail(at, `a work-kind definition must be an object (got ${JSON.stringify(candidate)}).`);
  }
  const def = candidate as Record<string, unknown>;

  if (typeof def["name"] !== "string" || def["name"].length === 0) {
    fail(at, "the definition's `name` must be a non-empty string.");
  }
  if (typeof def["oneShotEligible"] !== "boolean") {
    fail(at, "the definition's `oneShotEligible` must be a boolean.");
  }
  for (const flag of ["legacyAgentGitHubToken", "usesExecutionBackend"] as const) {
    if (def[flag] !== undefined && typeof def[flag] !== "boolean") {
      fail(at, `the definition's \`${flag}\` must be a boolean when set.`);
    }
  }
  if (typeof def["promptFile"] !== "string" || def["promptFile"].trim().length === 0) {
    fail(at, "the definition's `promptFile` must be a non-empty path string.");
  }
  if (!(WORKSPACE_VALUES as readonly string[]).includes(def["workspace"] as string)) {
    fail(
      at,
      `the definition's \`workspace\` must be one of: ${WORKSPACE_VALUES.join(", ")} ` +
        `(got ${JSON.stringify(def["workspace"])}).`,
    );
  }
  if (
    def["unitKey"] !== undefined &&
    !(UNIT_KEY_VALUES as readonly string[]).includes(def["unitKey"] as string)
  ) {
    fail(
      at,
      `the definition's \`unitKey\` must be one of: ${UNIT_KEY_VALUES.join(", ")} when present ` +
        `(got ${JSON.stringify(def["unitKey"])}).`,
    );
  }
  if (def["unitKey"] === "issue") {
    if (typeof def["unitLabel"] !== "string" || def["unitLabel"].trim() === "") {
      fail(
        at,
        "the definition's `unitLabel` must be a non-empty string when `unitKey` is " +
          '"issue": it names the queue label that tells this kind\'s claimed tickets ' +
          "apart from every other issue kind's.",
      );
    }
  } else if (def["unitLabel"] !== undefined) {
    fail(at, 'the definition\'s `unitLabel` is only read when `unitKey` is "issue".');
  }
  if (def["pausable"] !== undefined && typeof def["pausable"] !== "boolean") {
    fail(at, "the definition's `pausable` must be a boolean when present.");
  }
  const wakeEvents = def["wakeEvents"];
  if (
    wakeEvents !== undefined &&
    !(Array.isArray(wakeEvents) && wakeEvents.every(isGitHubEventName))
  ) {
    fail(
      at,
      "the definition's `wakeEvents` must be an array of GitHub event names such as " +
        `"issues" or "pull_request" when present (got ${JSON.stringify(wakeEvents)}).`,
    );
  }
  for (const knob of ["model", "effort"] as const) {
    if (def[knob] !== undefined && typeof def[knob] !== "string") {
      fail(at, `the definition's \`${knob}\` must be a string when present.`);
    }
  }
  if (def["stepUps"] !== undefined) {
    const problem = stepUpsProblem(def["stepUps"], "stepUps");
    if (problem !== null) fail(at, `the definition's ${problem}`);
  }
  if (def["preReview"] !== undefined) {
    const problem = preReviewProblem(def["preReview"], "preReview");
    if (problem !== null) fail(at, `the definition's ${problem}`);
    assertTakesPreReview(candidate as AnyWorkKindDefinition, at);
  }

  const report = def["report"];
  if (typeof report !== "object" || report === null) {
    fail(at, "the definition's `report` must be an object with `noun` and `describe`.");
  }
  const reportRecord = report as Record<string, unknown>;
  if (typeof reportRecord["noun"] !== "string" || reportRecord["noun"].length === 0) {
    fail(at, "the definition's `report.noun` must be a non-empty string.");
  }
  if (typeof reportRecord["describe"] !== "function") {
    fail(at, "the definition's `report.describe` must be a function of the unit.");
  }
  if (reportRecord["idle"] !== undefined && typeof reportRecord["idle"] !== "function") {
    fail(at, "the definition's `report.idle` must be a function when present.");
  }

  for (const fn of ["fetch", "select", "run"] as const) {
    if (typeof def[fn] !== "function") {
      fail(at, `the definition's \`${fn}\` must be a function.`);
    }
  }

  if (def["onAnswer"] !== undefined && typeof def["onAnswer"] !== "function") {
    fail(at, "the definition's `onAnswer` must be a function when present.");
  }

  if (def["mcpTools"] !== undefined) {
    validateUnitTools(def["mcpTools"], at, [
      ...SHARED_UNIT_TOOL_NAMES,
      ...PRE_REVIEW_TOOL_NAMES,
      ...(def["pausable"] === true ? [ASK_HUMAN_TOOL_NAME] : []),
      ...(typeof def["name"] === "string" ? kindUnitToolNames(def["name"]) : []),
    ]);
  }

  const definition = candidate as AnyWorkKindDefinition;
  validateDeclaredEnv(definition, at, providerKeys);
  return definition;
}
