import { describe, expect, test } from "vite-plus/test";
import { FLAKY_TESTS_OPTION_DEFAULTS, resolveFlakyTestsOptions } from "./options.ts";

const AT = "kinds.flaky-tests";
const CONFIG = { readyLabel: "ready-for-agent" };
const resolve = (raw: unknown) => resolveFlakyTestsOptions(raw, AT, CONFIG);

describe("resolveFlakyTestsOptions", () => {
  test("no options and an empty block both take every default", () => {
    expect(resolve(undefined)).toEqual(FLAKY_TESTS_OPTION_DEFAULTS);
    expect(resolve({})).toEqual({
      every: "1d",
      lookback: "14d",
      minBranches: 3,
      maxTickets: 3,
      label: "phoebe:flaky",
      triagedLabel: "triaged",
      applyReadyLabel: false,
      logsPromptFile: null,
    });
  });

  test("an unknown option is refused by name", () => {
    expect(() => resolve({ minBranch: 2 })).toThrow(`${AT}: unknown option \`minBranch\``);
  });

  test.each([
    ["every", "0d"],
    ["every", 5],
    ["lookback", "two weeks"],
    ["lookback", "0h"],
    ["minBranches", 0],
    ["minBranches", 1.5],
    ["maxTickets", "3"],
    ["label", " "],
    ["triagedLabel", 1],
    ["applyReadyLabel", "yes"],
    ["logsPromptFile", ""],
  ])("a bad `%s` (%j) is refused", (key, value) => {
    expect(() => resolve({ [key]: value })).toThrow(`${AT}: \`${key}\``);
  });

  test.each(["label", "triagedLabel"])("`%s` may not be the ready label, in any case", (key) => {
    expect(() => resolve({ [key]: "ready-for-agent" })).toThrow(`\`${key}\` may not be`);
    expect(() => resolve({ [key]: "Ready-For-Agent" })).toThrow(`\`${key}\` may not be`);
  });
});
