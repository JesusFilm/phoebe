import { expect, test } from "vite-plus/test";
import { parseInvestigation } from "./investigation.ts";

const given = { rerunPassed: false, issues: new Set([12]) };
const parse = (value: unknown, over: Partial<typeof given> = {}) =>
  parseInvestigation(JSON.stringify(value), { ...given, ...over });

test("each verdict reads with its own fields", () => {
  for (const investigation of [
    { verdict: "cause-found", cause: "c", change: "d", check: "e" },
    { verdict: "cause-not-found", learned: "l", open: "o" },
    { verdict: "not-a-flake", reason: "r" },
    { verdict: "already-reported", issue: 12, reason: "r" },
  ]) {
    expect(parse(investigation)).toEqual({ ok: true, investigation });
  }
});

test.each([
  [{ verdict: "cause-found", cause: "c", change: " " }, "needs change, check"],
  [{ verdict: "cause-not-found", learned: "l" }, "needs open"],
  [{ verdict: "not-a-flake" }, "needs reason"],
  [{ verdict: "already-reported", issue: 13, reason: "r" }, "names no issue"],
  [{ verdict: "flaky" }, "is not a verdict"],
  [[], "not a JSON object"],
])("%j is unusable", (value, problem) => {
  const parsed = parse(value);
  expect(parsed.ok).toBe(false);
  expect(!parsed.ok && parsed.problem).toContain(problem);
});

test("not-a-flake is refused once a re-run has passed", () => {
  expect(parse({ verdict: "not-a-flake", reason: "r" }, { rerunPassed: true }).ok).toBe(false);
});

test("text that is not JSON is unusable", () => {
  expect(parseInvestigation("oops", given)).toEqual({ ok: false, problem: "it is not JSON" });
});
