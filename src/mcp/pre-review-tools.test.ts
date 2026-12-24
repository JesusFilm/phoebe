import { describe, expect, test } from "vite-plus/test";
import { stubKindGitHub } from "../github-stub.ts";
import type { Objection, ObjectionAnswer } from "../pre-review.ts";
import { answerObjectionsTool, reportObjectionsTool } from "./pre-review-tools.ts";
import { checkToolArguments, type ServedUnitTool, type UnitToolContext } from "./unit-tool.ts";

const ctx: UnitToolContext = {
  repo: "acme/widget",
  pipeline: "work",
  kind: "issues",
  ref: "issue:7",
  target: { objectType: "issue", id: 7 },
  env: {},
  github: stubKindGitHub(),
  signal: new AbortController().signal,
  log: () => {},
};

const call = (tool: ServedUnitTool, args: Record<string, unknown>) => tool.handler(args, ctx);

describe("report_objections", () => {
  function reporter() {
    const reports: Objection[][] = [];
    return {
      reports,
      tool: reportObjectionsTool({ issueNumber: 7, report: (given) => reports.push(given) }),
    };
  }
  const one = { file: "a.ts", line: 1, description: "It breaks." };

  test("takes every objection in one call, and only one call", () => {
    const { tool, reports } = reporter();
    void call(tool, { objections: [one, { ...one, line: 2 }] });
    expect(reports).toEqual([[one, { ...one, line: 2 }]]);
    expect(() => call(tool, { objections: [] })).toThrow("already reported");
  });

  test("takes an empty list", () => {
    const { tool, reports } = reporter();
    expect(call(tool, { objections: [] })).toBe("Recorded 0 objections. End your turn now.");
    expect(reports).toEqual([[]]);
  });

  test("a refused report can be sent again", () => {
    const { tool, reports } = reporter();
    const bad = (given: object) => () => call(tool, { objections: [{ ...one, ...given }] });
    expect(bad({ file: "a\nb" })).toThrow("objections[0].file must be one path");
    expect(bad({ line: 0 })).toThrow("objections[0].line must be 1 or more");
    expect(bad({ description: " " })).toThrow("objections[0].description must not be empty");
    expect(bad({ description: "This fixes #9 badly." })).toThrow("would close another ticket");
    void call(tool, { objections: [one] });
    expect(reports).toHaveLength(1);
  });

  test("has no severity", () => {
    const { tool } = reporter();
    expect(
      checkToolArguments({ objections: [{ ...one, severity: "high" }] }, tool.inputSchema),
    ).toEqual(["arguments.objections[0].severity is not a known argument"]);
  });
});

describe("answer_objections", () => {
  function answerer() {
    const answers: ObjectionAnswer[][] = [];
    return {
      answers,
      tool: answerObjectionsTool({
        issueNumber: 7,
        count: 2,
        answer: (given) => answers.push(given),
      }),
    };
  }
  const fixed = { objection: 1, disposition: "fixed" };

  test("puts the answers in the objections' order", () => {
    const { tool, answers } = answerer();
    void call(tool, {
      answers: [{ objection: 2, disposition: "rejected", reason: "It holds." }, fixed],
    });
    expect(answers).toEqual([
      [{ disposition: "fixed" }, { disposition: "rejected", reason: "It holds." }],
    ]);
  });

  test("refuses an answer that is missing, doubled, unknown or without its reason", () => {
    const { tool, answers } = answerer();
    const giving =
      (...given: object[]) =>
      () =>
        call(tool, { answers: given });
    expect(giving(fixed)).toThrow("missing 2");
    expect(giving(fixed, fixed)).toThrow("objection 1 is answered twice");
    expect(giving({ objection: 3, disposition: "fixed" })).toThrow("no objection 3");
    for (const disposition of ["rejected", "fixed-another-way"]) {
      expect(giving(fixed, { objection: 2, disposition })).toThrow(
        "the reason for objection 2 must not be empty",
      );
    }
    expect(answers).toEqual([]);
  });
});
