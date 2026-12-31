import { createHash } from "node:crypto";

import { memoryLimitSentence, type MemoryLosses } from "./container-memory.ts";
import type { ProviderSelection } from "./provider-selection.ts";
import { envNames, readNumber, settingAt } from "./settings-catalogue.ts";

const MAX_UNPRODUCTIVE_RUNS_SETTING = settingAt("maxUnproductiveRuns");

/** Phoebe-owned skip label — distinct from the user-supplied `prOptOutLabel`. */
export const PHOEBE_QUARANTINE_LABEL = "phoebe:quarantined";

/** Consecutive unproductive runs before quarantine; the #75 house number. */
export const DEFAULT_MAX_UNPRODUCTIVE_RUNS = 3;
/** @deprecated Use DEFAULT_MAX_UNPRODUCTIVE_RUNS */
export const DEFAULT_MAX_UNIT_TIMEOUTS = DEFAULT_MAX_UNPRODUCTIVE_RUNS;

/**
 * Resolve K: `PHOEBE_MAX_UNPRODUCTIVE_RUNS` (a positive integer) wins, else its
 * permanent alias `PHOEBE_MAX_UNIT_TIMEOUTS`, else the config field, else the
 * default 3. A fleet-protection backstop, not a per-repo tuning knob (mirrors
 * #72's timeout resolution). Both names come from the settings catalogue, and a
 * name set to something that is not a positive integer is no answer at all —
 * which is what lets the alias still be heard behind a typo'd new name.
 */
export function resolveMaxUnproductiveRuns(
  env: NodeJS.ProcessEnv,
  configValue: number = DEFAULT_MAX_UNPRODUCTIVE_RUNS,
): number {
  const fromEnv = readNumber(env, envNames(MAX_UNPRODUCTIVE_RUNS_SETTING), {
    integer: true,
    min: 1,
  });
  if (fromEnv !== undefined) return fromEnv;
  return Number.isInteger(configValue) && configValue >= 1
    ? configValue
    : DEFAULT_MAX_UNPRODUCTIVE_RUNS;
}

/** @deprecated Use resolveMaxUnproductiveRuns */
export function resolveMaxUnitTimeouts(
  env: NodeJS.ProcessEnv,
  configValue: number = DEFAULT_MAX_UNPRODUCTIVE_RUNS,
): number {
  return resolveMaxUnproductiveRuns(env, configValue);
}

const UNIT_TIMEOUT_MARKER_RE = /<!--\s*phoebe-unit-timeout:\s*n=(\d+)\s*-->/i;

export function buildUnitTimeoutMarker(n: number): string {
  return `<!-- phoebe-unit-timeout: n=${n} -->`;
}

/** Why a run counts toward quarantine: it timed out, ended with no PR, or failed after its agent ran. */
export type QuarantineCause = "timeout" | "unproductive" | "failed";

const STRIKE_WORDING: Record<QuarantineCause, string> = {
  timeout: "Phoebe's run on this PR timed out",
  unproductive: "Phoebe's run on this ticket ended without a PR",
  failed: "Phoebe's run on this PR failed",
};

/** The settings of the run that just ended, and of the one that follows it. */
export type SettingsChange = { ran: ProviderSelection; next: ProviderSelection };

function nextRunSentence({ ran, next }: SettingsChange): string {
  const providerChanged = next.provider !== ran.provider;
  const effortChanged = next.effort !== ran.effort;
  if (!providerChanged && !effortChanged && next.model === ran.model) return "";
  const provider = providerChanged ? ` on ${next.provider}` : "";
  const effort = effortChanged
    ? next.effort === undefined
      ? " at its default effort"
      : ` at ${next.effort} effort`
    : "";
  return ` The next run uses ${next.model}${provider}${effort}.`;
}

/**
 * The comment that records one more unproductive, failed, or timed-out run. The
 * marker alone renders as an empty comment on GitHub, so a line a person can
 * read goes before it. `settings` adds what the next run changes, when it
 * changes anything (#1170).
 */
