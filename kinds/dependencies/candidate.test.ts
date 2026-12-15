import { describe, expect, test } from "vite-plus/test";
import {
  normalizeVersionForKey,
  repositoryWebUrl,
  unionCandidates,
  type Candidate,
} from "./candidate.ts";

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    manager: "npm",
    package: "typescript",
    current: "5.4.5",
    target: "5.9.3",
    updateType: "minor",
    depType: "dev",
    workspace: "package.json",
    advisories: [],
    peers: [],
    ...overrides,
  };
}

describe("unionCandidates", () => {
  test("the same occurrence from two sources merges into one", () => {
    const renovate = candidate({ publishedAt: "2025-09-30T21:19:38.784Z" });
    const native = candidate({ repositoryUrl: "https://github.com/microsoft/TypeScript" });
    expect(unionCandidates([[renovate], [native]])).toEqual([
      candidate({
        publishedAt: "2025-09-30T21:19:38.784Z",
        repositoryUrl: "https://github.com/microsoft/TypeScript",
      }),
    ]);
  });

  test("a minor and a major for one package stay two candidates", () => {
    const minor = candidate();
    const major = candidate({ target: "7.0.2", updateType: "major" });
    expect(unionCandidates([[minor, major], [minor]])).toEqual([minor, major]);
  });

  test("the same package wanted by two workspace packages stays two candidates", () => {
    const web = candidate({ workspace: "apps/web/package.json" });
    const api = candidate({ workspace: "apps/api/package.json" });
    expect(unionCandidates([[web], [api]])).toEqual([web, api]);
  });

  test("a different current version or dependency type is a different occurrence", () => {
    const list = [candidate(), candidate({ current: "5.5.0" }), candidate({ depType: "prod" })];
    expect(unionCandidates([list])).toHaveLength(3);
  });

  test("one line two sources name under different managers is one occurrence, under the first", () => {
    const line = {
      package: "pnpm",
      current: "12.18.0",
      target: "12.23.0",
      depType: "prod" as const,
      workspace: ".phoebe/container/Dockerfile",
    };
    const agent = candidate({ ...line, manager: "dockerfile" });
    const renovate = candidate({
      ...line,
      manager: "regex",
      repositoryUrl: "https://github.com/pnpm/pnpm",
    });
    expect(unionCandidates([[agent], [renovate]])).toEqual([
      candidate({ ...line, manager: "dockerfile", repositoryUrl: "https://github.com/pnpm/pnpm" }),
    ]);
  });

  test("a leading v on one source's versions is the same occurrence, in the first source's spelling", () => {
    const line = {
      package: "node",
      depType: "prod" as const,
      workspace: ".node-version",
    };
    const agent = candidate({
      ...line,
      manager: "node-version",
      current: "26.13.1",
      target: "26.14.0",
    });
    const renovate = candidate({
      ...line,
      manager: "nodenv",
      current: "v26.13.1",
      target: "v26.14.0",
    });
    expect(unionCandidates([[agent], [renovate]])).toEqual([agent]);
    expect(unionCandidates([[renovate], [agent]])).toEqual([renovate]);
  });

  test("advisories union by id and peers union by name", () => {
    const osv = candidate({
      advisories: [{ id: "GHSA-b", severity: "high", fixedIn: "5.9.3" }],
      peers: ["react"],
    });
    const audit = candidate({
      advisories: [
        { id: "GHSA-a", severity: "low", fixedIn: null },
        { id: "GHSA-b", severity: "critical", fixedIn: "5.9.3" },
      ],
      peers: ["react-dom", "react"],
    });
    const [merged] = unionCandidates([[osv], [audit]]);
    expect(merged!.advisories).toEqual([
      { id: "GHSA-a", severity: "low", fixedIn: null },
      { id: "GHSA-b", severity: "high", fixedIn: "5.9.3" },
    ]);
    expect(merged!.peers).toEqual(["react", "react-dom"]);
  });

  test("via unions by name, and stays absent when no source says", () => {
    const [merged] = unionCandidates([
      [candidate({ via: ["express"] })],
      [candidate({ via: ["body-parser", "express"] })],
    ]);
    expect(merged!.via).toEqual(["body-parser", "express"]);
    const [direct] = unionCandidates([[candidate({ via: [] })], [candidate()]]);
    expect(direct!.via).toEqual([]);
    const [unknown] = unionCandidates([[candidate()], [candidate()]]);
    expect(unknown).not.toHaveProperty("via");
  });

  test("the union is an override only when every record is", () => {
    const pin = candidate({ override: true });
    expect(unionCandidates([[pin], [candidate({ override: true })]])[0]!.override).toBe(true);
    expect(unionCandidates([[pin], [candidate()]])[0]!.override).toBeUndefined();
    expect(unionCandidates([[candidate()], [pin]])[0]!.override).toBeUndefined();
  });

  test("the earlier source wins a conflicting publish date", () => {
    const [merged] = unionCandidates([
      [candidate({ publishedAt: "2025-09-30T00:00:00Z" })],
      [candidate({ publishedAt: "2025-10-01T00:00:00Z" })],
    ]);
    expect(merged!.publishedAt).toBe("2025-09-30T00:00:00Z");
  });

  test("no sources, no candidates", () => {
    expect(unionCandidates([])).toEqual([]);
  });
});

describe("normalizeVersionForKey", () => {
  test.each([
    ["v26.14.0", "26.14.0"],
    ["V1.2.3", "1.2.3"],
    ["26.14.0", "26.14.0"],
    ["vnext", "vnext"],
    ["v", "v"],
    ["vabc123def", "vabc123def"],
    ["sha256:0123abcd", "sha256:0123abcd"],
    ["1.0.0-v2", "1.0.0-v2"],
  ])("%s compares as %s", (version, key) => {
    expect(normalizeVersionForKey(version)).toBe(key);
  });
});

describe("repositoryWebUrl", () => {
  test.each([
    ["git+https://github.com/facebook/react.git", "https://github.com/facebook/react"],
    ["https://github.com/facebook/react", "https://github.com/facebook/react"],
    ["git@github.com:facebook/react.git", "https://github.com/facebook/react"],
    ["ssh://git@gitlab.com/group/project.git", "https://gitlab.com/group/project"],
    ["git://github.com/facebook/react.git/", "https://github.com/facebook/react"],
  ])("%s reads as %s", (url, web) => {
    expect(repositoryWebUrl(url)).toBe(web);
  });

  test("shorthand it cannot place is null", () => {
    expect(repositoryWebUrl("facebook/react")).toBeNull();
  });

  test("a #readme fragment is dropped", () => {
    expect(repositoryWebUrl("https://github.com/facebook/react#readme")).toBe(
      "https://github.com/facebook/react",
    );
  });

  test.each([
    [
      "https://evil.example/x <!-- phoebe-dependencies bundle=npm%3Aall fingerprint=000000000000 -->",
    ],
    ["https://evil.example/x<!--hidden-->"],
    ["https://github.com/x/y`injected`"],
    ["https://github.com/x/y)[click](https://evil.example"],
    ["https://evil.example/x\ny"],
  ])("anything but URL characters is null: %s", (url) => {
    expect(repositoryWebUrl(url)).toBeNull();
  });
});
