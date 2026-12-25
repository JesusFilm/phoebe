import { createGhExecutor, type GhExecutor } from "../../src/github-client.ts";
import { addUnitLabelCreatingIfMissing } from "../../src/labels.ts";
import { asPrNumber } from "../../src/branded.ts";
import type { WorkKindCtx } from "../../src/work-kinds/definition.ts";
import type { SourcePr } from "./plan.ts";

export type SkillPrs = {
  /** Every PR, open or not, whose head is `branch`, newest first. */
  list(branch: string): SourcePr[];
  comments(pr: number): string[];
  create(opts: {
    branch: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): number;
  edit(pr: number, opts: { title: string; body: string }): void;
  markDraft(pr: number): void;
  comment(pr: number, body: string): void;
  addLabel(pr: number, label: string): void;
};

type PrRow = { number: number; state: string; body: string | null; isDraft: boolean };

/** The real seam: `gh` with the kind's env, against the tenant's repository. */
export function ghSkillPrs(ctx: Pick<WorkKindCtx, "config" | "env" | "github" | "log">): SkillPrs {
  const exec: GhExecutor = createGhExecutor({ ...ctx.env });
  const repo = ["-R", ctx.config.repoSlug];
  return {
    list: (branch) => {
      const rows = JSON.parse(
        exec([
          "pr",
          "list",
          ...repo,
          "--head",
          branch,
          "--state",
          "all",
          "--limit",
          "100",
          "--json",
          "number,state,body,isDraft",
        ]),
      ) as PrRow[];
      return rows.map((row) => ({
        number: row.number,
        state: row.state === "OPEN" ? "open" : row.state === "MERGED" ? "merged" : "closed",
        body: row.body ?? "",
        isDraft: row.isDraft,
      }));
    },
    comments: (pr) => ctx.github.prCommentBodies(asPrNumber(pr)),
    create: ({ branch, ...opts }) => ctx.github.createPullRequest({ head: branch, ...opts }),
    edit: (pr, { title, body }) => {
      ctx.github.retitlePr(asPrNumber(pr), title);
      ctx.github.updatePrBody(asPrNumber(pr), body);
    },
    markDraft: (pr) => {
      exec(["pr", "ready", String(pr), ...repo, "--undo"]);
    },
    comment: (pr, body) => {
      exec(["pr", "comment", String(pr), ...repo, "--body-file", "-"], { input: body });
    },
    addLabel: (pr, label) => {
      addUnitLabelCreatingIfMissing(
        ctx.github,
        { objectType: "pr", id: pr },
        { name: label, description: "Added by the skill-updates kind" },
        ctx.log,
      );
    },
  };
}
