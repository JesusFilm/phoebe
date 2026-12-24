import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { defaultGit } from "./git-model.ts";
import { changedGuidance, isGuidancePath } from "./guidance.ts";

const GUIDANCE = [
  ".agents/skills/tdd/SKILL.md",
  ".claude/skills/x/SKILL.md",
  "AGENTS.md",
  "apps/web/AGENTS.md",
  "skills-lock.json",
];

const NOT_GUIDANCE = [
  ".agents/skills-old/x.md",
  "CLAUDE.md",
  "apps/CLAUDE.md",
  "apps/skills-lock.json",
  "docs/NOT-AGENTS.md",
  "prompts/issues-prompt.md",
  "src/AGENTS.md.ts",
];

test("guidance is AGENTS.md at any depth, the skills directories and the skill lock", () => {
  expect([...GUIDANCE, ...NOT_GUIDANCE].filter(isGuidancePath)).toEqual(GUIDANCE);
  expect(isGuidancePath(".claude/skills")).toBe(true);
});

test("a diff between two commits lists the same paths as guidance", () => {
  const repo = mkdtempSync(join(tmpdir(), "phoebe-guidance-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=F",
        "-c",
        "user.email=f@example.invalid",
        "-c",
        "commit.gpgSign=false",
      ].concat(args),
      { cwd: repo, encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "empty");
    for (const path of [...GUIDANCE, ...NOT_GUIDANCE]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), `${path}\n`);
    }
    git("add", "--all", "--force");
    git("commit", "-q", "-m", "files");
    expect(
      changedGuidance({ git: defaultGit, repoDir: repo, from: "HEAD~1", to: "HEAD" }).sort(),
    ).toEqual(GUIDANCE);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
