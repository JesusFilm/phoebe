import { PHOEBE_BLOCKED_LABEL } from "../../src/blocked.ts";
import type { MentioningIssue, MentioningPr } from "../../src/github-client.ts";
import { addLabelCreatingIfMissing, type PhoebeLabel } from "../../src/labels.ts";
import type { WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { parseDropped } from "../dependencies-work/dropped.ts";
import { bundleKey, fingerprint, MARKER_TEXT, parseMarker } from "./fingerprint.ts";
import { normalizeVersionForKey, packageNames, type Candidate } from "./candidate.ts";
import type { Bundle } from "./grouping.ts";
import { readIssueRows, type FiledRow } from "./issue-body.ts";

/** The label every dependency issue wears, beside the routing label. */
export const DEPENDENCIES_LABEL: PhoebeLabel = {
  name: "dependencies",
  description: "Dependency updates Phoebe found",
};

/** The label a dependency-security issue wears, beside `dependencies`. */
export const SECURITY_LABEL: PhoebeLabel = {
  name: "security",
  description: "A security advisory against a dependency",
};

/** What a detector renders for one bundle: its title and body, the marker last. */
export type Rendered = {
  title: string;
  body: string;
  /** The labels a new issue gets, when they differ from the detector's own set. */
  labels?: readonly PhoebeLabel[];
  /**
   * How a new issue meets the open cap, when not as every bundle does.
   * `exempt` is filed whatever the count and then holds a slot like any
   * other; `none` is filed whatever the count and never holds one, because
   * nothing works it.
   */
  slot?: "exempt" | "none";
};

/** A bundle ready to file, and how to render it again once a veto drops rows from it. */
export type PlannedBundle = Rendered & {
  bundle: Bundle;
  render: (bundle: Bundle) => Rendered;
  /**
   * Cuts a bundle to the rows its body has room for, for a detector whose
   * body can pass GitHub's limit. The bundle it returns holds some of the
   * candidates it was given, as the same objects.
   */
  fit?: (bundle: Bundle) => Bundle;
  /** The rows `fit` cut from `bundle`. They come in as earlier rows leave. */
  leftOut?: readonly Candidate[];
};

/**
 * A bundle rendered by `render`, which filing calls again on whatever rows a
 * veto leaves. With `fit`, the bundle is cut to the rows that fit first, and
 * filing cuts it again after a hold, so a held row takes no room (#901).
 */
export function planBundle(
  bundle: Bundle,
  render: (bundle: Bundle) => Rendered,
  fit?: (bundle: Bundle) => Bundle,
): PlannedBundle {
  if (fit === undefined) return { bundle, ...render(bundle), render };
  const fitted = fit(bundle);
  const kept = new Set(fitted.candidates);
  const leftOut = bundle.candidates.filter((c) => !kept.has(c));
  return { bundle: fitted, ...render(fitted), render, fit, leftOut };
}

/**
 * A row dropped from its bundle before filing: `vetoed` when a closed issue
 * listed it, `proposed` when an open issue under another key already does,
 * `merged` when a PR applied it after the scan took its checkout.
 */
export type HeldRow = { package: string; target: string } & (
  | { by: "vetoed"; issue: number }
  | { by: "proposed"; issue: number }
  | { by: "merged"; pr: number }
);

export type FilingAction = (
  | { action: "leave"; planned: PlannedBundle; issue: number }
  | { action: "update"; planned: PlannedBundle; issue: number; previous: string }
  | { action: "vetoed"; planned: PlannedBundle; issue: number }
  | { action: "proposed"; planned: PlannedBundle; issue: number }
  | { action: "merged"; planned: PlannedBundle; pr: number }
  | { action: "create"; planned: PlannedBundle }
  | { action: "capped"; planned: PlannedBundle }
) & { held: readonly HeldRow[] };

export type FilingOptions = {
  /** The routing label; an open issue counts toward the cap only when it wears it. */
  routingLabel: string;
  /** Open routed bundles allowed at once; null for no cap. */
  cap: number | null;
  /**
   * A time no later than the scan's checkout. The checkout may not show a PR
   * merged from then on, so the rows that PR applied are dropped.
   */
  checkoutAt: Date;
  /**
   * Which bundle keys hold a slot in the cap; every key when left out. Both
   * detectors file under one marker and one routing label, so a detector
   * that caps only its own bundles names them here.
   */
  holdsSlot?: (key: string) => boolean;
};

const CLOSES_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;

/** The issues a PR body names in a closing keyword. */
export function closedIssues(body: string): number[] {
  return [...body.matchAll(CLOSES_RE)].map((m) => Number(m[1]));
}

const pairKey = (key: string, print: string) => JSON.stringify([key, print]);

const rowKey = (pkg: string, workspace: string, target: string) =>
  JSON.stringify([pkg, workspace, normalizeVersionForKey(target)]);

type RowVeto = { issue: number; advisories: ReadonlySet<string> };

type RowListing = RowVeto & { key: string };

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

type OpenIssue = { number: number; fingerprint: string; rows: readonly FiledRow[] };

function openUnderAlias(
  bundle: Bundle,
  open: ReadonlyMap<string, OpenIssue>,
): OpenIssue | undefined {
  for (const c of bundle.candidates) {
    for (const alias of c.aliases ?? []) {
      const group = bundle.group.replace(`:${c.package}`, () => `:${alias}`);
      const issue = open.get(bundleKey({ manager: bundle.manager, group }));
      if (issue?.rows.some((r) => r.package === alias && r.workspace === c.workspace)) return issue;
    }
  }
  return undefined;
}

type MergedSince = {
  prByRow: ReadonlyMap<string, number>;
  prByPair: ReadonlyMap<string, number>;
};

function mergedSince(
  since: Date,
  issues: readonly MentioningIssue[],
  prs: readonly MentioningPr[],
): MergedSince {
  const prByRow = new Map<string, number>();
  const prByPair = new Map<string, number>();
  for (const pr of prs) {
    if (!pr.merged || pr.closedAt === null) continue;
    if (Date.parse(pr.closedAt) < since.getTime()) continue;
    const marker = parseMarker(pr.body);
    const pair = marker === null ? null : pairKey(marker.key, marker.fingerprint);
    const closes = new Set(closedIssues(pr.body));
    const listed = issues
      .filter((issue) => {
        const filed = parseMarker(issue.body);
        if (filed === null) return false;
        return closes.has(issue.number) || pairKey(filed.key, filed.fingerprint) === pair;
      })
      .flatMap((issue) => readIssueRows(issue.body));
    if (listed.length === 0 && pair !== null && !prByPair.has(pair)) prByPair.set(pair, pr.number);

    const dropped = parseDropped(pr.body);
    for (const row of listed) {
      const target = normalizeVersionForKey(row.target);
      const wasDropped = dropped.some(
        (d) => d.package === row.package && normalizeVersionForKey(d.version) === target,
      );
      const key = rowKey(row.package, row.workspace, row.target);
      if (!wasDropped && !prByRow.has(key)) prByRow.set(key, pr.number);
    }
  }
  return { prByRow, prByPair };
}

/**
 * One decision per bundle, in the order the bundles come. The cap counts
 * bundles in flight, not objects: an open routed issue and the open PR working
 * it share a key and count once. A closed issue is merged when a merged PR
 * names it in a closing keyword or carries its marker; the PR's own marker is
 * the issue's at the time the PR opened, so the closing keyword is what holds
 * when the issue was refreshed after.
 *
 * A closed, unmerged issue vetoes each row it listed, by package, workspace
 * and target, in whichever bundle the row turns up next. The manager is left
 * out: a bundle can hold rows under several managers, and two sources can name
 * one line differently. The row
 * comes back once its target moves or it carries an advisory the issue did
 * not list against its package.
 *
 * An open issue holds each row it lists, by the same three fields, out of
 * every bundle under another key, unless that bundle's own open issue lists
 * the row too. A row whose bundle moves to a new key between scans then stays
 * with the issue that already proposes it rather than being filed twice, and
 * an issue that already lists a row keeps it. As with a veto, a row carrying
 * an advisory the open issue does not list is not held.
 *
 * A PR merged since `checkoutAt` holds each row its issue listed, by the same
 * three fields, except the ones its `## Dropped` section names. The checkout
 * still shows the old version of a row the PR applied. Advisories do not
 * matter here, since the update is in. A PR merged before that holds nothing:
 * if the old version is still there, someone reverted the update. An occurrence
 * with no version to move to is not an update, so no PR holds it.
 *
 * A candidate with aliases is matched under each of its names. When its target
 * has moved, the open issue filed under an alias is refreshed, and takes the
 * bundle's key with its new body.
 *
 * Held rows are dropped before a bundle is filed or refreshed and the bundle
 * is rendered again without them. A bundle left with none is vetoed whole when
 * a closed issue held any of its rows. Otherwise the first held row decides
 * whether it is left as merged or as proposed. A bundle cut to fit its body is
 * cut again from every row it has, those left out included, so the room a held
 * row gives up goes to the next row.
 */
export function decideFiling(
  planned: readonly PlannedBundle[],
  issues: readonly MentioningIssue[],
  prs: readonly MentioningPr[],
  options: FilingOptions,
): FilingAction[] {
  const mergedPairs = new Set<string>();
  const mergedIssues = new Set<number>();
  const holdsSlot = options.holdsSlot ?? (() => true);
  const inFlight = new Set<string>();
  for (const pr of prs) {
    const marker = parseMarker(pr.body);
    if (pr.merged) {
      if (marker !== null) mergedPairs.add(pairKey(marker.key, marker.fingerprint));
      for (const n of closedIssues(pr.body)) mergedIssues.add(n);
    } else if (pr.state === "open" && marker !== null && holdsSlot(marker.key)) {
      inFlight.add(marker.key);
    }
  }

  const open = new Map<string, OpenIssue>();
  const vetoes = new Map<string, number>();
  const rowVetoes = new Map<string, RowVeto[]>();
  const rowListings = new Map<string, RowListing[]>();
  for (const issue of issues) {
    const marker = parseMarker(issue.body);
    if (marker === null) continue;
    const rows = readIssueRows(issue.body);
    if (issue.state === "open") {
      if (!open.has(marker.key)) {
        open.set(marker.key, { number: issue.number, fingerprint: marker.fingerprint, rows });
      }
      if (
        issue.labels.includes(options.routingLabel) &&
        !issue.labels.includes(PHOEBE_BLOCKED_LABEL) &&
        holdsSlot(marker.key)
      ) {
        inFlight.add(marker.key);
      }
      for (const row of rows) {
        const key = rowKey(row.package, row.workspace, row.target);
        const advisories = new Set(row.advisories);
        pushTo(rowListings, key, { issue: issue.number, key: marker.key, advisories });
      }
      continue;
    }
    const pair = pairKey(marker.key, marker.fingerprint);
    if (mergedIssues.has(issue.number) || mergedPairs.has(pair)) continue;
    if (rows.length === 0 && !vetoes.has(pair)) vetoes.set(pair, issue.number);
    for (const row of rows) {
      const key = rowKey(row.package, row.workspace, row.target);
      pushTo(rowVetoes, key, { issue: issue.number, advisories: new Set(row.advisories) });
    }
  }

  const merged = mergedSince(options.checkoutAt, issues, prs);

  return planned.map((given): FilingAction => {
    const own = bundleKey(given.bundle);
    const held: HeldRow[] = [];
    const kept = [...given.bundle.candidates, ...(given.leftOut ?? [])].filter((c) => {
      const rowKeys = packageNames(c).map((name) => rowKey(name, c.workspace, c.target));
      const mergedIn =
        c.target === c.current
          ? undefined
          : rowKeys.map((row) => merged.prByRow.get(row)).find((n) => n !== undefined);
      if (mergedIn !== undefined) {
        held.push({ package: c.package, target: c.target, by: "merged", pr: mergedIn });
        return false;
      }
      const covers = (v: RowVeto) => c.advisories.every((a) => v.advisories.has(a.id));
      const veto = rowKeys.flatMap((row) => rowVetoes.get(row) ?? []).find(covers);
      if (veto !== undefined) {
        held.push({ package: c.package, target: c.target, issue: veto.issue, by: "vetoed" });
        return false;
      }
      const listings = rowKeys.flatMap((row) => rowListings.get(row) ?? []);
      const elsewhere = listings.find((l) => l.key !== own && covers(l));
      if (elsewhere === undefined || listings.some((l) => l.key === own)) return true;
      held.push({ package: c.package, target: c.target, issue: elsewhere.issue, by: "proposed" });
      return false;
    });
    const p =
      held.length === 0 || kept.length === 0
        ? given
        : planBundle({ ...given.bundle, candidates: kept }, given.render, given.fit);
    if (held.length > 0 && (kept.length === 0 || p.bundle.candidates.length === 0)) {
      const veto = held.find((r) => r.by === "vetoed");
      if (veto !== undefined) return { action: "vetoed", planned: given, issue: veto.issue, held };
      const first = held[0]!;
      return first.by === "merged"
        ? { action: "merged", planned: given, pr: first.pr, held }
        : { action: "proposed", planned: given, issue: first.issue, held };
    }

    const key = bundleKey(p.bundle);
    const print = fingerprint(p.bundle);
    const mergedIn = merged.prByPair.get(pairKey(key, print));
    if (mergedIn !== undefined) {
      const rows = p.bundle.candidates.map((c): HeldRow => ({
        package: c.package,
        target: c.target,
        by: "merged",
        pr: mergedIn,
      }));
      return { action: "merged", planned: p, pr: mergedIn, held: [...held, ...rows] };
    }
    const filed = open.get(key) ?? openUnderAlias(p.bundle, open);
    if (filed !== undefined) {
      return filed.fingerprint === print
        ? { action: "leave", planned: p, issue: filed.number, held }
        : { action: "update", planned: p, issue: filed.number, previous: filed.fingerprint, held };
    }
    const vetoedBy = vetoes.get(pairKey(key, print));
    if (vetoedBy !== undefined) return { action: "vetoed", planned: p, issue: vetoedBy, held };
    if (p.slot === undefined && options.cap !== null && inFlight.size >= options.cap) {
      return { action: "capped", planned: p, held };
    }
    if (p.slot !== "none") inFlight.add(key);
    return { action: "create", planned: p, held };
  });
}

/** The log line naming each row held back from a bundle, once per package and target. */
export function renderHeldLine(key: string, held: readonly HeldRow[]): string {
  const why = (r: HeldRow) => {
    if (r.by === "merged") return `merged in #${r.pr} after the scan started`;
    return r.by === "vetoed" ? `vetoed by #${r.issue}` : `already proposed in #${r.issue}`;
  };
  const named = new Set(held.map((r) => `${r.package}@${r.target} (${why(r)})`));
  return `${key}: held back ${[...named].join(", ")}.`;
}

/** The one line posted on an issue whose bundle moved. */
export function renderRefreshComment(planned: PlannedBundle, previous: string): string {
  const count = planned.bundle.candidates.length;
  return (
    `Phoebe refreshed this issue: the bundle now proposes ${count} update(s) ` +
    `(fingerprint ${previous} → ${fingerprint(planned.bundle)}).`
  );
}

export type FilingCounts = Record<FilingAction["action"], number>;

/**
 * Carry out the decisions and log one line per write and one summary. A new
 * issue gets the bundle's own labels when it names them, else `labels`. A
 * label that cannot be added is logged for a person to add by hand rather than
 * thrown: the issue exists and carries the marker, so a throw would leave the
 * bundle filed without its labels and a retry would file it twice.
 */
export function applyFiling(
  actions: readonly FilingAction[],
  ctx: Pick<WorkKindRunCtx, "github" | "log">,
  labels: readonly PhoebeLabel[],
): FilingCounts {
  const counts: FilingCounts = {
    leave: 0,
    update: 0,
    vetoed: 0,
    proposed: 0,
    merged: 0,
    create: 0,
    capped: 0,
  };
  for (const a of actions) {
    counts[a.action] += 1;
    const key = bundleKey(a.planned.bundle);
    if (a.held.length > 0) ctx.log(renderHeldLine(key, a.held));
    if (a.action === "update") {
      ctx.github.updateIssueBody(a.issue, a.planned.body);
      ctx.github.postUnitComment(
        { objectType: "issue", id: a.issue },
        renderRefreshComment(a.planned, a.previous),
      );
      ctx.log(`${key}: refreshed #${a.issue}.`);
    } else if (a.action === "create") {
      const issue = ctx.github.createIssue({ title: a.planned.title, body: a.planned.body });
      for (const label of a.planned.labels ?? labels) {
        try {
          addLabelCreatingIfMissing(ctx.github, issue, label, (line) => ctx.log(line));
        } catch (error) {
          ctx.log(
            `${key}: filed #${issue} but could not add label "${label.name}"; add it by hand. ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      ctx.log(`${key}: filed #${issue}.`);
    }
  }
  ctx.log(
    `filing: ${counts.create} filed, ${counts.update} refreshed, ${counts.leave} unchanged, ` +
      `${counts.vetoed} vetoed by a closed issue, ${counts.proposed} already proposed by an open ` +
      `issue, ${counts.merged} merged after the scan started, ${counts.capped} held by the open cap.`,
  );
  return counts;
}

/** Every issue and PR carrying the marker: the two searches a filing pass reads. */
export function readFiled(ctx: Pick<WorkKindRunCtx, "github">): {
  issues: MentioningIssue[];
  prs: MentioningPr[];
} {
  return {
    issues: ctx.github.listIssuesMentioning(MARKER_TEXT),
    prs: ctx.github.listPrsMentioning(MARKER_TEXT),
  };
}
