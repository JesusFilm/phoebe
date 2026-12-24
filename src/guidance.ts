import { rmSync } from "node:fs";
import type { GitRunner } from "./git-model.ts";
import { SKILL_LOCK_FILE, SKILLS_DIR } from "./skill-lock.ts";

const AGENTS_FILE = "AGENTS.md";
const GUIDANCE_ROOTS = [SKILLS_DIR, ".claude/skills", SKILL_LOCK_FILE] as const;

const GUIDANCE_PATHSPECS = [
  `:(glob)**/${AGENTS_FILE}`,
  ...GUIDANCE_ROOTS.map((root) => `:(literal)${root}`),
];

/**
 * Whether a repository path is guidance: `AGENTS.md` at any depth, the skills
 * directories and everything under them, and the skill lock. A skills
 * directory counts itself, since a repository can track it as a symlink.
 */
export function isGuidancePath(path: string): boolean {
  return (
    path === AGENTS_FILE ||
    path.endsWith(`/${AGENTS_FILE}`) ||
    GUIDANCE_ROOTS.some((root) => path === root || path.startsWith(`${root}/`))
  );
}

/** The guidance paths that differ between two commits of `repoDir`. */
export function changedGuidance(opts: {
  git: GitRunner;
  repoDir: string;
  from: string;
  to: string;
}): string[] {
  return opts
    .git(
      [
        "diff-tree",
        "-r",
        "--name-only",
        "--no-renames",
        "-z",
        opts.from,
        opts.to,
        "--",
        ...GUIDANCE_PATHSPECS,
      ],
      { cwd: opts.repoDir, stdio: "pipe" },
    )
    .split("\0")
    .filter((path) => path !== "");
}

/**
 * Make the guidance in `repo` match `source`, a commit of the hub clone, and
 * commit it onto `repo`'s HEAD, which must be a clean checkout of `base`.
 * Returns the new commit. Only file contents leave the hub, as a patch, so
 * `repo` never holds `source` itself or its history. It commits even when
 * nothing differs, so every contender's repository has the same shape.
 */
export function carryGuidance(opts: {
  git: GitRunner;
  hub: string;
  repo: string;
  base: string;
  source: string;
  identity: { name: string; email: string };
}): string {
  const { git, hub, repo, base, source, identity } = opts;
  if (changedGuidance({ git, repoDir: hub, from: base, to: source }).length > 0) {
    const patch = `${repo}.guidance.patch`;
    try {
      git(
        [
          "diff-tree",
          "-r",
          "-p",
          "--binary",
          "--full-index",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          `--output=${patch}`,
          base,
          source,
          "--",
          ...GUIDANCE_PATHSPECS,
        ],
        { cwd: hub, stdio: "pipe" },
      );
      git(["apply", "--index", "--whitespace=nowarn", patch], { cwd: repo, stdio: "pipe" });
    } finally {
      rmSync(patch, { force: true });
    }
  }
  const tree = git(["write-tree"], { cwd: repo, stdio: "pipe" }).trim();
  const commit = git(
    [
      "-c",
      `user.name=${identity.name}`,
      "-c",
      `user.email=${identity.email}`,
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      "Update AGENTS.md and skills",
    ],
    { cwd: repo, stdio: "pipe" },
  ).trim();
  git(["update-ref", "HEAD", commit], { cwd: repo, stdio: "pipe" });
  return commit;
}
