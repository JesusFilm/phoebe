import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { SKILL_LOCK_FILE } from "../../src/skill-lock.ts";
import type { WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { git, originSha } from "../skill-updates/upstream.ts";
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

function tracked(tree: string, commit: string, path: string): boolean {
  try {
    git(["cat-file", "-e", `${commit}:${path}`], tree);
    return true;
  } catch {
    return false;
  }
}

function seedGoverningFiles(tree: string, base: string, runtimeRoot: string): string[] {
  const candidates = [
    GOVERNING_CONFIG,
    ...filesUnder(join(runtimeRoot, PROMPTS_DIR)).map((file) => `${PROMPTS_DIR}/${file}`),
  ];
  const seeded: string[] = [];
  for (const path of candidates) {
    const source = join(runtimeRoot, path);
    if (!existsSync(source) || tracked(tree, base, path) || existsSync(join(tree, path))) continue;
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    cpSync(source, join(tree, path));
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

function removeEditTree(tree: string, repoDir: string, log: (line: string) => void): void {
  try {
    git(["worktree", "remove", "--force", tree], repoDir);
    return;
  } catch {
    log(`\`git worktree remove\` failed on ${tree}, so its directory is deleted instead.`);
  }
  try {
    rmSync(tree, { recursive: true, force: true });
    git(["worktree", "prune"], repoDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`could not clean up the edit worktree at ${tree}. ${reason}`);
  }
}

/**
 * Make one proposal's edit and turn it into a PR or an issue's account of the
 * attempt. The worktree is detached at the default branch and always removed.
 */
export async function proposeByPr(opts: {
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
}): Promise<EditOutcome> {
  const { ctx, finding } = opts;
  const repoDir = ctx.config.paths.repoDir;
  const defaultBranch = ctx.config.defaultBranch;
  const scratch = ctx.workspace.scratch;
  const tree = join(scratch, `edit-${opts.slot}`);
  ctx.origin.fetch();
  git(["worktree", "add", "--quiet", "--detach", tree, `origin/${defaultBranch}`], repoDir);
  try {
    const base = git(["rev-parse", "HEAD"], tree).trim();
    const seeded = seedGoverningFiles(tree, base, opts.runtimeRoot);
    if (seeded.length > 0) {
      git(["add", "--force", "--", ...seeded], tree);
      git(["commit", "--quiet", "--no-verify", "-m", "observer: governing files, untracked"], tree);
    }
    const start = git(["rev-parse", "HEAD"], tree).trim();

    let lockText: string | null = null;
    try {
      lockText = git(["show", `${base}:${SKILL_LOCK_FILE}`], tree);
    } catch {
      lockText = null;
    }
    const vendored = vendoredSkills(lockText);

    const findingFile = join(scratch, `finding-${opts.slot}.md`);
    writeFileSync(findingFile, `${findingText(finding)}\n## Evidence\n\n${opts.evidence}\n`);
    await ctx.agent.run({
      worktreeDir: tree,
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
        SEEDED_PATHS:
          seeded.length === 0 ? "(none)" : seeded.map((path) => `\`${path}\``).join(", "),
      },
    });

    git(["reset", "--quiet", "--soft", start], tree);
    git(["add", "--all"], tree);
    const changed = git(["diff", "--cached", "--name-only", "--no-renames", "-z", start], tree)
      .split("\0")
      .filter((path) => path !== "");
    const verdict = checkEdit(changed, {
      vendored,
      tracked: (path) => tracked(tree, base, path),
    });
    if (verdict.action === "issue") {
      if (verdict.reason === "empty") return { action: "issue", attempt: { reason: "empty" } };
      if (verdict.reason === "outside") {
        return {
          action: "issue",
          attempt: { reason: "outside", changed: verdict.changed, outside: verdict.outside },
        };
      }
      const diff = git(["diff", "--cached", "--no-renames", start], tree);
      return {
        action: "issue",
        attempt: { reason: "untracked", untracked: verdict.untracked, diff },
      };
    }

    git(["reset", "--quiet", "--soft", base], tree);
    if (seeded.length > 0) git(["reset", "--quiet", "--", ...seeded], tree);
    git(["commit", "--quiet", "--no-verify", "-m", opts.commitSubject], tree);
    ctx.origin.fetch();
    const expected = originSha(repoDir, opts.branch) ?? "";
    git(
      [
        "push",
        "--quiet",
        `--force-with-lease=refs/heads/${opts.branch}:${expected}`,
        "origin",
        `HEAD:refs/heads/${opts.branch}`,
      ],
      tree,
    );
    const number = ctx.github.createPullRequest({
      head: opts.branch,
      base: defaultBranch,
      title: opts.title,
      body: `${opts.body}\n${opts.requestsBench ? BENCH_REQUESTED : BENCH_HINT}`,
    });
    return { action: "pr", number, branch: opts.branch };
  } finally {
    removeEditTree(tree, repoDir, (line) => ctx.log(line));
  }
}
