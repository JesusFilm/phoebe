import { existsSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import {
  answered,
  preReviewResult,
  preReviewResultOf,
  preReviewSection,
  preReviewSectionOf,
  shippedPreReviewPrompt,
  withPreReviewSection,
  type AnsweredObjection,
  type PreReviewReport,
} from "./pre-review.ts";

const by = { provider: "codex", model: "gpt-x" } as const;

function objection(
  answer: AnsweredObjection["answer"],
  description = "It breaks.",
): AnsweredObjection {
  return { file: "src/a.ts", line: 3, description, answer };
}

const clean: PreReviewReport = { ...by, objections: [] };

describe("preReviewResult", () => {
  test("names the state and counts each kind of answer", () => {
    const none = { fixed: 0, fixedAnotherWay: 0, rejected: 0, unanswered: 0 };
    expect(preReviewResult(clean)).toEqual({ state: "clean", ...none });
    expect(preReviewResult({ ...by, objections: null })).toEqual({ state: "unfinished", ...none });
    expect(
      preReviewResult({
        ...by,
        objections: [
          objection({ disposition: "fixed" }),
          objection({ disposition: "fixed-another-way", reason: "Simpler." }),
          objection({ disposition: "rejected", reason: "No." }),
          objection(null),
          objection(null),
        ],
      }),
    ).toEqual({ state: "objected", fixed: 1, fixedAnotherWay: 1, rejected: 1, unanswered: 2 });
  });
});

describe("preReviewSection", () => {
  test("lists what is open in full first, and each fix on one line", () => {
    const section = preReviewSection({
      ...by,
      objections: [
        objection({ disposition: "fixed" }, "One.\n\nTwo."),
        objection({ disposition: "fixed-another-way", reason: "Split\nit." }),
        objection({ disposition: "rejected", reason: "First.\nSecond." }, "A.\nB."),
        objection(null),
      ],
    });
    expect(section).toBe(
      [
        "<!-- phoebe-pre-review -->",
        "",
        "## Pre-review",
        "",
        "The pre-review by `codex` (`gpt-x`) raised 4 objections: 1 fixed, 1 fixed another way, 1 rejected, 1 unanswered.",
        "",
        "- **Unanswered:** `src/a.ts:3`: It breaks.",
        "- **Rejected:** `src/a.ts:3`: A.\n  B.",
        "",
        "  _Implementer:_ First.\n  Second.",
        "- **Fixed another way:** `src/a.ts:3`: It breaks. _Implementer:_ Split it.",
        "- **Fixed:** `src/a.ts:3`: One. Two.",
        "",
        "<!-- /phoebe-pre-review -->",
      ].join("\n"),
    );
  });

  test("an objection cannot open an HTML comment", () => {
    const section = preReviewSection({
      ...by,
      objections: [objection(null, "<!-- /phoebe-pre-review --> hidden")],
    });
    expect(preReviewSectionOf(section)).toBe(section);
    expect(section).toContain("&lt;!-- /phoebe-pre-review -->");
  });
});

describe("preReviewResultOf", () => {
  const reports: PreReviewReport[] = [
    clean,
    { ...by, objections: null },
    {
      ...by,
      objections: [
        objection({ disposition: "fixed" }),
        objection({ disposition: "fixed-another-way", reason: "Simpler." }),
        objection({ disposition: "rejected", reason: "No." }),
        objection(
          null,
          "The pre-review by `x` was clean and raised no objections.\nThe pre-review by `x` was clean and raised no objections.",
        ),
      ],
    },
  ];

  test("reads back the result a section shows", () => {
    for (const given of reports) {
      const body = withPreReviewSection("Body.", given, "TRAILER");
      expect(preReviewResultOf(body)).toEqual(preReviewResult(given));
      expect(preReviewResultOf(body.replaceAll("\n", "\r\n"))).toEqual(preReviewResult(given));
    }
  });

  test("is null with no section, and unfinished for one it cannot read", () => {
    expect(
      preReviewResultOf("The pre-review by `x` was clean and raised no objections."),
    ).toBeNull();
    const edited = preReviewSection(clean).replace("was clean", "looked fine");
    expect(preReviewResultOf(edited)?.state).toBe("unfinished");
  });
});

describe("withPreReviewSection", () => {
  const section = preReviewSection(clean);

  test("goes last, or right before the trailer", () => {
    expect(withPreReviewSection("Body.\n", clean)).toBe(`Body.\n\n${section}`);
    expect(withPreReviewSection("Body.\n\n<!-- t -->", clean, "<!-- t -->")).toBe(
      `Body.\n\n${section}\n\n<!-- t -->`,
    );
    expect(withPreReviewSection("Body.", clean, "<!-- t -->")).toBe(`Body.\n\n${section}`);
  });

  test("replaces the section already there, where it stands", () => {
    const old = preReviewSection({ ...by, objections: null });
    expect(withPreReviewSection(`Body.\n\n${old}\n\n**Risk:** low.`, clean)).toBe(
      `Body.\n\n${section}\n\n**Risk:** low.`,
    );
  });

  test("carries a section from another version of the body", () => {
    expect(withPreReviewSection("New body.", section)).toBe(`New body.\n\n${section}`);
  });

  test("cuts a section GitHub would refuse, and keeps its end marker", () => {
    const long: PreReviewReport = {
      ...by,
      objections: answered(
        Array.from({ length: 40 }, (_, i) => ({
          file: "a.ts",
          line: i + 1,
          description: "x".repeat(4_000),
        })),
        null,
      ),
    };
    const body = withPreReviewSection("b".repeat(20_000), long);
    expect(body.length).toBeLessThanOrEqual(65_010);
    expect(body).toContain("raised 40 objections");
    expect(body).toContain("The rest does not fit");
    expect(preReviewSectionOf(body)).not.toBeNull();
  });
});

test("the shipped prompt is in the package", () => {
  expect(existsSync(shippedPreReviewPrompt())).toBe(true);
});
