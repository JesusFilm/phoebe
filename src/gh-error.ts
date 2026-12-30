/**
 * Error classification for `gh` CLI failures.
 *
 * GitHub returns HTTP 403 for two structurally different conditions that require
 * different operator responses:
 *
 *   • Rate-limit exhaustion — self-healing; the hourly budget resets at a known
 *     time.  The correct response is to wait for the reset, not to audit grants.
 *     The two buckets exhaust independently: `gh issue list`, `gh pr list`,
 *     `gh pr view`, and `gh api graphql` draw on "graphql"; `gh run list` and
 *     `gh api <rest>` draw on "core".  A fleet can exhaust graphql with core
 *     nearly untouched, so naming the bucket matters.
 *
 *   • Missing permission grant — requires an operator action (widening the
 *     token's permissions or the App installation's grant).
 *
 * `classifyGhError` inspects the stderr blob from a failed `gh` invocation and
 * returns which condition it detected, or null when the blob carries no usable
 * signal (e.g. stderr is null because the process used inherited stdio, or the
 * message matches neither known pattern).  `describeGhError` renders that
 * classification as a human-readable string for log output.
 */

export type GhRateLimitClassification = {
  kind: "rate-limit";
  /** Which API bucket was exhausted; null when indeterminate. */
  resource: "graphql" | "core" | null;
  /**
   * When the budget resets.  null when not determinable from the error text
   * alone — callers may enrich this via a follow-up `gh api rate_limit` probe.
   */
  resetAt: Date | null;
};

export type GhPermissionClassification = {
  kind: "permission";
};

export type GhErrorClassification = GhRateLimitClassification | GhPermissionClassification;

const RATE_LIMIT_MESSAGE = "GitHub rate limit exhausted";

const RATE_LIMIT_RE = /rate[\s_-]?limit/i;

const PERMISSION_RE = /Resource not accessible by/i;

const EPOCH_RE = /(?<!\d)(\d{10})(?!\d)/;

/**
 * Classify a `gh` CLI error.
 *
 * Returns null when the error carries no usable signal — the caller should
 * rethrow the original error unchanged.
 *
 * @param error  - The value thrown by `execFileSync("gh", ...)`.
 * @param ghArgs - The argument list passed to `gh` (excluding the executable).
 *                 Used to infer the API bucket when the error text is ambiguous.
 */
export function classifyGhError(
  error: unknown,
  ghArgs: readonly string[] = [],
): GhErrorClassification | null {
  const stderr = stderrText(error);
  if (stderr === null) return null;

  if (RATE_LIMIT_RE.test(stderr)) {
    return {
      kind: "rate-limit",
      resource: inferResource(ghArgs, stderr),
      resetAt: parseEpoch(stderr),
    };
  }

  if (PERMISSION_RE.test(stderr)) {
    return { kind: "permission" };
  }

  return null;
}

/**
 * Format a `GhErrorClassification` as a log-ready string.
 */
export function describeGhError(c: GhErrorClassification): string {
  if (c.kind === "permission") {
    return "GitHub 403: permission not granted — check the token's repository access and scope";
  }
  const parts: string[] = [RATE_LIMIT_MESSAGE];
  if (c.resource) parts[0] += ` (${c.resource})`;
  if (c.resetAt) parts.push(`resets at ${c.resetAt.toISOString()}`);
  return parts.join(" — ");
}

/** The error a `GitHubClient` call throws when the rate limit is used up. */
export class GitHubRateLimitError extends Error {
  readonly resetAt: Date | null;

  constructor(classification: GhRateLimitClassification) {
    super(describeGhError(classification));
    this.name = "GitHubRateLimitError";
    this.resetAt = classification.resetAt;
  }
}

const RESET_MARGIN_MS = 1_000;

/**
 * How long to leave GitHub alone after a rate limit: until just past the reset,
 * and never longer than `ceilingMs`. An unknown reset, or one already past, says
 * nothing about when a call will work again, so those wait the whole ceiling.
 */
export function rateLimitWaitMs(opts: {
  resetAt: Date | null;
  now: Date;
  ceilingMs: number;
}): number {
  if (opts.resetAt === null) return opts.ceilingMs;
  const untilReset = opts.resetAt.getTime() - opts.now.getTime();
  if (untilReset <= 0) return opts.ceilingMs;
  return Math.min(untilReset + RESET_MARGIN_MS, opts.ceilingMs);
}

/**
 * Whether an error a `GitHubClient` read threw says the rate limit is used up,
 * so a caller reading one thing after another can stop.
 */
export function isRateLimitedRead(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(RATE_LIMIT_MESSAGE);
}

