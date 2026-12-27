import { describe, expect, test } from "vite-plus/test";
import { NEW_BODY, proofList, withRun, type RunReport } from "./body.ts";
import type { Merge } from "./merges.ts";

const merge: Merge = { sha: "a".repeat(40), pr: 12, title: "Change", changes: [] };

const runOf = (files: number): RunReport => ({
  merges: [merge],
  judged: {
    kept: Array.from({ length: files }, (_, i) => ({
      path: `docs/${i}.md`,
      proofs: [{ merge, code: "src/config.ts", why: "w".repeat(600) }],
    })),
    reverted: [],
  },
  conflicts: [],
  held: [],
});

describe("a run too large for the body", () => {
  test("has every correction in its commit message", () => {
    const run = runOf(60);
    expect(withRun(NEW_BODY, run)).toContain("named in this run's commit message");
    expect(proofList(run).split("\n")).toHaveLength(60);
    expect(proofList(run)).toContain("`docs/59.md`: made false by #12");
  });

  test("drops the oldest runs so the body stays under GitHub's limit", () => {
    let body = NEW_BODY;
    for (let i = 0; i < 400; i++) body = withRun(body, runOf(50));
    expect(body.length).toBeLessThanOrEqual(64_000);
    expect(body.match(/Older runs are not listed here/g)).toHaveLength(1);
    expect(body.startsWith("Corrects statements")).toBe(true);
    expect(body).toContain("Phoebe never merges this pull request");
  });
});
