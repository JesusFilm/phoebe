import { describe, expect, test } from "vite-plus/test";
import type { Advisory } from "../candidate.ts";
import { MATURITY_DEFAULTS } from "../policy.ts";
import type { DepsDevClient, PackageVersion } from "../registry/deps-dev.ts";
import type { OsvClient } from "../registry/osv.ts";
import type { ListedDependency, Manifest, Row } from "../rows/row.ts";
import {
  chooseTargets,
  detectNative,
  fixTarget,
  runNativeSecuritySource,
  runNativeSource,
  type MaturityWait,
} from "./native.ts";

const SCAN = new Date("2026-12-04T21:16:00Z");
const WAIT: MaturityWait = { policy: MATURITY_DEFAULTS, now: SCAN };
const WAIT_DEPS = { maturity: MATURITY_DEFAULTS, now: SCAN };

function versions(...list: Array<string | [string, Partial<PackageVersion>]>): PackageVersion[] {
  return list.map((entry) => {
    const [version, extra] = typeof entry === "string" ? [entry, {}] : entry;
    return {
      version,
      publishedAt: `2026-0${version.split(".").length}-01T00:00:00Z`,
      isDefault: false,
      isDeprecated: false,
      ...extra,
    };
  });
}

const manifest: Manifest = {
  checkout: "/c",
  path: "package.json",
  workspaces: ["package.json", "web/package.json"],
};

function row(overrides: Partial<Row> & { listed?: ListedDependency[] } = {}): Row {
  const { listed = [], ...rest } = overrides;
  return {
    name: "pnpm",
    manager: "npm",
    system: "npm",
    ecosystem: "npm",
    detect: async () => [manifest],
    list: async () => ({ ok: true, value: listed }),
    ...rest,
  };
}

function dep(pkg: string, current: string, extra: Partial<ListedDependency> = {}) {
  return { package: pkg, current, depType: "prod" as const, workspace: "package.json", ...extra };
}

function clients(
  known: Record<string, PackageVersion[] | Error>,
  osv: Record<string, Advisory[]> | Error = {},
) {
  const asked: string[] = [];
  const depsDev: DepsDevClient = {
    versions: async (_system, name) => {
      asked.push(name);
      const answer = known[name];
      if (answer === undefined || answer instanceof Error) {
        return { ok: false, source: "deps.dev", error: answer?.message ?? "404" };
      }
      return { ok: true, value: answer };
    },
  };
  const osvClient: OsvClient = {
    advisories: async (queries) =>
      osv instanceof Error
        ? { ok: false, source: "osv", error: osv.message }
        : {
            ok: true,
            value: queries.map(
              (q) => osv["version" in q ? `${q.name}@${q.version}` : q.name] ?? [],
            ),
          },
  };
  return { depsDev, osv: osvClient, asked };
}

