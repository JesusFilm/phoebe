import { isRecord } from "../dependencies/options.ts";

/** What an investigation ended on. */
export type Investigation =
  | { verdict: "cause-found"; cause: string; change: string; check: string }
  | { verdict: "cause-not-found"; learned: string; open: string }
  | { verdict: "not-a-flake"; reason: string }
  | { verdict: "already-reported"; issue: number; reason: string };

export type ParsedInvestigation =
  | { ok: true; investigation: Investigation }
  | { ok: false; problem: string };

/**
 * Read the agent's result. `rerunPassed` rules out "not a flake", and
 * `issues` are the numbers of the open issues the agent was given, the only
 * ones "already reported" may name.
 */
export function parseInvestigation(
  text: string,
  given: { rerunPassed: boolean; issues: ReadonlySet<number> },
): ParsedInvestigation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, problem: "it is not JSON" };
  }
  if (!isRecord(parsed)) return { ok: false, problem: "it is not a JSON object" };
  const record = parsed;
  const missing: string[] = [];
  const field = (key: string): string => {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    missing.push(key);
    return "";
  };
  const complete = (investigation: Investigation): ParsedInvestigation =>
    missing.length === 0
      ? { ok: true, investigation }
      : { ok: false, problem: `"${investigation.verdict}" needs ${missing.join(", ")}` };

  switch (record["verdict"]) {
    case "cause-found":
      return complete({
        verdict: "cause-found",
        cause: field("cause"),
        change: field("change"),
        check: field("check"),
      });
    case "cause-not-found":
      return complete({
        verdict: "cause-not-found",
        learned: field("learned"),
        open: field("open"),
      });
    case "not-a-flake":
      if (given.rerunPassed) {
        return {
          ok: false,
          problem: `"not-a-flake" is not open to a test that passed on a re-run`,
        };
      }
      return complete({ verdict: "not-a-flake", reason: field("reason") });
    case "already-reported": {
      const issue = Number(record["issue"]);
      if (!given.issues.has(issue)) {
        return { ok: false, problem: `"already-reported" names no issue the run was given` };
      }
      return complete({ verdict: "already-reported", issue, reason: field("reason") });
    }
    default:
      return { ok: false, problem: `${JSON.stringify(record["verdict"])} is not a verdict` };
  }
}
