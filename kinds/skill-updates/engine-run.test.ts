import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { resolveConfig } from "../../src/config-schema.ts";
import { gitSubcommand } from "../../src/git-auth.ts";
import {
  clonesLeftIn,
  git,
  HARNESS_BACKENDS,
  leakedIntoClones,
  work,
  world,
  type Turn,
} from "../../src/issue-run-harness.ts";
import { derivePaths } from "../../src/paths.ts";
import { hashSkillFolder, verifySkills } from "../../src/skill-lock.ts";
import { createSkillUpdatesKind } from "./index.ts";
import { resolveSkillUpdatesOptions } from "./options.ts";

const BRANCH = "phoebe/skill-updates/acme-skills";
const SKILL = "skills/alpha/SKILL.md";

test.each(HARNESS_BACKENDS)(
  "on the %s backend the engine reads upstream and pushes, and the unit does the rest without a token",
  async (backend) => {
    const w = world();
    const { repoDir } = derivePaths("acme/widget", w.root);
    const upstream = join(w.root, "upstream");
    mkdirSync(join(upstream, "skills/alpha"), { recursive: true });
    git(upstream, "init", "--quiet", "--initial-branch=main");
    const release = (text: string, tag: string): void => {
      writeFileSync(join(upstream, SKILL), text);
      git(upstream, "add", "-A");
      git(upstream, "commit", "--quiet", "-m", tag);
      git(upstream, "tag", tag);
    };
    release("# alpha\nv1\n", "v1.0.0");
    const vendored = join(repoDir, ".agents/skills/alpha");
    cpSync(join(upstream, "skills/alpha"), vendored, { recursive: true });
    const alpha = {
      source: "acme/skills",
      ref: "v1.0.0",
      sourceType: "github",
      skillPath: SKILL,
      computedHash: await hashSkillFolder(vendored),
    };
    const lock = JSON.stringify({ version: 2, skills: { alpha } });
    writeFileSync(join(repoDir, "skills-lock.json"), lock);
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "--quiet", "-m", "vendor alpha");
    git(repoDir, "push", "--quiet", "origin", "HEAD:main");
    release("# alpha\nv2\n", "v1.1.0");

    const opened: { branch: string; body: string }[] = [];
    const unused = (): never => {
      throw new Error("not in this test");
    };
    const config = resolveConfig(
      {
        repoSlug: "acme/widget",
        repoUrl: w.origin,
        installCommand: "true",
        checkCommand: "true",
        testCommand: "true",
        pipelines: { skills: { kinds: { "skill-updates": { path: "./custom.ts" } } } },
      },
      { dataBase: w.root },
    );
    const options = resolveSkillUpdatesOptions({}, "kinds.skill-updates");
    const custom = createSkillUpdatesKind(config, options, {
      sourceUrl: () => `file://${upstream}`,
      prs: () => ({
        list: () => [],
        create: (pr) => opened.push(pr),
        comments: unused,
        edit: unused,
        markDraft: unused,
        comment: unused,
        addLabel: unused,
      }),
    });
    writeFileSync(join(w.root, "issue.md"), "SUMMARY {{SUMMARY_FILE}}");
    const summarize: Turn = (run) => {
      const file = /SUMMARY (\S+)/.exec(run.prompt)![1]!;
      writeFileSync(file, "- `alpha`: now says v2.\n");
      writeFileSync(join(run.cwd, "app.ts"), "export const a = 2;\n");
    };
    const done = await work(w, [summarize], { backend, custom });
    const { record, units, runs, engineGit } = done;

    expect(record).toMatchObject({ outcome: "completed", detail: null });
    expect(opened).toMatchObject([
      { branch: BRANCH, body: expect.stringContaining("now says v2") },
    ]);
    expect(git(w.origin, "log", "--format=%s", `main..${BRANCH}`).split("\n")).toEqual([
      "Phoebe: fix references to the acme/skills skills",
      "Phoebe: update acme/skills skills to v1.1.0",
    ]);
    const pushed = join(w.root, "pushed");
    git(w.root, "clone", "--quiet", "--branch", BRANCH, w.origin, pushed);
    expect(await verifySkills(pushed)).toMatchObject([{ name: "alpha", status: "matching" }]);

    const checkout = runs[0]!.cwd;
    expect(existsSync(checkout)).toBe(false);
    const inUnit = units
      .flatMap(({ commands }) => commands)
      .filter(({ file }) => file !== runs[0]!.file);
    expect(new Set(inUnit.map(({ cwd }) => cwd))).toEqual(new Set([checkout]));
    for (const { args, env } of inUnit) {
      expect(env).not.toHaveProperty("GH_TOKEN");
      expect(args).not.toContain("push");
      expect(args.join(" ")).not.toContain(upstream);
    }
    const pushes = engineGit.filter(({ args }) => gitSubcommand(args) === "push");
    expect(pushes.map(({ cwd }) => cwd)).toEqual([repoDir]);
    if (backend === "runner") {
      expect(leakedIntoClones(done)).toEqual([]);
      expect(await clonesLeftIn(w)).toEqual([]);
    }
  },
);
