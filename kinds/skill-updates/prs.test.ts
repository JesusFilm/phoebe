import { expect, test } from "vite-plus/test";
import { asPrNumber } from "../../src/branded.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import { stubKindGitHub } from "../../src/github-stub.ts";
import { ghSkillPrs } from "./prs.ts";

test("opens and rewrites its pull requests through the engine's client, which grades them", () => {
  const calls: unknown[] = [];
  const prs = ghSkillPrs({
    config: { repoSlug: "acme/widget" } as PhoebeConfig,
    env: {},
    log: () => {},
    github: stubKindGitHub({
      createPullRequest: (pr) => {
        calls.push(pr);
        return asPrNumber(7);
      },
      retitlePr: (pr, title) => void calls.push([pr, title]),
      updatePrBody: (pr, body) => void calls.push([pr, body]),
    }),
  });
  const pr = { base: "main", title: "Skills", body: "Bump.", draft: true };
  expect(prs.create({ branch: "phoebe/skill-updates/x", ...pr })).toBe(7);
  prs.edit(7, { title: "Newer skills", body: "Newer." });
  expect(calls).toEqual([
    { head: "phoebe/skill-updates/x", ...pr },
    [7, "Newer skills"],
    [7, "Newer."],
  ]);
});
