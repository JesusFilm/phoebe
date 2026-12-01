import type { Issue, PhoebeUserConfig, WorkKindDefinition } from "phoebe-agent";

const DOCS_LABEL = "docs-wanted";

type DocsRequest = {
  ref: string;
  github: { objectType: "issue"; id: number };
  issue: Issue;
};

const docsRequestKind = {
  name: "docs-request",
  oneShotEligible: true,
  promptFile: "prompts/docs-request-prompt.md",
  workspace: "worktree",
  report: {
    noun: `${DOCS_LABEL} issue(s)`,
    describe: (unit) => `docs request #${unit.issue.number}`,
  },
  async fetch(ctx) {
    const issues = ctx.github.listLabeledIssues(DOCS_LABEL);
    ctx.cycle.registerIssues(issues);
    return issues;
  },
  select(issues) {
    const pick = issues[0] ?? null;
    return {
      unit: pick
        ? {
            ref: `issue:${pick.number}`,
            github: { objectType: "issue", id: pick.number },
            issue: pick,
          }
        : null,
      skipped: [],
      total: issues.length,
    };
  },
  async run(unit, ctx) {
    await ctx.agent.issueWorkflow({
      issueNumber: unit.issue.number,
      issueTitle: unit.issue.title,
      worktreeBase: `origin/${ctx.config.defaultBranch}`,
      stacked: false,
    });
  },
} satisfies WorkKindDefinition<Issue[], DocsRequest>;

const config: PhoebeUserConfig = {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",

  engine: { source: "github", ref: "v0.1.0" },

  pipelines: {
    work: {
      order: ["conflicts", "issues", "stale-pr-nudger", "docs-request"],

      kinds: {
        "stale-pr-nudger": {
          path: "./kinds/stale-pr-nudger.ts",
          staleDays: 7,
          effort: "low",
        },
        "docs-request": docsRequestKind,
      },
    },
  },
};

export default config;
