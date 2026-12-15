import {
  byText,
  compareCandidates,
  normalizeVersionForKey,
  repositoryWebUrl,
  type Candidate,
} from "./candidate.ts";

export const STRATEGIES = [
  "individual",
  "all",
  "by-dependency-type",
  "by-workspace",
  "by-relation",
] as const;
export type Strategy = (typeof STRATEGIES)[number];

/**
 * Packages whose name matches `pattern` share the bundle `group`, whatever
 * the strategy says. `*` matches any run of characters; everything else is
 * literal. The first matching override wins.
 */
export type GroupOverride = { pattern: string; group: string };

export type GroupingOptions = {
  /** `individual` gives every major its own bundle; `follow-strategy` groups it like the rest. */
  majors?: "individual" | "follow-strategy";
  overrides?: readonly GroupOverride[];
};

export type Bundle = {
  /**
   * The manager the bundle is keyed under. Every candidate shares it, except
   * the copies `linkAcrossManagers` moved in from another manager.
   */
  manager: string;
  group: string;
  candidates: readonly Candidate[];
};

/** A package-name pattern as a whole-name RegExp: `*` matches any run, the rest is literal. */
export function patternRegExp(pattern: string): RegExp {
  const literal = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literal.join(".*")}$`);
}

function npmScope(name: string): string | null {
  return /^(@[^/]+)\//.exec(name)?.[1] ?? null;
}

function relationGroups(candidates: readonly Candidate[]): Map<Candidate, string> {
  const parent = new Map<string, string>();
  const find = (name: string): string => {
    let root = name;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(name, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };

  const names = new Set(candidates.map((c) => c.package));
  for (const name of names) parent.set(name, name);
  const byKey = new Map<string, string>();
  const link = (key: string, name: string) => {
    const first = byKey.get(key);
    if (first === undefined) byKey.set(key, name);
    else union(first, name);
  };
  for (const c of candidates) {
    const scope = npmScope(c.package);
    if (scope !== null) link(`scope:${scope}`, c.package);
    if (c.repositoryUrl) {
      const repository = repositoryWebUrl(c.repositoryUrl) ?? c.repositoryUrl.trim();
      link(`repo:${repository.toLowerCase()}`, c.package);
    }
    for (const peer of c.peers) if (names.has(peer)) union(c.package, peer);
  }

  const members = new Map<string, string[]>();
  for (const name of names) {
    const root = find(name);
    members.set(root, [...(members.get(root) ?? []), name]);
  }
  const label = new Map<string, string>();
  for (const [root, list] of members) {
    const scopes = list.map(npmScope).filter((s): s is string => s !== null);
    label.set(root, scopes.length > 0 ? scopes.sort(byText)[0]! : list.sort(byText)[0]!);
  }
  return new Map(candidates.map((c) => [c, `relation:${label.get(find(c.package))!}`]));
}

/**
 * Split candidates into bundles. A bundle never spans two managers. A major
 * gets a bundle of its own unless `majors` is `follow-strategy`, and even
 * then when its package also has a smaller update, so no bundle asks for two
 * targets of one package. That rule comes first, then the pattern
 * overrides, then the strategy. Bundles come
 * back ordered by manager and group, their candidates by package.
 */
export function groupCandidates(
  candidates: readonly Candidate[],
  strategy: Strategy,
  options: GroupingOptions = {},
): Bundle[] {
  const majors = options.majors ?? "individual";
  const overrides = (options.overrides ?? []).map((o) => ({
    re: patternRegExp(o.pattern),
    group: o.group,
  }));

  const packageKey = (c: Candidate) => JSON.stringify([c.manager, c.package]);
  const withSmallerUpdate = new Set(
    candidates.filter((c) => c.updateType !== "major").map(packageKey),
  );

  const groupOf = new Map<Candidate, string>();
  const byManager = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (
      c.updateType === "major" &&
      (majors === "individual" || withSmallerUpdate.has(packageKey(c)))
    ) {
      groupOf.set(c, `major:${c.package}`);
      continue;
    }
    const override = overrides.find((o) => o.re.test(c.package));
    if (override !== undefined) {
      groupOf.set(c, `group:${override.group}`);
      continue;
    }
    byManager.set(c.manager, [...(byManager.get(c.manager) ?? []), c]);
  }

  for (const list of byManager.values()) {
    if (strategy === "by-relation") {
      for (const [c, group] of relationGroups(list)) groupOf.set(c, group);
      continue;
    }
    for (const c of list) {
      groupOf.set(
        c,
        strategy === "individual"
          ? `package:${c.package}`
          : strategy === "all"
            ? "all"
            : strategy === "by-dependency-type"
              ? `type:${c.depType}`
              : `workspace:${c.workspace}`,
      );
    }
  }

  const bundles = new Map<string, Bundle & { candidates: Candidate[] }>();
  for (const c of candidates) {
    const group = groupOf.get(c)!;
    const key = JSON.stringify([c.manager, group]);
    const bundle = bundles.get(key) ?? { manager: c.manager, group, candidates: [] };
    bundle.candidates.push(c);
    bundles.set(key, bundle);
  }
  return [...bundles.values()]
    .map((b) => ({ ...b, candidates: b.candidates.sort(compareCandidates) }))
    .sort((a, b) => byText(a.manager, b.manager) || byText(a.group, b.group));
}

/**
 * Move every copy of a package that goes to one target under several managers
 * into one bundle, so one change lands in one PR. A pin repeated in another
 * file, such as `packageManager` in `package.json` and `ARG PNPM_VERSION` in a
 * Dockerfile, otherwise files once per manager, and each PR alone breaks
 * whatever keeps the two equal. A target matches with or without a leading `v`.
 *
 * The lead copy is the one under the manager with the most candidates in
 * `scan`, which defaults to every candidate in `bundles`. A tie goes to the
 * manager name that sorts first, then to the first copy by `compareCandidates`.
 * Copies under other managers join the lead copy's bundle. Copies under the
 * lead manager stay where the strategy put them. A bundle left empty is
 * dropped. Counting candidates keeps the key on the repo's main ecosystem when
 * a source that reports the other copy comes and goes between cycles.
 */
export function linkAcrossManagers(
  bundles: readonly Bundle[],
  scan: readonly Candidate[] = bundles.flatMap((b) => b.candidates),
): Bundle[] {
  const managerSize = new Map<string, number>();
  for (const c of scan) managerSize.set(c.manager, (managerSize.get(c.manager) ?? 0) + 1);
  const size = (manager: string) => managerSize.get(manager) ?? 0;
  const home = new Map<Candidate, number>();
  const copies = new Map<string, Candidate[]>();
  bundles.forEach((bundle, at) => {
    for (const c of bundle.candidates) {
      home.set(c, at);
      const key = JSON.stringify([c.package, normalizeVersionForKey(c.target)]);
      copies.set(key, [...(copies.get(key) ?? []), c]);
    }
  });
  const leadFirst = (a: Candidate, b: Candidate) =>
    size(b.manager) - size(a.manager) || byText(a.manager, b.manager) || compareCandidates(a, b);

  const moved = new Map<Candidate, number>();
  for (const list of copies.values()) {
    if (new Set(list.map((c) => c.manager)).size < 2) continue;
    const lead = [...list].sort(leadFirst)[0]!;
    for (const c of list) {
      if (c.manager !== lead.manager) moved.set(c, home.get(lead)!);
    }
  }
  if (moved.size === 0) return [...bundles];

  const members = bundles.map((): Candidate[] => []);
  for (const [c, at] of home) members[moved.get(c) ?? at]!.push(c);
  return bundles
    .map((bundle, at) => ({ ...bundle, candidates: members[at]!.sort(compareCandidates) }))
    .filter((bundle) => bundle.candidates.length > 0);
}
