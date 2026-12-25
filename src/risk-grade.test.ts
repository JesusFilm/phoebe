import { describe, expect, test } from "vite-plus/test";
import type { FiledCandidate } from "../kinds/dependencies/issue-body.ts";
import {
  gradeRisk,
  riskLine,
  riskLineOf,
  withRiskLine,
  type RiskRules,
  type TouchedFile,
} from "./risk-grade.ts";

const RULES: RiskRules = {
  high: ["src/scheduler/**", ".github/workflows/**"],
  low: ["docs/**", "**/*.md"],
  lowMaxLines: 200,
};

const file = (path: string, lines = 1): TouchedFile => ({ path, lines });
const candidate = (
  updateType: FiledCandidate["updateType"],
  depType: FiledCandidate["depType"] = "prod",
): FiledCandidate => ({ package: "react", workspace: "package.json", updateType, depType });
const grade = (files: TouchedFile[], rest: Partial<Parameters<typeof gradeRisk>[0]> = {}) =>
  gradeRisk({ files, rules: RULES, ...rest });

describe("gradeRisk by path", () => {
  test("is low when every path matches low and the diff is small", () => {
    expect(grade([file("docs/setup.md", 20)])).toEqual({
      grade: "low",
      rule: "Every path matches a `low` pattern, in 20 changed lines",
    });
  });

  test("counts lines over the whole diff, and lowMaxLines is the last count that passes", () => {
    expect(grade([file("docs/a.md", 100), file("docs/b.md", 100)]).grade).toBe("low");
    expect(grade([file("docs/a.md", 150), file("docs/b.md", 150)])).toEqual({
      grade: "medium",
      rule: "300 changed lines is over the `lowMaxLines` of 200",
    });
  });

  test("is high when any path matches high, naming the path and the pattern", () => {
    expect(grade([file("docs/setup.md"), file("src/scheduler/admit.ts")])).toEqual({
      grade: "high",
      rule: "`src/scheduler/admit.ts` matches `src/scheduler/**`",
    });
  });

  test("puts high before low for a path under both", () => {
    expect(grade([file("src/scheduler/README.md")]).grade).toBe("high");
  });

  test("grades a rename under its old path and its new one", () => {
    const renamed = (previousPath: string, path: string) => [{ path, previousPath, lines: 0 }];
    expect(grade(renamed("src/scheduler/admit.ts", "docs/admit.md"))).toEqual({
      grade: "high",
      rule: "`src/scheduler/admit.ts` matches `src/scheduler/**`",
    });
    expect(grade(renamed("docs/admit.md", "src/scheduler/admit.ts")).grade).toBe("high");
    expect(grade(renamed("src/a.ts", "docs/a.md")).grade).toBe("medium");
    expect(grade(renamed("docs/b.md", "docs/a.md")).grade).toBe("low");
  });

  test("is medium when no rule names a path, and says which path kept it from low", () => {
    expect(grade([file("src/app.ts")])).toEqual({
      grade: "medium",
      rule: "No rule placed this pull request",
    });
    expect(grade([file("docs/setup.md"), file("src/app.ts")])).toEqual({
      grade: "medium",
      rule: "`src/app.ts` matches no `low` pattern",
    });
  });

  test("never calls an empty diff low", () => {
    expect(grade([]).grade).toBe("medium");
  });
});

