import type { Objection, ObjectionAnswer } from "../pre-review.ts";
import { checkClosingReferences } from "./kind-tools.ts";
import { ASK_HUMAN_TOOL_NAME } from "./shared-tools.ts";
import {
  UNIT_TOOL_READ_TIMEOUT_MS,
  UnitToolRefusal,
  type ServedUnitTool,
  type UnitToolContext,
} from "./unit-tool.ts";

/** The unit tools served only during a pre-review, which no custom tool may be named after. */
export const PRE_REVIEW_TOOL_NAMES = ["report_objections", "answer_objections"] as const;

/**
 * The tools a fix run is not offered. Each one hands the unit to a person, and
 * the pull request opens whatever the fix run does.
 */
export const WITHHELD_FROM_FIX_RUN: ReadonlySet<string> = new Set([
  ASK_HUMAN_TOOL_NAME,
  "mark_blocked",
  "mark_blocked_by",
]);

const TEXT_MAX = 4_000;
const FILE_MAX = 500;
const DISPOSITIONS = ["fixed", "fixed-another-way", "rejected"] as const;

function shownText(value: unknown, at: string, ctx: UnitToolContext, issueNumber: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") throw new UnitToolRefusal(`${at} must not be empty`);
  if (text.length > TEXT_MAX) throw new UnitToolRefusal(`${at} is over ${TEXT_MAX} characters`);
  checkClosingReferences(text, ctx.repo, issueNumber);
  return text;
}

/** The reviewer's report: every objection in one call, or none. `report` gets it once. */
export function reportObjectionsTool(opts: {
  issueNumber: number;
  report: (objections: Objection[]) => void;
}): ServedUnitTool {
  let reported = false;
  return {
    name: "report_objections",
    description:
      "Report what you found, once, when you have read the whole change. Pass every objection in this one call, or an empty list when there is nothing to object to. An objection is a defect: a bug, something the issue asks for that the change misses, or a rule in AGENTS.md it breaks. Leave out style and preference. End your turn after calling it.",
    inputSchema: {
      type: "object",
      properties: {
        objections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string", description: "The file's path from the repository root." },
              line: {
                type: "integer",
                description:
                  "The line the defect is on. For something missing, the line where it belongs.",
              },
              description: {
                type: "string",
                description: "What is wrong, and what goes wrong because of it.",
              },
            },
            required: ["file", "line", "description"],
            additionalProperties: false,
          },
        },
      },
      required: ["objections"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    handler(args, ctx) {
      if (reported) throw new UnitToolRefusal("this run already reported its objections");
      const objections = (args["objections"] as Objection[]).map((given, i) => {
        const at = `objections[${i}]`;
        const file = given.file.trim();
        if (file === "" || file.length > FILE_MAX || /[\r\n]/.test(file)) {
          throw new UnitToolRefusal(`${at}.file must be one path`);
        }
        if (given.line < 1) throw new UnitToolRefusal(`${at}.line must be 1 or more`);
        return {
          file,
          line: given.line,
          description: shownText(given.description, `${at}.description`, ctx, opts.issueNumber),
        };
      });
      reported = true;
      opts.report(objections);
      return `Recorded ${objections.length} objection${objections.length === 1 ? "" : "s"}. End your turn now.`;
    },
  };
}

type GivenAnswer = {
  objection: number;
  disposition: (typeof DISPOSITIONS)[number];
  reason?: string;
};

/** The fix run's answer to every objection in one call. `answer` gets them once, in order. */
export function answerObjectionsTool(opts: {
  issueNumber: number;
  count: number;
  answer: (answers: ObjectionAnswer[]) => void;
}): ServedUnitTool {
  const { count, issueNumber } = opts;
  let given = false;
  return {
    name: "answer_objections",
    description:
      "Say what you did about every pre-review objection, once, after you have committed. Give each objection's number a disposition: fixed, fixed-another-way or rejected. The last two need a reason, which the pull request shows its reviewer. End your turn after calling it.",
    inputSchema: {
      type: "object",
      properties: {
        answers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              objection: { type: "integer", description: "The objection's number in the list." },
              disposition: { type: "string", enum: DISPOSITIONS },
              reason: {
                type: "string",
                description: "What you did instead, or why the objection does not stand.",
              },
            },
            required: ["objection", "disposition"],
            additionalProperties: false,
          },
        },
      },
      required: ["answers"],
      additionalProperties: false,
    },
    timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
    handler(args, ctx) {
      if (given) throw new UnitToolRefusal("this run already answered its objections");
      const byNumber = new Map<number, ObjectionAnswer>();
      for (const { objection, disposition, reason } of args["answers"] as GivenAnswer[]) {
        if (objection < 1 || objection > count) {
          throw new UnitToolRefusal(
            `there is no objection ${objection}: they run from 1 to ${count}`,
          );
        }
        if (byNumber.has(objection)) {
          throw new UnitToolRefusal(`objection ${objection} is answered twice`);
        }
        byNumber.set(
          objection,
          disposition === "fixed"
            ? { disposition }
            : {
                disposition,
                reason: shownText(
                  reason,
                  `the reason for objection ${objection}`,
                  ctx,
                  issueNumber,
                ),
              },
        );
      }
      const numbers = Array.from({ length: count }, (_, i) => i + 1);
      const missing = numbers.filter((n) => !byNumber.has(n));
      if (missing.length > 0) {
        throw new UnitToolRefusal(`every objection needs an answer; missing ${missing.join(", ")}`);
      }
      given = true;
      opts.answer(numbers.map((n) => byNumber.get(n)!));
      return "Recorded. End your turn now.";
    },
  };
}
