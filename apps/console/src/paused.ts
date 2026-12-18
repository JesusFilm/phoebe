import type {
  DesktopBridge,
  LocalInstall,
  LocalReportEvent,
  PausedUnitRow,
  PausedVerbResponse,
  RemoteRecord,
  StoredReport,
} from "phoebe-agent/contracts";
import { duration } from "./facts.ts";
import type { StatsArm } from "./fleet-stats.ts";
import type { AlertSubject } from "./notifications.ts";
import { cellsOf, readReport } from "./report.ts";

/** Less time than this before a question lapses, and its card turns red. */
export const URGENT_WITHIN_MS = 6 * 60 * 60 * 1000;

/** The choices a number key picks, `1` to `5`: the most one question offers. */
export const CHOICE_KEYS = 5;

/** One deployment as the Needs input inbox sees it. */
export type PausedDeployment = {
  /** Stable across renders: the arm and its key, as the stats page keys it. */
  key: string;
  name: string;
  arm: StatsArm;
  /** How many units its last report says wait for an answer, summed over its cells. */
  waiting: number;
  /**
   * When its questions were asked, oldest and newest per cell, as one string.
   * It moves when one unit is answered and another pauses, which leaves
   * {@link PausedDeployment.waiting} where it was.
   */
  askedStamp: string;
  /** Whether this console may answer or cancel there. A `read` pairing may only look. */
  operate: boolean;
};

/**
 * Every deployment the console knows, locals first, each with its waiting
 * count. A paired record whose deployment is also a folder here is the same
 * deployment, so it is listed once, as the folder.
 */
export function pausedDeployments(
  installs: readonly LocalInstall[],
  reports: Readonly<Record<string, LocalReportEvent>>,
  remotes: readonly RemoteRecord[],
  joined: Readonly<Record<string, unknown>> = {},
): PausedDeployment[] {
  const locals = installs.map((install): PausedDeployment => ({
    key: localKey(install.dir),
    name: install.name,
    arm: { kind: "local", dir: install.dir },
    ...waitingIn(reports[install.dir]?.report ?? null),
    operate: true,
  }));
  const paired = remotes
    .filter((record) => joined[record.deploymentId] === undefined)
    .map((record): PausedDeployment => ({
      key: remoteKey(record.deploymentId),
      name: record.name,
      arm: { kind: "remote", deploymentId: record.deploymentId },
      ...waitingIn(record.lastReport),
      operate: record.scopes.includes("operate"),
    }));
  return [...locals, ...paired];
}

export function localKey(dir: string): string {
  return `local:${dir}`;
}

export function remoteKey(deploymentId: string): string {
  return `remote:${deploymentId}`;
}

/**
 * The key of the deployment an alert is about. A remote alert for a paired
 * record that is also a folder here names the folder, which is how the inbox
 * lists it.
 */
export function deploymentKeyOf(
  subject: AlertSubject | null,
  joined: Readonly<Record<string, LocalInstall>>,
): string | null {
  if (subject === null) return null;
  if (subject.arm === "local") return localKey(subject.install);
  const local = joined[subject.deploymentId];
  return local === undefined ? remoteKey(subject.deploymentId) : localKey(local.dir);
}

/** How many units wait across every deployment: the rail button's badge. */
export function waitingTotal(deployments: readonly PausedDeployment[]): number {
  return deployments.reduce((sum, deployment) => sum + deployment.waiting, 0);
}

function waitingIn(stored: StoredReport | null): { waiting: number; askedStamp: string } {
  const reading = readReport(stored);
  if (reading.kind !== "read") return { waiting: 0, askedStamp: "" };
  let waiting = 0;
  const stamps: string[] = [];
  for (const cell of cellsOf(reading.report)) {
    const paused = cell.paused;
    if (paused === undefined || typeof paused.count !== "number" || paused.count <= 0) continue;
    waiting += paused.count;
    stamps.push(`${cell.id}:${paused.oldestAskedAt ?? ""}:${paused.newestAskedAt ?? ""}`);
  }
  return { waiting, askedStamp: stamps.join(",") };
}

/** One waiting unit, with the deployment it waits on. */
export type PausedItem = { deployment: PausedDeployment; row: PausedUnitRow };

/** The key a card is selected by: question ids are minted per deployment. */
export function itemKey(item: PausedItem): string {
  return `${item.deployment.key}#${item.row.questionId}`;
}

