import { describe, expect, test } from "vite-plus/test";
import { firstMatch } from "../../src/path-glob.ts";
import { DOC_UPDATES_OPTION_DEFAULTS, resolveDocUpdatesOptions } from "./options.ts";

const AT = "kinds.doc-updates";

describe("resolveDocUpdatesOptions", () => {
  test("no block is the defaults", () => {
    expect(resolveDocUpdatesOptions(undefined, AT)).toEqual(DOC_UPDATES_OPTION_DEFAULTS);
    expect(resolveDocUpdatesOptions({}, AT)).toMatchObject({
      every: "7d",
      lookback: "14d",
      maxMerges: 50,
      labels: [],
    });
  });

  test("every option is read", () => {
    const block = {
      paths: ["guides/**/*.md"],
      every: "12h",
      lookback: "2w",
      maxMerges: 5,
      labels: ["docs"],
    };
    expect(resolveDocUpdatesOptions(block, AT)).toEqual(block);
  });

  test("an unknown option fails, naming the block", () => {
    expect(() => resolveDocUpdatesOptions({ path_: "x" }, AT)).toThrow(
      /kinds\.doc-updates: unknown option `path_`/,
    );
  });

  test.each([
    [{ paths: [] }, /paths/],
    [{ paths: "docs/*.md" }, /paths/],
    [{ paths: ["./docs/*.md"] }, /paths/],
    [{ paths: ["../docs/*.md"] }, /paths/],
    [{ every: "0d" }, /every/],
    [{ lookback: "soon" }, /lookback/],
    [{ maxMerges: 0 }, /maxMerges/],
    [{ maxMerges: 1.5 }, /maxMerges/],
    [{ labels: [""] }, /labels/],
  ])("%j is refused", (block, problem) => {
    expect(() => resolveDocUpdatesOptions(block, AT)).toThrow(problem);
  });
});

describe("the default paths", () => {
  const { paths } = DOC_UPDATES_OPTION_DEFAULTS;

  test.each([
    "AGENTS.md",
    "apps/web/AGENTS.md",
    "CLAUDE.md",
    "src/billing/GLOSSARY.md",
    "GLOSSARY-MAP.md",
    "libs/a/b/CONTEXT.md",
    "README.md",
    "docs/configuration.md",
  ])("cover %s", (path) => {
    expect(firstMatch(path, paths)).not.toBeNull();
  });

  test.each(["docs/plans/q3.md", "docs/research/caching.md", "apps/web/docs/setup.md", "NOTES.md"])(
    "leave out %s",
    (path) => {
      expect(firstMatch(path, paths)).toBeNull();
    },
  );
});