describe("the patterns", () => {
  const matches = (pattern: string, path: string): boolean =>
    grade([file(path)], { rules: { high: [pattern], low: [], lowMaxLines: 1 } }).grade === "high";

  test.each([
    ["src/**", "src/a.ts", true],
    ["src/**", "src/a/b/c.ts", true],
    ["src/**", "src/.hidden/a.ts", true],
    ["src/**", "lib/src/a.ts", false],
    ["src/**", "srcs/a.ts", false],
    ["**/*.md", "README.md", true],
    ["**/*.md", ".github/a/b.md", true],
    ["**/*.md", "README.mdx", false],
    ["src/**/x.ts", "src/x.ts", true],
    ["src/**/x.ts", "src/a/b/x.ts", true],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/a/b.ts", false],
    ["src/?.ts", "src/ab.ts", false],
    ["{src,lib/**}/x.{ts,js}", "src/x.js", true],
    ["{src,lib/**}/x.{ts,js}", "app/x.js", false],
    ["{src,lib/**}/x.{ts,js}", "lib/x.js", true],
    ["{src,lib/**}/x.{ts,js}", "lib/a/b/x.js", true],
    ["{docs,a/{b,c}}/**", "a/c/d.md", true],
    ["{docs,a/{b,c}}/**", "a/d.md", false],
    ["{**/,}x.ts", "a/x.ts", true],
    ["a/{b}/c", "a/{b}/c", true],
    ["a/\\{b,c\\}", "a/{b,c}", true],
    ["a/\\{b,c\\}", "a/b", false],
    ["v[0-9]/a", "v3/a", true],
    ["v[!0-9]/a", "v3/a", false],
    ["app/\\[id\\]/a", "app/[id]/a", true],
    ["app/\\[id\\]/a", "app/i/a", false],
    ["app/[id]/a", "app/[id]/a", true],
    ["app/[user-id]/**", "app/[user-id]/page.tsx", true],
    ["app/[...slug]/**", "app/[...slug]/page.tsx", true],
    ["app/[user-id]/**", "docs/a.md", false],
    ["a+b(c).{x", "a+b(c).{x", true],
    ["package.json", "packageXjson", false],
    ["package.json", "apps/package.json", false],
  ])("%s against %s is %s", (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });
});

describe("gradeRisk on a dependency pull request", () => {
  const manifests = [file("package.json", 4), file("pnpm-lock.yaml", 5000)];

  test.each([
    ["lockfile", "prod", "low"],
    ["pin", "prod", "low"],
    ["digest", "prod", "low"],
    ["patch", "prod", "low"],
    ["minor", "dev", "low"],
    ["minor", "prod", "medium"],
    ["minor", "optional", "medium"],
    ["minor", "peer", "medium"],
    ["major", "dev", "medium"],
  ] as const)("a %s update of a %s dependency is %s", (updateType, depType, expected) => {
    expect(grade(manifests, { candidates: [candidate(updateType, depType)] }).grade).toBe(expected);
  });

  test("names the candidate that kept it from low", () => {
    expect(grade(manifests, { candidates: [candidate("patch"), candidate("minor")] }).rule).toBe(
      "`react` is a `minor` update of a `prod` dependency",
    );
  });

  test("grades manifests from the candidates and not from paths", () => {
    const rules = { ...RULES, high: ["package.json", ".github/workflows/**"] };
    const workflow = { ...candidate("digest"), workspace: ".github/workflows/ci.yml" };
    expect(grade(manifests, { rules, candidates: [candidate("patch")] }).grade).toBe("low");
    expect(grade([file(".github/workflows/ci.yml")], { rules, candidates: [workflow] }).grade).toBe(
      "low",
    );
    expect(
      grade([file(".github/workflows/release.yml")], { rules, candidates: [workflow] }).grade,
    ).toBe("high");
  });

  test("takes the higher of the candidates' grade and the other files' grade", () => {
    const candidates = [candidate("patch")];
    const withFile = (other: TouchedFile, updates = candidates) =>
      grade([...manifests, other], { candidates: updates });
    expect(withFile(file("docs/deps.md", 10)).grade).toBe("low");
    expect(withFile(file("src/app.ts"))).toEqual({
      grade: "medium",
      rule: "No rule placed this pull request",
    });
    expect(withFile(file("docs/deps.md", 201)).rule).toBe(
      "201 changed lines is over the `lowMaxLines` of 200",
    );
    expect(withFile(file("docs/deps.md", 10), [candidate("major")]).grade).toBe("medium");
    expect(withFile(file("src/scheduler/admit.ts"), [candidate("major")]).grade).toBe("high");
  });

  test("still puts a manifest under high when no candidate could be read", () => {
    const rules = { ...RULES, high: ["package.json"] };
    expect(grade(manifests, { rules, candidates: [] }).grade).toBe("high");
  });

  test("is medium when no candidate could be read", () => {
    expect(grade(manifests, { candidates: [] })).toEqual({
      grade: "medium",
      rule: "The dependency updates could not be read from the issue",
    });
  });
});

