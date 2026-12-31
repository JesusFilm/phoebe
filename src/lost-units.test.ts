import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { lostUnitsPathFor, openLostUnits, type LostUnits } from "./lost-units.ts";

const UNIT = { kind: "issues", id: "issue:7" };
const TARGET = { objectType: "issue", id: 7 } as const;

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-lost-units-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const open = (dir: string, report: (line: string) => void = expect.fail): LostUnits =>
  openLostUnits(lostUnitsPathFor(dir, "work"), report);

test("the count and what is left to do survive a restart", () => {
  const dir = stateDir();
  expect(open(dir).add(UNIT, TARGET).count).toBe(1);
  const later = open(dir);
  expect(later.unsettled()).toEqual([{ unit: UNIT, target: TARGET, count: 1, settled: false }]);
  later.settle(UNIT);
  expect(open(dir).unsettled()).toEqual([]);
  expect(open(dir).add(UNIT, TARGET).count).toBe(2);
});

test("losses for lack of memory are counted among the others, with the last limit", () => {
  const dir = stateDir();
  expect(open(dir).add(UNIT, TARGET).outOfMemory).toBeUndefined();
  open(dir).add(UNIT, TARGET, { limitBytes: 1024 });
  expect(open(dir).add(UNIT, TARGET, { limitBytes: 2048 })).toMatchObject({
    count: 3,
    outOfMemory: { count: 2, limitBytes: 2048 },
  });
  expect(open(dir).add(UNIT, TARGET)).toMatchObject({ count: 4, outOfMemory: { count: 2 } });
});

test("each unit has a count of its own, and forgetting one starts it over", () => {
  const dir = stateDir();
  const other = { kind: "checks", id: UNIT.id };
  const lost = open(dir);
  lost.add(UNIT, TARGET);
  lost.add(UNIT, TARGET);
  expect(lost.add(other, null).count).toBe(1);
  lost.forget(UNIT);
  expect(open(dir).add(UNIT, TARGET).count).toBe(1);
  expect(open(dir).add(other, null).count).toBe(2);
});

test("a file that cannot be read is reported, and counting starts again", () => {
  const dir = stateDir();
  open(dir).add(UNIT, TARGET);
  const path = lostUnitsPathFor(dir, "work");
  writeFileSync(path, "{ half");
  const reports: string[] = [];
  expect(open(dir, (line) => reports.push(line)).add(UNIT, TARGET).count).toBe(1);
  expect(reports).toEqual([expect.stringContaining(path)]);
  expect(readFileSync(path, "utf8")).toContain("issue:7");
});
