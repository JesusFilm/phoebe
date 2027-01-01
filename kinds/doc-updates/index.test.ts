import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { resolveConfig, type PhoebeConfig } from "../../src/config-schema.ts";
import type { UnitRecord } from "../../src/contracts/unit-record.ts";
import { FETCH_ORIGIN_ARGS } from "../../src/git-model.ts";
import { stubKindGitHub } from "../../src/github-stub.ts";
import { selectPipeline } from "../../src/pipeline.ts";
import { FREE_TITLES } from "../../src/pr-title.ts";
import type { KindCheckout, WorkKindRunCtx } from "../../src/work-kinds/definition.ts";
import { createWorkKindRegistry } from "../../src/work-kinds/load-custom.ts";
import { validateWorkKindDefinition } from "../../src/work-kinds/validate.ts";
import { parseMarker } from "./body.ts";
import docUpdatesKind, { createDocUpdatesKind, DOC_UPDATES_PROMPT_FILE } from "./index.ts";
import { resolveDocUpdatesOptions } from "./options.ts";
import type { BranchPull, DocPrs } from "./prs.ts";
import { docUpdatesStatePath, readDocUpdatesState } from "./state.ts";
import { asBranchRef } from "../../src/branded.ts";
import { localKindExecution } from "../../src/execution-stub.ts";
import { createOriginHub } from "../../src/origin-hub.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = new Date("2026-11-17T00:00:00Z");
const BRANCHES = "phoebe/doc-updates/";

const saved: Record<string, string | undefined> = {};
let root: string;
let templateBase: string | null = null;
let templateOriginUrl = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "phoebe-doc-updates-"));
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "[init]\n\tdefaultBranch = main\n");
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: "Phoebe",
    GIT_AUTHOR_EMAIL: "phoebe@example.com",
    GIT_COMMITTER_NAME: "Phoebe",
    GIT_COMMITTER_EMAIL: "phoebe@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
  };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  }).trim();
}

