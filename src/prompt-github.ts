import { asPrNumber } from "./branded.ts";
import type { GitHubClient, IssueText, PrText } from "./github-client.ts";
import { WAYFINDER_MAP_LABEL } from "./mcp/kind-tools.ts";
import { placeholdersIn, shellBlocksIn, type PromptArgs } from "./prompt.ts";

/** The GitHub reads behind the prompt variables. */
export type PromptGitHub = Pick<
  GitHubClient,
  "issueText" | "prText" | "recentPhoebePrs" | "listLabeledIssues"
>;

const RECENT_PRS = 10;
const DEPENDENCY_MARKER_PATTERN = /<!-- phoebe-dependencies [^>]*-->/g;

type PromptReads = {
  issue: () => IssueText;
  pr: () => PrText;
  github: PromptGitHub;
};

type GitHubVariable = {
  needs?: "ISSUE_NUMBER" | "PR_NUMBER";
  insteadOf: "gh issue" | "gh pr";
  read: (reads: PromptReads) => string;
};

const GITHUB_VARIABLES = {
  ISSUE_JSON: {
    insteadOf: "gh issue",
    needs: "ISSUE_NUMBER",
    read: ({ issue }) => JSON.stringify(issue()),
  },
  DEPENDENCY_MARKER: {
    insteadOf: "gh issue",
    needs: "ISSUE_NUMBER",
    read: ({ issue }) =>
      issue().body.match(DEPENDENCY_MARKER_PATTERN)?.at(-1) ?? "(no marker found)",
  },
  PR_JSON: {
    insteadOf: "gh pr",
    needs: "PR_NUMBER",
    read: ({ pr }) => JSON.stringify(pr()),
  },
  RECENT_PHOEBE_PRS: {
    insteadOf: "gh pr",
    read: ({ github }) =>
      github
        .recentPhoebePrs(RECENT_PRS)
        .map(({ number, title }) => `#${number} ${title}`)
        .join("\n"),
  },
  WAYFINDER_MAPS: {
    insteadOf: "gh issue",
    read: ({ github }) =>
      JSON.stringify(
        github
          .listLabeledIssues(WAYFINDER_MAP_LABEL)
          .map(({ number, title }) => ({ number, title })),
      ),
  },
} satisfies Record<string, GitHubVariable>;

/** The prompt variables the engine fills by reading GitHub. */
export const GITHUB_PROMPT_VARIABLES: readonly string[] = Object.keys(GITHUB_VARIABLES);

const CALLS_GH = /(?<![\w./-])gh(?:\s|$)(?:[^|;&\n]*?\b(issue|pr)\b)?/;

/**
 * Shell lines that end the shell when it calls `gh`, for a shell block with no
 * GitHub token. A `gh` that failed by itself inside a pipe would go unnoticed.
 */
export const REFUSE_GH = `trap 'exit 97' TERM
gh() { kill -TERM $$; exit 97; }
`;

/**
 * What to say about a shell block that failed where it has no GitHub token, or
 * null when it does not call `gh`. Names the prompt variables that hold what
 * the call reads.
 */
export function ghNotAvailable(command: string): string | null {
  const call = CALLS_GH.exec(command);
  if (call === null) return null;
  const variables = Object.entries<GitHubVariable>(GITHUB_VARIABLES);
  const fitting = variables.filter(([, { insteadOf }]) => insteadOf === `gh ${call[1]}`);
  const names = (fitting.length > 0 ? fitting : variables).map(([name]) => name);
  return (
    `The shell block calls \`gh\`, and shell blocks in a tenant's own container get no GitHub ` +
    `token. The engine reads GitHub for the prompt: replace the block with ` +
    `${names.map((name) => `{{${name}}}`).join(" or ")}.`
  );
}

function once<T>(read: () => T): () => T {
  let held: { value: T } | null = null;
  return () => (held ??= { value: read() }).value;
}

/**
 * `args` plus the GitHub variables `template` names. A variable the template
 * leaves out costs no read, and one `args` already sets keeps that value. A
 * variable whose `ISSUE_NUMBER` or `PR_NUMBER` is missing from `args` stays
 * unset, so rendering reports it as having no value.
 *
 * Throws when a shell block names one of these variables: anyone who can edit
 * the issue would choose what that shell runs.
 */
export function withGitHubPromptArgs(
  template: string,
  args: PromptArgs,
  github: PromptGitHub,
): PromptArgs {
  const named = placeholdersIn(template);
  const inShell = new Set(shellBlocksIn(template).flatMap((block) => [...placeholdersIn(block)]));
  const reads: PromptReads = {
    issue: once(() => github.issueText(Number(args["ISSUE_NUMBER"]))),
    pr: once(() => github.prText(asPrNumber(Number(args["PR_NUMBER"])))),
    github,
  };
  const filled: PromptArgs = { ...args };
  for (const [name, variable] of Object.entries<GitHubVariable>(GITHUB_VARIABLES)) {
    if (!named.has(name) || args[name] !== undefined) continue;
    if (inShell.has(name)) {
      throw new Error(
        `A prompt shell block names {{${name}}}. That is text from GitHub, and a shell could run ` +
          `it. Put {{${name}}} outside the shell block.`,
      );
    }
    if (variable.needs !== undefined && args[variable.needs] === undefined) continue;
    filled[name] = variable.read(reads);
  }
  return filled;
}
