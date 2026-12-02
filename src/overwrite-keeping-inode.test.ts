import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { overwriteKeepingInode } from "./overwrite-keeping-inode.ts";

describe("overwriteKeepingInode", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  test("the file keeps its inode and takes the new content", () => {
    dir = mkdtempSync(join(tmpdir(), "phoebe-inode-"));
    const path = join(dir, "phoebe.config.ts");
    writeFileSync(path, 'engine: { source: "github", ref: "v0.3.1" },\n');
    const before = statSync(path).ino;

    overwriteKeepingInode(path, 'engine: { source: "github", ref: "v0.4.0" },\n');

    expect(statSync(path).ino).toBe(before);
    expect(readFileSync(path, "utf8")).toBe('engine: { source: "github", ref: "v0.4.0" },\n');
  });
});