export function buildUnitTimeoutComment(opts: {
  count: number;
  k: number;
  cause: QuarantineCause;
  settings?: SettingsChange;
}): string {
  const what = STRIKE_WORDING[opts.cause];
  return [
    `${what}, ${opts.count} of ${opts.k} in a row before quarantine.` +
      (opts.settings === undefined ? "" : nextRunSentence(opts.settings)),
    "",
    buildUnitTimeoutMarker(opts.count),
  ].join("\n");
}

export function parseUnitTimeoutMarker(text: string): { n: number } | null {
  const match = UNIT_TIMEOUT_MARKER_RE.exec(text);
  return match ? { n: Number(match[1]) } : null;
}

const QUARANTINE_BASELINE_RE = /^<!--\s*phoebe-quarantine-baseline:\s*([^\s>]+)\s*-->/im;

const QUARANTINE_CLEARED_MARKER = "<!-- phoebe-quarantine-cleared -->";
const QUARANTINE_CLEARED_RE = /^<!--\s*phoebe-quarantine-cleared\s*-->/im;

export function buildQuarantineBaselineMarker(baseline: string): string {
  return `<!-- phoebe-quarantine-baseline: ${baseline} -->`;
}

export function parseQuarantineBaseline(text: string): string | null {
  const match = QUARANTINE_BASELINE_RE.exec(text);
  return match ? match[1]! : null;
}

/**
 * The baseline recorded for a quarantined issue/research unit: a fingerprint of
 * the issue body. It must be *content*, not a timestamp — GitHub bumps an issue's
 * `updatedAt` on any comment, label change, or reaction, including the quarantine
 * comment and label Phoebe itself writes right after snapshotting the baseline,
 * so a timestamp baseline clears every quarantine on the first sweep (#153).
 * Namespaced with `body:` so it can never be confused with a PR's head-SHA
 * baseline.
 */
export function issueContentBaseline(body: string): string {
  return `body:${createHash("sha256").update(body, "utf8").digest("hex").slice(0, 12)}`;
}

/**
 * The newest thing a unit's comments say about its quarantine: the baseline an
 * escalation comment recorded, or `baseline: null` when an un-stick comment came
 * after it. `null` when no comment says either. Comments come oldest-first, as
 * `gh` returns them.
 */
export function latestQuarantineNote(
  comments: readonly { body: string; createdAt: string }[],
): { baseline: string | null; createdAt: string } | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const { body, createdAt } = comments[i]!;
    if (QUARANTINE_CLEARED_RE.test(body)) return { baseline: null, createdAt };
    const baseline = parseQuarantineBaseline(body);
    if (baseline !== null) return { baseline, createdAt };
  }
  return null;
}

/**
 * What cut off each of a unit's last `k` runs, as the start of a sentence, and
 * what to do about it. `outOfMemory` has the runs whose agent was killed because
 * memory ran out. In the others, the tenant's container went down.
 */
export function describeLosses(opts: {
  work: string;
  k: number;
  outOfMemory: MemoryLosses | undefined;
}): { what: string; advice: string } {
  const { work, k, outOfMemory } = opts;
  if (outOfMemory === undefined) {
    return {
      what: `the tenant's container went down each of the last ${k} times it ran ${work}`,
      advice:
        `The work itself may be what takes the container down, for example by using up its ` +
        `memory. If something else did, fix that first.`,
    };
  }
  const { count, limitBytes } = outOfMemory;
  return {
    what:
      count >= k
        ? `memory ran out and the agent was killed each of the last ${k} times the tenant's ` +
          `container ran ${work}`
        : `the last ${k} runs of ${work} were cut off. Memory ran out and the agent was killed ` +
          `in ${count} of them, and the tenant's container went down in the rest`,
    advice:
      `${memoryLimitSentence(limitBytes)} Before a retry, ` +
      (limitBytes === null
        ? ""
        : "raise `deployment.containers.memory` in the root config (or this tenant's `memory` " +
          "under `deployment.containers.tenants`, if it has one), or ") +
      "lower `concurrency` for this tenant's pipelines so that fewer units share the memory.",
  };
}

