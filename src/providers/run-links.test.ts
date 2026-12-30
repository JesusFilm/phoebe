import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { startLocalProcess } from "../local-backend.ts";
import { linkCursorHome, linkFolder, linkMissingFile } from "./run-links.ts";

function world() {
  const root = mkdtempSync(join(tmpdir(), "phoebe run-links-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { root, place: { start: startLocalProcess, cwd: root, env: {} } };
}

describe("linkFolder", () => {
  test("units that link at once all succeed and leave nothing in the folder", async () => {
    const { root, place } = world();
    const [target, link] = [join(root, "it's data", "$HOME"), join(root, "a b", "link")];
    await Promise.all(Array.from({ length: 8 }, () => linkFolder(place, target, link)));
    expect(readlinkSync(link)).toBe(target);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(target).mode & 0o777).toBe(0o700);
  });

  test("replaces a link that points elsewhere without writing into either folder", async () => {
    const { root, place } = world();
    const [old, target, link] = [join(root, "old"), join(root, "new"), join(root, "link")];
    mkdirSync(old);
    symlinkSync(old, link);
    await linkFolder(place, target, link);
    expect(readlinkSync(link)).toBe(target);
    expect(readdirSync(old)).toEqual([]);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual(["link", "new", "old"]);
  });
});

describe("linkMissingFile", () => {
  test("leaves a login the folder has, and links nothing when there is none", async () => {
    const { root, place } = world();
    const [source, login] = [join(root, "source"), join(root, "login")];
    await linkMissingFile(place, source, login);
    expect(existsSync(login)).toBe(false);
    writeFileSync(source, "{}");
    writeFileSync(login, "own");
    await linkMissingFile(place, source, login);
    expect(lstatSync(login).isFile()).toBe(true);
  });
});

describe("linkCursorHome", () => {
  test("links every entry, hidden and dangling ones too, but not the MCP config", async () => {
    const { root, place } = world();
    const [home, into] = [join(root, "home"), join(root, "into")];
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(into);
    for (const name of ["a b", ".hidden", "..odd", ".cursor/mcp.json", ".cursor/cli.json"]) {
      writeFileSync(join(home, name), "");
    }
    symlinkSync("nowhere", join(home, "dangling"));
    await linkCursorHome(place, home, into);
    expect(readdirSync(into).sort()).toEqual(["..odd", ".cursor", ".hidden", "a b", "dangling"]);
    expect(readdirSync(join(into, ".cursor"))).toEqual(["cli.json"]);
    expect(readlinkSync(join(into, "a b"))).toBe(join(home, "a b"));
  });

  test("a HOME that is not there leaves an empty one", async () => {
    const { root, place } = world();
    await linkCursorHome(place, join(root, "none"), root);
    expect(readdirSync(root)).toEqual([".cursor"]);
  });
});
