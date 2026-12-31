import type { NamingIssue } from "../../src/github-client.ts";
import { UNIT_TOOL_READ_TIMEOUT_MS, type UnitToolDefinition } from "../../src/mcp/unit-tool.ts";

export const SEARCH_OPEN_ISSUES_TOOL = "search_open_issues";

const BODY_CHARACTERS_PER_ANSWER = 24_000;

function describeIssue(issue: NamingIssue, bodyLimit: number): string {
  const body = issue.body.trim();
  const shown =
    body.length > bodyLimit ? `${body.slice(0, bodyLimit)}\n[the rest of the body is cut]` : body;
  return (
    `--- #${issue.number} by ${issue.authorLogin ?? "(deleted account)"}: ${issue.title}\n` +
    (shown === "" ? "(empty body)" : shown)
  );
}

/** Lets the triage agent, which holds no GitHub token, look for an issue a person already filed. */
export const searchOpenIssuesTool: UnitToolDefinition = {
  name: SEARCH_OPEN_ISSUES_TOOL,
  description:
    "Search this repository's open issues, to find one that already covers this crash. Returns up to 30 issues that contain every word you give, in any order, with each one's number, author, title and body. Long bodies are cut.",
  inputSchema: {
    type: "object",
    properties: {
      words: {
        type: "string",
        description:
          "A few distinctive words from the error's title or culprit. Each one is matched as text, so search qualifiers do nothing.",
      },
    },
    required: ["words"],
    additionalProperties: false,
  },
  timeoutMs: UNIT_TOOL_READ_TIMEOUT_MS,
  handler(args, ctx) {
    const issues = ctx.github.openIssuesMatching(String(args["words"]));
    if (issues.length === 0) return "No open issue contains all of those words.";
    const bodyLimit = Math.floor(BODY_CHARACTERS_PER_ANSWER / issues.length);
    return issues.map((issue) => describeIssue(issue, bodyLimit)).join("\n\n");
  },
};
