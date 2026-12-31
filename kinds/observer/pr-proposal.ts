import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { SKILL_LOCK_FILE } from "../../src/skill-lock.ts";
import type { KindCheckout, WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { BENCH_LABEL } from "../bench/label.ts";
import type { EditAttemptNote } from "./body.ts";
import {
  ALLOWLIST_TEXT,
  checkEdit,
  GOVERNING_CONFIG,
  PROMPTS_DIR,
  vendoredSkills,
} from "./edit.ts";
import { CATEGORY_TEXT, type Finding } from "./findings.ts";
import { unitGit, type UnitGit } from "./unit-git.ts";

/** The edit run's prompt, an absolute path into the engine checkout. */
export const EDIT_PROMPT_FILE = join(import.meta.dirname, "edit-prompt.md");

export type EditOutcome =
  | { action: "pr"; number: number; branch: string }
  | { action: "issue"; attempt: EditAttemptNote };

/**
 * What every PR the observer does not label adds to its body (#989): the
 * allowlist holds only prompts, the governing config, `AGENTS.md` and skills,
 * and a bench measures all of them. A bench spends tokens, so without the
 * `bench` option a person decides whether to add the label.
 */
export const BENCH_HINT =
  `To measure this change before merging, add the \`${BENCH_LABEL}\` label. A deployment ` +
  "that runs the `bench` kind then replays its suite with this PR's prompts, settings, " +
  "`AGENTS.md` and skills beside the default branch's, and comments the comparison here.\n";

/** What a PR says in place of {@link BENCH_HINT} when the observer adds the label itself (#1171). */
export const BENCH_REQUESTED =
  "The observer requested a bench of this change. The `bench` kind replays its suite with " +
  "this PR's prompts, settings, `AGENTS.md` and skills beside the default branch's, and " +
  `posts the comparison here as a comment. Adding the \`${BENCH_LABEL}\` label again ` +
  "runs another bench.\n";

function filesUnder(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

async function trackedFactoryPaths(git: UnitGit, commit: string): Promise<ReadonlySet<string>> {
  const listed = await git([
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    commit,
    "--",
    GOVERNING_CONFIG,
    PROMPTS_DIR,
  ]);
  return new Set(listed.split("\0").filter((path) => path !== ""));
}

async function seedGoverningFiles(opts: {
  files: WorkKindRunCtx["execution"]["files"];
  tree: string;
  tracked: ReadonlySet<string>;
  runtimeRoot: string;
}): Promise<string[]> {
  const { files, tree, tracked, runtimeRoot } = opts;
  const candidates = [
    GOVERNING_CONFIG,
    ...filesUnder(join(runtimeRoot, PROMPTS_DIR)).map((file) => `${PROMPTS_DIR}/${file}`),
  ];
  const seeded: string[] = [];
  for (const path of candidates) {
    const source = join(runtimeRoot, path);
    const target = join(tree, path);
    if (!existsSync(source) || tracked.has(path)) continue;
    if ((await files.read(target)) !== null) continue;
    await files.write(target, readFileSync(source));
    seeded.push(path);
  }
  return seeded;
}

function findingText(finding: Finding): string {
  return [
    `# ${finding.title}`,
    "",
    `Category: ${CATEGORY_TEXT[finding.category]}`,
    `Target: ${finding.target}`,
    "",
    "## What keeps going wrong",
    "",
    finding.problem === "" ? finding.title : finding.problem,
    "",
    "## Suggested fix",
    "",
    finding.fix === "" ? "(none given)" : finding.fix,
    "",
  ].join("\n");
}

/**
 * Make one proposal's edit and turn it into a PR or an issue's account of the
 * attempt, in a fresh checkout of the default branch.
 */
export async function proposeByPr(opts: ProposalOptions): Promise<EditOutcome> {
  return await opts.ctx.agent.withCheckout((checkout) => proposeInCheckout(checkout, opts));
}

type ProposalOptions = {
  ctx: WorkKindRunCtx;
  finding: Finding;
  slot: number;
  branch: string;
  title: string;
  commitSubject: string;
  body: string;
  runtimeRoot: string;
  evidence: string;
  requestsBench: boolean;
};

async function proposeInCheckout(
  checkout: KindCheckout,
  opts: ProposalOptions,
): Promise<EditOutcome> {
  const { ctx, finding } = opts;
  const { files } = ctx.execution;
  const git = unitGit(ctx.execution, checkout.dir);
  const base = (await git(["rev-parse", "HEAD"])).trim();
  const tracked = await trackedFactoryPaths(git, base);
  const seeded = await seedGoverningFiles({
    files,
    tree: checkout.dir,
    tracked,
    runtimeRoot: opts.runtimeRoot,
  });
  if (seeded.length > 0) {
    await git(["add", "--force", "--", ...seeded]);
    await git(["commit", "--quiet", "--no-verify", "-m", "observer: governing files, untracked"]);
  }
  const start = (await git(["rev-parse", "HEAD"])).trim();

  let lockText: string | null = null;
  try {
    lockText = await git(["show", `${base}:${SKILL_LOCK_FILE}`]);
  } catch {
    lockText = null;
  }
  const vendored = vendoredSkills(lockText);

  const findingFile = join(ctx.workspace.scratch, `finding-${opts.slot}.md`);
  await files.write(findingFile, `${findingText(finding)}\n## Evidence\n\n${opts.evidence}\n`);
  await ctx.agent.run({
    worktreeDir: checkout.dir,
    promptFile: EDIT_PROMPT_FILE,
    promptArgs: {
      FINDING_FILE: findingFile,
      FINDING_CATEGORY: finding.category,
      FINDING_TARGET: finding.target,
      ALLOWED_PATHS: ALLOWLIST_TEXT.map((line) => `- ${line}`).join("\n"),
      VENDORED_SKILLS:
        vendored === null
          ? `every skill under the skills directory, because \`${SKILL_LOCK_FILE}\` does not parse`
          : vendored.size === 0
            ? "(none)"
            : [...vendored].map((name) => `\`${name}\``).join(", "),
      SEEDED_PATHS: seeded.length === 0 ? "(none)" : seeded.map((path) => `\`${path}\``).join(", "),
    },
  });

  await git(["reset", "--quiet", "--soft", start]);
  await git(["add", "--all"]);
  const changed = (await git(["diff", "--cached", "--name-only", "--no-renames", "-z", start]))
    .split("\0")
    .filter((path) => path !== "");
  const verdict = checkEdit(changed, { vendored, tracked: (path) => tracked.has(path) });
  if (verdict.action === "issue") {
    if (verdict.reason === "empty") return { action: "issue", attempt: { reason: "empty" } };
    if (verdict.reason === "outside") {
      return {
        action: "issue",
        attempt: { reason: "outside", changed: verdict.changed, outside: verdict.outside },
      };
    }
    const diff = await git(["diff", "--cached", "--no-renames", start]);
    return {
      action: "issue",
      attempt: { reason: "untracked", untracked: verdict.untracked, diff },
    };
  }

  await git(["reset", "--quiet", "--soft", base]);
  if (seeded.length > 0) await git(["reset", "--quiet", "--", ...seeded]);
  await git(["commit", "--quiet", "--no-verify", "-m", opts.commitSubject]);
  await checkout.push(opts.branch);
  const number = ctx.github.createPullRequest({
    head: opts.branch,
    base: ctx.config.defaultBranch,
    title: opts.title,
    body: `${opts.body}\n${opts.requestsBench ? BENCH_REQUESTED : BENCH_HINT}`,
  });
  return { action: "pr", number, branch: opts.branch };
}
