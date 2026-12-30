import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { startLocalProcess } from "./local-backend.ts";
import {
  ANGULAR_TYPES,
  cachedTitleConvention,
  commitlintTitle,
  commitSubject,
  CONVENTIONAL_TYPES,
  conventionalHeader,
  dependencyGroupOf,
  discoverTitleConvention,
  FREE_TITLES,
  intentFromTitle,
  prTitle,
  retitleFor,
  titleProblems,
  titlePromptArgs,
  worktreeFiles,
  type ConventionalTitles,
  type RepoFiles,
} from "./pr-title.ts";

function filesOf(tree: Record<string, string>): RepoFiles {
  return {
    list: (dir) => {
      const prefix = dir === "" ? "" : `${dir}/`;
      return [
        ...new Set(
          Object.keys(tree)
            .filter((path) => path.startsWith(prefix))
            .map((path) => path.slice(prefix.length).split("/")[0]!),
        ),
      ];
    },
    read: (path) => tree[path] ?? null,
  };
}

const noTitles = () => [];

function conventional(overrides: Partial<ConventionalTitles> = {}): ConventionalTitles {
  return {
    style: "conventional",
    sources: ["commitlint.config.js"],
    types: CONVENTIONAL_TYPES,
    scopes: null,
    scopeRequired: false,
    maxLength: 100,
    lowercaseSubject: true,
    commitsLinted: false,
    commitlint: true,
    ...overrides,
  };
}

const CORE_TREE = {
  "commitlint.config.js": "module.exports = {\n  extends: ['@vidavidorra/commitlint-config']\n}\n",
  "dangerfile.ts":
    "const report = await lintPrTitle(`${danger.github.pr.title} #(${danger.github.pr.number})`)\n" +
    "import lint from '@commitlint/lint'\n",
  "package.json": JSON.stringify({ name: "core" }),
  ".github/workflows/danger.yml": "jobs:\n  danger:\n    steps:\n      - run: npx danger ci\n",
};

