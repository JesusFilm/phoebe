import type { WorkKindRegistry } from "./work-kinds/registry.ts";
import { registeredKind } from "./work-kinds/walk.ts";

/** The kind a claimed ticket belongs to, by the queue label the ticket wears. */
export type IssueOwner = { readonly kind: string; readonly unitLabel: string };

/**
 * What this pipeline's scheduled kinds let it sweep. Built once per engine
 * from the pipeline's work order, so a sweep asks a boolean rather than re-deriving
 * a set every cycle.
 */
export type SweepScope = {
  /** Does this pipeline schedule a kind whose units are issues? */
  readonly issues: boolean;
  /** Does this pipeline schedule a kind whose units are PRs? */
  readonly prs: boolean;
  /**
   * The owner of one claimed issue when this pipeline schedules it, else null.
   * A ticket belongs to the issue kind whose queue label it wears. The
   * tenant's `readyLabel` is the weakest claim: a ticket wearing it and another
   * kind's label (`research`'s, say) belongs to the other kind. A ticket two
   * kinds could claim belongs to neither, and a ticket wearing no queue label
   * known here belongs to nobody here. Both stay claimed for a person to sort
   * out, because a wrong guess hands one ticket to two agents.
   */
  issueOwner(labels: readonly string[]): IssueOwner | null;
};

/**
 * Build the scope for a pipeline scheduling `kinds`, each read from `registry`.
 * `readyLabel` is the tenant's: it is on nearly every ticket, so wearing it
 * says nothing about which kind a ticket belongs to unless no other kind's
 * label is there.
 */
export function sweepScope(
  kinds: readonly string[],
  registry: WorkKindRegistry,
  readyLabel: string,
): SweepScope {
  const unitKeyOf = (kind: string) => registeredKind(registry, kind).definition.unitKey ?? "none";
  const scheduled = new Set(kinds);
  const issueKinds: IssueOwner[] = [];
  for (const [kind, { definition }] of registry) {
    if (definition.unitKey === "issue" && definition.unitLabel !== undefined) {
      issueKinds.push({ kind, unitLabel: definition.unitLabel });
    }
  }
  const specific = issueKinds.filter((owner) => owner.unitLabel !== readyLabel);
  const general = issueKinds.filter((owner) => owner.unitLabel === readyLabel);
  return {
    issues: kinds.some((kind) => unitKeyOf(kind) === "issue"),
    prs: kinds.some((kind) => unitKeyOf(kind) === "pr"),
    issueOwner: (labels) => {
      const wearing = specific.filter((owner) => labels.includes(owner.unitLabel));
      const claimants =
        wearing.length > 0 ? wearing : general.filter((owner) => labels.includes(owner.unitLabel));
      if (claimants.length !== 1) return null;
      const [owner] = claimants;
      return owner !== undefined && scheduled.has(owner.kind) ? owner : null;
    },
  };
}
