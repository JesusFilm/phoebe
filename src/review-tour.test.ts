import { describe, expect, test } from "vite-plus/test";
import { asSha } from "./branded.ts";
import { checkTourStops, renderReviewTour, type TourStop } from "./review-tour.ts";

const COMMIT = asSha("ab12cd3".padEnd(40, "0"));

const stop = (path: string, line: number, note = "why"): TourStop => ({ path, line, note });

function check(stops: readonly TourStop[], files: Record<string, string>, changed: string[]) {
  const { kept, dropped } = checkTourStops(stops, {
    changedFiles: () => changed,
    files: { list: () => [], read: (path) => files[path] ?? null },
  });
  return {
    kept,
    dropped: dropped.map(({ stop, reason }) => `${stop.path}:${stop.line} ${reason}`),
  };
}

describe("checkTourStops", () => {
  test("keeps the stops on changed files, in order", () => {
    const stops = [stop("b.ts", 2), stop("a.ts", 1)];
    expect(check(stops, { "a.ts": "1\n", "b.ts": "1\n2\n" }, ["a.ts", "b.ts"])).toEqual({
      kept: stops,
      dropped: [],
    });
  });

  test("drops a file the pull request does not change, and one it deletes", () => {
    const { kept, dropped } = check(
      [stop("other.ts", 1), stop("gone.ts", 1)],
      { "other.ts": "1" },
      ["gone.ts"],
    );
    expect(kept).toEqual([]);
    expect(dropped).toEqual([
      "other.ts:1 the pull request does not change that file",
      "gone.ts:1 the pushed commit has no such file",
    ]);
  });

  test.each([
    ["1\n2\n", 2, true],
    ["1\n2\n", 3, false],
    ["1\n2", 2, true],
    ["1\n2", 3, false],
    ["1\n", 0, false],
    ["", 1, false],
  ])("in %j, line %i exists: %s", (text, line, exists) => {
    expect(check([stop("a.ts", line)], { "a.ts": text }, ["a.ts"]).kept).toHaveLength(
      exists ? 1 : 0,
    );
  });

  test("a check that throws drops the stop and says why", () => {
    const { kept, dropped } = checkTourStops([stop("a.ts", 1)], {
      changedFiles: () => {
        throw new Error("no merge base");
      },
      files: { list: () => [], read: () => "1\n" },
    });
    expect(kept).toEqual([]);
    expect(dropped.map(({ reason }) => reason)).toEqual(["it could not be checked: no merge base"]);
  });
});

describe("renderReviewTour", () => {
  test("lists each stop as a link at the commit it names, then its note", () => {
    expect(
      renderReviewTour({
        stops: [stop("src/a.ts", 12, "Three tries."), stop("docs/b.md", 4, "Says `three`.")],
        commit: COMMIT,
        repoSlug: "acme/widget",
      }),
    ).toBe(
      [
        "## Review tour",
        "",
        `Places to read first, linked at [\`ab12cd3\`](https://github.com/acme/widget/commit/${COMMIT}).`,
        "",
        `1. [\`src/a.ts:12\`](https://github.com/acme/widget/blob/${COMMIT}/src/a.ts?plain=1#L12): Three tries.`,
        `2. [\`docs/b.md:4\`](https://github.com/acme/widget/blob/${COMMIT}/docs/b.md?plain=1#L4): Says \`three\`.`,
      ].join("\n"),
    );
  });

  test("escapes a path that would break the link", () => {
    const section = renderReviewTour({
      stops: [stop("app/(shop)/[id]/a b#1.tsx", 1)],
      commit: COMMIT,
      repoSlug: "acme/widget",
    });
    expect(section).toContain(`/blob/${COMMIT}/app/%28shop%29/%5Bid%5D/a%20b%231.tsx?plain=1#L1)`);
  });

  test("fences a path holding backticks so its label stays one code span", () => {
    const section = renderReviewTour({
      stops: [stop("src/a`]b.ts", 2), stop("``x.ts", 1)],
      commit: COMMIT,
      repoSlug: "acme/widget",
    });
    expect(section).toContain("1. [``src/a`]b.ts:2``](");
    expect(section).toContain("2. [``` ``x.ts:1 ```](");
  });

  test("is null with no stops", () => {
    expect(renderReviewTour({ stops: [], commit: COMMIT, repoSlug: "acme/widget" })).toBeNull();
  });
});