describe("discoverTitleConvention", () => {
  test("a commitlint config extending a shared preset is config-conventional, checked by Danger", () => {
    expect(discoverTitleConvention(filesOf(CORE_TREE), noTitles)).toEqual({
      style: "conventional",
      sources: ["commitlint.config.js", "dangerfile.ts"],
      types: CONVENTIONAL_TYPES,
      scopes: null,
      scopeRequired: false,
      maxLength: 100,
      lowercaseSubject: true,
      commitsLinted: false,
      commitlint: true,
    });
  });

  test("config-angular has no chore", () => {
    const found = discoverTitleConvention(
      filesOf({ ".commitlintrc.json": '{ "extends": ["@commitlint/config-angular"] }' }),
      noTitles,
    );
    expect(found).toMatchObject({ types: ANGULAR_TYPES, sources: [".commitlintrc.json"] });
  });

  test("type-enum, scope-enum and header-max-length written in the config win", () => {
    const found = discoverTitleConvention(
      filesOf({
        "commitlint.config.ts": [
          "export default {",
          "  extends: ['@commitlint/config-conventional'],",
          "  rules: {",
          "    'type-enum': [2, 'always', ['feat', 'fix', 'deps']],",
          "    'scope-enum': [2, 'always', ['api', 'web']],",
          "    'header-max-length': [2, 'always', 72],",
          "    'subject-case': [0],",
          "  },",
          "};",
        ].join("\n"),
      }),
      noTitles,
    );
    expect(found).toMatchObject({
      types: ["feat", "fix", "deps"],
      scopes: ["api", "web"],
      maxLength: 72,
      lowercaseSubject: false,
    });
  });

  test("a disabled rule is no rule", () => {
    const found = discoverTitleConvention(
      filesOf({ ".commitlintrc.yml": "rules:\n  type-enum: [0, always, [feat]]\n" }),
      noTitles,
    );
    expect(found).toMatchObject({ types: CONVENTIONAL_TYPES });
  });

  test("a commitlint key in package.json counts", () => {
    const found = discoverTitleConvention(
      filesOf({
        "package.json": JSON.stringify({
          commitlint: { extends: ["@commitlint/config-conventional"] },
        }),
      }),
      noTitles,
    );
    expect(found).toMatchObject({ sources: ["package.json (`commitlint`)"], commitlint: true });
  });

  test("a semantic-PR-title action gives its types and scopes", () => {
    const found = discoverTitleConvention(
      filesOf({
        ".github/workflows/pr-title.yml": [
          "jobs:",
          "  title:",
          "    steps:",
          "      - uses: amannn/action-semantic-pull-request@v5",
          "        with:",
          "          types: |",
          "            fix",
          "            feat",
          "            chore",
          "          scopes: |",
          "            deps",
          "            api",
          "          requireScope: false",
        ].join("\n"),
      }),
      noTitles,
    );
    expect(found).toMatchObject({
      sources: [".github/workflows/pr-title.yml"],
      types: ["fix", "feat", "chore"],
      scopes: ["deps", "api"],
      lowercaseSubject: false,
      commitlint: false,
    });
  });

  test("a title action's requireScope and a scope-empty rule require a scope", () => {
    const action = (requireScope: string) =>
      discoverTitleConvention(
        filesOf({
          ".github/workflows/pr-title.yml": [
            "steps:",
            "  - uses: amannn/action-semantic-pull-request@v5",
            "    with:",
            `      requireScope: ${requireScope}`,
          ].join("\n"),
        }),
        noTitles,
      );
    expect(action("true")).toMatchObject({ scopeRequired: true });
    expect(action("false")).toMatchObject({ scopeRequired: false });
    expect(
      discoverTitleConvention(
        filesOf({ ".commitlintrc.yml": "rules:\n  scope-empty: [2, never]\n" }),
        noTitles,
      ),
    ).toMatchObject({ scopeRequired: true });
  });

  test("a title action that validates a lone commit lints commits", () => {
    const found = discoverTitleConvention(
      filesOf({
        ".github/workflows/pr-title.yml": [
          "steps:",
          "  - uses: amannn/action-semantic-pull-request@v5",
          "    with:",
          "      validateSingleCommit: true",
        ].join("\n"),
      }),
      noTitles,
    );
    expect(found).toMatchObject({ commitsLinted: true });
  });

  test("a workflow that lints the branch's commits makes commit subjects follow the rule", () => {
    const found = discoverTitleConvention(
      filesOf({
        "commitlint.config.js": "module.exports = { extends: ['@commitlint/config-conventional'] }",
        ".github/workflows/commits.yml": "steps:\n  - uses: wagoid/commitlint-github-action@v6\n",
      }),
      noTitles,
    );
    expect(found).toMatchObject({ commitsLinted: true });
  });

  test("a rule written in AGENTS.md counts when nothing enforces one", () => {
    const found = discoverTitleConvention(
      filesOf({ "AGENTS.md": "PR titles follow Conventional Commits, e.g. `fix: …`.\n" }),
      noTitles,
    );
    expect(found).toMatchObject({ sources: ["AGENTS.md"], commitlint: false });
  });

  test("with nothing configured, mostly conventional merged titles make the rule", () => {
    const titles = [
      "fix: a",
      "feat(api): b",
      "chore(deps): c",
      "docs: d",
      "Phoebe: e",
      "Phoebe: f",
      'Revert "feat: g"',
      "build: h",
    ];
    expect(discoverTitleConvention(filesOf({}), () => titles)).toMatchObject({
      style: "conventional",
      sources: ["recent merged PR titles"],
      lowercaseSubject: false,
    });
  });

  test("a mixed history or too few titles leaves titles free", () => {
    expect(
      discoverTitleConvention(filesOf({}), () => [
        "fix: a",
        "feat: b",
        "Add c",
        "Remove d",
        "chore: e",
      ]),
    ).toEqual(FREE_TITLES);
    expect(discoverTitleConvention(filesOf({}), () => ["fix: a", "feat: b"])).toEqual(FREE_TITLES);
  });

  test("a failed read of the merged titles throws rather than reading as no rule", () => {
    expect(() =>
      discoverTitleConvention(filesOf({}), () => {
        throw new Error("gh: rate limited");
      }),
    ).toThrow("gh: rate limited");
  });

  test("merged titles are not read when the repository configures a rule", () => {
    let read = false;
    discoverTitleConvention(filesOf(CORE_TREE), () => {
      read = true;
      return [];
    });
    expect(read).toBe(false);
  });
});