/**
 * The one escalation comment posted at threshold. `cause` selects the
 * description: `"timeout"` (default, for PR-shaped units) says the work timed
 * out K times; `"failed"` says it failed K times after its agent ran;
 * `"unproductive"` (for issue-shaped units counted by the stranded-unit sweep)
 * says K runs produced no PR; `"lost"` says what {@link describeLosses} does
 * about K runs that were cut off. All record the baseline so the auto-un-stick
 * sweep can tell when someone has actually changed the thing.
 */
export function buildQuarantineComment(opts: {
  kind: string;
  id: number;
  k: number;
  baseline: string;
  cause?: QuarantineCause | "lost";
  outOfMemory?: MemoryLosses | undefined;
}): string {
  const work = `the \`${opts.kind}\` work on #${opts.id}`;
  const losses =
    opts.cause === "lost"
      ? describeLosses({ work, k: opts.k, outOfMemory: opts.outOfMemory })
      : null;
  const detail =
    losses?.what ??
    (opts.cause === "unproductive"
      ? `${opts.k} consecutive runs of ${work} produced no PR`
      : opts.cause === "failed"
        ? `${work} failed ${opts.k} times in a row without completing`
        : `${work} timed out ${opts.k} times in a row without completing`);
  return [
    `⚠️ Phoebe quarantined this unit: ${detail}. It has been labelled ` +
      `\`${PHOEBE_QUARANTINE_LABEL}\` and skipped so it stops burning the run budget. ` +
      `A human should take a look.`,
    ...(losses === null ? [] : ["", losses.advice]),
    "",
    `Remove the \`${PHOEBE_QUARANTINE_LABEL}\` label to retry, or push a fix / edit the ` +
      `issue — Phoebe auto-clears the label when the content advances past the baseline below.`,
    "",
    buildQuarantineBaselineMarker(opts.baseline),
  ].join("\n");
}

/**
 * The comment posted when the sweep auto-un-sticks a unit. It embeds an `n=0`
 * timeout marker, so clearing the label also clears the counter — otherwise the
 * unit would re-quarantine on its very next timeout instead of getting a fresh K.
 */
export function buildUnstickComment(): string {
  return [
    `♻️ This has changed since it was quarantined, so Phoebe removed the ` +
      `\`${PHOEBE_QUARANTINE_LABEL}\` label and reset its quarantine count. It is eligible ` +
      `for work again.`,
    "",
    buildUnitTimeoutMarker(0),
    QUARANTINE_CLEARED_MARKER,
  ].join("\n");
}

/** Quarantine when the recorded count reaches the threshold. */
export function shouldQuarantine(count: number, k: number): boolean {
  return count >= k;
}

/**
 * The latest `phoebe-unit-timeout` marker among a unit's comments (given
 * oldest-first, as `gh` returns them), paired with the `createdAt` of the comment
 * carrying it — the timestamp the reset-on-activity check compares against. Scans
 * newest-first so the most recent marker wins. `null` when the unit has never
 * timed out. This is the timeout-counter analogue of orchestrator's
 * `parseLatestMarker`, but it must keep the marker comment's timestamp.
 */
export function latestTimeoutMarker(
  comments: readonly { body: string; createdAt: string }[],
): { n: number; createdAt: string } | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const parsed = parseUnitTimeoutMarker(comments[i]!.body);
    if (parsed) {
      return { n: parsed.n, createdAt: comments[i]!.createdAt };
    }
  }
  return null;
}

/**
 * The newest comment instant NOT authored by Phoebe, or `null`. This is the reset
 * signal for a hung unit: a human comment counts, but Phoebe's own timeout
 * markers must not — otherwise every rotation's marker would look like fresh
 * activity and the count could never climb to K.
 *
 * A comment whose author has been deleted carries `null`, which is nobody's
 * login and so never Phoebe's; `phoebeLogin` is always a resolved login, never a
 * placeholder, so the two cannot meet in the middle.
 */