/** The queue's order: the question that lapses first comes first. */
export function byUrgency(items: readonly PausedItem[]): PausedItem[] {
  return [...items].sort(
    (a, b) =>
      instant(a.row.expiresAt) - instant(b.row.expiresAt) ||
      instant(a.row.askedAt) - instant(b.row.askedAt),
  );
}

function instant(iso: string): number {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** How long a question has before it lapses, and whether that is short enough to flag. */
export function timeLeft(expiresAt: string, now: Date): { text: string; urgent: boolean } {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return { text: "no expiry", urgent: false };
  const left = at - now.getTime();
  if (left <= 0) return { text: "lapsed", urgent: true };
  return { text: `${duration(left)} left`, urgent: left < URGENT_WITHIN_MS };
}

/** `#42` for an issue, `PR #42` for a pull request, the unit's ref when the target is unknown. */
export function targetLabel(row: PausedUnitRow): string {
  if (row.target === null) return row.unit;
  return `${row.target.type === "pr" ? "PR " : ""}#${row.target.number}`;
}

/** The repo half of `owner/repo`, for the narrow queue column. */
export function repoOf(tenant: string): string {
  return tenant.split("/").pop() ?? tenant;
}

/**
 * What an answer sends. Text of the operator's own wins over a choice; a choice
 * is sent as its number, which the engine spells out ahead of the answer.
 */
export function answerText(input: { choice: number | null; freeform: string }): string | null {
  const own = input.freeform.trim();
  if (own.length > 0) return own;
  return input.choice === null ? null : String(input.choice + 1);
}

/** Where a notification asks the inbox to look. */
export type PausedHint = {
  /** The deployment the alert was about, keyed as {@link PausedDeployment.key}; null for any. */
  deployment: string | null;
  /** The alert's `pipeline`: `<tenant path>/<pipeline>`. */
  pipeline: string | null;
  /** The alert's `since`: when the newest question on that pipeline was asked. */
  since: string | null;
};

/**
 * The card a `needs-input` alert is about: the question asked at the alert's
 * `since` on its pipeline, else the newest on that pipeline, else the newest
 * on the deployment. Null when nothing waits there, or anywhere.
 */
export function focusOf(items: readonly PausedItem[], hint: PausedHint): PausedItem | null {
  const there = items.filter((item) => item.deployment.key === hint.deployment);
  const pool = there.length > 0 ? there : items;
  const onPipeline = pool.filter((item) => pipelineMatches(item.row, hint.pipeline));
  const since = hint.since === null ? Number.NaN : Date.parse(hint.since);
  const exact = onPipeline.find((item) => Date.parse(item.row.askedAt) === since);
  return exact ?? newest(onPipeline) ?? newest(pool);
}

function pipelineMatches(row: PausedUnitRow, pipeline: string | null): boolean {
  if (pipeline === null) return true;
  return pipeline === `${row.tenant}/${row.pipeline}` || pipeline.endsWith(`/${row.pipeline}`);
}

function newest(items: readonly PausedItem[]): PausedItem | null {
  let found: PausedItem | null = null;
  for (const item of items) {
    if (found === null || instant(item.row.askedAt) > instant(found.row.askedAt)) found = item;
  }
  return found;
}

/** What one deployment answered when asked for its list. */
export type PausedList = { kind: "list"; rows: PausedUnitRow[] } | { kind: "too-old" };

/**
 * How the inbox reaches one deployment. A conflict, a refusal or an
 * unavailable pipeline is an answer; only a deployment that could not be asked
 * at all rejects.
 */
export type PausedSource = {
  list: () => Promise<PausedList>;
  answer: (questionId: string, text: string) => Promise<PausedVerbResponse>;
  cancel: (questionId: string) => Promise<PausedVerbResponse>;
};

/** The answer a deployment too old for the verbs gets in place of one. */
export function tooOldToAnswer(questionId: string): PausedVerbResponse {
  return {
    outcome: "unavailable",
    questionId,
    detail: "this deployment's phoebe-agent predates answering from the console; reply on GitHub",
  };
}

/** A local install's waiting units, through the container it runs. */
export function localPaused(bridge: DesktopBridge, dir: string): PausedSource {
  return {
    async list() {
      const listed = await bridge.installs.paused(dir);
      return listed === null ? { kind: "too-old" } : { kind: "list", rows: listed.paused };
    },
    async answer(questionId, text) {
      return (
        (await bridge.installs.answerPaused(dir, questionId, text)) ?? tooOldToAnswer(questionId)
      );
    },
    async cancel(questionId) {
      return (await bridge.installs.cancelPaused(dir, questionId)) ?? tooOldToAnswer(questionId);
    },
  };
}