describe("titleProblems", () => {
  const rule = conventional();

  test("a free convention passes anything", () => {
    expect(titleProblems(FREE_TITLES, "Phoebe: whatever")).toEqual([]);
  });

  test("passes a conventional title", () => {
    expect(titleProblems(rule, "fix(deps): update next to 16.4.1 for security advisories")).toEqual(
      [],
    );
  });

  test("names each rule a title breaks", () => {
    expect(titleProblems(rule, "Phoebe: security override for tinypool (npm)")).toEqual([
      `type \`Phoebe\` is not one of ${CONVENTIONAL_TYPES.join(", ")}`,
    ]);
    expect(titleProblems(rule, "Security override for tinypool")).toEqual([
      "does not read `<type>(<scope>): <subject>`",
    ]);
    expect(titleProblems(rule, "wip: Fix the thing.")).toEqual([
      `type \`wip\` is not one of ${CONVENTIONAL_TYPES.join(", ")}`,
      "subject ends with a period",
      "subject is sentence case, start case or upper case",
    ]);
    expect(titleProblems(conventional({ scopes: ["api"] }), "fix(web): x")).toEqual([
      "scope `web` is not one of api",
    ]);
    expect(titleProblems(rule, `fix: ${"a".repeat(90)}`)).toEqual(["longer than 90 characters"]);
    expect(titleProblems(conventional({ scopeRequired: true }), "fix: x")).toEqual([
      "has no `(<scope>)`",
    ]);
    expect(titleProblems(conventional({ scopeRequired: true }), "fix(): x")).toEqual([
      "has no `(<scope>)`",
    ]);
    expect(titleProblems(conventional({ scopeRequired: true }), "fix(api): x")).toEqual([]);
  });

  test("a capitalised name inside the subject is not sentence case", () => {
    expect(titleProblems(rule, "fix: Update React to 19")).toEqual([]);
  });
});

describe("conventionalHeader", () => {
  test("lowercases a plain first word and drops a trailing period", () => {
    expect(conventionalHeader(conventional(), { type: "fix", subject: "Stop the crash." })).toBe(
      "fix: stop the crash",
    );
    expect(conventionalHeader(conventional(), { type: "fix", subject: "README typo" })).toBe(
      "fix: README typo",
    );
  });

  test("swaps a type the repository lacks and drops a scope it does not allow", () => {
    expect(
      conventionalHeader(conventional({ types: ANGULAR_TYPES, scopes: ["api"] }), {
        type: "chore",
        scope: "deps",
        subject: "update tar",
      }),
    ).toBe("build: update tar");
  });

  test("cuts a long subject on a word to fit the limit", () => {
    const header = conventionalHeader(conventional({ maxLength: 40 }), {
      type: "fix",
      subject: "keep environment failures from quarantining tickets",
    });
    expect(header).toBe("fix: keep environment…");
    expect(header.length).toBeLessThanOrEqual(30);
  });

  test("drops an optional scope when the limit leaves no room for a subject after it", () => {
    const header = conventionalHeader(conventional({ maxLength: 20 }), {
      type: "fix",
      scope: "deps",
      subject: "x",
    });
    expect(header).toBe("fix: x");
  });

  test("keeps a breaking-change marker before the colon", () => {
    expect(
      conventionalHeader(conventional(), {
        type: "feat",
        scope: "api",
        breaking: true,
        subject: "remove legacy endpoint.",
      }),
    ).toBe("feat(api)!: remove legacy endpoint");
  });

  test("keeps a composite scope whose every part is allowed", () => {
    expect(
      conventionalHeader(conventional({ scopes: ["api", "web"], scopeRequired: true }), {
        type: "fix",
        scope: "api/web",
        subject: "repair bug.",
      }),
    ).toBe("fix(api/web): repair bug");
  });

  test("never makes up a scope a rule requires", () => {
    expect(
      conventionalHeader(conventional({ scopeRequired: true }), { type: "fix", subject: "x" }),
    ).toBe("fix: x");
  });
});

describe("prTitle and commitSubject", () => {
  const intent = { type: "chore", scope: "skills", subject: "update acme/skills skills to v1" };

  test("keep today's Phoebe title and commit when the repository has no rule", () => {
    expect(prTitle(FREE_TITLES, intent, "Phoebe: legacy")).toBe("Phoebe: legacy");
    expect(commitSubject(FREE_TITLES, intent, "Phoebe: legacy")).toBe("Phoebe: legacy");
  });

  test("render the rule's form, and keep the Phoebe commit unless CI lints commits", () => {
    expect(prTitle(conventional(), intent, "Phoebe: legacy")).toBe(
      "chore(skills): update acme/skills skills to v1",
    );
    expect(commitSubject(conventional(), intent, "Phoebe: legacy")).toBe("Phoebe: legacy");
    expect(commitSubject(conventional({ commitsLinted: true }), intent, "Phoebe: legacy")).toBe(
      "chore(skills): update acme/skills skills to v1",
    );
  });
});

