const DURATION_RE = /^(\d+)\s*(d|h|m|s)$/;

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  d: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
};

/** `"7d"`, `"36h"`, `"90m"` or `"30s"` in ms, or `null` when it is none of those or zero. */
export function parseDurationMs(value: string): number | null {
  const match = DURATION_RE.exec(value.trim());
  if (match === null) return null;
  const ms = Number(match[1]) * DURATION_UNIT_MS[match[2]!]!;
  return ms > 0 ? ms : null;
}
