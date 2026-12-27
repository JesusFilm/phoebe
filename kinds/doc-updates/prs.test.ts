import { expect, test } from "vite-plus/test";
import { asPrNumber } from "../../src/branded.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import { stubKindGitHub, type GitHubStubOverrides } from "../../src/github-stub.ts";
import { ghDocPrs } from "./prs.ts";

const seam = (rows: unknown[], calls: string[][] = [], github: GitHubStubOverrides = {}) =>
  ghDocPrs(
    {
      config: { repoSlug: "acme/widget" } as PhoebeConfig,
      env: {},
      log: () => {},
      github: stubKindGitHub(github),
    },
    (args) => {
      calls.push([...args]);
      return JSON.stringify(rows);
    },
  );

const row = (number: number, headRefName: string, more: Record<string, unknown> = {}) => ({
  number,
  state: "OPEN",
  headRefName,
  body: null,
  isCrossRepository: false,
  mergeCommit: null,
  ...more,
});

test("lists only this repository's branches under the prefix, newest first", () => {
  const calls: string[][] = [];
  const prs = seam(
    [
      row(3, "phoebe/doc-updates/a", { state: "MERGED", mergeCommit: { oid: "abc" } }),
      row(9, "phoebe/doc-updates/b", { isCrossRepository: true }),
      row(7, "phoebe/doc-updates/c", { state: "CLOSED", body: "text" }),
      row(8, "phoebe/doc-updates-other"),
    ],
    calls,
  );
  expect(prs.all("phoebe/doc-updates/")).toEqual([
    { number: 7, state: "closed", branch: "phoebe/doc-updates/c", body: "text", mergeCommit: null },
    { number: 3, state: "merged", branch: "phoebe/doc-updates/a", body: "", mergeCommit: "abc" },
  ]);
  expect(calls[0]).toContain("head:phoebe/doc-updates/ sort:created-desc");
});

test("opens and rewrites its pull request through the engine's client, which grades it", () => {
  const calls: unknown[] = [];
  const prs = seam([], [], {
    createPullRequest: (pr) => {
      calls.push(pr);
      return asPrNumber(7);
    },
    updatePrBody: (pr, body) => void calls.push([pr, body]),
  });
  const pr = { base: "main", title: "Docs", body: "Fix." };
  expect(prs.create({ branch: "phoebe/doc-updates/x", ...pr })).toBe(7);
  prs.editBody(7, "Newer.");
  expect(calls).toEqual([{ head: "phoebe/doc-updates/x", ...pr }, [7, "Newer."]]);
});