describe("chooseTargets", () => {
  const list = versions("1.0.0", "1.2.0", "1.3.0-rc.1", "1.2.1", "2.0.0", "2.1.0");

  test("the newest on the current major and the newest overall, pre-releases skipped", () => {
    expect(chooseTargets("semver", "1.0.0", list, [], WAIT).map((v) => v.version)).toEqual([
      "1.2.1",
      "2.1.0",
    ]);
  });

  test("an advisory's fix release is a target of its own", () => {
    expect(chooseTargets("semver", "1.0.0", list, ["1.2.0"], WAIT).map((v) => v.version)).toEqual([
      "1.2.0",
      "1.2.1",
      "2.1.0",
    ]);
  });

  test("a deprecated release is never proposed, and an up-to-date dependency gets nothing", () => {
    const deprecated = versions("1.0.0", ["1.1.0", { isDeprecated: true }]);
    expect(chooseTargets("semver", "1.0.0", deprecated, [], WAIT)).toEqual([]);
    expect(chooseTargets("semver", "2.1.0", list, [], WAIT)).toEqual([]);
  });

  test("a current pre-release may move to a newer pre-release", () => {
    expect(
      chooseTargets("semver", "1.3.0-rc.0", versions("1.3.0-rc.0", "1.3.0-rc.1"), [], WAIT).map(
        (v) => v.version,
      ),
    ).toEqual(["1.3.0-rc.1"]);
  });

  describe("a line whose newest release is still in its maturity wait", () => {
    const at = (version: string, day: string): [string, Partial<PackageVersion>] => [
      version,
      { publishedAt: `2026-${day}T12:00:00Z` },
    ];
    const pick = (current: string, list: PackageVersion[], fixes: string[] = [], wait = WAIT) =>
      chooseTargets("semver", current, list, fixes, wait).map((v) => v.version);

    test("also proposes the newest release past the wait", () => {
      const list = versions(at("1.0.0", "10-01"), at("1.1.0", "11-20"), at("1.2.0", "12-03"));
      expect(pick("1.0.0", list)).toEqual(["1.1.0", "1.2.0"]);
    });

    test("does so on the newest major too, when that is a move", () => {
      const list = versions(
        at("1.0.0", "10-01"),
        at("1.1.0", "11-01"),
        at("2.0.0", "11-01"),
        at("2.1.0", "12-03"),
      );
      expect(pick("1.0.0", list)).toEqual(["1.1.0", "2.0.0", "2.1.0"]);
    });

    test("the wait counts from the size of each move", () => {
      const list = versions(at("1.0.0", "10-01"), at("1.0.1", "12-01"), at("1.1.0", "12-03"));
      expect(pick("1.0.0", list)).toEqual(["1.0.1", "1.1.0"]);
      const strict = { ...WAIT, policy: { ...MATURITY_DEFAULTS, patch: 7 } };
      expect(pick("1.0.0", list, [], strict)).toEqual(["1.1.0"]);
    });

    test("still proposes an advisory's fix release on its own", () => {
      const list = versions(
        at("1.0.0", "10-01"),
        at("1.1.0", "11-20"),
        at("1.2.0", "12-02"),
        at("1.3.0", "12-03"),
      );
      expect(pick("1.0.0", list, ["1.2.0"])).toEqual(["1.1.0", "1.2.0", "1.3.0"]);
    });

    test("an undated release is past the wait unless the policy holds it", () => {
      const list = versions(at("1.0.0", "10-01"), at("1.1.0", "11-20"), [
        "1.2.0",
        { publishedAt: undefined },
      ]);
      expect(pick("1.0.0", list)).toEqual(["1.2.0"]);
      const hold = { ...WAIT, policy: { ...MATURITY_DEFAULTS, undated: "hold" as const } };
      expect(pick("1.0.0", list, [], hold)).toEqual(["1.1.0", "1.2.0"]);
    });
  });
});

describe("detectNative", () => {
  test("collects every row's projects and claims their workspace manifests", async () => {
    const logged: string[] = [];
    const broken = row({
      name: "yarn",
      detect: async () => {
        throw new Error("boom");
      },
    });
    const found = await detectNative([row(), broken], "/c", (l) => logged.push(l));
    expect(found.projects).toHaveLength(1);
    expect(found.claimed).toEqual(["package.json", "web/package.json"]);
    expect(found.partial).toBe(true);
    expect((await detectNative([row()], "/c", () => {})).partial).toBe(false);
    expect(logged).toEqual(["yarn row: detection failed (boom); left to the agent fallback."]);
  });
});

