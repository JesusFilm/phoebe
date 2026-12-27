import type { PhoebeConfig } from "../../src/config-schema.ts";
import {
  everyMs,
  everyPeriod,
  EVERY_RE,
  fail,
  isRecord,
  nonEmptyString,
  onlyKeys,
} from "../dependencies/options.ts";

export { everyMs };

export const FLAKY_TESTS_KIND_NAME = "flaky-tests";

export type FlakyTestsOptions = {
  /** How long one scan's results stand: `1d`, `12h`. */
  every: string;
  /** How far back a scan reads workflow runs. */
  lookback: string;
  /** Branches a file must fail on to be a suspect without a passing re-run. */
  minBranches: number;
  /** The most new tickets one scan files. */
  maxTickets: number;
  /** The label on every ticket. */
  label: string;
  /** The label on a ticket whose cause was found, when `applyReadyLabel` is off. */
  triagedLabel: string;
  /** Give a ticket whose cause was found the tenant's `readyLabel` instead. */
  applyReadyLabel: boolean;
  /**
   * The prompt that reads test names out of job logs. `promptFile` re-points
   * the investigation's prompt, and this one re-points the other.
   */
  logsPromptFile: string | null;
};

export const FLAKY_TESTS_OPTION_DEFAULTS: FlakyTestsOptions = {
  every: "1d",
  lookback: "14d",
  minBranches: 3,
  maxTickets: 3,
  label: "phoebe:flaky",
  triagedLabel: "triaged",
  applyReadyLabel: false,
  logsPromptFile: null,
};

const OPTION_KEYS = Object.keys(FLAKY_TESTS_OPTION_DEFAULTS) as (keyof FlakyTestsOptions)[];

function lookbackPeriod(at: string, value: unknown): string {
  if (typeof value !== "string" || !EVERY_RE.test(value) || everyMs(value) === 0) {
    fail(at, `\`lookback\` must be a period like "14d" or "36h" — got ${JSON.stringify(value)}.`);
  }
  return value;
}

function positiveInteger(at: string, key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(at, `\`${key}\` must be a positive integer — got ${JSON.stringify(value)}.`);
  }
  return value;
}

function boolean(at: string, key: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    fail(at, `\`${key}\` must be a boolean — got ${JSON.stringify(value)}.`);
  }
  return value;
}

function otherThanReady(at: string, key: string, value: unknown, readyLabel: string): string {
  const label = nonEmptyString(at, key, value);
  if (label.toLowerCase() === readyLabel.toLowerCase()) {
    fail(
      at,
      `\`${key}\` may not be the tenant's \`readyLabel\` ("${readyLabel}"): every ticket that ` +
        `wears it would be queued. Set \`applyReadyLabel\` to queue the ones with a cause.`,
    );
  }
  return label;
}

/**
 * Validate the block a tenant declared and fill the defaults. `at` is the
 * config path the errors name. An unknown field is refused, as every catalog
 * kind refuses one, because a typo'd option would otherwise sit inert while
 * looking configured.
 */
export function resolveFlakyTestsOptions(
  raw: unknown,
  at: string,
  config: Pick<PhoebeConfig, "readyLabel">,
): FlakyTestsOptions {
  const block = raw === undefined ? {} : raw;
  if (!isRecord(block)) fail(at, "the flaky-tests kind's options must be an object.");
  onlyKeys(at, block, OPTION_KEYS);
  const value = (key: keyof FlakyTestsOptions): unknown =>
    block[key] === undefined ? FLAKY_TESTS_OPTION_DEFAULTS[key] : block[key];
  return {
    every: everyPeriod(at, value("every")),
    lookback: lookbackPeriod(at, value("lookback")),
    minBranches: positiveInteger(at, "minBranches", value("minBranches")),
    maxTickets: positiveInteger(at, "maxTickets", value("maxTickets")),
    label: otherThanReady(at, "label", value("label"), config.readyLabel),
    triagedLabel: otherThanReady(at, "triagedLabel", value("triagedLabel"), config.readyLabel),
    applyReadyLabel: boolean(at, "applyReadyLabel", value("applyReadyLabel")),
    logsPromptFile:
      block["logsPromptFile"] === undefined
        ? null
        : nonEmptyString(at, "logsPromptFile", block["logsPromptFile"]),
  };
}
