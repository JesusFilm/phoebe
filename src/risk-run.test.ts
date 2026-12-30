import { describe, expect, test } from "vite-plus/test";
import { asBranchRef, asPrNumber, asSha } from "./branded.ts";
import type { GitHubStubOverrides } from "./github-stub.ts";
import { BRANCH, git, MARKER, work, world, type Turn, type World } from "./issue-run-harness.ts";
import { defineWorkKind, type WorkKindRunCtx } from "./work-kinds/definition.ts";

const RISK = {
  high: ["src/scheduler/**", ".github/workflows/**"],
  low: ["docs/**", "**/*.md"],
  lowMaxLines: 200,
};
const config = { risk: RISK };

const lines = (count: number, text = "line"): string => `${text}\n`.repeat(count);
const commit =
  (files: Record<string, string>): Turn =>
  (run) =>
    run.commit(files, "work");
const docs = commit({ "docs/setup.md": lines(20) });
const admit = commit({ "src/scheduler/admit.ts": "export {};\n" });

const shaOf = (w: World, ref = BRANCH): string => git(w.origin, "rev-parse", ref).slice(0, 7);
const riskText = (w: World): string | undefined =>
  w.pr.body?.split("\n").find((line) => line.startsWith("Risk: "));
const risks = (writes: readonly string[]): string[] =>
  writes.filter((write) => write.includes("phoebe:risk-"));

const LOW_20 = "Every path matches a `low` pattern, in 20 changed lines";
const HIGH_ADMIT = "`src/scheduler/admit.ts` matches `src/scheduler/**`";

const failingChecks = (w: World): GitHubStubOverrides => {
  const pr = {
    number: asPrNumber(70),
    headRefName: asBranchRef(BRANCH),
    baseRefName: asBranchRef("main"),
    headRefOid: asSha(git(w.origin, "rev-parse", BRANCH)),
    mergeable: "MERGEABLE",
    mergeStateStatus: "UNSTABLE",
    authorLogin: "phoebe-bot",
  };
  return {
    openPrs: () => [pr],
    mergeInfo: () => Promise.resolve(pr),
    commitCheckItems: () => [{ workflowName: "ci", status: "completed", conclusion: "failure" }],
    prCommentBodies: () => [],
    prTimeoutInputs: () => ({ comments: [], extraActivityAt: null, baseline: "b" }),
    listQuarantinedPrs: () => [],
    listOwnOpenPrs: () => [],
    blockerPrState: () => ({ hasOpenPr: false, hasMergedPr: false }),
  };
};

const fixChecks = async (
  w: World,
  turn: Turn,
  issueBody?: string,
  more: { legacyAgentGitHubToken?: boolean } = {},
) => {
  const result = await work(w, [turn], {
    builtIn: "checks",
    config: { ...config, ...more },
    github: { ...failingChecks(w), postPrComment: () => {} },
    ...(issueBody !== undefined ? { issueBody } : {}),
  });
  expect(result.record.outcome).toBe("completed");
  return result;
};

const kindRunning = (run: (ctx: WorkKindRunCtx) => void | Promise<void>) =>
  defineWorkKind({
    name: "catalog",
    oneShotEligible: true,
    promptFile: "issue.md",
    workspace: "worktree",
    report: { noun: "unit(s)", describe: () => "a unit" },
    fetch: () => Promise.resolve({}),
    select: () => ({ unit: { ref: "u" }, skipped: [], total: 1 }),
    run: async (_unit, ctx) => run(ctx),
  });

