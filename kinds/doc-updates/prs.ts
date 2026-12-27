import { asPrNumber } from "../../src/branded.ts";
import { createGhExecutor, type GhExecutor } from "../../src/github-client.ts";
import { addUnitLabelCreatingIfMissing } from "../../src/labels.ts";
import type { WorkKindCtx } from "../../src/work-kinds/definition.ts";

/** A pull request from a branch of this repository under one prefix. */
export type BranchPull = {
  number: number;
  state: "open" | "closed" | "merged";
  branch: string;
  body: string;
  /** The commit it landed as, once merged. */
  mergeCommit: string | null;
};

export type DocPrs = {
  /** The open pull requests whose head starts with `prefix`, newest first. */
  open(prefix: string): BranchPull[];
  /** The newest pull requests in any state whose head starts with `prefix`, newest first. */
  all(prefix: string): BranchPull[];
  isOpen(pr: number): boolean;
  body(pr: number): string;
  create(opts: { branch: string; base: string; title: string; body: string }): number;
  editBody(pr: number, body: string): void;
  addLabel(pr: number, label: string): void;
};

type Row = {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefName: string;
  body: string | null;
  isCrossRepository: boolean;
  mergeCommit: { oid: string } | null;
};

/** The real seam: `gh` with the kind's env, against the tenant's repository. */
export function ghDocPrs(
  ctx: Pick<WorkKindCtx, "config" | "env" | "github" | "log">,
  exec: GhExecutor = createGhExecutor({ ...ctx.env }),
): DocPrs {
  const list = (prefix: string, filter: readonly string[]): BranchPull[] => {
    const rows = JSON.parse(
      exec([
        "pr",
        "list",
        "-R",
        ctx.config.repoSlug,
        ...filter,
        "--json",
        "number,state,headRefName,body,isCrossRepository,mergeCommit",
      ]),
    ) as Row[];
    return rows
      .filter((row) => !row.isCrossRepository && row.headRefName.startsWith(prefix))
      .sort((a, b) => b.number - a.number)
      .map((row) => ({
        number: row.number,
        state: row.state === "OPEN" ? "open" : row.state === "MERGED" ? "merged" : "closed",
        branch: row.headRefName,
        body: row.body ?? "",
        mergeCommit: row.mergeCommit?.oid ?? null,
      }));
  };
  return {
    open: (prefix) => list(prefix, ["--state", "open", "--limit", "1000"]),
    all: (prefix) =>
      list(prefix, [
        "--state",
        "all",
        "--search",
        `head:${prefix} sort:created-desc`,
        "--limit",
        "100",
      ]),
    isOpen: (pr) => ctx.github.observedPrs([pr])[0]?.state === "open",
    body: (pr) => ctx.github.prBody(asPrNumber(pr)),
    create: ({ branch, ...opts }) => ctx.github.createPullRequest({ head: branch, ...opts }),
    editBody: (pr, body) => ctx.github.updatePrBody(asPrNumber(pr), body),
    addLabel: (pr, label) =>
      addUnitLabelCreatingIfMissing(
        ctx.github,
        { objectType: "pr", id: pr },
        { name: label, description: "Added by the doc-updates kind" },
        ctx.log,
      ),
  };
}
