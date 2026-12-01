import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";

const repoRoot = join(import.meta.dirname, "..");

const VOUCHED_PATH = ".github/VOUCHED.td";
const WORKFLOW_PATH = ".github/workflows/vouch.yml";

type Entry = { handle: string; denounced: boolean; lineNumber: number };

function parseVouchedFile(source: string): Entry[] {
  const entries: Entry[] = [];
  source.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      return;
    }
    const denounced = trimmed.startsWith("-");
    const rest = denounced ? trimmed.slice(1) : trimmed;
    const handle = rest.split(" ")[0] ?? "";
    entries.push({ handle, denounced, lineNumber: index + 1 });
  });
  return entries;
}

function sortKey(entry: Entry): string {
  return entry.handle.toLowerCase();
}

const vouchedSource = readFileSync(join(repoRoot, VOUCHED_PATH), "utf8");
const entries = parseVouchedFile(vouchedSource);

describe("vouch trust list", () => {
  test("opens with a comment header explaining the syntax", () => {
    expect(vouchedSource.startsWith("#")).toBe(true);
    expect(vouchedSource).toContain("https://github.com/mitchellh/vouch");
  });

  test("every entry is a well-formed handle", () => {
    const handlePattern = /^(?:[a-z]+:)?[A-Za-z\d](?:[A-Za-z\d-]*[A-Za-z\d])?(?:\[bot\])?$/;
    for (const entry of entries) {
      expect(
        handlePattern.test(entry.handle),
        `${VOUCHED_PATH}:${entry.lineNumber} — "${entry.handle}" is not a valid handle`,
      ).toBe(true);
    }
  });

  test("no handle appears twice", () => {
    const seen = new Map<string, number>();
    for (const entry of entries) {
      const key = sortKey(entry);
      const previous = seen.get(key);
      expect(
        previous,
        `${VOUCHED_PATH}:${entry.lineNumber} — "${entry.handle}" duplicates line ${previous}`,
      ).toBeUndefined();
      seen.set(key, entry.lineNumber);
    }
  });

  test("entries are sorted alphabetically", () => {
    const keys = entries.map(sortKey);
    const sorted = [...keys].sort();
    expect(keys, `${VOUCHED_PATH} entries must be sorted alphabetically`).toEqual(sorted);
  });

  test("no [bot] handles appear in the list", () => {
    for (const entry of entries) {
      expect(
        entry.handle.endsWith("[bot]"),
        `${VOUCHED_PATH}:${entry.lineNumber} — bots are auto-trusted and must not be listed`,
      ).toBe(false);
    }
  });

  test("sits where check-user looks, and the workflow does not redirect it", () => {
    expect(entries.length).toBeGreaterThan(0);
    const workflow = readFileSync(join(repoRoot, WORKFLOW_PATH), "utf8");
    expect(workflow).toContain("mitchellh/vouch/action/check-user");
    expect(workflow).not.toContain("vouched-file:");
  });
});
