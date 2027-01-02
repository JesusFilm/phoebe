import { describe, expect, test } from "vite-plus/test";
import type { MentioningIssue, MentioningPr } from "../../src/github-client.ts";
import { stubGitHub } from "../../src/github-stub.ts";
import type { WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import type { Candidate } from "./candidate.ts";
import {
  applyFiling,
  decideFiling,
  DEPENDENCIES_LABEL,
  planBundle,
  type FilingAction,
  type PlannedBundle,
} from "./filing.ts";
import { bundleKey, fingerprint, renderMarker } from "./fingerprint.ts";
import type { Bundle } from "./grouping.ts";
import { renderIssueBody, renderIssueTitle } from "./issue-body.ts";

function candidate(pkg: string, target = "1.1.0", overrides: Partial<Candidate> = {}): Candidate {
  return {
    manager: "npm",
    package: pkg,
    current: "1.0.0",
    target,
    updateType: "minor",
    depType: "prod",
    workspace: "package.json",
    advisories: [],
    peers: [],
    ...overrides,
  };
}

function planned(group: string, ...candidates: Candidate[]): PlannedBundle {
  return planBundle({ manager: "npm", group, candidates }, (bundle) => ({
    title: `title ${group}`,
    body: `body ${group}\n\n${markerOf(bundle)}\n`,
  }));
}

function rendered(group: string, ...candidates: Candidate[]): PlannedBundle {
  return planBundle({ manager: "npm", group, candidates }, (bundle) => ({
    title: renderIssueTitle(bundle),
    body: renderIssueBody(bundle),
  }));
}

function markerOf(bundle: Bundle): string {
  return renderMarker({ key: bundleKey(bundle), fingerprint: fingerprint(bundle) });
}

function issue(
  number: number,
  bundle: Bundle | null,
  state: "open" | "closed",
  labels = ["dependencies", "phoebe:dependencies"],
  printOverride?: string,
): MentioningIssue {
  const body =
    bundle === null
      ? "no marker"
      : renderMarker({
          key: bundleKey(bundle),
          fingerprint: printOverride ?? fingerprint(bundle),
        });
  return {
    number,
    title: "",
    body,
    state,
    stateReason: state === "closed" ? "not_planned" : null,
    closedAt: state === "closed" ? "2026-10-01T00:00:00Z" : null,
    labels,
  };
}

function pr(number: number, body: string, state: "open" | "closed", merged = false): MentioningPr {
  return {
    number,
    title: "",
    body,
    state,
    merged,
    closedAt: state === "closed" ? "2026-10-01T00:00:00Z" : null,
  };
}

const options = {
  routingLabel: "phoebe:dependencies",
  cap: 5,
  checkoutAt: new Date("2026-11-06T00:00:00Z"),
};
const actionsOf = (actions: FilingAction[]) =>
  actions.map((a) => ("issue" in a ? `${a.action} #${a.issue}` : a.action));

describe("decideFiling", () => {
  const react = planned("relation:react", candidate("react"), candidate("react-dom"));

  test("a new bundle is created", () => {
    expect(actionsOf(decideFiling([react], [], [], options))).toEqual(["create"]);
  });

  test("an open issue with the same fingerprint is left alone", () => {
    const issues = [issue(10, react.bundle, "open")];
    expect(actionsOf(decideFiling([react], issues, [], options))).toEqual(["leave #10"]);
  });

  test("an open issue with the same key and another fingerprint is refreshed", () => {
    const issues = [issue(10, react.bundle, "open", undefined, "000000000000")];
    const [action] = decideFiling([react], issues, [], options);
    expect(action).toMatchObject({ action: "update", issue: 10, previous: "000000000000" });
  });

  test("of several open issues for one key, the newest is the one kept current", () => {
    const issues = [issue(12, react.bundle, "open"), issue(10, react.bundle, "open", [], "0")];
    expect(actionsOf(decideFiling([react], issues, [], options))).toEqual(["leave #12"]);
  });

  test("a closed issue with no rows to read vetoes its fingerprint", () => {
    const issues = [issue(10, react.bundle, "closed")];
    expect(actionsOf(decideFiling([react], issues, [], options))).toEqual(["vetoed #10"]);
  });

  test("a closed PR that never merged does not lift the veto", () => {
    const issues = [issue(10, react.bundle, "closed")];
    const prs = [pr(20, `Closes #10\n\n${markerOf(react.bundle)}`, "closed")];
    expect(actionsOf(decideFiling([react], issues, prs, options))).toEqual(["vetoed #10"]);
  });

  test("the veto lifts once the fingerprint moves: a new version or a new advisory", () => {
    const issues = [issue(10, react.bundle, "closed")];
    const newer = planned("relation:react", candidate("react", "1.2.0"), candidate("react-dom"));
    const advised = planned(
      "relation:react",
      candidate("react", "1.1.0", {
        advisories: [{ id: "GHSA-1111-2222-3333", severity: "low", fixedIn: "1.1.0" }],
      }),
      candidate("react-dom"),
    );
    expect(actionsOf(decideFiling([newer], issues, [], options))).toEqual(["create"]);
    expect(actionsOf(decideFiling([advised], issues, [], options))).toEqual(["create"]);
  });

  test("a closed issue a merged PR closed is no veto, by closing keyword or by marker", () => {
    const issues = [issue(10, react.bundle, "closed")];
    const byKeyword = [pr(20, "Fixes #10", "closed", true)];
    const byMarker = [pr(21, markerOf(react.bundle), "closed", true)];
    expect(actionsOf(decideFiling([react], issues, byKeyword, options))).toEqual(["create"]);
    expect(actionsOf(decideFiling([react], issues, byMarker, options))).toEqual(["create"]);
  });

  test("an issue without a marker is not the record", () => {
    expect(actionsOf(decideFiling([react], [issue(9, null, "open")], [], options))).toEqual([
      "create",
    ]);
  });

  describe("a veto by row", () => {
    const dev = (pkg: string, target: string, overrides: Partial<Candidate> = {}) =>
      candidate(pkg, target, { depType: "dev", ...overrides });
    const electron = dev("electron", "45.3.2");
    const jsdom = dev("jsdom", "31.0.1");
    const babel = dev("@babel/parser", "8.1.2");
    const closed855 = (...candidates: Candidate[]): MentioningIssue => ({
      ...issue(855, null, "closed"),
      body: rendered("dev:all", ...candidates).body,
    });
    const filedRows = (a: FilingAction) => a.planned.bundle.candidates.map((c) => c.package);

    test("keeps a closed issue's rows out when another package joins the bundle", () => {
      const [action] = decideFiling(
        [rendered("dev:all", electron, jsdom, babel)],
        [closed855(electron, jsdom)],
        [],
        options,
      );
      expect(action).toMatchObject({
        action: "create",
        held: [
          { package: "electron", target: "45.3.2", issue: 855 },
          { package: "jsdom", target: "31.0.1", issue: 855 },
        ],
      });
      expect(filedRows(action!)).toEqual(["@babel/parser"]);
      expect(action!.planned.title).toBe("Update @babel/parser to 8.1.2");
      expect(action!.planned.body).not.toContain("electron");
      expect(action!.planned.body).toContain(markerOf(rendered("dev:all", babel).bundle));
    });

    test("a bundle left with no rows files nothing and counts as vetoed", () => {
      const actions = decideFiling(
        [rendered("dev:all", jsdom, electron)],
        [closed855(electron, jsdom)],
        [],
        options,
      );
      expect(actionsOf(actions)).toEqual(["vetoed #855"]);
      expect(actions[0]!.held).toHaveLength(2);
    });

    test("drops vetoed rows before an open issue is refreshed", () => {
      const open856: MentioningIssue = {
        ...issue(856, null, "open"),
        body: rendered("dev:all", babel).body,
      };
      const actions = decideFiling(
        [rendered("dev:all", electron, jsdom, babel)],
        [open856, closed855(electron, jsdom)],
        [],
        options,
      );
      expect(actionsOf(actions)).toEqual(["leave #856"]);
    });

    test("a row comes back when its own target moves", () => {
      const [action] = decideFiling(
        [rendered("dev:all", dev("electron", "45.3.3"), jsdom)],
        [closed855(electron, jsdom)],
        [],
        options,
      );
      expect(action).toMatchObject({ action: "create", held: [{ package: "jsdom", issue: 855 }] });
      expect(filedRows(action!)).toEqual(["electron"]);
    });

    test("a row comes back when it carries an advisory the closed issue did not list", () => {
      const listed = { id: "GHSA-aaaa-bbbb-cccc", severity: "low" as const, fixedIn: "31.0.1" };
      const added = { id: "GHSA-dddd-eeee-ffff", severity: "low" as const, fixedIn: "31.0.1" };
      const issues = [closed855(electron, dev("jsdom", "31.0.1", { advisories: [listed] }))];
      const same = decideFiling(
        [rendered("dev:all", dev("jsdom", "31.0.1", { advisories: [listed] }))],
        issues,
        [],
        options,
      );
      const more = decideFiling(
        [rendered("dev:all", dev("jsdom", "31.0.1", { advisories: [listed, added] }))],
        issues,
        [],
        options,
      );
      expect(actionsOf(same)).toEqual(["vetoed #855"]);
      expect(actionsOf(more)).toEqual(["create"]);
    });

    test("follows the row into another bundle, but not into another workspace", () => {
      const elsewhere = dev("jsdom", "31.0.1", { workspace: "apps/console/package.json" });
      const [action] = decideFiling(
        [rendered("group:test", jsdom, elsewhere)],
        [closed855(electron, jsdom)],
        [],
        options,
      );
      expect(action).toMatchObject({ action: "create", held: [{ package: "jsdom", issue: 855 }] });
      expect(action!.planned.bundle.candidates).toEqual([elsewhere]);
    });

    test("matches a target with or without a leading v", () => {
      const bare = dev("node", "26.14.0", { current: "26.13.1", workspace: ".node-version" });
      const prefixed = { ...bare, current: "v26.13.1", target: "v26.14.0" };
      for (const [closed, proposed] of [
        [bare, prefixed],
        [prefixed, bare],
      ] as const) {
        const actions = decideFiling(
          [rendered("dev:all", proposed)],
          [closed855(closed)],
          [],
          options,
        );
        expect(actionsOf(actions)).toEqual(["vetoed #855"]);
      }
    });

    test("a closed issue a merged PR closed vetoes none of its rows", () => {
      const actions = decideFiling(
        [rendered("dev:all", electron, jsdom)],
        [closed855(electron, jsdom)],
        [pr(857, "Closes #855", "closed", true)],
        options,
      );
      expect(actionsOf(actions)).toEqual(["create"]);
      expect(actions[0]!.held).toEqual([]);
    });

    test("the scan log names each held row and the issue that vetoed it", () => {
      const github = stubGitHub({ createIssue: () => 856 });
      const logged: string[] = [];
      applyFiling(
        decideFiling(
          [rendered("dev:all", electron, jsdom, babel), rendered("dev:other", electron)],
          [closed855(electron, jsdom)],
          [],
          options,
        ),
        { github: github.forCycle() as WorkKindRunCtx["github"], log: (l) => logged.push(l) },
        [],
      );
      expect(logged).toEqual([
        "npm:dev:all: held back electron@45.3.2 (vetoed by #855), jsdom@31.0.1 (vetoed by #855).",
        "npm:dev:all: filed #856.",
        "npm:dev:other: held back electron@45.3.2 (vetoed by #855).",
        "filing: 1 filed, 0 refreshed, 0 unchanged, 1 vetoed by a closed issue, 0 already proposed by an open issue, 0 merged after the scan started, 0 held by the open cap.",
      ]);
    });
  });

  describe("a row another open issue already proposes", () => {
    const pin = (pkg: string, target: string, workspace: string) =>
      candidate(pkg, target, { manager: "dockerfile", workspace });
    const renovate = pin("renovate", "44.239.1", "templates/container/Dockerfile");
    const claude = pin("@anthropic-ai/claude-code", "2.1.325", "templates/container/Dockerfile");
    const docker = (group: string, ...candidates: Candidate[]): PlannedBundle =>
      planBundle({ manager: "dockerfile", group, candidates }, (bundle) => ({
        title: renderIssueTitle(bundle),
        body: renderIssueBody(bundle),
      }));
    const openIssue = (number: number, bundle: PlannedBundle): MentioningIssue => ({
      ...issue(number, null, "open"),
      body: bundle.body,
    });

    test("is held out of a new bundle under another key, which files nothing", () => {
      const actions = decideFiling(
        [docker("relation:renovate", renovate)],
        [openIssue(850, docker("dev:all", renovate))],
        [],
        options,
      );
      expect(actions).toMatchObject([
        {
          action: "proposed",
          issue: 850,
          held: [{ package: "renovate", target: "44.239.1", issue: 850, by: "proposed" }],
        },
      ]);
    });

    test("is held whichever manager names it, so a source renaming one line files nothing", () => {
      const regex = (group: string, ...candidates: Candidate[]): PlannedBundle =>
        planBundle({ manager: "regex", group, candidates }, (bundle) => ({
          title: renderIssueTitle(bundle),
          body: renderIssueBody(bundle),
        }));
      const actions = decideFiling(
        [regex("prod:relation:renovate", { ...renovate, manager: "regex" })],
        [openIssue(850, docker("prod:relation:renovate", renovate))],
        [],
        options,
      );
      expect(actions).toMatchObject([
        {
          action: "proposed",
          issue: 850,
          held: [{ package: "renovate", target: "44.239.1", issue: 850, by: "proposed" }],
        },
      ]);
    });

    test("is held whether its target carries a leading v or not", () => {
      const bare = pin("node", "26.14.0", ".node-version");
      const prefixed = { ...bare, current: "v1.0.0", target: "v26.14.0" };
      for (const [open, proposed] of [
        [bare, prefixed],
        [prefixed, bare],
      ] as const) {
        const actions = decideFiling(
          [docker("prod:relation:node", proposed)],
          [openIssue(1081, docker("dev:all", open))],
          [],
          options,
        );
        expect(actions).toMatchObject([
          {
            action: "proposed",
            issue: 1081,
            held: [{ package: "node", target: proposed.target, issue: 1081, by: "proposed" }],
          },
        ]);
      }
    });

    test("is held out of a refresh, while the rest of the bundle files", () => {
      const [action] = decideFiling(
        [docker("all", renovate, claude)],
        [openIssue(850, docker("relation:renovate", renovate))],
        [],
        options,
      );
      expect(action).toMatchObject({ action: "create", held: [{ package: "renovate" }] });
      expect(action!.planned.bundle.candidates).toEqual([claude]);
      expect(action!.planned.body).not.toContain("44.239.1");
    });

    test("stays in an issue that already lists it, even when another open issue does too", () => {
      const actions = decideFiling(
        [docker("relation:renovate", renovate)],
        [
          openIssue(854, docker("relation:renovate", renovate)),
          openIssue(850, docker("dev:all", renovate)),
        ],
        [],
        options,
      );
      expect(actions).toMatchObject([{ action: "leave", issue: 854, held: [] }]);
    });

    test("is not held in another workspace, at another target, or with a new advisory", () => {
      const advisory = { id: "GHSA-aaaa-bbbb-cccc", severity: "high" as const, fixedIn: null };
      const actions = decideFiling(
        [
          docker("a", pin("renovate", "44.239.1", ".phoebe/container/Dockerfile")),
          docker("b", pin("renovate", "44.240.0", "templates/container/Dockerfile")),
          docker("c", { ...renovate, advisories: [advisory] }),
        ],
        [openIssue(850, docker("dev:all", renovate))],
        [],
        options,
      );
      expect(actionsOf(actions)).toEqual(["create", "create", "create"]);
    });

    test("the scan log names the issue that already proposes it", () => {
      const github = stubGitHub({ createIssue: () => 900 });
      const logged: string[] = [];
      applyFiling(
        decideFiling(
          [docker("relation:renovate", renovate)],
          [openIssue(850, docker("dev:all", renovate))],
          [],
          options,
        ),
        { github: github.forCycle() as WorkKindRunCtx["github"], log: (l) => logged.push(l) },
        [],
      );
      expect(logged).toEqual([
        "dockerfile:relation:renovate: held back renovate@44.239.1 (already proposed in #850).",
        "filing: 0 filed, 0 refreshed, 0 unchanged, 0 vetoed by a closed issue, 1 already proposed by an open issue, 0 merged after the scan started, 0 held by the open cap.",
      ]);
    });
  });

  describe("a PR merged after the scan took its checkout", () => {
    const pnpm = candidate("pnpm", "12.31.0");
    const vite = candidate("vite");
    const filed = (
      number: number,
      state: "open" | "closed",
      group: string,
      ...rows: Candidate[]
    ): MentioningIssue => ({
      ...issue(number, null, state),
      body: rendered(group, ...rows).body,
    });
    const mergedAt = (closedAt: string, body = "Closes #1390"): MentioningPr => ({
      ...pr(1391, body, "closed", true),
      closedAt,
    });
    const during = "2026-11-06T00:05:00Z";
    const before = "2026-11-05T23:59:59Z";
    const names = (action: FilingAction | undefined) =>
      action?.planned.bundle.candidates.map((c) => c.package);

    test("its update is not filed again, by closing keyword or by marker", () => {
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const again = rendered("relation:pnpm", pnpm);
      for (const body of ["Closes #1390", markerOf(again.bundle)]) {
        const actions = decideFiling([again], issues, [mergedAt(during, body)], options);
        expect(actions).toMatchObject([
          { action: "merged", pr: 1391, held: [{ package: "pnpm", by: "merged", pr: 1391 }] },
        ]);
      }
    });

    test("its update is not filed under another bundle, or with an advisory its issue left out", () => {
      const advised = candidate("pnpm", "v12.31.0", {
        advisories: [{ id: "GHSA-1111-2222-3333", severity: "high", fixedIn: "12.31.0" }],
      });
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const actions = decideFiling(
        [rendered("security:pnpm", advised)],
        issues,
        [mergedAt(during)],
        options,
      );
      expect(actions).toMatchObject([{ action: "merged", pr: 1391 }]);
    });

    test("an update merged before the checkout and then reverted is filed again", () => {
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const actions = decideFiling(
        [rendered("relation:pnpm", pnpm)],
        issues,
        [mergedAt(before)],
        options,
      );
      expect(actions).toMatchObject([{ action: "create", held: [] }]);
    });

    test("a bundle with one merged row and one new row is filed with the new row only", () => {
      const issues = [filed(1390, "closed", "all", pnpm)];
      const [action] = decideFiling(
        [rendered("all", pnpm, vite)],
        issues,
        [mergedAt(during)],
        options,
      );
      expect(action).toMatchObject({ action: "create", held: [{ package: "pnpm", pr: 1391 }] });
      expect(names(action)).toEqual(["vite"]);
      expect(action!.planned.body).not.toContain("pnpm");
    });

    test("an open issue is not refreshed to add a merged row", () => {
      const issues = [
        filed(1400, "open", "all", vite),
        filed(1390, "closed", "security:pnpm", pnpm),
      ];
      const actions = decideFiling(
        [rendered("all", pnpm, vite)],
        issues,
        [mergedAt(during)],
        options,
      );
      expect(actions).toMatchObject([{ action: "leave", issue: 1400, held: [{ by: "merged" }] }]);
    });

    test("a newer target, or the same package in another workspace, is still filed", () => {
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const newer = candidate("pnpm", "12.32.0");
      const elsewhere = candidate("pnpm", "12.31.0", { workspace: "apps/console/package.json" });
      for (const c of [newer, elsewhere]) {
        const actions = decideFiling(
          [rendered("relation:pnpm", c)],
          issues,
          [mergedAt(during)],
          options,
        );
        expect(actions).toMatchObject([{ action: "create", held: [] }]);
      }
    });

    test("a row the PR lists as dropped is still filed", () => {
      const issues = [filed(1390, "closed", "all", pnpm, vite)];
      const body = "Closes #1390\n\n## Dropped\n\n- `vite@1.1.0`: broke\n";
      const actions = decideFiling(
        [rendered("relation:pnpm", pnpm), rendered("retry:vite", vite)],
        issues,
        [mergedAt(during, body)],
        options,
      );
      expect(actionsOf(actions)).toEqual(["merged", "create"]);
    });

    test("a PR closed without merging still leaves the veto in place", () => {
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const closed = { ...mergedAt(during), merged: false };
      const actions = decideFiling([rendered("relation:pnpm", pnpm)], issues, [closed], options);
      expect(actionsOf(actions)).toEqual(["vetoed #1390"]);
    });

    test("an occurrence with no version to move to is not held", () => {
      const stays = candidate("pnpm", "12.31.0", { current: "12.31.0" });
      const issues = [filed(1390, "closed", "relation:pnpm", pnpm)];
      const actions = decideFiling(
        [rendered("security:pnpm", stays)],
        issues,
        [mergedAt(during)],
        options,
      );
      expect(actionsOf(actions)).toEqual(["create"]);
    });

    test("an issue with no rows to read holds its whole bundle by fingerprint", () => {
      const body = markerOf(react.bundle);
      const issues = [issue(1390, react.bundle, "closed")];
      const held = decideFiling([react], issues, [mergedAt(during, body)], options);
      expect(held).toMatchObject([
        { action: "merged", pr: 1391, held: [{ package: "react" }, { package: "react-dom" }] },
      ]);
      const newer = planned("relation:react", candidate("react", "1.2.0"));
      const actions = decideFiling([newer], issues, [mergedAt(during, body)], options);
      expect(actionsOf(actions)).toEqual(["create"]);
    });

    test("the log names each dropped row and the PR that merged it", () => {
      const github = stubGitHub({ createIssue: () => 1393, addIssueLabel: () => {} });
      const logged: string[] = [];
      applyFiling(
        decideFiling(
          [rendered("all", pnpm, vite), rendered("relation:pnpm", pnpm)],
          [filed(1390, "closed", "all", pnpm)],
          [mergedAt(during)],
          options,
        ),
        { github: github.forCycle() as WorkKindRunCtx["github"], log: (l) => logged.push(l) },
        [],
      );
      expect(logged).toEqual([
        "npm:all: held back pnpm@12.31.0 (merged in #1391 after the scan started).",
        "npm:all: filed #1393.",
        "npm:relation:pnpm: held back pnpm@12.31.0 (merged in #1391 after the scan started).",
        "filing: 1 filed, 0 refreshed, 0 unchanged, 0 vetoed by a closed issue, 0 already proposed by an open issue, 1 merged after the scan started, 0 held by the open cap.",
      ]);
    });
  });

  describe("a skill an earlier issue listed under its key", () => {
    const from = "a".repeat(40);
    const sha = "b".repeat(40);
    const pin = (pkg: string, target: string, overrides: Partial<Candidate> = {}) =>
      candidate(pkg, target, {
        manager: "skills",
        workspace: "skills-lock.json",
        current: from,
        updateType: "digest",
        ...overrides,
      });
    const bySource = (target: string) =>
      pin("pbakaus/impeccable", target, { aliases: ["impeccable"] });
    const bundled = (c: Candidate): PlannedBundle =>
      planBundle(
        { manager: "skills", group: `prod:relation:${c.package}`, candidates: [c] },
        (bundle) => ({ title: renderIssueTitle(bundle), body: renderIssueBody(bundle) }),
      );
    const filedAs = (number: number, c: Candidate, state: "open" | "closed") => ({
      ...issue(number, null, state),
      body: bundled(c).body,
    });

    test("is not filed again while that issue is open", () => {
      const issues = [filedAs(10, pin("impeccable", sha), "open")];
      const actions = decideFiling([bundled(bySource(sha))], issues, [], options);
      expect(actionsOf(actions)).toEqual(["proposed #10"]);
    });

    test("is vetoed when that issue was closed unmerged, and not at another target", () => {
      const issues = [filedAs(10, pin("impeccable", sha), "closed")];
      const same = decideFiling([bundled(bySource(sha))], issues, [], options);
      const moved = decideFiling([bundled(bySource("c".repeat(40)))], issues, [], options);
      expect(actionsOf(same)).toEqual(["vetoed #10"]);
      expect(actionsOf(moved)).toEqual(["create"]);
    });

    test("is not filed again when that issue's PR merged during the scan", () => {
      const issues = [filedAs(10, pin("impeccable", sha), "closed")];
      const merged = {
        ...pr(11, "Closes #10", "closed", true),
        closedAt: "2026-11-06T00:05:00Z",
      };
      const actions = decideFiling([bundled(bySource(sha))], issues, [merged], options);
      expect(actions).toMatchObject([
        { action: "merged", pr: 11, held: [{ package: "pbakaus/impeccable", by: "merged" }] },
      ]);
    });

    test("refreshes that issue when the target moves, and gives it the source's key", () => {
      const issues = [filedAs(10, pin("impeccable", sha), "open")];
      const moved = bundled(bySource("c".repeat(40)));
      const actions = decideFiling([moved], issues, [], options);
      expect(actionsOf(actions)).toEqual(["update #10"]);
      expect(actions[0]!.planned.body).toContain(markerOf(moved.bundle));
    });

    test("does not refresh an issue for a package of the same name in another manifest", () => {
      const other = pin("impeccable", sha, { workspace: "package.json" });
      const moved = bundled(bySource("c".repeat(40)));
      const actions = decideFiling([moved], [filedAs(10, other, "open")], [], options);
      expect(actionsOf(actions)).toEqual(["create"]);
    });

    test("stays with the issue under its source when both are open, in either order", () => {
      const byKey = filedAs(10, pin("impeccable", sha), "open");
      const own = filedAs(11, bySource(sha), "open");
      for (const issues of [
        [byKey, own],
        [own, byKey],
      ]) {
        const actions = decideFiling([bundled(bySource(sha))], issues, [], options);
        expect(actionsOf(actions)).toEqual(["leave #11"]);
      }
    });
  });

  describe("a bundle cut to fit its body", () => {
    const rows = ["a", "b", "c", "d"].map((name) => candidate(name));
    const firstTwo = (bundle: Bundle): Bundle => ({
      ...bundle,
      candidates: bundle.candidates.slice(0, 2),
    });
    const cut = (...candidates: Candidate[]): PlannedBundle =>
      planBundle(
        { manager: "npm", group: "all", candidates },
        (bundle) => ({ title: renderIssueTitle(bundle), body: renderIssueBody(bundle) }),
        firstTwo,
      );
    const closed = (number: number, ...candidates: Candidate[]): MentioningIssue => ({
      ...issue(number, null, "closed"),
      body: rendered("other", ...candidates).body,
    });
    const names = (candidates: readonly Candidate[] | undefined) =>
      candidates?.map((c) => c.package);

    test("is planned with the rows that fit, and names the rest as left out", () => {
      const p = cut(...rows);
      expect(names(p.bundle.candidates)).toEqual(["a", "b"]);
      expect(names(p.leftOut)).toEqual(["c", "d"]);
      expect(p.body).toContain(markerOf({ ...p.bundle, candidates: rows.slice(0, 2) }));
    });

    test("a held row gives its room to the next row left out", () => {
      const [action] = decideFiling([cut(...rows)], [closed(7, rows[0]!)], [], options);
      expect(action).toMatchObject({ action: "create", held: [{ package: "a", issue: 7 }] });
      expect(names(action!.planned.bundle.candidates)).toEqual(["b", "c"]);
      expect(names(action!.planned.leftOut)).toEqual(["d"]);
      expect(action!.planned.body).toContain(
        markerOf({ ...action!.planned.bundle, candidates: [rows[1]!, rows[2]!] }),
      );
    });

    test("when every row that fits is held, the rows left out are filed", () => {
      const [action] = decideFiling([cut(...rows)], [closed(7, rows[0]!, rows[1]!)], [], options);
      expect(action!.action).toBe("create");
      expect(names(action!.planned.bundle.candidates)).toEqual(["c", "d"]);
      expect(names(action!.planned.leftOut)).toEqual([]);
    });

    test("a held row among those left out is named, and takes no room later", () => {
      const [action] = decideFiling([cut(...rows)], [closed(7, rows[2]!)], [], options);
      expect(action).toMatchObject({ action: "create", held: [{ package: "c", issue: 7 }] });
      expect(names(action!.planned.bundle.candidates)).toEqual(["a", "b"]);
      expect(names(action!.planned.leftOut)).toEqual(["d"]);
    });

    test("with every row held, in the body or left out, it files nothing", () => {
      const actions = decideFiling([cut(...rows)], [closed(7, ...rows)], [], options);
      expect(actionsOf(actions)).toEqual(["vetoed #7"]);
      expect(actions[0]!.held).toHaveLength(4);
    });
  });

  describe("the open cap", () => {
    const others = Array.from({ length: 4 }, (_, i) =>
      planned(`package:p${i}`, candidate(`p${i}`)),
    );

    test("stops creating once open routed issues and open PRs reach it", () => {
      const openIssue = issue(30, planned("package:a", candidate("a")).bundle, "open");
      const openPr = pr(31, markerOf(planned("package:b", candidate("b")).bundle), "open");
      const actions = decideFiling(others, [openIssue], [openPr], { ...options, cap: 4 });
      expect(actionsOf(actions)).toEqual(["create", "create", "capped", "capped"]);
    });

    test("an issue and the PR working it count once", () => {
      const a = planned("package:a", candidate("a")).bundle;
      const actions = decideFiling(
        others,
        [issue(30, a, "open")],
        [pr(31, `Closes #30\n\n${markerOf(a)}`, "open")],
        { ...options, cap: 4 },
      );
      expect(actionsOf(actions)).toEqual(["create", "create", "create", "capped"]);
    });

    test("an open issue without the routing label does not count", () => {
      const tracking = issue(30, planned("package:a", candidate("a")).bundle, "open", [
        "dependencies",
        "security",
      ]);
      const actions = decideFiling(others, [tracking], [], { ...options, cap: 4 });
      expect(actionsOf(actions)).toEqual(["create", "create", "create", "create"]);
    });

    test("an open issue parked under phoebe:blocked holds no slot", () => {
      const parked = issue(30, planned("package:a", candidate("a")).bundle, "open", [
        "dependencies",
        "phoebe:dependencies",
        "phoebe:blocked",
      ]);
      const actions = decideFiling(others, [parked], [], { ...options, cap: 4 });
      expect(actionsOf(actions)).toEqual(["create", "create", "create", "create"]);
    });

    test("refreshing an open issue is never held by the cap", () => {
      const filed = issue(30, react.bundle, "open", undefined, "000000000000");
      const actions = decideFiling([react], [filed], [], { ...options, cap: 1 });
      expect(actionsOf(actions)).toEqual(["update #30"]);
    });

    test("no cap creates them all", () => {
      const actions = decideFiling(others, [], [], { ...options, cap: null });
      expect(actionsOf(actions)).toEqual(["create", "create", "create", "create"]);
    });

    test("an exempt bundle is created past the cap, and then holds a slot", () => {
      const [first, second, third] = others;
      const exempt = { ...second!, slot: "exempt" as const };
      const full = decideFiling([first!, exempt, third!], [], [], { ...options, cap: 1 });
      expect(actionsOf(full)).toEqual(["create", "create", "capped"]);
      const ahead = decideFiling([exempt, first!], [], [], { ...options, cap: 1 });
      expect(actionsOf(ahead)).toEqual(["create", "capped"]);
    });

    test("only the keys a detector names hold a slot", () => {
      const open = ["a", "b", "c", "d"].map((name, i) =>
        issue(30 + i, planned(`other:${name}`, candidate(name)).bundle, "open"),
      );
      const openPr = pr(40, markerOf(planned("other:e", candidate("e")).bundle), "open");
      const mine = {
        ...options,
        cap: 2,
        holdsSlot: (key: string) => key.startsWith("npm:package:"),
      };
      expect(actionsOf(decideFiling(others, open, [openPr], mine))).toEqual([
        "create",
        "create",
        "capped",
        "capped",
      ]);
      const everyKey = { ...options, cap: 2 };
      expect(actionsOf(decideFiling(others, open, [openPr], everyKey))).toEqual([
        "capped",
        "capped",
        "capped",
        "capped",
      ]);
    });

    test("a bundle with no slot is created past the cap and takes no room", () => {
      const [first, second, third] = others;
      const unslotted = { ...first!, slot: "none" as const };
      const actions = decideFiling([unslotted, second!, third!], [], [], { ...options, cap: 1 });
      expect(actionsOf(actions)).toEqual(["create", "create", "capped"]);
    });
  });
});

describe("applyFiling", () => {
  test("creates with both labels, refreshes with one comment, and leaves the rest", () => {
    const calls: string[] = [];
    const github = stubGitHub({
      createIssue: (opts) => {
        calls.push(`create ${opts.title}`);
        return 40;
      },
      addIssueLabel: (n, label) => {
        if (label === "phoebe:dependencies" && !calls.includes("created label")) {
          throw Object.assign(new Error("gh failed"), {
            stderr:
              "failed to update https://github.com/acme/widget/issues/40: 'phoebe:dependencies' not found\n",
          });
        }
        calls.push(`label #${n} ${label}`);
      },
      createLabel: () => {
        calls.push("created label");
      },
      updateIssueBody: (n, body) => {
        calls.push(`body #${n} ${body.split("\n")[0]}`);
      },
      postUnitComment: (target, body) => {
        calls.push(`comment #${target.id} ${body}`);
      },
    });
    const logged: string[] = [];
    const a = planned("package:a", candidate("a"));
    const b = planned("package:b", candidate("b"));
    const c = planned("package:c", candidate("c"));
    const counts = applyFiling(
      [
        { action: "create", planned: a, held: [] },
        { action: "update", planned: b, issue: 41, previous: "000000000000", held: [] },
        { action: "leave", planned: c, issue: 42, held: [] },
        { action: "capped", planned: c, held: [] },
      ],
      { github: github.forCycle() as WorkKindRunCtx["github"], log: (l) => logged.push(l) },
      [DEPENDENCIES_LABEL, { name: "phoebe:dependencies", description: "route" }],
    );
    expect(calls).toEqual([
      "create title package:a",
      "label #40 dependencies",
      "created label",
      "label #40 phoebe:dependencies",
      "body #41 body package:b",
      `comment #41 Phoebe refreshed this issue: the bundle now proposes 1 update(s) (fingerprint 000000000000 → ${fingerprint(b.bundle)}).`,
    ]);
    expect(counts).toEqual({
      create: 1,
      update: 1,
      leave: 1,
      vetoed: 0,
      proposed: 0,
      merged: 0,
      capped: 1,
    });
    expect(logged.at(-1)).toBe(
      "filing: 1 filed, 1 refreshed, 1 unchanged, 0 vetoed by a closed issue, 0 already proposed by an open issue, 0 merged after the scan started, 1 held by the open cap.",
    );
  });

  test("a label that cannot be added is logged, not thrown", () => {
    const github = stubGitHub({
      createIssue: () => 50,
      addIssueLabel: () => {
        throw new Error("HTTP 502");
      },
    });
    const logged: string[] = [];
    applyFiling(
      [{ action: "create", planned: planned("package:a", candidate("a")), held: [] }],
      { github: github.forCycle() as WorkKindRunCtx["github"], log: (l) => logged.push(l) },
      [DEPENDENCIES_LABEL],
    );
    expect(logged[0]).toContain('filed #50 but could not add label "dependencies"');
  });
});