describe("intentFromTitle", () => {
  test("strips the Phoebe prefix and keeps a conventional header under it", () => {
    expect(intentFromTitle("Phoebe: feat(api): add slugs")).toEqual({
      type: "feat",
      scope: "api",
      subject: "add slugs",
    });
  });

  test("a dependency bundle is fix(deps) when security or production, chore(deps) otherwise", () => {
    expect(intentFromTitle("Phoebe: bump tar", { dependencyGroup: "security:tar" })).toEqual({
      type: "fix",
      scope: "deps",
      subject: "bump tar",
    });
    expect(intentFromTitle("Phoebe: bump react", { dependencyGroup: "prod:all" }).type).toBe("fix");
    expect(intentFromTitle("Phoebe: bump vite", { dependencyGroup: "dev:all" }).type).toBe("chore");
  });

  test("a skill update, an observer proposal and a feature PR get their own types", () => {
    expect(intentFromTitle("Phoebe: update cursor/plugins skills to eb55343ae3a4")).toMatchObject({
      type: "chore",
      scope: "skills",
    });
    expect(intentFromTitle("Observer: name the gate in the prompt")).toEqual({
      type: "chore",
      scope: "phoebe",
      subject: "name the gate in the prompt",
    });
    expect(intentFromTitle("Video slug redirects", { feature: true }).type).toBe("feat");
  });

  test("anything else goes by its first verb", () => {
    expect(intentFromTitle("Phoebe: Fix the crash").type).toBe("fix");
    expect(intentFromTitle("Add an export button").type).toBe("feat");
    expect(intentFromTitle("Document the sweep").type).toBe("docs");
    expect(intentFromTitle("Keep environment failures from quarantining tickets").type).toBe(
      "chore",
    );
  });
});

describe("retitleFor on JesusFilm/core's open Phoebe PRs", () => {
  const rule = discoverTitleConvention(filesOf(CORE_TREE), noTitles);
  const marker = (group: string) =>
    `Closes #1\n\n<!-- phoebe-dependencies bundle=${encodeURIComponent(`npm:${group}`)} fingerprint=0123456789ab -->`;

  test.each([
    [
      10670,
      "Phoebe: security override for tinypool (npm)",
      "security:tinypool",
      "fix(deps): security override for tinypool (npm)",
    ],
    [
      10669,
      "Phoebe: fix security advisories in tar (npm)",
      "security:tar",
      "fix(deps): fix security advisories in tar (npm)",
    ],
    [
      10668,
      "Phoebe: update npm security dependencies (storybook)",
      "security:storybook",
      "fix(deps): update npm security dependencies (storybook)",
    ],
    [
      10667,
      "Phoebe: security fix for shell-quote (npm)",
      "security:shell-quote",
      "fix(deps): security fix for shell-quote (npm)",
    ],
    [
      10666,
      "Phoebe: update npm security dependencies (proxy-addr)",
      "security:proxy-addr",
      "fix(deps): update npm security dependencies (proxy-addr)",
    ],
    [
      10663,
      "Phoebe: update npm security dependencies (protobufjs)",
      "security:protobufjs",
      "fix(deps): update npm security dependencies (protobufjs)",
    ],
  ])("#%i %s", (_number, title, group, expected) => {
    expect(
      retitleFor(rule, { title, headRefName: "phoebe/issue-1", body: marker(group) }, "phoebe/"),
    ).toBe(expected);
  });

  test("leaves the two that were retitled by hand", () => {
    for (const title of [
      "fix(deps): update next to 16.4.1 for security advisories",
      "chore(deps): update npm security dependencies (fast-xml-parser)",
    ]) {
      expect(retitleFor(rule, { title, headRefName: "phoebe/issue-1", body: "" }, "phoebe/")).toBe(
        null,
      );
    }
  });

  test("never retitles under a free convention", () => {
    expect(
      retitleFor(
        FREE_TITLES,
        { title: "anything", headRefName: "phoebe/issue-1", body: "" },
        "phoebe/",
      ),
    ).toBe(null);
  });

  test("a feature's integration PR becomes feat", () => {
    expect(
      retitleFor(
        rule,
        { title: "Video slug redirects", headRefName: "phoebe/feature-9", body: "" },
        "phoebe/",
      ),
    ).toBe("feat: video slug redirects");
  });

  test("a rewrite keeps the breaking-change marker", () => {
    expect(
      retitleFor(
        rule,
        { title: "feat(api)!: remove legacy endpoint.", headRefName: "phoebe/issue-1", body: "" },
        "phoebe/",
      ),
    ).toBe("feat(api)!: remove legacy endpoint");
  });
});

describe("dependencyGroupOf", () => {
  test("reads the group out of the last marker, and null without one", () => {
    expect(
      dependencyGroupOf(
        "<!-- phoebe-dependencies bundle=npm%3Adev%3Aall fingerprint=aa -->\n" +
          "<!-- phoebe-dependencies bundle=npm%3Asecurity%3Atar fingerprint=bb -->",
      ),
    ).toBe("security:tar");
    expect(dependencyGroupOf("Closes #4")).toBe(null);
  });
});

