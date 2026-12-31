import { expect, test } from "vite-plus/test";
import type { NamingIssue } from "../../src/github-client.ts";
import { stubKindGitHub } from "../../src/github-stub.ts";
import { UNIT_TOOL_TEXT_CAP_BYTES, type UnitToolContext } from "../../src/mcp/unit-tool.ts";
import { searchOpenIssuesTool } from "./issue-search.ts";

const found = (number: number, body: string): NamingIssue => ({
  number,
  title: `Checkout crash ${number}`,
  body,
  authorLogin: "ada",
});

function search(issues: NamingIssue[], searched: string[] = []): unknown {
  const ctx: UnitToolContext = {
    repo: "acme/widget",
    pipeline: "intake",
    kind: "sentry",
    ref: "sentry:9",
    target: null,
    env: { SENTRY_AUTH_TOKEN: "tok" },
    github: stubKindGitHub({
      openIssuesMatching: (words) => {
        searched.push(words);
        return issues;
      },
    }),
    signal: new AbortController().signal,
    log: () => {},
  };
  return searchOpenIssuesTool.handler({ words: "TypeError cart" }, ctx);
}

test("answers with the number, author, title and body of each open issue that matches", () => {
  const searched: string[] = [];
  expect(search([found(4, "cart is null"), found(3, "")], searched)).toBe(
    "--- #4 by ada: Checkout crash 4\ncart is null\n\n--- #3 by ada: Checkout crash 3\n(empty body)",
  );
  expect(searched).toEqual(["TypeError cart"]);
});

test("says so when nothing matches", () => {
  expect(search([])).toBe("No open issue contains all of those words.");
});

test("cuts long bodies so that every match fits in one answer", () => {
  const answer = String(
    search(Array.from({ length: 30 }, (_, i) => found(i + 1, "x".repeat(5_000)))),
  );
  expect(Buffer.byteLength(answer)).toBeLessThan(UNIT_TOOL_TEXT_CAP_BYTES);
  expect(answer).toContain("#30 by ada");
  expect(answer).toContain("[the rest of the body is cut]");
});
