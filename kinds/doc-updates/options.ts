import {
  everyMs,
  everyPeriod,
  EVERY_RE,
  fail,
  isRecord,
  nonNegativeInteger,
  onlyKeys,
} from "../dependencies/options.ts";

export { everyMs };

export type DocUpdatesOptions = {
  /** Glob patterns for the docs the kind may correct. */
  paths: readonly string[];
  /** How long after its last finished run it runs again: `7d`, `12h`. */
  every: string;
  /** How far back it reads when it has no saved position. */
  lookback: string;
  /** The most merges one run reads. */
  maxMerges: number;
  /** Labels added to the pull request it opens. */
  labels: readonly string[];
};

export const DOC_UPDATES_OPTION_DEFAULTS: DocUpdatesOptions = {
  paths: [
    "**/AGENTS.md",
    "**/CLAUDE.md",
    "**/GLOSSARY.md",
    "**/GLOSSARY-MAP.md",
    "**/CONTEXT.md",
    "**/README.md",
    "docs/*.md",
  ],
  every: "7d",
  lookback: "14d",
  maxMerges: 50,
  labels: [],
};

const OPTION_KEYS: readonly (keyof DocUpdatesOptions)[] = [
  "paths",
  "every",
  "lookback",
  "maxMerges",
  "labels",
];

function strings(at: string, key: string, value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
    fail(at, `\`${key}\` must be an array of non-empty strings.`);
  }
  return value as string[];
}

function paths(at: string, value: unknown): readonly string[] {
  const patterns = strings(at, "paths", value);
  if (patterns.length === 0) fail(at, "`paths` must name at least one pattern.");
  for (const pattern of patterns) {
    if (/^\.?\//.test(pattern) || pattern.split("/").includes("..")) {
      fail(
        at,
        `\`paths\` patterns are relative to the repository root, like "docs/*.md" — ` +
          `got ${JSON.stringify(pattern)}.`,
      );
    }
  }
  return patterns;
}

function lookback(at: string, value: unknown): string {
  if (typeof value !== "string" || !EVERY_RE.test(value) || everyMs(value) === 0) {
    fail(at, `\`lookback\` must be a period like "14d" or "36h" — got ${JSON.stringify(value)}.`);
  }
  return value;
}

function maxMerges(at: string, value: unknown): number {
  const count = nonNegativeInteger(at, "maxMerges", value);
  if (count === 0) fail(at, "`maxMerges` must be at least 1.");
  return count;
}

/**
 * Validate the block a tenant declared and fill the defaults. `at` is the
 * config path the errors name. An unknown field is refused, as every catalog
 * kind refuses one, because a typo'd option would otherwise sit inert while
 * looking configured.
 */
export function resolveDocUpdatesOptions(raw: unknown, at: string): DocUpdatesOptions {
  if (raw === undefined) return DOC_UPDATES_OPTION_DEFAULTS;
  if (!isRecord(raw)) fail(at, "the doc-updates kind's options must be an object.");
  onlyKeys(at, raw, OPTION_KEYS);
  const block = { ...DOC_UPDATES_OPTION_DEFAULTS, ...raw } as Record<string, unknown>;
  return {
    paths: paths(at, block["paths"]),
    every: everyPeriod(at, block["every"]),
    lookback: lookback(at, block["lookback"]),
    maxMerges: maxMerges(at, block["maxMerges"]),
    labels: strings(at, "labels", block["labels"]),
  };
}