const pushFrom = (ctx: WorkKindRunCtx, branch: string, path: string): void => {
  const tree = ctx.workspace.dir;
  git(tree, "commit", "--quiet", "--allow-empty", "-m", "start");
  git(tree, "update-index", "--add", "--cacheinfo", `100644,${blob(tree)},${path}`);
  git(tree, "commit", "--quiet", "-m", `add ${path}`);
  git(tree, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
};
const blob = (tree: string): string => git(tree, "rev-parse", "HEAD:app.ts");

describe("a pull request an issue unit opens (#1184)", () => {
  test("with no risk block has no label, no line and no grade in history", async () => {
    const w = world();
    const { record, writes } = await work(w, [docs]);
    expect(w.pr.body).toBe("Closes #7\n\nAutomated PR from Phoebe.\n\nCommits: 1");
    expect(writes).toEqual(["open"]);
    expect(record).not.toHaveProperty("risk");
  });

  test("is labelled low for a small change to docs, creating the label it needs", async () => {
    const w = world();
    const created: string[] = [];
    const { record, writes } = await work(w, [docs], {
      config,
      github: {
        addUnitLabel: (target, label) => {
          if (!created.includes(label)) {
            throw Object.assign(new Error("gh failed"), { stderr: `'${label}' not found` });
          }
          expect(target).toEqual({ objectType: "pr", id: 70 });
          w.pr.labels.push(label);
        },
        createLabel: (name) => void created.push(name),
      },
    });
    expect(created).toEqual(["phoebe:risk-low"]);
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    expect(w.pr.body).toBe(
      "Closes #7\n\nAutomated PR from Phoebe.\n\nCommits: 1\n\n<!-- phoebe-risk -->\n\n" +
        `Risk: low. ${LOW_20}. Graded at \`${shaOf(w)}\`.\n\n<!-- /phoebe-risk -->`,
    );
    expect(writes).toEqual(["open"]);
    expect(record.risk).toEqual({ grade: "low", rule: LOW_20 });
  });

  test("is medium past lowMaxLines, which the environment can move", async () => {
    const w = world();
    await work(w, [commit({ "docs/setup.md": lines(300) })], { config });
    expect(w.pr.labels).toEqual(["phoebe:risk-medium"]);
    expect(riskText(w)).toContain(
      "Risk: medium. 300 changed lines is over the `lowMaxLines` of 200.",
    );
    const moved = world();
    const env = { PHOEBE_RISK_LOW_MAX_LINES: "300" };
    await work(moved, [commit({ "docs/setup.md": lines(300) })], { config, env });
    expect(moved.pr.labels).toEqual(["phoebe:risk-low"]);
  });

  test("puts the line after the tour and the pre-review, and lets no tool set the grade", async () => {
    const w = world();
    let tools: string[] = [];
    const { record } = await work(
      w,
      [
        async (run) => {
          tools = run.tools;
          await docs(run);
          const tour = [{ path: "docs/setup.md", line: 1, note: "Start here." }];
          const body = "Closes #7\n\nRisk: high. I say so.";
          const args = { title: "Docs", body, tour };
          expect(await run.call("set_pr_description", args)).not.toHaveProperty("isError", true);
          for (const extra of [{ risk: "low" }, { grade: "low" }]) {
            const reply = await run.call("set_pr_description", { ...args, ...extra });
            expect(reply.isError).toBe(true);
          }
          const forged = `${body}\n\n<!-- phoebe-risk -->`;
          expect((await run.call("set_pr_description", { ...args, body: forged })).isError).toBe(
            true,
          );
        },
        async (run) => {
          await run.call("report_objections", {
            objections: [{ file: "docs/setup.md", line: 1, description: "Vague." }],
          });
        },
        async (run) => {
          await run.call("answer_objections", {
            answers: [{ objection: 1, disposition: "rejected", reason: "It is not." }],
          });
        },
      ],
      { config, kind: { preReview: true } },
    );
    const body = w.pr.body!;
    const order = ["## Review tour", "## Pre-review", "<!-- phoebe-risk -->"].map((heading) =>
      body.indexOf(heading),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(0);
    expect(body.endsWith("<!-- /phoebe-risk -->")).toBe(true);
    expect(w.pr.labels).toEqual(["phoebe:risk-medium"]);
    expect(record.risk).toEqual({
      grade: "medium",
      rule: "Its pre-review left 1 rejected objection",
    });
    expect(tools.filter((name) => /risk|grade/.test(name))).toEqual([]);
  });

  test("still opens, with no line or label, when the grade cannot be computed", async () => {
    const w = world();
    const losesMain: Turn = async (run) => {
      await docs(run);
      git(w.origin, "update-ref", "-d", "refs/heads/main");
    };
    const { record, writes, log } = await work(w, [losesMain], { config });
    expect(record.outcome).toBe("completed");
    expect(record).not.toHaveProperty("risk");
    expect(w.pr.body).toBe("Closes #7\n\nAutomated PR from Phoebe.\n\nCommits: 1");
    expect(writes).toEqual(["open"]);
    expect(log).toContain(`Could not grade ${BRANCH}'s risk: `);
  });

  test("still completes when its label cannot be written", async () => {
    const w = world();
    const { record, writes, log } = await work(w, [docs], {
      config,
      github: {
        branchGradeFacts: () => {
          throw new Error("GraphQL is down");
        },
      },
    });
    expect(record.outcome).toBe("completed");
    expect(riskText(w)).toContain("Risk: low.");
    expect(risks(writes)).toEqual([]);
    expect(log).toContain(`Could not find ${BRANCH}'s pull request to label: GraphQL is down`);
  });
});

describe("a later issue run on an open pull request", () => {
  const describe_ = async (run: Parameters<Turn>[0]): Promise<void> => {
    await run.call("set_pr_description", { title: "Docs", body: "Closes #7\n\nReworded." });
  };

  test("keeps the line when it only rewrites the description", async () => {
    const w = world();
    await work(w, [docs], { config });
    const before = riskText(w);
    w.pr.labels = ["phoebe:risk-high"];
    const { record, writes } = await work(w, [describe_], { config });
    expect(w.pr.body).toContain("Reworded.");
    expect(riskText(w)).toBe(before);
    expect(risks(writes)).toEqual([]);
    expect(w.pr.labels).toEqual(["phoebe:risk-high"]);
    expect(record).not.toHaveProperty("risk");
  });

  test("replaces the line and the label when it pushes", async () => {
    const w = world();
    await work(w, [docs], { config });
    await work(
      w,
      [
        async (run) => {
          await admit(run);
          await describe_(run);
        },
      ],
      { config },
    );
    expect(w.pr.body).toContain("Reworded.");
    expect(w.pr.body!.split("Risk: ")).toHaveLength(2);
    expect(riskText(w)).toBe(`Risk: high. ${HIGH_ADMIT}. Graded at \`${shaOf(w)}\`.`);
    expect(w.pr.labels).toEqual(["phoebe:risk-high"]);
  });
});

describe("a dependency pull request", () => {
  const table = (...rows: [update: string, type: string][]): string =>
    [
      "| Package | Workspace | Type | From | To | Update |",
      "| --- | --- | --- | --- | --- | --- |",
      ...rows.map(
        ([update, type], i) => `| \`p${i}\` | \`package.json\` | ${type} | 1 | 2 | ${update} |`,
      ),
      "",
      "- [GHSA-1](https://osv.dev/vulnerability/GHSA-1): critical, in `p0`, fixed in 2",
      "",
      MARKER,
    ].join("\n");
  const bump = commit({ "package.json": "{}\n", "pnpm-lock.yaml": lines(5000) });
  const patches = table(["patch", "prod"], ["minor", "dev"]);

  test("is graded from the issue's candidates, with the marker still last", async () => {
    const w = world();
    await work(w, [bump], { dependencies: true, config, issueBody: patches });
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    expect(w.pr.body!.endsWith(`<!-- /phoebe-risk -->\n\n${MARKER}`)).toBe(true);
  });

  test("is medium for a minor update of a prod dependency, and high for a file under high", async () => {
    const issueBody = table(["patch", "prod"], ["minor", "prod"]);
    const w = world();
    await work(w, [bump], { dependencies: true, config, issueBody });
    expect(riskText(w)).toContain("Risk: medium. `p1` is a `minor` update of a `prod` dependency.");
    const high = world();
    const both: Turn = async (run) => {
      await bump(run);
      await admit(run);
    };
    await work(high, [both], { dependencies: true, config, issueBody: patches });
    expect(high.pr.labels).toEqual(["phoebe:risk-high"]);
  });

  test("keeps its candidates on a later push, until the issue lists another bundle", async () => {
    const w = world();
    await work(w, [bump], { dependencies: true, config, issueBody: patches });
    await fixChecks(w, commit({ "pnpm-lock.yaml": lines(6000) }), patches);
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    const refreshed = patches.replace("0123456789ab", "ba9876543210");
    await fixChecks(w, commit({ "pnpm-lock.yaml": lines(7000) }), refreshed);
    expect(w.pr.labels).toEqual(["phoebe:risk-medium"]);
    expect(riskText(w)).toContain("The dependency updates could not be read from the issue.");
  });
});

describe("an agent that holds a GitHub token", () => {
  const legacy = { ...config, legacyAgentGitHubToken: true };

  test("cannot lower its grade with a dependency marker the issue does not carry", async () => {
    const w = world();
    const risk = { ...RISK, high: ["**/package.json"] };
    const opensItself: Turn = (run) => {
      run.commit({ "package.json": "{}\n" }, "work");
      w.pr.body = `Closes #7\n\n${MARKER}`;
    };
    await work(w, [opensItself], { config: { ...legacy, risk } });
    expect(w.pr.labels).toEqual(["phoebe:risk-high"]);
  });

  test("has a pull request an earlier run left ungraded graded by the next one", async () => {
    const w = world();
    await work(w, [docs]);
    expect(riskText(w)).toBeUndefined();
    await work(w, [() => {}], { config: legacy });
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
  });
});

describe("a checks unit's push", () => {
  test("moves the label and the line to the new commit", async () => {
    const w = world();
    await work(w, [docs], { config });
    const opened = shaOf(w);
    w.pr.labels.push("bug");
    const { record } = await fixChecks(w, admit);
    expect(shaOf(w)).not.toBe(opened);
    expect(w.pr.labels).toEqual(["bug", "phoebe:risk-high"]);
    expect(riskText(w)).toBe(`Risk: high. ${HIGH_ADMIT}. Graded at \`${shaOf(w)}\`.`);
    expect(record.risk).toEqual({ grade: "high", rule: HIGH_ADMIT });
  });

  test("puts back a label a person changed, and one they removed", async () => {
    const w = world();
    await work(w, [docs], { config });
    w.pr.labels = ["phoebe:risk-high", "phoebe:risk-medium"];
    await fixChecks(w, commit({ "docs/more.md": "x\n" }));
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    w.pr.labels = [];
    await fixChecks(w, commit({ "docs/more.md": "y\n" }));
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
  });

  test("changes nothing when the unit pushes nothing", async () => {
    const w = world();
    await work(w, [docs], { config });
    const body = w.pr.body;
    const { record, writes } = await fixChecks(w, () => {});
    expect(w.pr.body).toBe(body);
    expect(risks(writes)).toEqual([]);
    expect(record).not.toHaveProperty("risk");
  });

  test("still counts the rejected objection the body's pre-review shows", async () => {
    const w = world();
    await work(w, [docs], { config });
    w.pr.body = w.pr.body!.replace(
      "<!-- phoebe-risk -->",
      "<!-- phoebe-pre-review -->\n\n## Pre-review\n\nThe pre-review by `claude` (`m`) raised 1 " +
        "objection: 0 fixed, 0 fixed another way, 1 rejected, 0 unanswered.\n\n" +
        "<!-- /phoebe-pre-review -->\n\n<!-- phoebe-risk -->",
    );
    await fixChecks(w, commit({ "docs/more.md": "x\n" }));
    expect(w.pr.labels).toEqual(["phoebe:risk-medium"]);
  });

  test("counts one the agent pushed itself, and never one a person pushed meanwhile", async () => {
    const pushed: Turn = async (run) => {
      await admit(run);
      git(run.cwd, "push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
      git(run.cwd, "fetch", "--quiet", "origin");
    };
    const w = world();
    await work(w, [docs], { config });
    const line = riskText(w);
    await fixChecks(w, pushed);
    expect(riskText(w)).toBe(line);
    const own = world();
    await work(own, [docs], { config });
    await fixChecks(own, pushed, undefined, { legacyAgentGitHubToken: true });
    expect(own.pr.labels).toEqual(["phoebe:risk-high"]);
  });

  test("leaves a pull request Phoebe did not open alone", async () => {
    const w = world();
    await work(w, [docs], { config: {} });
    w.pr.head = "renovate/x";
    const { writes } = await fixChecks(w, admit);
    expect(risks(writes)).toEqual([]);
    expect(riskText(w)).toBeUndefined();
  });
});

describe("a pull request a catalog kind opens with a body of its own", () => {
  const head = "phoebe/observer/x";

  test("gets a label and a line, and keeps the line when the kind rewrites the body", async () => {
    const w = world();
    const custom = kindRunning((ctx) => {
      pushFrom(ctx, head, "docs/a.md");
      const pr = { head, base: "main", title: "t", body: "Proposal." };
      expect(ctx.github.createPullRequest(pr)).toBe(70);
      ctx.github.updatePrBody(asPrNumber(70), "Proposal, reworded.");
    });
    const { record } = await work(w, [], { custom, config });
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    expect(w.pr.body).toMatch(/^Proposal, reworded\.\n\n<!-- phoebe-risk -->/);
    expect(riskText(w)).toContain(`Graded at \`${shaOf(w, head)}\`.`);
    expect(record.risk?.grade).toBe("low");
  });

  test("leaves history the highest of several grades", async () => {
    const w = world();
    let opened = 70;
    const custom = kindRunning((ctx) => {
      for (const [branch, path] of [
        ["phoebe/observer/a", "src/scheduler/a.ts"],
        ["phoebe/observer/b", "docs/a.md"],
      ] as const) {
        git(ctx.workspace.dir, "reset", "--quiet", "--hard", "origin/main");
        pushFrom(ctx, branch, path);
        ctx.github.createPullRequest({ head: branch, base: "main", title: "t", body: "One." });
      }
    });
    const github = { createPullRequest: () => asPrNumber(opened++) };
    const { record, writes } = await work(w, [], { custom, config, github });
    expect(writes).toEqual(["label phoebe:risk-high", "label phoebe:risk-low"]);
    expect(record.risk?.grade).toBe("high");
  });

  test("is still rewritten when its old body cannot be read", async () => {
    const w = world();
    const custom = kindRunning((ctx) => {
      pushFrom(ctx, head, "docs/a.md");
      ctx.github.createPullRequest({ head, base: "main", title: "t", body: "One." });
      ctx.github.updatePrBody(asPrNumber(70), "Two.");
    });
    const prBody = () => {
      throw new Error("read failed");
    };
    const { record } = await work(w, [], { custom, config, github: { prBody } });
    expect(record.outcome).toBe("completed");
    expect(w.pr.body).toBe("Two.");
  });

  test("is graded again when the kind says it pushed", async () => {
    const w = world();
    const custom = kindRunning((ctx) => {
      pushFrom(ctx, head, "src/scheduler/a.ts");
      ctx.github.createPr({ head: asBranchRef(head), base: "main", title: "t", body: "One." });
      expect(w.pr.labels).toEqual(["phoebe:risk-high"]);
      git(ctx.workspace.dir, "reset", "--quiet", "--hard", "origin/main");
      git(ctx.workspace.dir, "push", "--quiet", "origin", `:refs/heads/${head}`);
      pushFrom(ctx, head, "docs/a.md");
      ctx.agent.regradePr(asPrNumber(70));
    });
    const { record } = await work(w, [], { custom, config });
    expect(w.pr.labels).toEqual(["phoebe:risk-low"]);
    expect(record.risk?.grade).toBe("low");
  });

  test("is untouched with no risk block", async () => {
    const w = world();
    const custom = kindRunning((ctx) => {
      pushFrom(ctx, head, "docs/a.md");
      ctx.github.createPullRequest({ head, base: "main", title: "t", body: "Proposal." });
      ctx.agent.regradePr(asPrNumber(70));
    });
    const { writes } = await work(w, [], { custom });
    expect(w.pr.body).toBe("Proposal.");
    expect(writes).toEqual(["open"]);
  });
});

describe("a merge the engine pushes itself", () => {
  const catchUp = (branch: string) =>
    kindRunning(async (ctx) => {
      pushFrom(ctx, branch, "src/scheduler/a.ts");
      expect(await ctx.agent.cleanMerge(asBranchRef(branch), [])).toBe("pushed");
    });

  test("regrades the branch's pull request", async () => {
    const w = world();
    Object.assign(w.pr, { head: BRANCH, body: "Mine." });
    await work(w, [], { custom: catchUp(BRANCH), config });
    expect(w.pr.labels).toEqual(["phoebe:risk-high"]);
  });

  test("regrades every open pull request from the branch, and labels a new one by its base", async () => {
    const w = world();
    const facts = (number: number, baseRefName: string) => ({
      number: asPrNumber(number),
      headRefName: asBranchRef(BRANCH),
      baseRefName: asBranchRef(baseRefName),
      body: "Mine.",
      labels: [],
    });
    const labelled: number[] = [];
    const github: GitHubStubOverrides = {
      branchGradeFacts: () => [facts(71, "release"), facts(70, "main")],
      addUnitLabel: ({ id }) => void labelled.push(id),
    };
    git(w.origin, "branch", "release", "main");
    await work(w, [docs], { config, github });
    expect(labelled).toEqual([70]);
    const later = world();
    Object.assign(later.pr, { head: BRANCH, body: "Mine." });
    git(later.origin, "branch", "release", "main");
    await work(later, [], { custom: catchUp(BRANCH), config, github });
    expect(labelled).toEqual([70, 71, 70]);
  });

  test("never grades a feature's integration pull request", async () => {
    const w = world();
    const head = "phoebe/feature-3";
    Object.assign(w.pr, { head, body: "Integration." });
    const { writes } = await work(w, [], { custom: catchUp(head), config });
    expect(writes).toEqual([]);
    expect(w.pr.body).toBe("Integration.");
  });
});