describe("titlePromptArgs", () => {
  test("a free convention asks for the Phoebe prefix", () => {
    const args = titlePromptArgs(FREE_TITLES);
    expect(args["PR_TITLE_RULES"]).toContain("`Phoebe: <summary>`");
    expect(args["COMMIT_RULES"]).toBe("Start the commit subject with the `Phoebe:` prefix.");
    expect(args["COMMIT_PREFIX"]).toBe("Phoebe: ");
  });

  test("a conventional rule lists the types, the source and the commitlint check", () => {
    const args = titlePromptArgs(conventional({ scopes: ["api", "web"] }));
    expect(args["PR_TITLE_RULES"]).toContain("(`commitlint.config.js`)");
    expect(args["PR_TITLE_RULES"]).toContain("`build`, `chore`, `ci`");
    expect(args["PR_TITLE_RULES"]).toContain("one of `api`, `web`");
    expect(args["PR_TITLE_RULES"]).toContain("at most 90 characters");
    expect(args["PR_TITLE_RULES"]).toContain("npx --no-install commitlint");
    expect(args["COMMIT_PREFIX"]).toBe("Phoebe: ");
  });

  test("a required scope reads as required", () => {
    expect(titlePromptArgs(conventional({ scopeRequired: true }))["PR_TITLE_RULES"]).toContain(
      "`(<scope>)` is required: one word",
    );
    expect(
      titlePromptArgs(conventional({ scopeRequired: true, scopes: ["api"] }))["PR_TITLE_RULES"],
    ).toContain("`(<scope>)` is required, and one of `api`.");
  });

  test("commits linted in CI drop the Phoebe prefix from commits too", () => {
    const args = titlePromptArgs(conventional({ commitsLinted: true, commitlint: false }));
    expect(args["PR_TITLE_RULES"]).not.toContain("npx --no-install commitlint");
    expect(args["COMMIT_RULES"]).toContain("leave out the `Phoebe:` prefix");
    expect(args["COMMIT_PREFIX"]).toBe("chore: ");
  });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-pr-title-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("worktreeFiles", () => {
  test("lists and reads a checkout, empty for what is absent", () => {
    const dir = scratch();
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, "commitlint.config.js"), "module.exports = {}");
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "on: push\n");
    const files = worktreeFiles(dir);
    expect([...files.list("")].sort()).toEqual([".github", "commitlint.config.js"]);
    expect(files.list(".github/workflows")).toEqual(["ci.yml"]);
    expect(files.list("nope")).toEqual([]);
    expect(files.read("commitlint.config.js")).toBe("module.exports = {}");
    expect(files.read("missing.md")).toBe(null);
  });
});

describe("commitlintTitle", () => {
  function withCommitlint(script: string): string {
    const dir = scratch();
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "commitlint"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "commitlint"), 0o755);
    return dir;
  }

  test("runs the checkout's commitlint over the title on stdin", async () => {
    const dir = withCommitlint(
      'read title\ncase "$title" in Phoebe:*) echo "✖ type may not be empty"; exit 1;; esac',
    );
    const rule = conventional();
    expect(await commitlintTitle(startLocalProcess, rule, dir, "fix: x", {})).toEqual({ ok: true });
    expect(await commitlintTitle(startLocalProcess, rule, dir, "Phoebe: x", {})).toEqual({
      ok: false,
      output: "✖ type may not be empty",
    });
  });

  test("cannot run without a commitlint rule or an installed commitlint", async () => {
    const dir = withCommitlint("exit 1");
    expect(await commitlintTitle(startLocalProcess, FREE_TITLES, dir, "x", {})).toBe(null);
    expect(
      await commitlintTitle(startLocalProcess, conventional({ commitlint: false }), dir, "x", {}),
    ).toBe(null);
    expect(await commitlintTitle(startLocalProcess, conventional(), scratch(), "x", {})).toBe(null);
  });
});

describe("cachedTitleConvention", () => {
  test("reads again only when the head moves, and keeps no failed read", () => {
    let head = "a";
    let reads = 0;
    let broken = false;
    const current = cachedTitleConvention({
      head: () => {
        if (broken) throw new Error("no origin/main");
        return head;
      },
      files: () => {
        reads += 1;
        return filesOf(CORE_TREE);
      },
      recentTitles: noTitles,
    });
    expect(current().style).toBe("conventional");
    expect(current().style).toBe("conventional");
    expect(reads).toBe(1);
    head = "b";
    current();
    expect(reads).toBe(2);
    broken = true;
    expect(current()).toEqual(FREE_TITLES);
  });
});