describe("runNativeSource", () => {
  test("proposes each target with its date, the advisories of OSV and the audit unioned", async () => {
    const audited: Advisory = { id: "GHSA-aaaa-bbbb-cccc", severity: "low", fixedIn: "1.2.0" };
    const fromOsv: Advisory = { id: "GHSA-aaaa-bbbb-cccc", severity: "moderate", fixedIn: "1.2.0" };
    const onlyAudit: Advisory = { id: "GHSA-zzzz-zzzz-zzzz", severity: "high", fixedIn: null };
    const r = row({
      listed: [dep("left-pad", "1.0.0"), dep("vite", "8.0.0", { depType: "dev" })],
      audit: async () => ({
        ok: true,
        value: [
          { package: "left-pad", version: "1.0.0", advisory: audited },
          { package: "left-pad", version: "1.0.0", advisory: onlyAudit },
          { package: "transitive", version: "0.1.0", advisory: onlyAudit },
        ],
      }),
    });
    const c = clients(
      { "left-pad": versions("1.0.0", "1.2.0", "1.3.0"), vite: versions("8.0.0") },
      { "left-pad@1.0.0": [fromOsv] },
    );
    const logged: string[] = [];
    const result = await runNativeSource([{ row: r, manifest }], {
      ...c,
      ...WAIT_DEPS,
      log: (l) => logged.push(l),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candidates.map((x) => [x.package, x.target, x.updateType])).toEqual([
      ["left-pad", "1.2.0", "minor"],
      ["left-pad", "1.3.0", "minor"],
    ]);
    expect(result.candidates[0]).toMatchObject({
      manager: "npm",
      current: "1.0.0",
      depType: "prod",
      workspace: "package.json",
      publishedAt: "2026-03-01T00:00:00Z",
      advisories: [fromOsv, onlyAudit],
      peers: [],
    });
    expect(logged).toEqual([]);
  });

  test("deps.dev and OSV failures are log lines, and the rest stands", async () => {
    const r = row({ listed: [dep("a", "1.0.0"), dep("b", "1.0.0")] });
    const c = clients(
      { a: versions("1.0.0", "1.0.1"), b: new Error("HTTP 500") },
      new Error("down"),
    );
    const logged: string[] = [];
    const result = await runNativeSource([{ row: r, manifest }], {
      ...c,
      ...WAIT_DEPS,
      log: (l) => logged.push(l),
    });
    expect(result.ok && result.candidates.map((x) => x.package)).toEqual(["a"]);
    expect(result.ok && result.partial).toBe(true);
    expect(logged).toEqual([
      "native source: OSV failed (down); advisories come from the audits alone.",
      "native source: deps.dev could not answer for 1 package(s) (b); they are skipped this pass.",
    ]);
  });

  test("a package listed by two workspaces costs one deps.dev request", async () => {
    const r = row({
      listed: [dep("a", "1.0.0"), dep("a", "1.0.0", { workspace: "web/package.json" })],
    });
    const c = clients({ a: versions("1.0.0", "1.0.1") });
    const result = await runNativeSource([{ row: r, manifest }], {
      ...c,
      ...WAIT_DEPS,
      log: () => {},
    });
    expect(c.asked).toEqual(["a"]);
    expect(result.ok && result.candidates.map((x) => x.workspace)).toEqual([
      "package.json",
      "web/package.json",
    ]);
  });

  test("fails only when there were projects and none of them listed", async () => {
    const r = row({ list: async () => ({ ok: false, problem: "no lockfile" }) });
    const logged: string[] = [];
    const result = await runNativeSource([{ row: r, manifest }], {
      ...clients({}),
      ...WAIT_DEPS,
      log: (l) => logged.push(l),
    });
    expect(result).toEqual({ ok: false, problem: "no project the rows claimed could be listed" });
    expect(logged).toEqual(["pnpm row: could not list package.json (no lockfile)."]);
    expect(await runNativeSource([], { ...clients({}), ...WAIT_DEPS, log: () => {} })).toEqual({
      ok: true,
      candidates: [],
    });
  });
});

describe("runNativeSource with a package that releases faster than its wait (#1061)", () => {
  test("proposes pnpm 12.24.0 next to the newest release, which is still ageing", async () => {
    const r = row({ listed: [dep("pnpm", "12.18.0", { depType: "dev" })] });
    const c = clients({
      pnpm: versions(
        ["12.18.0", { publishedAt: "2026-11-01T00:00:00Z" }],
        ["12.23.0", { publishedAt: "2026-11-22T00:00:00Z" }],
        ["12.24.0", { publishedAt: "2026-11-26T00:00:00Z" }],
        ["12.25.0", { publishedAt: "2026-11-29T00:00:00Z" }],
        ["12.25.1", { publishedAt: "2026-11-29T12:00:00Z" }],
        ["12.26.0", { publishedAt: "2026-12-02T00:00:00Z" }],
        ["12.27.0", { publishedAt: "2026-12-04T00:00:00Z" }],
      ),
    });
    const result = await runNativeSource([{ row: r, manifest }], {
      ...c,
      ...WAIT_DEPS,
      log: () => {},
    });
    expect(result.ok && result.candidates.map((x) => [x.target, x.publishedAt])).toEqual([
      ["12.24.0", "2026-11-26T00:00:00Z"],
      ["12.27.0", "2026-12-04T00:00:00Z"],
    ]);
  });
});

describe("fixTarget", () => {
  test("the highest fix among the advisories, or the current version when none has one", () => {
    const fix = (fixedIn: string | null): Advisory => ({ id: "x", severity: "high", fixedIn });
    expect(fixTarget("semver", "1.0.0", [fix("1.0.2"), fix(null), fix("1.0.10")])).toBe("1.0.10");
    expect(fixTarget("semver", "1.0.0", [fix(null)])).toBe("1.0.0");
    expect(fixTarget("semver", "2.0.0", [fix("1.9.9"), fix("2.0.0")])).toBe("2.0.0");
  });
});

describe("runNativeSecuritySource", () => {
  const high: Advisory = { id: "GHSA-hhhh-hhhh-hhhh", severity: "high", fixedIn: "1.0.5" };
  const unfixed: Advisory = { id: "GHSA-nnnn-nnnn-nnnn", severity: "critical", fixedIn: null };

  test("a direct dependency with an advisory targets its fix, and deps.dev is never asked", async () => {
    const r = row({ listed: [dep("a", "1.0.0"), dep("clean", "2.0.0")] });
    const c = clients({}, { "a@1.0.0": [high] });
    const result = await runNativeSecuritySource([{ row: r, manifest }], { ...c, log: () => {} });
    expect(c.asked).toEqual([]);
    expect(result).toEqual({
      ok: true,
      candidates: [
        {
          manager: "npm",
          package: "a",
          current: "1.0.0",
          target: "1.0.5",
          updateType: "patch",
          depType: "prod",
          workspace: "package.json",
          advisories: [high],
          peers: [],
          via: [],
        },
      ],
    });
  });

  test("a transitive finding is proposed per workspace through the direct dependencies on its paths", async () => {
    const r = row({
      listed: [
        dep("express", "4.0.0"),
        dep("jest", "29.0.0", { depType: "dev" }),
        dep("express", "4.0.0", { workspace: "web/package.json", depType: "dev" }),
      ],
      audit: async () => ({
        ok: true,
        value: [
          {
            package: "qs",
            version: "6.5.2",
            advisory: { ...high, fixedIn: "6.5.3" },
            ancestors: [".", "express", "body-parser", "jest"],
          },
          { package: "orphan", version: "0.1.0", advisory: unfixed },
        ],
      }),
    });
    const result = await runNativeSecuritySource([{ row: r, manifest }], {
      ...clients({}),
      log: () => {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      result.candidates.map((c) => [c.package, c.workspace, c.depType, c.target, c.via]),
    ).toEqual([
      ["qs", "package.json", "prod", "6.5.3", ["express", "jest"]],
      ["qs", "web/package.json", "dev", "6.5.3", ["express"]],
      ["orphan", "package.json", "prod", "0.1.0", undefined],
    ]);
  });

  test("a version one workspace declares directly stays transitive for a workspace reaching it through a parent", async () => {
    const r = row({
      listed: [dep("qs", "6.5.2"), dep("express", "4.0.0", { workspace: "web/package.json" })],
      audit: async () => ({
        ok: true,
        value: [{ package: "qs", version: "6.5.2", advisory: high, ancestors: ["express"] }],
      }),
    });
    const result = await runNativeSecuritySource([{ row: r, manifest }], {
      ...clients({}, { "qs@6.5.2": [high] }),
      log: () => {},
    });
    expect(result.ok && result.candidates.map((c) => [c.package, c.workspace, c.via])).toEqual([
      ["qs", "package.json", []],
      ["qs", "web/package.json", ["express"]],
    ]);
  });

  test("a failed audit, a failed OSV call and a project that will not list each mark the answer partial", async () => {
    const run = async (r: Row, osv?: Error, extra: Row[] = []) => {
      const result = await runNativeSecuritySource(
        [r, ...extra].map((each) => ({ row: each, manifest })),
        { ...clients({}, osv ?? { "a@1.0.0": [high] }), log: () => {} },
      );
      return result.ok ? (result.partial ?? false) : "failed";
    };
    const listed = [dep("a", "1.0.0")];
    const audits = async () => ({ ok: true as const, value: [] });
    expect(await run(row({ listed, audit: audits }))).toBe(false);
    expect(
      await run(row({ listed, audit: async () => ({ ok: false, problem: "registry down" }) })),
    ).toBe(true);
    expect(await run(row({ listed, audit: audits }), new Error("down"))).toBe(true);
    expect(
      await run(row({ listed, audit: audits }), undefined, [
        row({ list: async () => ({ ok: false, problem: "no lockfile" }) }),
      ]),
    ).toBe(true);
  });

  test("an audit finding on a listed version joins that dependency's advisories", async () => {
    const r = row({
      listed: [dep("a", "1.0.0")],
      audit: async () => ({
        ok: true,
        value: [{ package: "a", version: "1.0.0", advisory: unfixed }],
      }),
    });
    const result = await runNativeSecuritySource([{ row: r, manifest }], {
      ...clients({}, { "a@1.0.0": [high] }),
      log: () => {},
    });
    expect(result.ok && result.candidates.map((c) => [c.package, c.target, c.advisories])).toEqual([
      ["a", "1.0.5", [high, unfixed]],
    ]);
  });
});
