import { describe, expect, test } from "vite-plus/test";
import {
  compareSuspects,
  decideFile,
  heldBack,
  parseMarker,
  renderMarker,
  type FiledTicket,
  type TestFailure,
} from "./suspects.ts";

const FILE = "src/a.test.ts";

let nextJob = 1;
const failure = (over: Partial<TestFailure> = {}): TestFailure => {
  const jobId = nextJob++;
  return {
    jobId,
    job: "test",
    workflow: "CI",
    url: `https://ci/${jobId}`,
    runId: jobId,
    attempt: 1,
    runStartedAt: "2026-12-10T00:00:00Z",
    failedAt: "2026-12-10T00:05:00Z",
    branch: "one",
    sha: "a".repeat(40),
    passedLater: null,
    test: "adds",
    printedFile: "a.test.ts",
    filesFailedInJob: 1,
    ...over,
  };
};
const passed = { attempt: 2, url: "https://ci/pass" };
const ticket = (over: Partial<FiledTicket>): FiledTicket => ({
  number: 5,
  state: "closed",
  stateReason: "completed",
  closedAt: "2026-12-09T00:00:00Z",
  ...over,
});
const onBranches = (...branches: string[]) => branches.map((branch) => failure({ branch }));

describe("decideFile", () => {
  test("one passing re-run is enough", () => {
    const decided = decideFile(FILE, [failure({ passedLater: passed })], [], 3);
    expect(decided).toMatchObject({ action: "investigate", suspect: { regressionOf: null } });
  });

  test("without one it takes minBranches branches, not runs", () => {
    expect(decideFile(FILE, onBranches("one", "two", "three"), [], 3).action).toBe("investigate");
    expect(decideFile(FILE, onBranches("one", "two"), [], 3).action).toBe("skip");
    expect(decideFile(FILE, onBranches("one", "one", "one"), [], 3).action).toBe("skip");
  });

  test.each<[string, Partial<FiledTicket>]>([
    ["#5 is open", { state: "open", stateReason: null, closedAt: null }],
    ["#5 is open", { state: "open", stateReason: "reopened", closedAt: null }],
    ["#5 is closed as not planned", { stateReason: "not_planned" }],
    ["#5 is closed as duplicate", { stateReason: "duplicate" }],
  ])("%s: nothing is filed, even beside a newer completed ticket", (reason, over) => {
    const tickets = [ticket(over), ticket({ number: 9 })];
    expect(decideFile(FILE, [failure({ passedLater: passed })], tickets, 3)).toEqual({
      action: "skip",
      reason,
    });
  });

  test("after a completed ticket only runs first started since the newest close count", () => {
    const tickets = [ticket({}), ticket({ number: 7, closedAt: "2026-12-11T00:00:00Z" })];
    const rerunSince = failure({ passedLater: passed, failedAt: "2026-12-12T00:00:00Z" });
    expect(decideFile(FILE, [rerunSince], tickets, 3).action).toBe("skip");

    const since = failure({ passedLater: passed, runStartedAt: "2026-12-12T00:00:00Z" });
    expect(decideFile(FILE, [rerunSince, since], tickets, 3)).toEqual({
      action: "investigate",
      suspect: { file: FILE, failures: [since], regressionOf: 7 },
    });
  });
});

describe("heldBack", () => {
  const suspect = (failures: TestFailure[]) => ({ file: FILE, failures, regressionOf: null });
  const at = "2026-12-10T00:00:00Z";
  const day = (n: number) => new Date(Date.parse(at) + n * 86_400_000);

  test("a decision stands for seven days", () => {
    const decision = { verdict: "not-a-flake", reason: "", at } as const;
    expect(heldBack(suspect([failure()]), decision, day(6.9))).toBe(true);
    expect(heldBack(suspect([failure()]), decision, day(7))).toBe(false);
    expect(heldBack(suspect([failure()]), undefined, day(1))).toBe(false);
  });

  test("a passing re-run overturns only a not-a-flake decision", () => {
    const rerun = suspect([failure({ passedLater: passed })]);
    expect(heldBack(rerun, { verdict: "not-a-flake", reason: "", at }, day(1))).toBe(false);
    expect(heldBack(rerun, { verdict: "already-reported", reason: "", at }, day(1))).toBe(true);
  });
});

test("suspects sort by failed jobs, so ten tests failing in one job count once", () => {
  const one = {
    file: "one",
    failures: Array.from({ length: 10 }, (_, i) => failure({ jobId: 900, test: `t${i}` })),
    regressionOf: null,
  };
  const two = { file: "two", failures: [failure(), failure()], regressionOf: null };
  expect([one, two].sort(compareSuspects).map((suspect) => suspect.file)).toEqual(["two", "one"]);
});

test.each(["src/a.test.ts", "src/[id]/a b.test.ts", "src/100%-->x.test.ts", "tests/é#1.py"])(
  "the marker carries %s and nothing in it ends the comment early",
  (file) => {
    const marker = renderMarker(file);
    expect(marker.indexOf("-->")).toBe(marker.length - 3);
    expect(parseMarker(`text\n${marker}\n`)).toBe(file);
  },
);

test("a marker that does not decode names no file", () => {
  expect(parseMarker("<!-- phoebe-flaky-test file=%E0%A4%A -->")).toBeNull();
  expect(parseMarker("no marker")).toBeNull();
});
