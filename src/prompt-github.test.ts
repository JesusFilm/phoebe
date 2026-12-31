import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  ghNotAvailable,
  GITHUB_PROMPT_VARIABLES,
  withGitHubPromptArgs,
  type PromptGitHub,
} from "./prompt-github.ts";
import { renderPrompt } from "./prompt.ts";

const MARKER = "<!-- phoebe-dependencies bundle=npm%3Aprod fingerprint=0123456789ab -->";

function fakeGitHub(body = "It breaks.") {
  const reads: string[] = [];
  const github: PromptGitHub = {
    issueText: (number) => {
      reads.push(`issue ${number}`);
      return {
        number,
        title: "Fix it",
        body,
        labels: ["bug", "processing"],
        comments: ["first", "second"],
      };
    },
    prText: (number) => {
      reads.push(`pr ${number}`);
      return {
        number,
        title: "Phoebe: fix it",
        body: "Closes #7",
        headRefName: "phoebe/issue-7",
        baseRefName: "main",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      };
    },
    recentPhoebePrs: (limit) => {
      reads.push(`recent ${limit}`);
      return [
        { number: 9, title: "Phoebe: b" },
        { number: 8, title: "Phoebe: a" },
      ];
    },
    listLabeledIssues: (label) => {
      reads.push(`issues ${label}`);
      return [{ number: 3, title: "Map", body: "long", labels: [label], createdAt: "" }];
    },
  };
  return { github, reads };
}

const noShell = (): never => {
  throw new Error("no shell block should run");
};

async function render(template: string, args: Record<string, string>, github: PromptGitHub) {
  return await renderPrompt(template, withGitHubPromptArgs(template, args, github), noShell);
}

describe("withGitHubPromptArgs", () => {
  test("ISSUE_JSON holds the body, label names and comments", async () => {
    const { github } = fakeGitHub();
    const out = await render("{{ISSUE_JSON}}", { ISSUE_NUMBER: "7" }, github);
    expect(JSON.parse(out)).toEqual({
      number: 7,
      title: "Fix it",
      body: "It breaks.",
      labels: ["bug", "processing"],
      comments: ["first", "second"],
    });
  });

  test("PR_JSON holds the branches and merge state", async () => {
    const { github } = fakeGitHub();
    const out = await render("{{PR_JSON}}", { PR_NUMBER: "12" }, github);
    expect(JSON.parse(out)).toMatchObject({
      number: 12,
      body: "Closes #7",
      headRefName: "phoebe/issue-7",
      baseRefName: "main",
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    });
  });

  test("the lists render as the gh calls printed them", async () => {
    const { github, reads } = fakeGitHub();
    const out = await render("{{RECENT_PHOEBE_PRS}}\n{{WAYFINDER_MAPS}}", {}, github);
    expect(out).toBe('#9 Phoebe: b\n#8 Phoebe: a\n[{"number":3,"title":"Map"}]');
    expect(reads).toEqual(["recent 10", "issues wayfinder:map"]);
  });

  test("DEPENDENCY_MARKER is the body's last marker, or says there is none", async () => {
    const args = { ISSUE_NUMBER: "7" };
    const marked = fakeGitHub(`<!-- phoebe-dependencies bundle=old -->\n${MARKER}`);
    expect(await render("{{DEPENDENCY_MARKER}}", args, marked.github)).toBe(MARKER);
    expect(await render("{{DEPENDENCY_MARKER}}", args, fakeGitHub().github)).toBe(
      "(no marker found)",
    );
  });

  test("reads only what the template names, and the issue once", () => {
    const { github, reads } = fakeGitHub();
    const args = { ISSUE_NUMBER: "7", PR_NUMBER: "12" };
    expect(withGitHubPromptArgs("Work #{{ISSUE_NUMBER}}.", args, github)).toEqual(args);
    expect(reads).toEqual([]);
    withGitHubPromptArgs("{{ISSUE_JSON}} {{ DEPENDENCY_MARKER }}", args, github);
    expect(reads).toEqual(["issue 7"]);
  });

  test("a value the caller set wins, with no read", () => {
    const { github, reads } = fakeGitHub();
    const args = { ISSUE_NUMBER: "7", ISSUE_JSON: "mine" };
    expect(withGitHubPromptArgs("{{ISSUE_JSON}}", args, github)).toEqual(args);
    expect(reads).toEqual([]);
  });

  test("without the number it needs, a variable has no value", async () => {
    const { github } = fakeGitHub();
    await expect(render("{{ISSUE_JSON}}", {}, github)).rejects.toThrow(/ISSUE_JSON.*no value/);
  });

  test("a shell block in an issue's text is never run", async () => {
    const { github } = fakeGitHub("!`rm -rf /` and !\x01`rm -rf /` {{READY_COMMAND}}");
    const out = await render("{{ISSUE_JSON}}", { ISSUE_NUMBER: "7" }, github);
    expect(out).toContain("!`rm -rf /`");
    expect(out).toContain("{{READY_COMMAND}}");
  });

  test.each(GITHUB_PROMPT_VARIABLES)("a shell block may not name %s", (name) => {
    const { github, reads } = fakeGitHub();
    const args = { ISSUE_NUMBER: "7", PR_NUMBER: "12" };
    expect(() => withGitHubPromptArgs(`!\`echo '{{${name}}}'\``, args, github)).toThrow(
      `names {{${name}}}`,
    );
    expect(reads).toEqual([]);
  });

  test("the docs list every variable", () => {
    const docs = readFileSync(join(import.meta.dirname, "..", "docs", "configuration.md"), "utf8");
    for (const name of GITHUB_PROMPT_VARIABLES) expect(docs).toContain(`| \`{{${name}}}\``);
  });
});

describe("a shell block that calls gh without a token (#1312)", () => {
  test.each([
    ["gh issue view 7 --json body", "{{ISSUE_JSON}}"],
    ["gh --repo acme/widget pr view 70 | jq .title", "{{PR_JSON}}"],
    ["GH_PAGER= gh api user", "{{WAYFINDER_MAPS}}"],
  ])("%s is answered with %s", (command, variable) => {
    expect(ghNotAvailable(command)).toContain(variable);
  });

  test.each(["git log --oneline", "cat docs/gh.md", "./gh issue view 7", "echo weigh this"])(
    "%s does not call it",
    (command) => {
      expect(ghNotAvailable(command)).toBeNull();
    },
  );
});