describe("gradeRisk with a pre-review", () => {
  const counts = { fixed: 0, fixedAnotherWay: 0, rejected: 0, unanswered: 0 };
  const low = [file("docs/setup.md", 20)];

  test.each([
    [{ state: "objected", ...counts, rejected: 1 }, "Its pre-review left 1 rejected objection"],
    [
      { state: "objected", ...counts, unanswered: 2 },
      "Its pre-review left 2 unanswered objections",
    ],
    [
      { state: "objected", ...counts, fixed: 4, rejected: 2, unanswered: 1 },
      "Its pre-review left 2 rejected and 1 unanswered objections",
    ],
    [{ state: "unfinished", ...counts }, "Its pre-review did not finish"],
  ] as const)("%o turns a low into medium", (preReview, rule) => {
    expect(grade(low, { preReview })).toEqual({ grade: "medium", rule });
  });

  test("a clean pass and one whose objections were all fixed leave a low alone", () => {
    expect(grade(low, { preReview: { state: "clean", ...counts } }).grade).toBe("low");
    const fixed = { state: "objected", ...counts, fixed: 1, fixedAnotherWay: 2 } as const;
    expect(grade(low, { preReview: fixed }).grade).toBe("low");
  });

  test("never changes a medium or a high", () => {
    const preReview = { state: "unfinished", ...counts } as const;
    expect(grade([file("src/app.ts")], { preReview }).rule).toBe(
      "No rule placed this pull request",
    );
    expect(grade([file("src/scheduler/a.ts")], { preReview }).grade).toBe("high");
  });
});

describe("the body line", () => {
  const line = riskLine(
    { grade: "high", rule: "`a` matches `b`" },
    "abc1234def5678900000000000000000000000000",
  );

  test("reads as the grade, the rule and the commit", () => {
    expect(line).toContain("Risk: high. `a` matches `b`. Graded at `abc1234`.");
  });

  test("goes last, or before a trailer, and replaces an earlier one in place", () => {
    const older = line.replace("high", "low");
    expect(withRiskLine("Body.\n", line)).toBe(`Body.\n\n${line}`);
    expect(withRiskLine("Body.\n\nTRAILER", line, "TRAILER")).toBe(`Body.\n\n${line}\n\nTRAILER`);
    expect(withRiskLine(`Body.\n\n${older}\n\nTRAILER`, line)).toBe(`Body.\n\n${line}\n\nTRAILER`);
  });

  test("leaves one line in a body that held two", () => {
    const body = withRiskLine(`${line}\n\nBody.\n\n${line}`, line);
    expect(body.split("Risk: high.")).toHaveLength(2);
  });

  test("goes before a dependency marker that ends the body", () => {
    const marker = "<!-- phoebe-dependencies bundle=npm%3Aprod fingerprint=0123456789ab -->";
    expect(withRiskLine(`Body.\n\n${marker}`, line)).toBe(`Body.\n\n${line}\n\n${marker}`);
  });

  test("is read back from a body, and is null in one with none", () => {
    expect(riskLineOf(`Body.\n\n${line}\n\nMore.`)).toBe(line);
    expect(riskLineOf("Risk: low. Trust me.")).toBeNull();
  });

  test("keeps a path from closing its section or running past a line", () => {
    const { rule } = grade([file("src/scheduler/<!-- /phoebe-risk -->\n`x`.ts")]);
    const hostile = riskLine({ grade: "high", rule }, "abc1234");
    expect(withRiskLine(withRiskLine("Body.", hostile), line)).toBe(`Body.\n\n${line}`);
    expect(hostile.split("\n").filter((l) => l.startsWith("Risk:"))).toHaveLength(1);
    const long = grade([file(`src/scheduler/${"x".repeat(5000)}.ts`)]);
    expect(riskLine(long, "abc1234").length).toBeLessThan(500);
  });
});