function fastImport(cwd: string, stream: string): void {
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd,
    input: stream,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

type Files = Record<string, string | null>;

function write(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    if (content === null) {
      rmSync(full, { recursive: true, force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

const SEED: Files = {
  "AGENTS.md": "# Agents\n\nThe default of `retries` is 3.\n\nNever call `fetch` directly.\n",
  "docs/config.md": "# Config\n\n`retries` defaults to 3.\n\nMore.\n\nText.\n\nThe end.\n",
  "docs/adr/0001-retries.md": "Retries default to 3.\n",
  "CHANGELOG.md": "Retries are 3.\n",
  ".changeset/README.md": "Retries are 3.\n",
  ".agents/skills/alpha/README.md": "Retries are 3.\n",
  ".agents/skills/local/README.md": "Retries are 3.\n",
  "skills-lock.json": JSON.stringify({
    version: 2,
    skills: { alpha: { source: "acme/skills", computedHash: "x" } },
  }),
  "src/config.ts": "export const retries = 3;\n",
  "src/old.ts": "export {};\n",
};

type Report = { edits: unknown[]; conflicts: unknown[] };
type AgentPass = (opts: {
  tree: string;
  merges: { merge: string; title: string; onlyFor?: string[] }[];
  docs: string[];
}) => Partial<Report> | null;

type FakePull = BranchPull & { title: string; labels: string[] };

const baseConfig = resolveConfig({
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  pipelines: {
    docs: { kinds: { "doc-updates": { path: "phoebe-agent/kinds/doc-updates" } } },
  },
});

function ensureTemplate(): string {
  if (templateBase !== null) return templateBase;
  const dir = join(root, "template");
  const tDev = join(dir, "dev");
  const tOrigin = join(dir, "origin.git");
  const tHub = join(dir, "hub");
  templateOriginUrl = tOrigin.replaceAll("\\", "/");
  mkdirSync(tDev, { recursive: true });
  git(tDev, ["init", "--quiet", "-b", "main"]);
  write(tDev, SEED);
  symlinkSync("AGENTS.md", join(tDev, "CLAUDE.md"));
  const seedDate = new Date(START.getTime() - 30 * DAY).toISOString();
  git(tDev, ["add", "--all"]);
  git(tDev, ["commit", "--quiet", "--allow-empty", "-m", "seed"], {
    GIT_AUTHOR_DATE: seedDate,
    GIT_COMMITTER_DATE: seedDate,
  });
  git(dir, ["clone", "--quiet", "--bare", tDev, tOrigin]);
  git(dir, ["clone", "--quiet", templateOriginUrl, tHub]);
  git(tDev, ["remote", "add", "origin", templateOriginUrl]);
  templateBase = dir;
  return dir;
}

type CheckoutShape = "worktree" | "clone";
const SHAPES: CheckoutShape[] = ["worktree", "clone"];

function cloneOf(hub: string, dir: string, from: string, scratch: string): KindCheckout {
  const hubCommit = (branch: string): string =>
    git(hub, ["for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`]);
  const bring = (branch: string): void => {
    const ref = `refs/remotes/origin/${branch}`;
    const commit = hubCommit(branch);
    git(dir, commit === "" ? ["update-ref", "-d", ref] : ["update-ref", ref, commit]);
  };
  mkdirSync(dir);
  git(dir, ["init", "--quiet"]);
  writeFileSync(join(dir, ".git/objects/info/alternates"), `${join(hub, ".git/objects")}\n`);
  for (const branch of new Set(["main", from])) bring(branch);
  git(dir, ["checkout", "--quiet", "--detach", `origin/${from}`]);
  return {
    dir,
    scratch,
    fetch: async (branches) => {
      git(hub, [...FETCH_ORIGIN_ARGS]);
      branches.forEach(bring);
    },
    push: async (branch, { fastForward } = {}) => {
      expect(fastForward).toBe(true);
      git(hub, ["fetch", "--quiet", dir, "+HEAD:refs/phoebe/clones/test"]);
      git(hub, ["push", "--quiet", "origin", `refs/phoebe/clones/test:refs/heads/${branch}`]);
    },
  };
}

function setup(block: Record<string, unknown> = {}, shape: CheckoutShape = "worktree") {
  const tpl = ensureTemplate();
  const base = mkdtempSync(join(root, "fx-"));
  cpSync(tpl, base, { recursive: true, verbatimSymlinks: true });
  const dev = join(base, "dev");
  const origin = join(base, "origin.git");
  const hub = join(base, "hub");
  const stateDir = join(base, "state");
  const originUrl = origin.replaceAll("\\", "/");
  for (const repo of [dev, hub]) {
    const configPath = join(repo, ".git", "config");
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replaceAll(templateOriginUrl, originUrl),
    );
  }

  const clock = { now: new Date(START) };
  const commitAll = (message: string, at = clock.now): string => {
    const date = at.toISOString();
    git(dev, ["add", "--all"]);
    git(dev, ["commit", "--quiet", "--allow-empty", "-m", message], {
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
    return git(dev, ["rev-parse", "HEAD"]);
  };

  const pulls: FakePull[] = [];
  const pull = (n: number) => pulls.find((pr) => pr.number === n)!;
  const list = (prefix: string) =>
    pulls.filter((pr) => pr.branch.startsWith(prefix)).sort((a, b) => b.number - a.number);
  const prs: DocPrs = {
    open: (prefix) => list(prefix).filter((pr) => pr.state === "open"),
    all: list,
    isOpen: (n) => pull(n).state === "open",
    body: (n) => pull(n).body,
    create: ({ branch, title, body }) => {
      const number = pulls.length + 100;
      pulls.push({ number, state: "open", branch, title, body, mergeCommit: null, labels: [] });
      return number;
    },
    editBody: (n, body) => {
      pull(n).body = body;
    },
    addLabel: (n, name) => void pull(n).labels.push(name),
  };

  const history: UnitRecord[] = [];
  const logged: string[] = [];
  const runs: { docs: string[]; merges: { merge: string; title: string; onlyFor?: string[] }[] }[] =
    [];
  const agent: { pass: AgentPass; regraded: number[] } = { pass: () => ({}), regraded: [] };
  const config: PhoebeConfig = {
    ...selectPipeline(baseConfig, "docs"),
    paths: { ...baseConfig.paths, repoDir: hub, stateDir },
  };
  const newKind = () =>
    createDocUpdatesKind(config, resolveDocUpdatesOptions(block, "kinds.doc-updates"), {
      prs: () => prs,
      readHistory: () => history,
    });
  let kind = newKind();

  const quarantined = new Set<string>();
  const budget = { spent: new AbortController() };
  const checkouts: string[] = [];
  const scratch = join(base, "scratch");
  const engineHub = createOriginHub(config, true).withOutput(() => {});
  const withCheckout =
    (folders: Set<string>): WorkKindRunCtx["agent"]["withCheckout"] =>
    async (work, { branch = "main" } = {}) => {
      const dir = join(base, `checkout-${checkouts.push(shape)}`);
      engineHub.fetch();
      folders.add(dir);
      if (shape === "clone") return await work(cloneOf(hub, dir, branch, scratch));
      engineHub.addWorktreeDetached({ worktreeDir: dir, ref: `origin/${branch}` });
      try {
        return await work({
          dir,
          scratch,
          fetch: async () => engineHub.fetch(),
          push: async (to, opts) => engineHub.pushHead(dir, asBranchRef(to), opts),
        });
      } finally {
        engineHub.removeWorktree(dir);
      }
    };
  const ctx = async (): Promise<WorkKindRunCtx> => {
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch);
    const folders = new Set<string>();
    const { signal } = budget.spent;
    return {
      kind: "doc-updates",
      config,
      options: undefined,
      env: {},
      github: stubKindGitHub(),
      origin: {
        fetch: () => void git(hub, [...FETCH_ORIGIN_ARGS]),
        branchHead: (branch) => engineHub.branchHead(asBranchRef(branch)),
        commitsBehind: () => 0,
        titleConvention: () => FREE_TITLES,
      },
      cycle: {
        issueBody: () => null,
        registerIssues: () => {},
        blockerStates: () => new Map(),
        feature: () => null,
      },
      clock: { now: () => clock.now, sleep: async () => {} },
      inFlight: new Set(),
      quarantined,
      log: (line) => logged.push(line),
      execution: await localKindExecution({ dir: scratch, folders, signal }),
      workspace: {
        mode: "readonly",
        get dir(): string {
          throw new Error("the kind works in a checkout of its own");
        },
        scratch,
      },
      signal,
      agent: {
        run: async ({ worktreeDir, promptArgs } = {}) => {
          const merges = JSON.parse(readFileSync(promptArgs!["MERGES_FILE"]!, "utf8"));
          const docs = readFileSync(promptArgs!["DOCS_FILE"]!, "utf8").trim().split("\n");
          runs.push({ docs, merges });
          const report = agent.pass({ tree: worktreeDir!, merges, docs });
          if (report === null) return;
          writeFileSync(
            promptArgs!["REPORT_FILE"]!,
            JSON.stringify({ edits: [], conflicts: [], ...report }),
          );
        },
        prWorkflow: async () => {},
        issueWorkflow: async () => {},
        recordRun: () => {},
        cleanMerge: () => Promise.resolve("pushed"),
        withCheckout: withCheckout(folders),
        regradePr: (pr) => void agent.regraded.push(pr),
      },
    };
  };

  return {
    dev,
    origin,
    hub,
    prs,
    quarantined,
    budget,
    clock,
    pulls,
    history,
    logged,
    runs,
    agent,
    statePath: docUpdatesStatePath(stateDir, "docs"),
    state: () => readDocUpdatesState(docUpdatesStatePath(stateDir, "docs")),
    restart: () => {
      kind = newKind();
    },
    wait: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    land: (files: Files, title: string): string => {
      write(dev, files);
      const sha = commitAll(title);
      git(dev, ["push", "--quiet", "origin", "main"]);
      return sha;
    },
    pushTo: (branch: string, files: Files): string => {
      git(dev, ["fetch", "--quiet", "origin"]);
      const exists = git(dev, ["branch", "-r", "--list", `origin/${branch}`]) !== "";
      const from = exists ? `origin/${branch}` : "origin/main";
      git(dev, ["checkout", "--quiet", "-B", branch, from]);
      write(dev, files);
      const sha = commitAll(`work on ${branch}`);
      git(dev, ["push", "--quiet", "origin", branch]);
      git(dev, ["checkout", "--quiet", "main"]);
      return sha;
    },
    openPull: (branch: string): FakePull => {
      const number = prs.create({ branch, base: "main", title: "t", body: "" });
      return pull(number);
    },
    show: (branch: string, path: string) => git(origin, ["show", `${branch}:${path}`]),
    async cycle(): Promise<"idle" | "ran" | Error> {
      const c = await ctx();
      const gathered = await kind.fetch(c);
      const { unit } = kind.select(gathered, c);
      if (unit === null) return "idle";
      const startedAt = clock.now.toISOString();
      const settle = (outcome: "completed" | "failed") =>
        history.push({
          unit: { kind: "doc-updates", id: unit.ref },
          outcome,
          startedAt,
          settledAt: startedAt,
          agentRuns: [],
        } as unknown as UnitRecord);
      try {
        await kind.run(unit, c);
        settle("completed");
        return "ran";
      } catch (error) {
        settle("failed");
        return error as Error;
      }
    },
  };
}

type Setup = ReturnType<typeof setup>;

const FIXED_CONFIG = (SEED["docs/config.md"] as string).replace("defaults to 3", "defaults to 5");

const edit = (tree: string, path: string, from: string, to: string) =>
  writeFileSync(join(tree, path), readFileSync(join(tree, path), "utf8").replace(from, to));

const fixConfigDoc =
  (merge: string): AgentPass =>
  ({ tree }) => {
    edit(tree, "docs/config.md", "defaults to 3", "defaults to 5");
    return {
      edits: [
        { file: "docs/config.md", merge, code: "src/config.ts", why: "The default is now 5." },
      ],
    };
  };

async function openFirstPull(s: Setup): Promise<FakePull> {
  const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries (#12)");
  s.agent.pass = fixConfigDoc(merge);
  expect(await s.cycle()).toBe("ran");
  s.agent.pass = () => ({});
  return s.pulls.at(-1)!;
}

describe("registration", () => {
  test("the catalog path registers the kind with its own prompt", async () => {
    const config = selectPipeline(baseConfig, "docs");
    const registry = await createWorkKindRegistry(config, "/nowhere");
    const definition = registry.get("doc-updates")!.definition;
    expect(definition.promptFile).toBe(DOC_UPDATES_PROMPT_FILE);
    expect(existsSync(DOC_UPDATES_PROMPT_FILE)).toBe(true);
    expect(() =>
      validateWorkKindDefinition(docUpdatesKind(config, undefined), "kinds.doc-updates"),
    ).not.toThrow();
    expect(() => docUpdatesKind(config, { nope: 1 })).toThrow(/unknown option `nope`/);
  });
});

describe("a merge that makes a doc false", () => {
  test.each(SHAPES)("opens one pull request that names its proof, from a %s", async (shape) => {
    const s = setup({ labels: ["docs"] }, shape);
    const pr = await openFirstPull(s);

    expect(s.pulls).toHaveLength(1);
    expect(pr.branch.startsWith(BRANCHES)).toBe(true);
    expect(pr.title).toBe("Phoebe: correct docs that merged code made false");
    expect(pr.labels).toEqual(["docs"]);
    expect(pr.body).toContain("`docs/config.md`: made false by #12");
    expect(pr.body).toContain("shown by `src/config.ts`. The default is now 5.");
    expect(s.show(pr.branch, "docs/config.md")).toBe(FIXED_CONFIG.trim());
    const head = git(s.origin, ["rev-parse", "main"]);
    expect(parseMarker(pr.body)).toBe(head);
    expect(s.state()!.commit).toBe(head);
  });

  test("offers the agent the covered docs only, and no symlink", async () => {
    const s = setup({ paths: ["**/*.md"] });
    await openFirstPull(s);
    expect(s.runs[0]!.docs.sort()).toEqual([
      ".agents/skills/local/README.md",
      "AGENTS.md",
      "docs/config.md",
    ]);
  });

  test("accepts code that merge removed", async () => {
    const s = setup();
    const merge = s.land({ "src/old.ts": null }, "Drop old");
    s.agent.pass = ({ tree }) => {
      edit(tree, "docs/config.md", "More.", "Less.");
      return { edits: [{ file: "docs/config.md", merge, code: "src/old.ts:1", why: "" }] };
    };
    await s.cycle();
    expect(s.pulls[0]!.body).toContain("shown by `src/old.ts`");
  });

  test("accepts a folder that merge removed", async () => {
    const s = setup();
    s.land({ "src/gone/a.ts": "a\n", "src/gone/b.ts": "b\n" }, "Add");
    const merge = s.land({ "src/gone": null }, "Drop the folder");
    s.agent.pass = ({ tree }) => {
      edit(tree, "docs/config.md", "More.", "Less.");
      return { edits: [{ file: "docs/config.md", merge, code: "src/gone/" }] };
    };
    await s.cycle();
    expect(s.pulls[0]!.body).toContain("shown by `src/gone`");
  });

  test("a feature branch that lands is one merge, and a direct push is another", async () => {
    const s = setup();
    s.pushTo("feature", { "src/a.ts": "a\n" });
    s.pushTo("feature", { "src/b.ts": "b\n" });
    git(s.dev, ["merge", "--quiet", "--no-ff", "-m", "Merge pull request #4 from x", "feature"], {
      GIT_COMMITTER_DATE: START.toISOString(),
    });
    git(s.dev, ["push", "--quiet", "origin", "main"]);
    s.land({ "src/c.ts": "c\n" }, "direct push");
    await s.cycle();
    expect(s.runs[0]!.merges).toMatchObject([
      {
        title: "Merge pull request #4 from x",
        pr: 4,
        changes: [
          { status: "A", path: "src/a.ts" },
          { status: "A", path: "src/b.ts" },
        ],
      },
      { title: "direct push", pr: null },
    ]);
  });
});

describe("reverted edits", () => {
  test("no proof, a merge outside the run, and a path that never existed", async () => {
    const s = setup({ paths: ["docs/*.md"] });
    s.land({ "docs/a.md": "a\n", "docs/b.md": "b\n", "docs/c.md": "c\n" }, "docs");
    const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries (#12)");
    s.agent.pass = (opts) => {
      write(opts.tree, { "docs/a.md": "x\n", "docs/b.md": "x\n", "docs/c.md": "x\n" });
      const seed = git(s.dev, ["rev-list", "--max-parents=0", "main"]);
      const good = fixConfigDoc(merge)(opts)!;
      return {
        edits: [
          ...good.edits!,
          { file: "docs/b.md", merge: seed, code: "src/config.ts", why: "" },
          { file: "docs/c.md", merge, code: "src/never.ts", why: "" },
        ],
      };
    };
    await s.cycle();
    const [pr] = s.pulls;
    const reverted = pr!.body.split("### Edits reverted")[1]!;
    expect(reverted).toMatch(/`docs\/a\.md`: the agent gave no proof/);
    expect(reverted).toMatch(/`docs\/b\.md`: its proof names merge .* did not read/);
    expect(reverted).toMatch(/`docs\/c\.md`: its proof names "src\/never\.ts", which is not on/);
    expect(git(s.origin, ["diff", "--name-only", "main", pr!.branch])).toBe("docs/config.md");
  });

  test("ADRs, vendored skills, changelogs, changesets, new files and code, even with a proof", async () => {
    const s = setup({ paths: ["**/*.md"] });
    const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries");
    const refused: Record<string, RegExp> = {
      "docs/adr/0001-retries.md": /ADR/,
      ".agents/skills/alpha/README.md": /vendored skill/,
      "CHANGELOG.md": /changelog/,
      ".changeset/README.md": /changeset/,
      "docs/new.md": /creates no files/,
      "src/config.ts": /`paths` does not cover it/,
    };
    s.agent.pass = (opts) => {
      for (const path of Object.keys(refused)) write(opts.tree, { [path]: "changed\n" });
      const proofs = Object.keys(refused).map((file) => ({
        file,
        merge,
        code: "src/config.ts",
        why: "",
      }));
      return { edits: [...fixConfigDoc(merge)(opts)!.edits!, ...proofs] };
    };
    await s.cycle();
    const [pr] = s.pulls;
    const lines = pr!.body.split("### Edits reverted")[1]!.split("\n");
    for (const [path, reason] of Object.entries(refused)) {
      expect(lines.find((line) => line.startsWith(`- \`${path}\``))).toMatch(reason);
    }
    expect(git(s.origin, ["diff", "--name-only", "main", pr!.branch])).toBe("docs/config.md");
  });

  test("a deleted doc, a changed mode and a replaced symlink", async () => {
    const s = setup({ paths: ["**/*.md"] });
    const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries");
    s.agent.pass = ({ tree }) => {
      rmSync(join(tree, "docs/config.md"));
      chmodSync(join(tree, "AGENTS.md"), 0o755);
      rmSync(join(tree, "CLAUDE.md"));
      writeFileSync(join(tree, "CLAUDE.md"), "a file\n");
      return {
        edits: ["docs/config.md", "AGENTS.md", "CLAUDE.md"].map((file) => ({
          file,
          merge,
          code: "src/config.ts",
        })),
      };
    };
    await s.cycle();
    expect(s.pulls).toEqual([]);
    expect(s.logged).toContain("reverted docs/config.md: the kind deletes no files.");
    expect(s.logged).toContain("reverted AGENTS.md: its file mode changed.");
    expect(s.logged).toContain("reverted CLAUDE.md: a symlink is not edited.");
  });

  test("commits the agent made itself are checked the same way", async () => {
    const s = setup();
    const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries");
    s.agent.pass = (opts) => {
      const report = fixConfigDoc(merge)(opts);
      write(opts.tree, { "src/config.ts": "hacked\n" });
      git(opts.tree, ["commit", "--quiet", "-am", "agent"]);
      return report;
    };
    await s.cycle();
    expect(git(s.origin, ["diff", "--name-only", "main", s.pulls[0]!.branch])).toBe(
      "docs/config.md",
    );
  });
});

describe("a rule the code breaks", () => {
  const conflict = (merge: string) => ({
    file: "AGENTS.md",
    rule: "Never call `fetch` directly.",
    merge,
    code: "src/config.ts",
    why: "It calls fetch.",
  });

  test("is listed under Needs a decision, and stays as it is", async () => {
    const s = setup();
    const merge = s.land({ "src/config.ts": "fetch('x');\n" }, "Call fetch (#13)");
    s.agent.pass = (opts) => {
      edit(opts.tree, "AGENTS.md", "Never call `fetch` directly.", "Call `fetch`.");
      const proof = { file: "AGENTS.md", merge, code: "src/config.ts", why: "" };
      return {
        edits: [...fixConfigDoc(merge)(opts)!.edits!, proof],
        conflicts: [conflict(merge)],
      };
    };
    await s.cycle();
    const [pr] = s.pulls;
    const section = pr!.body.split("### Needs a decision")[1]!;
    expect(section).toContain("Never call `fetch` directly.");
    expect(section).toContain("#13");
    expect(section).toContain("`AGENTS.md`: it changed a rule reported under Needs a decision");
    expect(s.show(pr!.branch, "AGENTS.md")).toContain("Never call `fetch` directly.");
  });

  test.each([
    ["struck through", "~~Never call `fetch` directly.~~"],
    ["negated in front", "Do not assume: Never call `fetch` directly."],
  ])("an edit that leaves its text but has it %s is reverted", async (_, disabled) => {
    const s = setup();
    const merge = s.land({ "src/config.ts": "fetch('x');\n" }, "Call fetch");
    s.agent.pass = ({ tree }) => {
      edit(tree, "AGENTS.md", "Never call `fetch` directly.", disabled);
      return {
        edits: [{ file: "AGENTS.md", merge, code: "src/config.ts" }],
        conflicts: [conflict(merge)],
      };
    };
    await s.cycle();
    expect(s.pulls).toEqual([]);
    expect(s.logged).toContain(
      "reverted AGENTS.md: it changed a rule reported under Needs a decision.",
    );
  });

  test("with no edits, only the log names it", async () => {
    const s = setup();
    const merge = s.land({ "src/config.ts": "fetch('x');\n" }, "Call fetch");
    s.agent.pass = () => ({ conflicts: [conflict(merge)] });
    expect(await s.cycle()).toBe("ran");
    expect(s.pulls).toEqual([]);
    expect(s.logged.some((line) => /needs a decision: .*AGENTS\.md: Never call/.test(line))).toBe(
      true,
    );
    expect(s.state()!.commit).toBe(git(s.origin, ["rev-parse", "main"]));
  });
});

describe("a second run", () => {
  test.each(SHAPES)("adds a commit on top of someone else's, from a %s", async (shape) => {
    const s = setup({}, shape);
    const pr = await openFirstPull(s);
    const theirs = s.pushTo(pr.branch, { "docs/config.md": `${FIXED_CONFIG}\nA person's line.\n` });
    const merge = s.land({ "src/old.ts": null }, "Drop old (#14)");
    s.wait(7 * DAY);
    s.agent.pass = ({ tree }) => {
      expect(existsSync(join(tree, "src/old.ts"))).toBe(false);
      edit(tree, "AGENTS.md", "is 3", "is 5");
      return { edits: [{ file: "AGENTS.md", merge, code: "src/old.ts", why: "Gone." }] };
    };
    expect(await s.cycle()).toBe("ran");

    expect(s.pulls).toHaveLength(1);
    expect(git(s.origin, ["merge-base", theirs, pr.branch])).toBe(theirs);
    expect(git(s.origin, ["merge-base", "main", pr.branch])).toBe(merge);
    expect(s.show(pr.branch, "docs/config.md")).toContain("A person's line.");
    expect(s.show(pr.branch, "AGENTS.md")).toContain("is 5");
    expect(pr.body).toContain("`docs/config.md`: made false by #12");
    expect(pr.body).toContain("`AGENTS.md`: made false by #14");
    expect(pr.body.match(/phoebe-doc-updates commit=/g)).toHaveLength(1);
    expect(parseMarker(pr.body)).toBe(merge);
    expect(s.agent.regraded).toEqual([pr.number]);
  });

  test.each(SHAPES)("keeps a commit pushed while the agent ran, from a %s", async (shape) => {
    const s = setup({}, shape);
    const pr = await openFirstPull(s);
    const merge = s.land({ "src/old.ts": null }, "Drop old");
    s.wait(7 * DAY);
    let theirs = "";
    s.agent.pass = ({ tree }) => {
      theirs = s.pushTo(pr.branch, { "notes.txt": "theirs\n" });
      edit(tree, "AGENTS.md", "is 3", "is 5");
      return { edits: [{ file: "AGENTS.md", merge, code: "src/old.ts" }] };
    };
    expect(await s.cycle()).toBe("ran");
    expect(git(s.origin, ["merge-base", theirs, pr.branch])).toBe(theirs);
    expect(s.show(pr.branch, "AGENTS.md")).toContain("is 5");
  });

  test("with nothing to correct pushes nothing and moves the marker", async () => {
    const s = setup();
    const pr = await openFirstPull(s);
    const tip = git(s.origin, ["rev-parse", pr.branch]);
    const merge = s.land({ "src/old.ts": null }, "Drop old");
    s.wait(7 * DAY);
    expect(await s.cycle()).toBe("ran");
    expect(git(s.origin, ["rev-parse", pr.branch])).toBe(tip);
    expect(parseMarker(pr.body)).toBe(merge);
  });

  test("waits, with no agent run, while the open pull request conflicts", async () => {
    const s = setup();
    const pr = await openFirstPull(s);
    const doc = FIXED_CONFIG.replace("defaults to 5", "defaults to 9");
    s.land({ "docs/config.md": doc }, "Edit the same line");
    s.wait(7 * DAY);
    expect(await s.cycle()).toBe("idle");
    expect(await s.cycle()).toBe("idle");
    expect(s.runs).toHaveLength(1);
    expect(s.logged.filter((line) => line.includes("waiting until the conflict"))).toHaveLength(1);

    git(s.dev, ["fetch", "--quiet", "origin"]);
    git(s.dev, ["checkout", "--quiet", "-B", "fix", `origin/${pr.branch}`]);
    git(s.dev, ["merge", "--quiet", "-X", "theirs", "-m", "resolve", "main"]);
    git(s.dev, ["push", "--quiet", "origin", `fix:${pr.branch}`]);
    expect(await s.cycle()).toBe("ran");
    expect(s.runs).toHaveLength(2);
  });

  test("fails without pushing when the pull request closed during the run", async () => {
    const s = setup();
    const pr = await openFirstPull(s);
    const before = s.state()!.commit;
    const merge = s.land({ "src/old.ts": null }, "Drop old");
    s.wait(7 * DAY);
    s.agent.pass = ({ tree }) => {
      pr.state = "closed";
      edit(tree, "AGENTS.md", "is 3", "is 5");
      return { edits: [{ file: "AGENTS.md", merge, code: "src/old.ts" }] };
    };
    expect(await s.cycle()).toBeInstanceOf(Error);
    expect(s.state()!.commit).toBe(before);
  });
});

describe("a failure while updating the open pull request", () => {
  async function secondRun() {
    const s = setup();
    const pr = await openFirstPull(s);
    const merge = s.land({ "src/old.ts": null }, "Drop old (#14)");
    s.wait(7 * DAY);
    s.agent.pass = ({ tree }) => {
      edit(tree, "AGENTS.md", "is 3", "is 5");
      return { edits: [{ file: "AGENTS.md", merge, code: "src/old.ts" }] };
    };
    return { s, pr, merge };
  }

  test("in the body: nothing is pushed, and the retry lists the correction", async () => {
    const { s, pr } = await secondRun();
    const { editBody } = s.prs;
    const tip = git(s.origin, ["rev-parse", pr.branch]);
    s.prs.editBody = () => {
      throw new Error("gh failed");
    };
    expect(await s.cycle()).toBeInstanceOf(Error);
    expect(git(s.origin, ["rev-parse", pr.branch])).toBe(tip);
    s.prs.editBody = editBody;
    s.wait(HOUR);
    expect(await s.cycle()).toBe("ran");
    expect(pr.body).toContain("`AGENTS.md`: made false by #14");
  });

  test.each([
    ["with time left", false],
    ["with the budget spent", true],
  ])("in the push, after origin took the commit, %s: the proof stays", async (_, spent) => {
    const { s, pr, merge } = await secondRun();
    const { editBody } = s.prs;
    s.prs.editBody = (n, body) => {
      editBody(n, body);
      const hook = join(s.hub, ".git/hooks/pre-push");
      writeFileSync(
        hook,
        `#!/bin/sh\ngit push --quiet --no-verify origin HEAD:refs/heads/${pr.branch}\nexit 1\n`,
      );
      chmodSync(hook, 0o755);
      if (spent) s.budget.spent.abort(new Error("out of time"));
    };
    expect(await s.cycle()).toBe("ran");
    expect(s.logged.some((line) => line.includes("reported a failure but landed"))).toBe(true);
    expect(s.show(pr.branch, "AGENTS.md")).toContain("is 5");
    expect(pr.body).toContain("`AGENTS.md`: made false by #14");
    expect(parseMarker(pr.body)).toBe(merge);
    expect(git(s.origin, ["log", "-1", "--format=%B", pr.branch])).toContain(
      "`AGENTS.md`: made false by #14",
    );
  });

  test("in the push: the body goes back to what it was", async () => {
    const { s, pr } = await secondRun();
    const { body } = pr;
    const hook = join(s.origin, "hooks/pre-receive");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    expect(await s.cycle()).toBeInstanceOf(Error);
    expect(pr.body).toBe(body);
    rmSync(hook);
    s.wait(HOUR);
    expect(await s.cycle()).toBe("ran");
    expect(pr.body.match(/`AGENTS\.md`: made false by #14/g)).toHaveLength(1);
  });
});

test("a person's pull request under the kind's branches, with no marker, is left alone", async () => {
  const s = setup();
  const theirs = s.pushTo(`${BRANCHES}mine`, { "notes.txt": "mine\n" });
  s.openPull(`${BRANCHES}mine`);
  const pr = await openFirstPull(s);
  expect(pr.branch).not.toBe(`${BRANCHES}mine`);
  expect(git(s.origin, ["rev-parse", `${BRANCHES}mine`])).toBe(theirs);
});

describe("after the pull request is settled", () => {
  test.each(["kept", "lost"])(
    "closed unmerged, state %s: its merges are not read again",
    async (state) => {
      const s = setup();
      const pr = await openFirstPull(s);
      pr.state = "closed";
      if (state === "lost") rmSync(s.statePath);
      s.wait(7 * DAY);
      expect(await s.cycle()).toBe("ran");
      expect(s.runs).toHaveLength(1);

      const merge = s.land({ "src/old.ts": null }, "Drop old");
      s.wait(7 * DAY);
      s.agent.pass = fixConfigDoc(merge);
      await s.cycle();
      expect(s.runs[1]!.merges.map((m) => m.merge)).toEqual([merge]);
      expect(s.pulls).toHaveLength(2);
      expect(s.pulls[1]!.branch).not.toBe(pr.branch);
    },
  );

  test.each(["squash", "merge", "rebase"])("its own %s is not read", async (how) => {
    const s = setup();
    const pr = await openFirstPull(s);
    git(s.dev, ["fetch", "--quiet", "origin"]);
    git(s.dev, ["checkout", "--quiet", "main"]);
    const branch = `origin/${pr.branch}`;
    if (how === "squash") {
      git(s.dev, ["merge", "--quiet", "--squash", branch]);
      git(s.dev, ["commit", "--quiet", "-m", "Phoebe: correct docs (#100)"]);
    } else if (how === "merge") {
      git(s.dev, ["merge", "--quiet", "--no-ff", "-m", "Merge pull request #100 from x", branch]);
    } else {
      git(s.dev, ["cherry-pick", branch]);
    }
    git(s.dev, ["push", "--quiet", "origin", "main"]);
    pr.state = "merged";
    if (how !== "rebase") pr.mergeCommit = git(s.dev, ["rev-parse", "HEAD"]);
    s.wait(7 * DAY);
    expect(await s.cycle()).toBe("ran");
    expect(s.runs).toHaveLength(1);
    expect(s.state()!.commit).toBe(git(s.origin, ["rev-parse", "main"]));
  });
});

describe("the saved position", () => {
  test("the first run goes back `lookback`", async () => {
    const s = setup({ lookback: "2d" });
    s.land({ "src/a.ts": "a\n" }, "too old");
    s.wait(3 * DAY);
    const merge = s.land({ "src/b.ts": "b\n" }, "recent");
    await s.cycle();
    expect(s.runs[0]!.merges.map((m) => m.merge)).toEqual([merge]);
  });

  test("the first run reads a recent merge below many commits with old dates", async () => {
    const s = setup();
    const recent = s.land({ "src/a.ts": "a\n" }, "recent");
    const authorEpoch = Math.floor(START.getTime() / 1000);
    const oldEpoch = Math.floor((START.getTime() - 20 * DAY) / 1000);
    let stream = "";
    for (let i = 0; i < 25; i++) {
      const msg = `old date ${i}`;
      stream +=
        `commit refs/heads/main\n` +
        `author Phoebe <phoebe@example.com> ${authorEpoch} +0000\n` +
        `committer Phoebe <phoebe@example.com> ${oldEpoch} +0000\n` +
        `data ${Buffer.byteLength(msg)}\n${msg}\n` +
        (i === 0 ? `from ${recent}\n` : "");
    }
    fastImport(s.origin, stream);
    await s.cycle();
    expect(s.runs[0]!.merges).toHaveLength(26);
    expect(s.runs[0]!.merges[0]!.merge).toBe(recent);
  });

  test("an orphaned saved commit does not hide the pull request's marker", async () => {
    const s = setup({ lookback: "1d" });
    const pr = await openFirstPull(s);
    const marked = parseMarker(pr.body);
    const state = s.state()!;
    writeFileSync(s.statePath, JSON.stringify({ ...state, commit: "0".repeat(40) }));
    const unread = s.land({ "src/a.ts": "a\n" }, "unread");
    s.wait(7 * DAY);
    expect(await s.cycle()).toBe("ran");
    expect(marked).not.toBeNull();
    expect(s.runs[1]!.merges.map((m) => m.merge)).toEqual([unread]);
  });

  test("a held file misses no merge when its position leaves the first-parent chain", async () => {
    const s = setup({ maxMerges: 1 });
    s.pushTo("feature", { "src/a.ts": "a\n" });
    s.land({ "src/b.ts": "b\n" }, "read before the merge");
    await s.cycle();
    s.pushTo("phoebe/observer/x", { "docs/config.md": "observer's\n" });
    const observer = s.openPull("phoebe/observer/x");
    git(s.dev, ["checkout", "--quiet", "feature"]);
    git(s.dev, ["merge", "--quiet", "--no-ff", "-m", "Merge main", "main"], {
      GIT_COMMITTER_DATE: START.toISOString(),
    });
    git(s.dev, ["push", "--quiet", "origin", "feature:main"]);
    s.wait(7 * DAY);
    await s.cycle();
    observer.state = "closed";
    s.wait(7 * DAY);
    await s.cycle();
    expect(s.runs[2]!.merges).toMatchObject([
      { title: "work on feature", onlyFor: ["docs/config.md"] },
    ]);
  });

  test("a saved commit that left the default branch's history goes back `lookback`", async () => {
    const s = setup();
    await openFirstPull(s);
    s.pulls.length = 0;
    git(s.dev, ["reset", "--quiet", "--hard", "HEAD~1"]);
    write(s.dev, { "src/z.ts": "z\n" });
    git(s.dev, ["add", "--all"]);
    git(s.dev, ["commit", "--quiet", "-m", "rewritten"], {
      GIT_COMMITTER_DATE: START.toISOString(),
    });
    git(s.dev, ["push", "--quiet", "--force", "origin", "main"]);
    s.wait(7 * DAY);
    await s.cycle();
    expect(s.runs[1]!.merges.map((m) => m.title)).toEqual(["rewritten"]);
    expect(s.logged.some((line) => line.includes("no longer on main"))).toBe(true);
  });

  test("60 merges at 50 a run: the oldest 50, then the 51st on", async () => {
    const s = setup();
    const seed = git(s.origin, ["rev-parse", "main"]);
    const epoch = Math.floor(START.getTime() / 1000);
    let stream = "";
    for (let i = 1; i <= 60; i++) {
      const msg = `merge ${i}`;
      const body = `${i}\n`;
      stream +=
        `commit refs/heads/main\n` +
        `author Phoebe <phoebe@example.com> ${epoch} +0000\n` +
        `committer Phoebe <phoebe@example.com> ${epoch} +0000\n` +
        `data ${Buffer.byteLength(msg)}\n${msg}\n` +
        (i === 1 ? `from ${seed}\n` : "") +
        `M 100644 inline src/n.ts\n` +
        `data ${Buffer.byteLength(body)}\n${body}\n`;
    }
    fastImport(s.origin, stream);
    const merges = git(s.origin, ["rev-list", "--reverse", `${seed}..main`]).split("\n");
    await s.cycle();
    expect(s.runs[0]!.merges.map((m) => m.merge)).toEqual(merges.slice(0, 50));
    expect(s.logged).toContain("reading 50 merge(s); 10 left for the next run.");
    s.wait(7 * DAY);
    await s.cycle();
    expect(s.runs[1]!.merges.map((m) => m.merge)).toEqual(merges.slice(50));
  }, 60_000);

  test("no merges means no agent run and no pull request", async () => {
    const s = setup();
    expect(await s.cycle()).toBe("ran");
    expect(s.runs).toEqual([]);
    expect(s.pulls).toEqual([]);
    expect(await s.cycle()).toBe("idle");
  });
});

describe("the schedule", () => {
  test("a restart inside `every` does not start a run", async () => {
    const s = setup();
    await s.cycle();
    s.land({ "src/a.ts": "a\n" }, "later");
    s.history.length = 0;
    s.restart();
    s.wait(7 * DAY - 1);
    expect(await s.cycle()).toBe("idle");
    s.wait(1);
    expect(await s.cycle()).toBe("ran");
  });

  test.each([
    ["7d", HOUR],
    ["10m", 600_000],
  ])("with every %s, a failed run keeps its position and is tried again", async (every, retry) => {
    const s = setup({ every });
    s.land({ "src/a.ts": "a\n" }, "one");
    s.agent.pass = () => null;
    expect(await s.cycle()).toBeInstanceOf(Error);
    expect(s.state()).toBeNull();
    s.wait(retry - 1);
    expect(await s.cycle()).toBe("idle");
    s.wait(1);
    s.agent.pass = () => ({});
    expect(await s.cycle()).toBe("ran");
    expect(s.runs[1]!.merges).toEqual(s.runs[0]!.merges);
  });
});

describe("recovery", () => {
  test("a run whose budget ends after its agent saves and publishes nothing", async () => {
    const s = setup();
    const merge = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise retries");
    const { open } = s.prs;
    s.agent.pass = (opts) => {
      s.prs.open = (prefix) => {
        s.budget.spent.abort(new Error("out of time"));
        return open(prefix);
      };
      return fixConfigDoc(merge)(opts);
    };
    expect(await s.cycle()).toMatchObject({ message: "out of time" });
    expect(s.state()).toBeNull();
    expect(s.pulls).toEqual([]);
    expect(git(s.origin, ["branch", "--list"])).toBe("* main");

    s.budget.spent = new AbortController();
    s.prs.open = open;
    s.agent.pass = fixConfigDoc(merge);
    s.wait(HOUR);
    expect(await s.cycle()).toBe("ran");
    expect(s.pulls).toHaveLength(1);
  });

  test("a push refused because someone pushed at that moment loses neither commit", async () => {
    const s = setup();
    const pr = await openFirstPull(s);
    const merge = s.land({ "src/old.ts": null }, "Drop old (#14)");
    s.wait(7 * DAY);
    s.agent.pass = ({ tree }) => {
      edit(tree, "AGENTS.md", "is 3", "is 5");
      return { edits: [{ file: "AGENTS.md", merge, code: "src/old.ts" }] };
    };
    const { editBody } = s.prs;
    let theirs = "";
    s.prs.editBody = (n, body) => {
      editBody(n, body);
      if (theirs === "") theirs = s.pushTo(pr.branch, { "notes.txt": "theirs\n" });
    };
    expect(await s.cycle()).toBeInstanceOf(Error);
    expect(git(s.origin, ["rev-parse", pr.branch])).toBe(theirs);
    expect(pr.body).not.toContain("#14");
    s.wait(HOUR);
    expect(await s.cycle()).toBe("ran");
    expect(git(s.origin, ["merge-base", theirs, pr.branch])).toBe(theirs);
    expect(pr.body).toContain("`AGENTS.md`: made false by #14");
  });

  test("a quarantined unit is offered again once the default branch moves", async () => {
    const s = setup();
    s.land({ "src/a.ts": "a\n" }, "one");
    s.agent.pass = () => null;
    expect(await s.cycle()).toBeInstanceOf(Error);
    s.quarantined.add("doc-updates");
    s.wait(HOUR);
    expect(await s.cycle()).toBe("idle");
    s.land({ "src/a.ts": "b\n" }, "two");
    s.agent.pass = () => ({});
    expect(await s.cycle()).toBe("ran");
  });
});

describe("an open observer pull request", () => {
  test.each(SHAPES)("keeps its file until it closes, from a %s", async (shape) => {
    const s = setup({}, shape);
    s.pushTo("phoebe/observer/x", { "docs/config.md": "observer's\n" });
    const observer = s.openPull("phoebe/observer/x");
    const missed = s.land({ "src/config.ts": "export const retries = 5;\n" }, "Raise (#12)");
    s.agent.pass = fixConfigDoc(missed);
    await s.cycle();
    expect(s.runs[0]!.docs).not.toContain("docs/config.md");
    expect(s.pulls).toEqual([observer]);
    expect(s.logged.some((line) => /reverted docs\/config\.md: the open observer/.test(line))).toBe(
      true,
    );

    observer.state = "closed";
    const next = s.land({ "src/a.ts": "a\n" }, "Unrelated (#13)");
    s.wait(7 * DAY);
    s.agent.pass = (opts) => {
      edit(opts.tree, "AGENTS.md", "is 3", "is 5");
      const stale = { file: "AGENTS.md", merge: missed, code: "src/config.ts" };
      return { edits: [...fixConfigDoc(missed)(opts)!.edits!, stale] };
    };
    await s.cycle();
    expect(s.runs[1]!.merges).toMatchObject([
      { merge: missed, onlyFor: ["docs/config.md"] },
      { merge: next },
    ]);
    expect(s.runs[1]!.merges[1]!.onlyFor).toBeUndefined();
    const pr = s.pulls[1]!;
    expect(pr.body).toContain("`docs/config.md`: made false by #12");
    expect(pr.body).toMatch(/`AGENTS\.md`: its proof names merge .* did not read for it/);
    expect(s.state()!.behind).toEqual({});
  });

  test("a file that missed more than one run can read catches up over several", async () => {
    const s = setup({ maxMerges: 2 });
    s.pushTo("phoebe/observer/x", { "docs/config.md": "observer's\n" });
    const observer = s.openPull("phoebe/observer/x");
    const merges: string[] = [];
    for (let i = 0; i < 4; i++) merges.push(s.land({ "src/n.ts": `${i}\n` }, `m${i}`));
    await s.cycle();
    s.wait(7 * DAY);
    await s.cycle();
    observer.state = "merged";
    s.wait(7 * DAY);
    await s.cycle();
    expect(s.runs[2]!.merges.map((m) => m.merge)).toEqual(merges.slice(0, 2));
    expect(s.state()!).toMatchObject({
      commit: merges[3],
      behind: { "docs/config.md": merges[1] },
    });
    s.wait(7 * DAY);
    await s.cycle();
    expect(s.runs[3]!.merges.map((m) => m.merge)).toEqual(merges.slice(2));
    expect(s.state()!.behind).toEqual({});
  });
});
