import {
  SEVERITIES,
  type Advisory,
  type Candidate,
  type DepType,
  type Severity,
} from "./candidate.ts";

/** Days a release must age, per the size of the version move. */
export type MaturityDays = { patch: number; minor: number; major: number };

export type MaturityPolicy = MaturityDays & {
  /**
   * What happens to a candidate with no publish date. `propose` skips the
   * wait; `hold` never proposes it. Docker images on GHCR and MCR never carry
   * a date, so holding by default would drop them silently.
   */
  undated?: "propose" | "hold";
};

export const MATURITY_DEFAULTS: Required<MaturityPolicy> = {
  patch: 3,
  minor: 7,
  major: 14,
  undated: "propose",
};

/**
 * A severity threshold for each side of the split `grouping.strategy` uses:
 * `dev` for development dependencies, `prod` for production, optional and
 * peer ones.
 */
export type MinSeverity = { prod: Severity; dev: Severity };

/**
 * The `minSeverity` an advisory must reach to file a routed issue of its own
 * (ADR 0005). A development dependency never ships, so a high against one is
 * mostly denial of service against the tenant's own build. What matters there
 * is code execution at install or build time, and that rates critical.
 */
export const MIN_SEVERITY_DEFAULT: MinSeverity = { prod: "high", dev: "critical" };

const DAY_MS = 24 * 60 * 60 * 1000;

type Wait =
  | { kind: "none"; why: string }
  | { kind: "hold"; why: string }
  | { kind: "days"; days: number; publishedMs: number; move: string };

function numericSegments(version: string): number[] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  return match === null ? null : match.slice(1).map((part) => Number(part ?? 0));
}

function versionMove(current: string, target: string): keyof MaturityDays {
  const from = numericSegments(current);
  const to = numericSegments(target);
  if (from === null || to === null || from[0] !== to[0]) return "major";
  return from[1] !== to[1] ? "minor" : "patch";
}

function isFixRelease(target: string, fixedIn: string): boolean {
  return target.replace(/^v/, "") === fixedIn.replace(/^v/, "");
}

/** The fields of a candidate its maturity reads. */
export type Release = Pick<
  Candidate,
  "current" | "target" | "updateType" | "publishedAt" | "advisories"
>;

function waitFor(candidate: Release, policy: MaturityPolicy): Wait {
  const fixed = candidate.advisories
    .filter((a) => a.fixedIn !== null && isFixRelease(candidate.target, a.fixedIn))
    .map((a) => a.id);
  if (fixed.length > 0) {
    return { kind: "none", why: `fixes ${fixed.join(", ")}, so it skips the maturity wait` };
  }
  if (candidate.updateType === "pin" || candidate.updateType === "digest") {
    return {
      kind: "none",
      why: `${candidate.updateType} update; it names no new version, so it skips the maturity wait`,
    };
  }
  const publishedMs = Date.parse(candidate.publishedAt ?? "");
  if (Number.isNaN(publishedMs)) {
    return (policy.undated ?? MATURITY_DEFAULTS.undated) === "hold"
      ? { kind: "hold", why: "publish date unknown; held by `undated: hold`" }
      : { kind: "none", why: "publish date unknown, so it skips the maturity wait" };
  }
  if (candidate.updateType === "lockfile") {
    const size = versionMove(candidate.current, candidate.target);
    return { kind: "days", days: policy[size], publishedMs, move: `lockfile (${size})` };
  }
  return {
    kind: "days",
    days: policy[candidate.updateType],
    publishedMs,
    move: candidate.updateType,
  };
}

/**
 * Whether a candidate has aged enough to propose at `now`. A target that is
 * the fix release of one of the candidate's advisories skips the wait, as do
 * a pin and a digest; so does a missing or unreadable publish date, unless
 * the policy holds undated candidates. A target past the fix release waits.
 */
export function isMature(
  candidate: Release,
  now: Date,
  policy: MaturityPolicy = MATURITY_DEFAULTS,
): boolean {
  const wait = waitFor(candidate, policy);
  if (wait.kind === "none") return true;
  if (wait.kind === "hold") return false;
  return now.getTime() - wait.publishedMs >= wait.days * DAY_MS;
}

/**
 * Why the policy selected a candidate, in words the issue body carries. It
 * reads no clock, so the body stays the same from one cycle to the next.
 */
export function selectionReason(
  candidate: Candidate,
  policy: MaturityPolicy = MATURITY_DEFAULTS,
): string {
  const wait = waitFor(candidate, policy);
  if (wait.kind !== "days") return wait.why;
  return `${wait.move} update past the ${wait.days}-day maturity wait`;
}

/** The threshold a dependency type answers to. */
export function thresholdFor(depType: DepType, minSeverity: MinSeverity): Severity {
  return depType === "dev" ? minSeverity.dev : minSeverity.prod;
}

/**
 * Whether an advisory reaches the `minSeverity` of the dependency type its
 * occurrence has, ordering low, moderate, high, critical.
 */
export function overThreshold(
  advisory: Advisory,
  depType: DepType,
  minSeverity: MinSeverity = MIN_SEVERITY_DEFAULT,
): boolean {
  const threshold = thresholdFor(depType, minSeverity);
  return SEVERITIES.indexOf(advisory.severity) >= SEVERITIES.indexOf(threshold);
}

/** A threshold in a log line: `high`, or `prod high, dev critical` when the sides differ. */
export function describeMinSeverity(minSeverity: MinSeverity): string {
  return minSeverity.prod === minSeverity.dev
    ? minSeverity.prod
    : `prod ${minSeverity.prod}, dev ${minSeverity.dev}`;
}