/** Whether an error a `GitHubClient` read threw says what it asked for is not there, or no longer. */
export function isGoneRead(error: unknown): boolean {
  return error instanceof Error && /\bHTTP (?:404|410)\b/.test(error.message);
}

const TRANSIENT_RES = [
  /HTTP 50[0234]\b/i,
  /\b(?:bad gateway|service unavailable|gateway time-?out|internal server error)\b/i,
  /Something went wrong while executing your query/i,
  /connection (?:reset|refused)/i,
  /i\/o timeout/i,
  /TLS handshake timeout/i,
  /unexpected EOF/i,
  /no such host/i,
];

/**
 * Whether a failed `gh` invocation looks like a transient transport or server
 * error — the class worth an in-process retry with backoff, as opposed to the
 * classifications above, which need waiting out or an operator. False whenever
 * stderr is unreadable (inherited stdio): with no signal, don't retry.
 */
export function isTransientGhError(error: unknown): boolean {
  const stderr = stderrText(error);
  if (stderr === null) return false;
  return TRANSIENT_RES.some((re) => re.test(stderr));
}

const GITHUB_ANSWERED_RE = /\bGraphQL: |\bHTTP 4\d\d\b/i;

const PASSING_ANSWER_RE = /HTTP (?:401|408|409|429)\b|bad credentials|submitted too quickly/i;

/**
 * Whether GitHub answered a request with a 4xx, so it did not act on it. False
 * for a server error or a lost answer, where the write may still have happened.
 */
export function isRejectedRequestError(error: unknown): boolean {
  const stderr = stderrText(error);
  return stderr !== null && /\bHTTP 4\d\d\b/.test(stderr);
}

/**
 * Whether GitHub answered a comment post with a no that asking again will not
 * change: a thread past its 2500-comment limit, a locked conversation, a token
 * without the grant. False for a rate limit, a rejected token, a server error,
 * or a failure that never reached GitHub.
 */
export function isCommentRefusedError(error: unknown): boolean {
  const stderr = stderrText(error);
  if (stderr === null || !GITHUB_ANSWERED_RE.test(stderr)) return false;
  return (
    !RATE_LIMIT_RE.test(stderr) && !PASSING_ANSWER_RE.test(stderr) && !isTransientGhError(error)
  );
}

/**
 * Whether a failed `gh issue edit --add-label` call was rejected because the
 * label does not exist in the repository. Older `gh` relays GitHub's GraphQL
 * "Label not found: …"; current `gh` resolves label names itself first and
 * fails with "failed to update <url>: '<name>' not found".
 *
 * Only detectable on captured calls (not inherited-stdio writes): a call with
 * `inherit: true` yields no stderr to inspect and always returns false here.
 */
export function isLabelNotFoundError(error: unknown): boolean {
  const stderr = stderrText(error);
  if (stderr === null) return false;
  return /Label not found|'[^'\n]+' not found/i.test(stderr);
}

/**
 * Whether a failed `gh label create` call was rejected because a label of
 * that name already exists — the shape of a race where another process (or
 * another tenant run) created it between our "not found" and our create.
 */
export function isLabelAlreadyExistsError(error: unknown): boolean {
  const stderr = stderrText(error);
  if (stderr === null) return false;
  return /already exists/i.test(stderr);
}

/**
 * What went wrong with a `gh` call, for a log line. `gh`'s own stderr when there
 * is any, because the message Node builds starts with the whole command, and for
 * a GraphQL call that is the whole query.
 */
export function ghFailureText(error: unknown): string {
  return stderrText(error)?.trim() || (error instanceof Error ? error.message : String(error));
}

function stderrText(error: unknown): string | null {
  if (error == null || typeof error !== "object") return null;
  const s = (error as Record<string, unknown>).stderr;
  if (typeof s === "string") return s.length > 0 ? s : null;
  if (Buffer.isBuffer(s)) return s.length > 0 ? s.toString("utf8") : null;
  return null;
}

function inferResource(args: readonly string[], stderr: string): "graphql" | "core" | null {
  const sub = args[0];
  if (sub === "api" && args[1] === "graphql") return "graphql";
  if (sub === "api") return "core";
  if (sub === "run") return "core";
  if (sub === "issue" || sub === "pr") return "graphql";
  if (/graphql/i.test(stderr)) return "graphql";
  return null;
}

function parseEpoch(text: string): Date | null {
  const m = EPOCH_RE.exec(text);
  if (!m?.[1]) return null;
  const d = new Date(parseInt(m[1], 10) * 1000);
  return isNaN(d.getTime()) ? null : d;
}