export function newestForeignCommentAt(
  comments: readonly { createdAt: string; authorLogin: string | null }[],
  phoebeLogin: string,
): string | null {
  let newest: string | null = null;
  for (const comment of comments) {
    if (comment.authorLogin === phoebeLogin) {
      continue;
    }
    if (newest === null || comment.createdAt > newest) {
      newest = comment.createdAt;
    }
  }
  return newest;
}

function maxIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

/** What a unit's thread says about its runs so far. */
export type BadRunEvidence = {
  comments: readonly { body: string; createdAt: string; authorLogin: string | null }[];
  phoebeLogin: string;
  /** Activity that is not a comment, e.g. a PR head commit's committedDate. */
  extraActivityAt?: string | null;
  k: number;
};

/**
 * How many unproductive, failed or timed-out runs in a row a unit has behind it,
 * by its latest timeout marker. Zero when the newest external activity (a foreign
 * comment or `extraActivityAt`) is strictly newer than that marker, or when the
 * marker is one a quarantine answered, since a unit being worked again after that
 * has had its quarantine cleared.
 */
export function badRunsInARow(opts: BadRunEvidence): number {
  const marker = latestTimeoutMarker(opts.comments);
  const latestActivityAt = maxIso(
    newestForeignCommentAt(opts.comments, opts.phoebeLogin),
    opts.extraActivityAt ?? null,
  );
  const staleActivity =
    marker !== null && latestActivityAt !== null && latestActivityAt > marker.createdAt;
  const clearedSinceQuarantine = marker !== null && marker.n >= opts.k;
  return marker === null || staleActivity || clearedSinceQuarantine ? 0 : marker.n;
}

/**
 * Decide the count to record for a just-timed-out unit and whether it crosses the
 * quarantine threshold. Pure: the engine supplies what the unit's thread says. A
 * unit someone has touched since its last timeout starts counting afresh, as
 * {@link badRunsInARow} says.
 */
export function decideTimeoutRecord(opts: BadRunEvidence): { count: number; quarantine: boolean } {
  const count = badRunsInARow(opts) + 1;
  return { count, quarantine: shouldQuarantine(count, opts.k) };
}

/**
 * A warning when the boot-resolved login differs from the author on Phoebe's
 * own newest unit-marker comment, `null` when they match or no marker history
 * exists. Both identities are named so the drift is actionable.
 * Handles deleted authors (historical === null) silently — no author means
 * no comparison can be made, which is not a mismatch.
 */
export function loginMismatchWarning(resolved: string, historical: string | null): string | null {
  if (historical === null || resolved === historical) return null;
  return (
    `⚠️  Login identity mismatch: the boot-resolved login is "${resolved}" ` +
    `but the newest phoebe-unit-timeout marker was posted by "${historical}". ` +
    `Quarantine timeout counts may reset silently every rotation. ` +
    `Check PHOEBE_GH_LOGIN and the bot/user token in use.`
  );
}

/**
 * The auto-un-stick sweep's decision for one quarantined unit: someone changed
 * the thing that hung. `currentBaseline` is the unit's content fingerprint right
 * now, a PR's head SHA or an issue's `issueContentBaseline`, and any difference
 * from the in-force quarantine's baseline is a `"release"`. A bare comment or
 * reaction changes no fingerprint, so nothing can silently re-arm a unit no one
 * has fixed.
 *
 * A comment speaks for the label only when it was posted after the label went
 * on. An older one belongs to an earlier quarantine, so a label applied by hand,
 * or on a thread that refused the escalation comment, is a `"hold"`. An un-stick
 * comment newer than the label means the label's removal failed after it was
 * announced, which is a `"finish"`. `labelledAt` is asked only when it decides.
 */
export function decideAutoUnstick(opts: {
  comments: readonly { body: string; createdAt: string }[];
  currentBaseline: string;
  labelledAt: () => string | null;
}): "hold" | "release" | "finish" {
  const note = latestQuarantineNote(opts.comments);
  if (note === null || note.baseline === opts.currentBaseline) return "hold";
  const labelledAt = opts.labelledAt();
  if (labelledAt === null || note.createdAt < labelledAt) return "hold";
  return note.baseline === null ? "finish" : "release";
}
