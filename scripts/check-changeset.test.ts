import { describe, expect, test } from "vite-plus/test";
import {
  changesetBumpsPhoebeAgent,
  checkPullChangeset,
  touchesPhoebeAgent,
} from "./check-changeset.ts";

describe("changesetBumpsPhoebeAgent", () => {
  test("accepts patch, minor, and major bumps for phoebe-agent", () => {
    expect(changesetBumpsPhoebeAgent('---\n"phoebe-agent": patch\n---\n\nFix bug.\n')).toBe(true);
    expect(changesetBumpsPhoebeAgent("---\n'phoebe-agent': minor\n---\n\nAdd feature.\n")).toBe(
      true,
    );
    expect(changesetBumpsPhoebeAgent("---\nphoebe-agent: major\n---\n\nBreaking.\n")).toBe(true);
  });

  test("rejects empty changesets and other packages", () => {
    expect(changesetBumpsPhoebeAgent("---\n---\n\nEmpty.\n")).toBe(false);
    expect(changesetBumpsPhoebeAgent('---\n"@phoebe/console": patch\n---\n\nPrivate.\n')).toBe(
      false,
    );
    expect(changesetBumpsPhoebeAgent("no frontmatter")).toBe(false);
  });
});

describe("touchesPhoebeAgent", () => {
  test("ignores private apps and changeset files alone", () => {
    expect(
      touchesPhoebeAgent([
        { filename: "apps/console/src/App.tsx", status: "modified" },
        { filename: "apps/desktop/src/main.ts", status: "modified" },
      ]),
    ).toBe(false);
  });

  test("detects root files and renames from root into apps", () => {
    expect(touchesPhoebeAgent([{ filename: "src/main.ts", status: "modified" }])).toBe(true);
    expect(
      touchesPhoebeAgent([
        {
          filename: "apps/console/src/moved.ts",
          previous_filename: "src/moved.ts",
          status: "renamed",
        },
      ]),
    ).toBe(true);
  });
});

describe("checkPullChangeset", () => {
  test("passes when a valid changeset file is added", () => {
    const result = checkPullChangeset(
      [
        { filename: "src/main.ts", status: "modified" },
        { filename: ".changeset/calm-cats-run.md", status: "added" },
      ],
      (p) =>
        p === ".changeset/calm-cats-run.md" ? '---\n"phoebe-agent": patch\n---\n\nFix.\n' : null,
    );
    expect(result.ok).toBe(true);
  });

  test("fails when phoebe-agent changed with no valid changeset", () => {
    const result = checkPullChangeset(
      [
        { filename: "src/main.ts", status: "modified" },
        { filename: ".changeset/README.md", status: "modified" },
        { filename: ".changeset/removed.md", status: "removed" },
      ],
      () => '---\n"phoebe-agent": patch\n---\n',
    );
    expect(result.ok).toBe(false);
  });

  test("passes when only private apps changed", () => {
    const result = checkPullChangeset(
      [{ filename: "apps/desktop/src/main.ts", status: "modified" }],
      () => null,
    );
    expect(result.ok).toBe(true);
  });
});
