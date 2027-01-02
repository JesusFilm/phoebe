import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { resolveConfig } from "../../src/config-schema.ts";
import { isRecord } from "./options.ts";
import { createScanInterval } from "./scan-interval.ts";

const KIND = "scanner";
const HOUR = 3_600_000;
const SCANNED = Date.parse("2026-11-06T00:00:00Z");
type Kept = { names: string[] };

const root = mkdtempSync(join(tmpdir(), "phoebe-scan-interval-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function setup() {
  const stateDir = mkdtempSync(join(root, "state-"));
  const logged: string[] = [];
  const launch = (pipeline = "deps") => {
    const config = resolveConfig({
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      pipelines: { [pipeline]: { kinds: { [KIND]: { path: "./scanner.ts" } } } },
    });
    return createScanInterval<Kept>({
      config: { ...config, paths: { ...config.paths, stateDir } },
      kind: KIND,
      every: "1h",
      nothing: { names: [] },
      isKept: (value): value is Kept => isRecord(value) && Array.isArray(value["names"]),
    });
  };
  const at = (ms: number, dryRun = false) => ({
    clock: { now: () => new Date(ms), sleep: async () => {} },
    dryRun,
    log: (line: string) => void logged.push(line),
  });
  return { stateDir, path: join(stateDir, "deps", `${KIND}.json`), logged, launch, at };
}

describe("a scan interval", () => {
  test("outlives the process, with what the kind keeps", () => {
    const { launch, at, logged, stateDir } = setup();
    const before = launch();
    expect(before.isDue(at(SCANNED))).toBe(true);
    expect(before.kept(at(SCANNED))).toEqual({ names: [] });
    before.start(at(SCANNED));
    before.save({ names: ["a"] }, at(SCANNED + HOUR / 2));

    const after = launch();
    expect(after.isDue(at(SCANNED + HOUR - 1))).toBe(false);
    expect(after.isDue(at(SCANNED + HOUR))).toBe(true);
    expect(after.kept(at(SCANNED))).toEqual({ names: ["a"] });
    expect(readdirSync(join(stateDir, "deps"))).toEqual([`${KIND}.json`]);
    expect(logged).toEqual([]);
  });

  test("a scan that never ended is due again after a relaunch, and keeps what was saved before", () => {
    const { launch, at } = setup();
    const before = launch();
    before.start(at(SCANNED));
    before.save({ names: ["a"] }, at(SCANNED));
    before.start(at(SCANNED + HOUR));
    expect(before.isDue(at(SCANNED + HOUR))).toBe(false);

    const after = launch();
    expect(after.isDue(at(SCANNED + HOUR))).toBe(true);
    expect(after.kept(at(SCANNED + HOUR))).toEqual({ names: ["a"] });
  });

  test("each pipeline has its own", () => {
    const { launch, at } = setup();
    const deps = launch("deps");
    deps.start(at(SCANNED));
    deps.save({ names: ["a"] }, at(SCANNED));
    expect(launch("other").isDue(at(SCANNED))).toBe(true);
    expect(launch("deps").isDue(at(SCANNED))).toBe(false);
  });

  test.each([
    ["cut short", '{"v":1,"scannedAt"'],
    ["without a time", '{"v":1,"scannedAt":"soon","kept":{"names":[]}}'],
    ["with something else kept", '{"v":1,"scannedAt":"2026-11-06T00:00:00.000Z","kept":{}}'],
  ])("a file %s is logged once and ignored", (_, text) => {
    const { launch, at, logged, path } = setup();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    const scans = launch();
    expect(scans.isDue(at(SCANNED))).toBe(true);
    expect(scans.isDue(at(SCANNED))).toBe(true);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`could not read ${path}, so it is ignored and a scan is due.`);
  });

  test("a dry run saves nothing", () => {
    const { launch, at, stateDir } = setup();
    const scans = launch();
    scans.start(at(SCANNED, true));
    scans.save({ names: ["a"] }, at(SCANNED, true));
    expect(readdirSync(stateDir)).toEqual([]);
  });

  test("a file that cannot be written costs a log line, and the interval still holds", () => {
    const { launch, at, logged, stateDir, path } = setup();
    writeFileSync(join(stateDir, "deps"), "not a folder");
    const scans = launch();
    scans.start(at(SCANNED));
    scans.save({ names: ["a"] }, at(SCANNED));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`could not save ${path}, so a restart may scan early.`);
    expect(scans.isDue(at(SCANNED))).toBe(false);
  });
});
