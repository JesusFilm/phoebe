import { isWorkKindName, type WorkKindName } from "./config-schema.ts";
import type { AnyWorkKindDefinition } from "./work-kinds/definition.ts";

/** Which built-in kinds each GitHub event wakes. */
export const KINDS_BY_EVENT: ReadonlyMap<string, readonly WorkKindName[]> = new Map([
  ["issues", ["issues", "research"]],
  ["issue_comment", ["issues", "research", "reviews"]],
  ["pull_request", ["conflicts", "checks", "reviews"]],
  ["pull_request_review", ["reviews"]],
  ["pull_request_review_comment", ["reviews"]],
  ["check_suite", ["checks"]],
  ["workflow_run", ["checks"]],
]);

/**
 * The GitHub events that wake a kind: the ones its definition names, else a
 * built-in's own, else null for every event.
 */
export function wakeEventsOf(kind: {
  name: string;
  definition?: Pick<AnyWorkKindDefinition, "wakeEvents">;
}): readonly string[] | null {
  if (kind.definition?.wakeEvents !== undefined) return kind.definition.wakeEvents;
  const { name } = kind;
  if (!isWorkKindName(name)) return null;
  return [...KINDS_BY_EVENT].filter(([, kinds]) => kinds.includes(name)).map(([event]) => event);
}

/**
 * The events that wake a pipeline: every one that wakes a kind it schedules,
 * sorted. Null when one of its kinds wakes on every event.
 */
export function pooledWakeEvents(
  kinds: readonly Parameters<typeof wakeEventsOf>[0][],
): string[] | null {
  const pooled = new Set<string>();
  for (const kind of kinds) {
    const events = wakeEventsOf(kind);
    if (events === null) return null;
    for (const event of events) pooled.add(event);
  }
  return [...pooled].sort();
}
